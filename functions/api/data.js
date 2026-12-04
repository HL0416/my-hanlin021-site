// 通用 JSON KV 读写端点（Cloudflare Pages Functions + Workers KV）
// 与 netlify/functions/data.js 行为完全等价，客户端无需区分平台。
//
// GET     /api/data?key=xxx   -> { ok: true, value: <json|null> }（缺失返回 value: null）
// POST    /api/data           body { key, value } -> { ok: true }（value 为 null/undefined 视为删除该键）
// PUT     /api/data           body { key, value } -> { ok: true }
// OPTIONS 预检，返回 CORS 头
//
// 鉴权策略（与旧 Netlify 版一致）：
//   公开只读键：announcements / siteGuestbook / siteContents / siteMoments / siteTheme
//   读公开、写受限键：siteSettings / siteSubsiteConfig / siteKbConfig / kbEntries
//   其余键需登录态（x-site-token 或 Authorization: Bearer <token>）
//   users 对非管理员返回脱敏数据（剔除 password/phone/email 等敏感字段）
//   adminLogs / siteVisitLog / siteDeletedUsers / userDevices_* 仅管理员可读
//   写操作一律需要登录态；users 写仅管理员（注册请走 /api/auth 的 register）
//
// KV 命名空间通过绑定 env.SITE_DATA 访问；令牌签名密钥取环境变量 SITE_ADMIN_TOKEN

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-site-token',
    'Access-Control-Max-Age': '86400'
};

const PUBLIC_READ_KEYS = new Set([
    'announcements', 'siteGuestbook', 'siteContents', 'siteMoments', 'siteTheme'
]);
// 读公开、写受限的键：登录页需要读取注册开关等配置，但修改必须由管理员发起
// siteSubsiteConfig：附属站点(/sub/)配置，匿名可读用于前端渲染，仅超级管理员可写
// siteKbConfig / kbEntries：学科知识库(/kb/)配置与条目，匿名可读用于前端渲染，仅超级管理员可写
const READ_PUBLIC_WRITE_ADMIN_KEYS = new Set(['siteSettings', 'siteSubsiteConfig', 'siteKbConfig', 'kbEntries']);
const ADMIN_ONLY_KEYS = new Set([
    'adminLogs', 'siteVisitLog', 'siteDeletedUsers', 'siteSettings', 'managedFiles'
]);
// 超级管理员专属写键：附属站点(/sub/)配置与学科知识库(/kb/)配置、条目仅超级管理员可改
const SUPER_ONLY_WRITE_KEYS = new Set(['siteSubsiteConfig', 'siteKbConfig', 'kbEntries']);
const SENSITIVE_USER_FIELDS = ['password', 'passwordHash', 'phone', 'email', 'securityQuestion', 'securityAnswer'];
// 管理员读取 users 时只剔除口令类字段，保留手机号/邮箱等联系方式以支撑后台管理
const SECRET_USER_FIELDS = ['password', 'passwordHash'];
// 普通用户自助可改的字段白名单（role / accountId / createdAt 一律不可自改）
const SELF_EDITABLE_USER_FIELDS = [
    'nickname', 'avatar', 'avatarUrl', 'phone', 'email', 'bio', 'gender', 'birthday',
    'signature', 'securityQuestion', 'securityAnswer', 'lastLogin', 'profileCompleted', 'updatedAt'
];

function jsonResponse(body, status) {
    return new Response(JSON.stringify(body), {
        status: status || 200,
        headers: Object.assign({
            'Content-Type': 'application/json; charset=utf-8',
            // 数据接口禁止任何中间层/浏览器缓存，保证跨设备看到最新数据
            'Cache-Control': 'no-store, no-cache, must-revalidate'
        }, corsHeaders)
    });
}

// ===== 令牌签名 / 校验（HMAC-SHA256，Web Crypto 实现，替换 Node 的 crypto）=====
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

