---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 91afe10d616742685b622565f2dce378_85c371e9f56911f187d1525400de85a5
    ReservedCode1: Ow2y5CI20nEmoD/U50hSu9dL2g5XrP289HFH0MVQ3vM4yMlHIGLPlWZ+TNuuX7UE/KCco/OKTY8yphNm61PoYIDbY21KKFd2pWKLM7yuvHPmUq220b1hKbYfuOFzPxGSLJqQQs53PoDxQdtiAYJzJJ9kmJ25aN8wUnUj64e7CrZFLCvgIdo0IiuWPmM=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 91afe10d616742685b622565f2dce378_85c371e9f56911f187d1525400de85a5
    ReservedCode2: Ow2y5CI20nEmoD/U50hSu9dL2g5XrP289HFH0MVQ3vM4yMlHIGLPlWZ+TNuuX7UE/KCco/OKTY8yphNm61PoYIDbY21KKFd2pWKLM7yuvHPmUq220b1hKbYfuOFzPxGSLJqQQs53PoDxQdtiAYJzJJ9kmJ25aN8wUnUj64e7CrZFLCvgIdo0IiuWPmM=
---

# 纪源小站 运维记录

## 一、站点概览

| 项 | 值 |
|---|---|
| 站名 | 纪源小站 |
| 在线地址 | https://my-hanlin021-site.pages.dev |
| 部署方式 | Cloudflare Pages Direct Upload |
| 数据绑定 | KV `SITE_DATA` → a794c5f605754b3e90338787bd685285 |
| 账号 | zhangyikai0721@163.com (超级管理员) |
| 账号 ID | 41b71d79c961376463dc82c53d350cfd |
| Pages 项目 | my-hanlin021-site |
| GitHub | HL0416/my-hanlin021-site (main) |
| wrangler | node_modules/.bin/wrangler.cmd, v3.114.17 |

## 二、发布流程

### 上线（Direct Upload）

```powershell
cd D:\网站源码
wrangler pages deploy dist --project-name=my-hanlin021-site --branch=main --commit-dirty=true
```

上传后线上验收要点：`/kb/data/entries.json` count、分片数、搜索与详情正常；前端无 console.error/console.warn/unhandledrejection。

### 代码同步到 GitHub

```powershell
# 用细粒度 PAT，权限最小化（Contents Read+Write）
$env:GITHUB_TOKEN='github_pat_...'
python temp\gh_diff.py          # 只读比对差异
python temp\gh_push.py         # API 增量提交 main
```

提交后全量核对远端 blob SHA，确认无遗漏。注意：GitHub 同步不会触发线上部署。

### 令牌管理红线

- 令牌只在进程级环境变量使用一次，不写入文件、不回显原文
- 每次创建新令牌后必须立即吊销旧令牌（Delete）
- PAT / Token 明文出现在对话中即视为泄露，须立即删除

## 三、本次同步记录

### 2026-12-11 知识库第七批内容同步

**背景**：把六科扩展篇 + 数学扩展篇Ⅱ转为 md 源并入库，条目由 327→539，分块 9→14。

**本地完成**：生成 entries.json(539) + parts/p000–p013.json(14)，校验通过，已复制到部署目录 dist/kb/data。

**GitHub 提交**：

- HEAD ad7cd2a → 089e1f8
- 变更 16 个文件：sync_kb.py、entries.json、p000–p008.json、p009–p013.json（5 新增）
- blob SHA 逐个核对一致；全仓 57 个 blob 比对不一致 0、缺失 0
- 非 force 增量提交，未改历史

**待办**：Cloudflare 令牌到位后执行 Direct Upload 使 539 条上线；旧令牌 cfut_...19b1 及 PAT github_pat_11CF7DICQ04BPfoNI4SdmQ_... 需吊销。

### 2026-12-11 539 条上线 + 正文分片预取缺陷修复

**上线**：Direct Upload 部署 ID `531b6f44`，上传 14 个文件（32 已存在），Functions bundle 与 `_headers` 一并上传。线上 `/kb/data/entries.json` = 271469B、count=539、parts=14、chunk=40；匿名 `/api/data` 仍 401。

**缺陷（v10）**：浏览器验收发现正文分片预取会中途停滞（分别停在 11/14、5/14、13/14），状态栏长期显示载入进度。分片直连均 200，数据无恙，问题在 `prefetchParts()`：批次 `Promise.all` + 无超时无重试，慢响应静默吞掉剩余分片。后果是按正文关键词检索召回不完整（如「工艺流程」仅 8 条、「临界」仅 10 条）。

