# qq-agy-bridge

基于 **Node.js 24 原生内置模块（零 npm 依赖）** 构建的 QQ OneBot v11 × [Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/headless/) 智能机器人桥接程序。

通过本机正向 WebSocket 接收 OneBot v11 事件、本机 HTTP 接口发送消息，结合隔离沙箱进程池、多模态媒体处理、三层长期记忆、本地 WebUI 控制台与 Linux 2 核 4G 生产部署脚本，打造可 7×24 小时稳定运行的熟人型 QQ 机器人。

---

## 核心特性

- **零 npm 依赖 · Node.js 24 原生架构**：直接依赖 `node:sqlite`、原生 `fetch` / `WebSocket` 与 `node:test`，开箱即用，内含 **351 项原生自动化测试**。
- **沙箱化 `agy` 进程池 + 多模态 OpenAI 兼容备用兜底**：
  - 通过 `--print=` + `stream-json` 常驻复用会话进程，按需 `--conversation` 恢复；支持低/中档与主人 `/pro` 深度档。
  - 启动强制校验 `PreToolUse` Hook 与目录级只读权限，仅开放 `search_web` 与受控 `media` 目录读取，严禁执行命令或写文件。
  - 可选配置 `brain.openaiFallback`（如 Gemini OpenAI 兼容端点）：主账号配额受限或异常时自动无缝切备用，**原生多模态附带本轮图片/截图**，并对不可读媒体启用防瞎编护栏。
- **全能多模态理解（省流与完整模式兼顾）**：
  - **图片与长图**：自动拉取原图（支持 OneBot `rkey` 刷新），超高长图通过 Pillow 自动重叠切片。
  - **动图 GIF**：多帧 GIF 自动抽取 2–4 张关键帧供理解，同时保留原图用于表情收藏。
  - **QQ 语音**：优先走协议端转 MP3，兜底本地 `ffmpeg` 转码或语音转文字。
  - **QQ 视频双模式**：明确点名/@/引用/私聊看视频时提供完整音画（`VideoOptions`）；群聊顺路巡视自动抽 4 张不同时间点无声关键帧并立即删除原视频省流省额度。
  - **按需读文件**：平时消息仅显示 `[文件: 文件名]` 不下载；仅在主动要求看文件时下载并按需分段读取（PDF / Word / PPT / Excel / 文本 / 代码），正文不写入长期记忆避免污染。
  - **卡片、转发与网页**：解析 QQ JSON/XML 分享卡、视频号/SPA `<meta>` 与 JSON-LD、B 站视频（BV/av/`b23.tv`）、三层递归合并转发、公网网页摘要（逐跳 DNS 校验 + IP 固定防 SSRF）。
- **三层长期记忆与智能群聊体验**：
  - **L0 原始流水**：SQLite WAL + FTS5（中文二元切词 + 英文数字原词）全文检索。
  - **L1 工作窗**：近期有效消息上下文与引用原话。
  - **L2 每日日记 + L3 群/个人全局画像**：支持跨会话共享好友画像与回忆召回，支持消息撤回自动屏蔽与上下文重建。
  - **自然互动**：群聊主动巡视、发言后 60 秒智能跟进窗口、突发消息防抖合批、戳一戳、复读机、群欢迎、快捷表情回应、机器人同伴防互刷机制、跨聊 QQ 只读查询与代发传话。
- **可学习与可扩展功能**：
  - **玩梗词典 & 连招 & 群动态**：真人可教全局/本群接梗词典（`LEARN_MEME`）、表情+文字连招（`SAVE_COMBO`）、短期群事件备忘（`NOTE_EVENT`）。
  - **全网搜图**：支持 Pixiv（免会员按热门分层检索、多页翻页、同画师作品、引用升级无损原图）、Danbooru 与 Bing。
  - **AI 绘图 & 形象一致**：支持 Codex CLI 与中转 API 双通道，支持 `data/self-refs/` 角色形象参考图（`ref=self`）、改图与本地原图补发。
  - **本地表情包收藏**：自动收藏有梗图片（MD5 去重、受保护包与 LRU 淘汰）、配套批量导入脚本 `scripts/import-sticker-pack.mjs`。
  - **QQ 空间自动化**：每日定时说说（支持配图与防重发凭据锁）、好友动态定时巡检点赞评论与楼中楼回复。
  - **定时提醒 & 资源代发**：支持相对/绝对上海时间提醒、公开文件后台下载并按体积自动分流群文件或 QQ 闪传。