function timingSafeEqualStr(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    if (sa.length !== sb.length) return false;
    let diff = 0;
    for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
    return diff === 0;
}

function readToken(request) {
    const direct = request.headers.get('x-site-token');
    if (direct) return String(direct).trim();
    const auth = request.headers.get('authorization') || '';
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
    return '';
}

// 校验签名与过期时间；失败返回 null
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

function isAdmin(session) {
    return !!session && (session.r === 'super_admin' || session.r === 'admin');
}

// ===== 用户表脱敏 / 口令保护 =====
function asUserList(value) {
    let list = value;
    if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch (e) { return null; }
    }
    return Array.isArray(list) ? list : null;
}

function stripUserSecrets(value) {
    const list = asUserList(value);
    if (!list) return value;
    return list.map(function (u) {
        const copy = {};
        Object.keys(u || {}).forEach(function (k) {
            if (SECRET_USER_FIELDS.indexOf(k) === -1) copy[k] = u[k];
        });
        copy.hasPassword = !!(u && (u.passwordHash || u.password));
        return copy;
    });
}

function sanitizeUsers(value) {
    const list = asUserList(value);
    if (!list) return value;
    return list.map(function (u) {
        const copy = {};
        Object.keys(u || {}).forEach(function (k) {
            if (SENSITIVE_USER_FIELDS.indexOf(k) === -1) copy[k] = u[k];
        });
        copy.hasPassword = !!(u && (u.passwordHash || u.password));
        return copy;
    });
}

// 管理员整表写 users 时的口令保护：前端拿不到口令，写回值不可能带 passwordHash，逐条沿用云端原值
async function preserveUserSecrets(kv, incoming) {
    const list = asUserList(incoming);
    if (!list) return incoming;
    const existingRaw = await kv.get('users', { type: 'json' });
    const existing = asUserList(existingRaw) || [];
    const byName = {};
    existing.forEach(function (u) { if (u && u.username) byName[u.username] = u; });
    return list.map(function (u) {
        if (!u || !u.username) return u;
        const prev = byName[u.username];
        const next = Object.assign({}, u);
        delete next.password;
        if (prev && prev.passwordHash) {
            next.passwordHash = prev.passwordHash;
            if (prev.passwordUpdatedAt !== undefined) next.passwordUpdatedAt = prev.passwordUpdatedAt;
        } else if (next.passwordHash === undefined) {
            delete next.passwordHash;
        }
        next.hasPassword = !!next.passwordHash;
        return next;
    });
}

// 普通用户整表写 users 时的字段级降级：只允许写自己那条记录的白名单字段
async function mergeSelfOnlyUsers(kv, session, incoming) {
    if (!session || !session.u) return null;
    const list = asUserList(incoming);
    if (!list) return null;
    const existingRaw = await kv.get('users', { type: 'json' });
    const existing = asUserList(existingRaw) || [];
    let mine = null;
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].username === session.u) { mine = list[i]; break; }
    }
    if (!mine) return null;
    let found = false;
    const merged = existing.map(function (u) {
        if (!u || u.username !== session.u) return u;
        found = true;
        const next = Object.assign({}, u);
        SELF_EDITABLE_USER_FIELDS.forEach(function (k) {
            if (Object.prototype.hasOwnProperty.call(mine, k) && mine[k] !== undefined && mine[k] !== '' && mine[k] !== null) {
                next[k] = mine[k];
            }
        });
        next.username = u.username;
        next.role = u.role;
        next.accountId = u.accountId;
        if (u.createdAt !== undefined) next.createdAt = u.createdAt;
        return next;
    });
    if (!found) return null;
    return merged;
}

function isAdminOnlyKey(key) {
    if (ADMIN_ONLY_KEYS.has(key)) return true;
    if (key.indexOf('userDevices_') === 0) return true;
    return false;
}

