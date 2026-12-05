// 登录 / 注册 / 会话校验端点（Cloudflare Pages Functions 版）
// POST /api/auth
// { action:'login', account, password }  -> { ok, token, user, expiresAt, mustChangePassword? }
// { action:'register', username, password, nickname?, phone?, email? } -> { ok, token, user, expiresAt }
// { action:'verify', token } -> { ok, user }
// 令牌：base64url(JSON{u,r,exp}) + '.' + base64url(HMAC-SHA256(前段, SITE_ADMIN_TOKEN))
// 与 functions/api/data.js 的验签实现严格一致，保证同一令牌可读写敏感键。
// 数据存储：Workers KV 绑定 env.SITE_DATA；口令以 PBKDF2-SHA256 加盐哈希落库，禁止明文。

const TOKEN_TTL = 1000 * 60 * 60 * 12; // 12 小时

// 口令哈希参数。免费 Workers 单请求 CPU 上限很低，PBKDF2 轮数需保守，
// 默认 10000 轮（可用环境变量 PBKDF2_ITERATIONS 调高，付费计划可设 210000）。
const DEFAULT_PBKDF2_ITERATIONS = 10000;
const PBKDF2_KEYLEN = 32;
const MIN_PASSWORD_LENGTH = 8;
const SUPER_ADMIN_USERNAME = 'admin';
const PASSWORD_POLICY_FREE_ROLES = ['super_admin', 'admin'];
const ADMIN_PASSWORD_MIN_LENGTH = 3;
const PASSWORD_POLICY_REQUIREMENT = '密码至少8位，且需包含大写字母、小写字母、数字、符号中的至少三种';

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-site-token',
    'Access-Control-Max-Age': '86400'
};

function json(obj, status) {
    return new Response(JSON.stringify(obj), {
        status: status || 200,
        headers: Object.assign({
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
        }, corsHeaders)
    });
}

// ===== 基础工具 =====
function getSecret(env) {
    const s = env && (env.SITE_ADMIN_TOKEN || env.SITE_ADMIN_SECRET);
    return s ? String(s) : 'PLEASE_SET_SITE_ADMIN_TOKEN_ENV';
}

function b64urlEncodeBytes(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecodeToBytes(str) {
    const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
    const bin = atob(s + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function b64urlDecodeToString(str) {
    const bytes = b64urlDecodeToBytes(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    try {
        return decodeURIComponent(escape(bin));
    } catch (e) {
        return bin;
    }
}

function timingSafeEqualStr(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    if (sa.length !== sb.length) return false;
    let diff = 0;
    for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
    return diff === 0;
}

async function signPayload(env, payloadStr) {
    const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(getSecret(env)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadStr));
    return b64urlEncodeBytes(new Uint8Array(sig));
}

async function issueToken(env, user) {
    const payload = { u: user.username, r: user.role || 'user', exp: Date.now() + TOKEN_TTL };
    const body = b64urlEncodeBytes(new TextEncoder().encode(JSON.stringify(payload)));
    return body + '.' + (await signPayload(env, body));
}

async function verifyToken(env, token) {
    if (!token) return null;
    const parts = String(token).split('.');
    if (parts.length !== 2) return null;
    const expected = await signPayload(env, parts[0]);
    if (!timingSafeEqualStr(expected, parts[1])) return null;
    let data = null;
    try {
        data = JSON.parse(b64urlDecodeToString(parts[0]));
    } catch (e) {
        return null;
    }
    if (!data || !data.u) return null;
    if (data.exp && Date.now() > Number(data.exp)) return null;
    return data;
}

function isAdminSession(session) {
    return !!session && (session.r === 'super_admin' || session.r === 'admin');
}

// ===== 口令哈希 =====
function getIterations(env) {
    const raw = env && env.PBKDF2_ITERATIONS;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1000) return Math.floor(n);
    return DEFAULT_PBKDF2_ITERATIONS;
}

async function pbkdf2Bits(password, saltBytes, iterations) {
    const keyMaterial = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(String(password)),
        { name: 'PBKDF2' },
        false,
        ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt: saltBytes, iterations: iterations, hash: 'SHA-256' },
        keyMaterial,
        PBKDF2_KEYLEN * 8
    );
    return new Uint8Array(bits);
}