**修复（v11，已上线）** `kb/js/kb.js`：
- 新增 `PART_TIMEOUT=12000`、`PART_RETRY=3`、`PART_CONC=4`
- `loadPart` 拆为 `fetchPartOnce`（AbortController 超时）+ `applyPart`（回填正文），失败按次数重试
- `prefetchParts` 改为队列式并发（完成/失败即 `pump()` 续推），不再用整批 `Promise.all`；全部完成才置 `bodiesReady`
- `ensureBodies` 失败时重置 `allBodiesPromise`，避免一次失败永久卡死
- `kb/index.html` 版本串 `kb.js?v=10 → v=11`
- `service-worker.js`：缓存版本 v16/v14 → v17/v15，并让 `/kb/data/` 请求直接 `return` 绕过 SW（缓存优先会返回陈旧正文）。注：线上实际未注册 SW（`/sw.js` 404），此改动为防御性预留

**线上验收（v11）**：首屏 539；14 个分片全部 200 且非空，过程中发出 43 次请求、29 次为客户端超时后重试并全部补回，最终 14/14 且状态栏复位；搜索「扩展篇」27、「赋值法」2、「工艺流程」13、「临界」23，与本地完全一致；详情正文完整；控制台 error/warn 0。

**修复（v12，本地已验证，未上线）**：
- `apiGet()` 加 15s 超时（AbortController）；`loadLocal()` 加 20s 超时 + 3 次重试（600ms 递增），全败后退 `cache:'force-cache'` 缓存副本
- 原因：v11 线上首访实测 `entries.json` 耗时 131s 且判定失败，首屏回落 6 条「内置示例内容」；`Promise.all` 会被最慢请求拖住
- 版本串 `kb.js?v=11 → v=12`；本地 8126 验收：539 条、14/14 分片、四关键词计数一致、控制台 0 报错
- 待办：令牌到位后部署 v12

**遗留**：`apiGet` 云端条目接口仍需 15s 超时兜底后的用户可感知提示（当前静默走本地源）。

### 2026-12-12 知识库第八批（五科扩展篇Ⅱ）同步

**背景**：会话渲染产物 `kb_ext2/*.json` 中六科「扩展篇Ⅱ」仅数学已随第七批入库，语文、英语、物理、化学、生物五科缺失。本次补齐并入库。

**本地完成**：

- `tools/render_ext2.py`：把 `kb_ext2/{subject}2.json` 渲染为知识库 md（H1 章 / H2 节，table→Markdown 表、sub→加粗小标题+段落、bullets→无序列表），与已入库数学Ⅱ版式逐行一致（diff 仅 5 行）
- 五科 md 写入源目录 `conv_cec154b7.../output`：语文 11753B、英语 10967B、物理 11313B、化学 11414B、生物 10520B
- `tools/sync_kb.py`：`FILES` 增补五科扩展篇Ⅱ 五条配置
- 新增 `tools/build_parts.py`：索引/分片构建（chunk=40，剥离正文到 `parts/pNNN.json`，索引补 `part` 字段并保留 stage/grade/block 占位），使入库流程可一键复现
- 数据结果：条目 539 → **659**，分片 14 → **17**（p000–p016，末片 19 条），entries.json 330.7KB；旧 539 条 id 零丢失，新增 120 条（六科Ⅱ共 144 条，数学Ⅱ 24 条已在库）
- 已复制到部署根 `dist/kb/data`，entries.json MD5 双向一致（F5502D17…1538D）

**本地验收（8126，Edge 无头）**：首屏 659 条；分片 17/17 全部 200，累计正文 659 条无空正文；详情正文渲染 4019 字符；检索「赋值法」2 条、「工艺流程」13 条、「临界」29 条、「扩展篇」42 条。

**已知行为**：搜索按空格分词做 AND 匹配，输入「扩展篇Ⅱ」（无空格）返回 0 条，需输入「扩展篇 Ⅱ」得 18 条；属既有分词逻辑，非数据缺陷。控制台仅本地静态服务 404（`/api/data`、`favicon.ico`），线上由 Functions 提供。

**待办**：本机无 GitHub PAT、无 Cloudflare `cfut_` 令牌，第八批尚未推送与部署。令牌到位后需：①API 增量提交 `kb/data/entries.json`、`p014–p016.json`、`tools/*.py`、`kb/index.html`（v12 版本串）、`kb/kb.js`、`service-worker.js`、`OPMER.md`；②Direct Upload 部署，使 v12 修复与 659 条同时上线。
*（内容由AI生成，仅供参考）*