// 读侧额外限制键：siteSettings / siteKbConfig 等需被匿名读取（注册开关、知识库渲染），写入仍仅管理员
function isAdminOnlyReadKey(key) {
    if (READ_PUBLIC_WRITE_ADMIN_KEYS.has(key)) return false;
    return isAdminOnlyKey(key);
}

export async function onRequest(context) {
    const { request, env } = context;
    const method = request.method.toUpperCase();

    // OPTIONS 预检：直接放行
    if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders });
    }

    const kv = env && env.SITE_DATA;
    if (!kv) {
        return jsonResponse({ ok: false, error: 'KV binding SITE_DATA missing (check wrangler.toml)' }, 500);
    }

    const session = await verifyToken(env, readToken(request));

    try {
        if (method === 'GET') {
            const url = new URL(request.url);
            const key = url.searchParams.get('key');
            if (!key) {
                return jsonResponse({ ok: false, error: 'missing key' }, 400);
            }
            const isPublic = PUBLIC_READ_KEYS.has(key) || READ_PUBLIC_WRITE_ADMIN_KEYS.has(key);
            if (!isPublic && !session) {
                return jsonResponse({ ok: false, error: 'unauthorized', needLogin: true }, 401);
            }
            if (isAdminOnlyReadKey(key) && !isAdmin(session)) {
                return jsonResponse({ ok: false, error: 'forbidden' }, 403);
            }
            const value = await kv.get(key, { type: 'json' });
            let out = value === undefined ? null : value;
            // users：管理员只去掉口令字段，其他人一律脱敏，防止密码外泄
            if (key === 'users' && out !== null) {
                out = isAdmin(session) ? stripUserSecrets(out) : sanitizeUsers(out);
            }
            return jsonResponse({ ok: true, value: out }, 200);
        }

        if (method === 'POST' || method === 'PUT') {
            if (!session) {
                return jsonResponse({ ok: false, error: 'unauthorized', needLogin: true }, 401);
            }
            let payload;
            try {
                payload = await request.json();
            } catch (e) {
                return jsonResponse({ ok: false, error: 'invalid JSON body' }, 400);
            }
            const writeKey = payload && payload.key;
            if (!writeKey) {
                return jsonResponse({ ok: false, error: 'missing key' }, 400);
            }
            const writeValue = payload.value;

            // 用户表：管理员可整表写；普通用户只能改自己那条记录的白名单字段
            if (writeKey === 'users' && !isAdmin(session)) {
                const merged = await mergeSelfOnlyUsers(kv, session, writeValue);
                if (!merged) {
                    return jsonResponse({ ok: false, error: 'forbidden' }, 403);
                }
                if (merged.length === 0) {
                    await kv.delete('users');
                } else {
                    await kv.put('users', JSON.stringify(merged));
                }
                return jsonResponse({ ok: true, value: { restricted: 'self-only' } }, 200);
            }
            // 审计与设备类键的写入仅限管理员
            if (isAdminOnlyKey(writeKey) && !isAdmin(session)) {
                return jsonResponse({ ok: false, error: 'forbidden' }, 403);
            }
            // 附属站点配置 / 知识库配置与条目：仅超级管理员可写
            if (SUPER_ONLY_WRITE_KEYS.has(writeKey) && (!session || session.r !== 'super_admin')) {
                return jsonResponse({ ok: false, error: 'super admin required' }, 403);
            }
            // 管理员整表写 users：口令列一律沿用云端原值
            let finalValue = writeValue;
            if (writeKey === 'users' && isAdmin(session) && writeValue !== null && writeValue !== undefined) {
                finalValue = await preserveUserSecrets(kv, writeValue);
            }
            if (finalValue === null || finalValue === undefined) {
                await kv.delete(writeKey);
            } else {
                await kv.put(writeKey, JSON.stringify(finalValue));
            }
            return jsonResponse({ ok: true }, 200);
        }

        return jsonResponse({ ok: false, error: 'method not allowed' }, 405);
    } catch (err) {
        return jsonResponse({ ok: false, error: String((err && err.message) || err) }, 500);
    }
}