async function hashPassword(password, env) {
    const iterations = getIterations(env);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const dk = await pbkdf2Bits(password, salt, iterations);
    return 'pbkdf2$' + iterations + '$' + b64urlEncodeBytes(salt) + '$' + b64urlEncodeBytes(dk);
}

async function verifyHash(password, stored) {
    const parts = String(stored || '').split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations <= 0) return false;
    let salt = null;
    let expected = null;
    try {
        salt = b64urlDecodeToBytes(parts[2]);
        expected = b64urlDecodeToBytes(parts[3]);
    } catch (e) {
        return false;
    }
    if (!expected || expected.length !== PBKDF2_KEYLEN) return false;
    const dk = await pbkdf2Bits(password, salt, iterations);
    if (dk.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < dk.length; i++) diff |= dk[i] ^ expected[i];
    return diff === 0;
}

async function checkPassword(user, password, env) {
    if (!user) return { ok: false, legacy: false };
    const stored = String(user.passwordHash || '');
    if (stored) return { ok: await verifyHash(password, stored), legacy: false };
    const plain = user.password == null ? '' : String(user.password);
    if (plain && plain === String(password == null ? '' : password)) return { ok: true, legacy: true };
    return { ok: false, legacy: false };
}

function isStrongPassword(p) {
    const s = String(p == null ? '' : p);
    if (s.length < MIN_PASSWORD_LENGTH) return false;
    let classes = 0;
    if (/[a-z]/.test(s)) classes += 1;
    if (/[A-Z]/.test(s)) classes += 1;
    if (/\d/.test(s)) classes += 1;
    if (/[^A-Za-z0-9]/.test(s)) classes += 1;
    return classes >= 3;
}

function normalizeRole(role) {
    return String(role == null ? '' : role).trim().toLowerCase();
}

function isPasswordPolicyFreeUser(user) {
    return !!user && PASSWORD_POLICY_FREE_ROLES.indexOf(normalizeRole(user.role)) !== -1;
}

function passwordPolicyError(password, user) {
    const s = String(password == null ? '' : password);
    if (isPasswordPolicyFreeUser(user)) {
        return s.length < ADMIN_PASSWORD_MIN_LENGTH ? ('管理员口令至少需要 ' + ADMIN_PASSWORD_MIN_LENGTH + ' 位') : null;
    }
    return isStrongPassword(s) ? null : PASSWORD_POLICY_REQUIREMENT;
}

async function applyPassword(user, password, env) {
    user.passwordHash = await hashPassword(password, env);
    delete user.password;
    user.passwordUpdatedAt = Date.now();
}

// ===== KV 读写 =====
function openKv(env) {
    const kv = env && env.SITE_DATA;
    if (!kv || typeof kv.get !== 'function') throw new Error('KV 绑定 SITE_DATA 缺失');
    return kv;
}

async function readUsers(kv) {
    let value = null;
    try {
        value = await kv.get('users');
    } catch (e) {
        return [];
    }
    if (value == null) return [];
    let list = value;
    if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch (e) { return []; }
    }
    // 兼容历史双编码：解析后仍是字符串时再解一层
    if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch (e) { return []; }
    }
    return Array.isArray(list) ? list : [];
}

async function writeUsers(kv, users) {
    await kv.put('users', JSON.stringify(users));
}

function publicUser(u) {
    return {
        username: u.username,
        role: u.role || 'user',
        accountId: u.accountId || '',
        nickname: u.nickname || ''
    };
}

function findUser(users, account) {
    const acc = String(account == null ? '' : account).trim();
    if (!acc) return null;
    const lower = acc.toLowerCase();
    let found = users.find(function (u) { return u && u.username === acc; });
    if (found) return found;
    found = users.find(function (u) { return u && u.username && String(u.username).toLowerCase() === lower; });
    if (found) return found;
    found = users.find(function (u) { return u && u.accountId && String(u.accountId).toLowerCase() === lower; });
    if (found) return found;
    found = users.find(function (u) { return u && u.phone && String(u.phone) === acc; });
    if (found) return found;
    found = users.find(function (u) { return u && u.email && String(u.email).toLowerCase() === lower; });
    return found || null;
}

function nextAccountId(users) {
    let maxId = 1000;
    users.forEach(function (u) {
        const n = Number(u && u.accountId);
        if (Number.isFinite(n) && n > maxId) maxId = n;
    });
    return String(maxId + 1);
}