- **内置本地 WebUI 控制台**：仅监听 `127.0.0.1:3199`（令牌认证），可视化查看运行状态、在线编辑人设与用户画像、浏览日记/空间记录/表情库、管理定时提醒与实时日志。

---

## 环境要求

- **Node.js** `>= 24.0.0`（需要内置 `node:sqlite`）
- **Antigravity CLI (`agy`)**（或仅使用 `brain.openaiFallback`）
- **OneBot v11 协议端**：支持 [SnowLuma](https://github.com/SnowLuma/SnowLuma/releases)、[NapCatQQ](https://napcat.napneko.icu/)、LLOneBot、Lagrange 等（需开启本机正向 WS 服务端与 HTTP 服务端）
- **可选依赖**（按需）：
  - `python3` + `Pillow`：用于超长截图自动切片、动图 GIF 抽帧与非 PNG 绘图转换
  - `ffmpeg` / `ffprobe`：用于 QQ 视频抽帧、视频时长检测与语音转码

---

## 快速开始

### 1. 准备配置与人设

```bash
git clone https://github.com/castorice139128446-star/qq-agy-bridge.git
cd qq-agy-bridge
cp config.example.json config.json
cp data/persona.example.md data/persona.md
```

编辑 `config.json`：
- `bot.name` / `bot.aliases` / `bot.selfId`：机器人称呼、别名及 QQ 号（`selfId` 留空时自动从 OneBot 登录信息学习）。
- `onebot.wsUrl` / `onebot.httpUrl` / `onebot.accessToken` / `onebot.httpToken`：填写本机 OneBot v11 正向 WS 与 HTTP 服务端地址和密钥（仅允许回环地址 `127.0.0.1` / `localhost`）。
- `access.ownerIds` / `access.groupWhitelist` / `access.privateWhitelist`：填写主人 QQ 号及授权群/私聊白名单（或按需开启 `allowAllGroups` / `allowAllPrivate`）。
- `brain`：配置 `agy` 模型档位（可用 `agy models` 查看可用 ID）；如需在额度受限或主线路故障时自动兜底，配置 `brain.openaiFallback`。

### 2. 登录 `agy` 并启动

- **Linux / macOS**：
  ```bash
  # 首次在项目隔离目录中登录 agy
  node src/index.js --agy-login

  # 启动桥接
  npm start
  ```
- **Windows**：
  ```powershell
  node src/index.js --agy-login
  node src/index.js
  ```

### 3. 检查运行状态与打开控制台

```bash
curl -s http://127.0.0.1:3199/health
```

看到 `"onebot":{"ready":true}` 与 `"brain":{"policyReady":true}` 即已就绪。  
在浏览器打开 `http://127.0.0.1:3199`，填入 `data/webui.token` 中的 64 位本地密钥即可进入 WebUI 控制台。

---

## 接入 OneBot v11

| OneBot 连接 | 主机 | 默认端口 | 鉴权方式 |
| --- | --- | --- | --- |
| 正向 WebSocket 服务端 | `127.0.0.1` | `3101` | `onebot.accessToken`（`access_token` 查询参数） |
| HTTP 服务端 | `127.0.0.1` | `3100` | `onebot.httpToken`，留空沿用 `accessToken`（Bearer Token） |

- **SnowLuma**：在 WebUI（默认 `127.0.0.1:5099`）为账号新增并启用 OneBot v11 的正向 WebSocket 服务端与 HTTP 服务端。
- **NapCatQQ / LLOneBot / Lagrange**：在网络配置中分别启用正向 WS 服务端与 HTTP 服务端，消息格式选 `array`。

---

## Linux 云服务器部署（2 核 4G 生产方案）

[`deploy/linux/`](deploy/linux/) 目录提供完整的 Ubuntu 24.04 x86_64 生产级 `systemd` 编排脚本，详见 [Linux 部署与上云指南](deploy/linux/README.md)：

- **权限隔离**：代码只读归运维用户，运行用户仅拥有 `data/` 与 `config.json`（`UMask=0077`）。
- **四服务编排与内存限额**：`Xvfb` 虚拟桌面 + SnowLuma + 锁版本 Linux QQ + `qq-agy-bridge`，针对 2 核 4G 精细限制 `MemoryHigh`/`MemoryMax`。
- **独立代理隔离**：通过 `AGY_PROXY_URL` 仅为 `agy` 子进程配置代理，QQ 与协议端全程直连。
- **安全重启门禁**：`hakimi-safe-restart.sh` 自动检查剩余内存 → 全量运行 `node --test` → 重启服务 → 等待 `/health` 就绪。
- **可选远程运维通道**：`hakimi-ops-server.mjs` 支持主人通过 QQ `/agy <指令>` 远程维护服务器代码与排障。

---

## 记忆分层与文件结构

| 层级 | 路径 | 说明 |
| --- | --- | --- |
| L0 原始流水 | `data/memory.db` | SQLite WAL + FTS5 全文检索（记录群聊/私聊来源与撤回标记） |
| L1 工作窗 | `messages` 表近期有效行 | 默认 18 条，携带发言人、时间戳、消息 ID 与引用原文 |
| L2 日记 | `data/memory/{groups,private}/<ID>/YYYY-MM-DD.md` | 上海时区每日摘要，附消息证据编号 |
| L3 常驻画像 | `GROUP.md` 与 `data/memory/users/<QQ号>.md` | 支持跨群/私聊共享好友画像，可在 WebUI 中直接增删修正 |

### 目录概览

```text
qq-agy-bridge/
├── config.example.json          # 完整配置模板（含中文注释）
├── package.json                 # Node.js 24 ESM 工程定义（零依赖）
├── start.sh                     # Linux 通用启动脚本
├── data/
│   ├── persona.example.md       # 角色人设模板
│   └── self-refs/README.txt     # 角色形象参考图说明
├── deploy/linux/                # Ubuntu 24.04 systemd 生产部署套件
├── scripts/
│   └── import-sticker-pack.mjs  # 本地表情包批量导入工具
├── src/
│   ├── index.js                 # 主入口与对话/指令调度编排
│   ├── config.js                # 配置校验、安全边界与脱敏日志
│   ├── onebot.js                # OneBot v11 正向 WS / HTTP 客户端与限流发送队列
│   ├── trigger.js               # 触发判定、防抖合批、跟进窗口与机器人同伴管理
│   ├── media.js / media-download.js / media-policy.js / slice-media.py
│   ├── brain/agy.js             # agy CLI 沙箱进程池 + 多模态备用模型兜底
│   ├── memory/{store.js,manager.js}  # SQLite FTS5 + 分层记忆压缩与召回
│   ├── directives.js / chat-lessons.js / group-proactive.js / qq-actions.js
│   ├── image-gen.js / image-search.js / file-transfer.js / stickers.js
│   ├── qzone.js / qzone-feeds.js / qzone-comments.js / reminders.js
│   ├── owner-commands.js / private-catchup.js / repeat-chain.js / reply-style.js
│   └── webui-api.js + webui/{index.html,app.js,styles.css}
└── tests/                       # 18 个测试文件，351 项零依赖原生测试
```

---

## 安全设计与环境变量

- **严禁工具越权**：`agy` 仅运行在 `data/sandbox-cwd` 下，通过 `PreToolUse` Hook 与事件流双重校验工具调用，摘要阶段完全禁用工具。
- **SSRF 防护**：所有网页、图片、文件下载逐跳验证 DNS 结果，拒绝私网/回环/链路本地/元数据地址并固定连接目标 IP；可通过环境变量 `QQ_AGY_BLOCKED_HOSTS`（逗号分隔的 IP 或主机名）额外封禁指定主机。
- **凭据脱敏**：OneBot Token、API Key、WebUI 令牌与 Cookie 自动在日志和控制台脱敏，永不入库或外泄。

---

## 运行测试

```bash
npm test
# 或直接运行
node --test
```

全部 351 项测试均基于本地回环端口与 Mock 协议端/Mock CLI，无需联网或真实 QQ 账号即可完整验证。

---

## License

[MIT](LICENSE)