function isPhoneLike(s) { return /^1\d{10}$/.test(String(s)); }
function isEmailLike(s) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(s)); }

function readTokenFromBody(body, request) {
    if (body && body.token) return String(body.token).trim();
    return '';
}

// ===== 入口 =====
export async function onRequestOptions() {
    return new Response(null, { status: 204, headers: corsHeaders });
}

export async function onRequestGet() {
    return json({ ok: false, error: 'method not allowed' }, 405);
}

export async function onRequestPost(context) {
    const request = context.request;
    const env = context.env || {};

    let body = null;
    try {
        body = await request.json();
    } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
    }
    if (!body || typeof body !== 'object') return json({ ok: false, error: 'invalid JSON body' }, 400);

    const action = body.action;
    let kv;
    try {
        kv = openKv(env);
    } catch (e) {
        return json({ ok: false, error: String(e && e.message || e) }, 500);
    }

    try {
        if (action === 'verify') {
            const session = await verifyToken(env, readTokenFromBody(body, request));
            if (!session) return json({ ok: false, error: 'invalid token' }, 401);
            return json({ ok: true, user: { username: session.u, role: session.r || 'user' } });
        }

        if (action === 'login') {
            let users = await readUsers(kv);

            // 首次部署引导：云端无 admin 时用环境变量建立超管
            const bootstrapPwd = env && env.SITE_BOOTSTRAP_ADMIN_PASSWORD;
            if (!findUser(users, SUPER_ADMIN_USERNAME) && bootstrapPwd) {
                const adminUser = {
                    username: SUPER_ADMIN_USERNAME,
                    role: 'super_admin',
                    accountId: '1000',
                    nickname: '超级管理员',
                    createdAt: Date.now()
                };
                await applyPassword(adminUser, String(bootstrapPwd), env);
                users.push(adminUser);
                await writeUsers(kv, users);
            }

            const account = body.account != null ? body.account : body.username;
            const user = findUser(users, account);
            const check = await checkPassword(user, body.password, env);
            if (!user || !check.ok) return json({ ok: false, error: '账号或密码错误' }, 401);

            let migrated = false;
            if (check.legacy || !user.passwordHash) {
                await applyPassword(user, body.password, env);
                await writeUsers(kv, users);
                migrated = true;
            }

            const mustChange = isPasswordPolicyFreeUser(user) && !isStrongPassword(body.password) ? true : undefined;
            const token = await issueToken(env, user);
            const payload = {
                ok: true,
                token: token,
                user: publicUser(user),
                expiresAt: Date.now() + TOKEN_TTL,
                passwordMigrated: migrated
            };
            if (mustChange) payload.mustChangePassword = true;
            return json(payload);
        }

        if (action === 'register') {
            const users = await readUsers(kv);
            const username = String(body.username == null ? '' : body.username).trim();
            const password = String(body.password == null ? '' : body.password);
            const phone = String(body.phone == null ? '' : body.phone).trim();
            const email = String(body.email == null ? '' : body.email).trim();

            if (!username) return json({ ok: false, error: '用户名不能为空' }, 400);
            if (username.length > 6) return json({ ok: false, error: '用户名最多 6 个字符' }, 400);
            if (!/^[A-Za-z0-9_\u4e00-\u9fa5]+$/.test(username)) return json({ ok: false, error: '用户名只能包含中文、字母、数字、下划线' }, 400);
            if (isPhoneLike(username) || isEmailLike(username)) return json({ ok: false, error: '用户名不能是手机号或邮箱' }, 400);
            if (!isStrongPassword(password)) return json({ ok: false, error: PASSWORD_POLICY_REQUIREMENT }, 400);
            if (findUser(users, username)) return json({ ok: false, error: '该用户名已被注册' }, 409);
            if (phone && users.some(function (u) { return u && u.phone && String(u.phone) === phone; })) {
                return json({ ok: false, error: '该手机号已被注册' }, 409);
            }
            if (email && users.some(function (u) { return u && u.email && String(u.email).toLowerCase() === email.toLowerCase(); })) {
                return json({ ok: false, error: '该邮箱已被注册' }, 409);
            }

            const newUser = {
                username: username,
                role: 'user',
                accountId: nextAccountId(users),
                nickname: String(body.nickname == null ? '' : body.nickname),
                phone: phone,
                email: email,
                createdAt: Date.now()
            };
            await applyPassword(newUser, password, env);
            users.push(newUser);
            await writeUsers(kv, users);

            return json({
                ok: true,
                token: await issueToken(env, newUser),
                user: publicUser(newUser),
                expiresAt: Date.now() + TOKEN_TTL
            });
        }

        if (action === 'admin-create-user') {
            const session = await verifyToken(env, readTokenFromBody(body, request));
            if (!session) return json({ ok: false, error: 'invalid token' }, 401);
            if (!isAdminSession(session)) return json({ ok: false, error: 'forbidden' }, 403);

            const users = await readUsers(kv);
            const username = String(body.username == null ? '' : body.username).trim();
            const password = String(body.password == null ? '' : body.password);
            if (!username) return json({ ok: false, error: '用户名不能为空' }, 400);
            if (findUser(users, username)) return json({ ok: false, error: '该用户名已存在' }, 409);

            const role = normalizeRole(body.role) === 'admin' && session.r === 'super_admin' ? 'admin' : 'user';
            const newUser = {
                username: username,
                role: role,
                accountId: nextAccountId(users),
                nickname: String(body.nickname == null ? '' : body.nickname),
                phone: String(body.phone == null ? '' : body.phone).trim(),
                email: String(body.email == null ? '' : body.email).trim(),
                createdAt: Date.now()
            };
            await applyPassword(newUser, password, env);
            users.push(newUser);
            await writeUsers(kv, users);
            return json({ ok: true, user: publicUser(newUser) });
        }

        if (action === 'change-password') {
            const session = await verifyToken(env, readTokenFromBody(body, request));
            if (!session) return json({ ok: false, error: 'invalid token' }, 401);

            const users = await readUsers(kv);
            const user = findUser(users, session.u);
            if (!user) return json({ ok: false, error: '用户不存在' }, 404);
            if (normalizeRole(user.role) === 'admin') {
                return json({ ok: false, error: '管理员口令仅可由超级管理员修改，请联系超级管理员' }, 403);
            }

            const oldPassword = String(body.oldPassword == null ? '' : body.oldPassword);
            const newPassword = String(body.newPassword == null ? '' : body.newPassword);
            const check = await checkPassword(user, oldPassword, env);
            if (!check.ok) return json({ ok: false, error: '原口令错误' }, 401);
            if (oldPassword && newPassword && oldPassword === newPassword) {
                return json({ ok: false, error: '新口令不能与旧口令相同' }, 400);
            }
            const policyError = passwordPolicyError(newPassword, user);
            if (policyError) return json({ ok: false, error: policyError }, 400);

            await applyPassword(user, newPassword, env);
            await writeUsers(kv, users);
            return json({
                ok: true,
                token: await issueToken(env, user),
                user: publicUser(user),
                expiresAt: Date.now() + TOKEN_TTL
            });
        }

        if (action === 'verify-password') {
            const session = await verifyToken(env, readTokenFromBody(body, request));
            if (!session) return json({ ok: false, error: 'invalid token' }, 401);
            const users = await readUsers(kv);
            const user = findUser(users, session.u);
            const check = await checkPassword(user, body.password, env);
            return json({ ok: check.ok }, check.ok ? 200 : 401);
        }

        if (action === 'admin-reset-password') {
            const session = await verifyToken(env, readTokenFromBody(body, request));
            if (!session) return json({ ok: false, error: 'invalid token' }, 401);
            if (!isAdminSession(session)) return json({ ok: false, error: 'forbidden' }, 403);

            const users = await readUsers(kv);
            const account = body.username != null ? body.username : body.account;
            const user = findUser(users, account);
            if (!user) return json({ ok: false, error: '用户不存在' }, 404);
            if (user.username === SUPER_ADMIN_USERNAME && session.u !== SUPER_ADMIN_USERNAME) {
                return json({ ok: false, error: '只有超级管理员本人可重置超管口令' }, 403);
            }

            const newPassword = String(body.newPassword == null ? body.newPassword2 == null ? '' : body.newPassword2 : body.newPassword);
            const policyError = passwordPolicyError(newPassword, user);
            if (policyError) return json({ ok: false, error: policyError }, 400);

            await applyPassword(user, newPassword, env);
            await writeUsers(kv, users);
            return json({ ok: true });
        }

        return json({ ok: false, error: 'unknown action' }, 400);
    } catch (err) {
        return json({ ok: false, error: String((err && err.message) || err) }, 500);
    }
}
