# `qq-agy-bridge` 系统架构与重构蓝图

> 零依赖 Node.js 24+（ESM + 内置 `node:sqlite`）QQ OneBot v11 桥接服务，面向 2C4G Linux 云服务器（Ubuntu 24.04 x86_64 + SnowLuma + 锁版本 Linux QQ + Antigravity CLI `agy`）。

---

## 1. 端到端系统架构图

```mermaid
flowchart LR
  subgraph OB["OneBot v11 (SnowLuma 127.0.0.1:3000/3001)"]
    WS["WS 事件流"]
    HTTP["HTTP 动作接口"]
  end

  subgraph Ingest["入站路由与调度 (src/index.js)"]
    NORM["onebot.normalizeEvent"]
    GATE["trigger.TriggerGate"]
    BURST["trigger.BurstQueue"]
    PRO["group-proactive.GroupProactive"]
    CATCH["private-catchup.PrivateCatchup"]
    REM["reminders.ReminderManager"]
    SOC["repeat-chain / 迎新 / 好友申请"]
    OWN["owner-commands (/状态 /记忆 /agy)"]
  end

  subgraph Core["会话管线与三层记忆"]
    STORE["memory/store.js (SQLite WAL + FTS5)"]
    MEM["memory/manager.js (L1/L2/L3 + 后台摘要)"]
    LESS["chat-lessons.js (连招/梗/群事件)"]
    MEDIA["media.js + media-download.js + slice-media.py"]
    BRAIN["brain/agy.js (沙箱进程池 + PreToolUse 钩子)"]
    FB["OpenAI 兼容多模态备用通道"]
  end

  subgraph SideEffects["指令解析与异步投递"]
    DIR["directives.js + stickers.parseStickerReply"]
    QQA["qq-actions.js (LIST/READ/SEND/POKE)"]
    STK["stickers.js (表情包库)"]
    IMG["image-gen.js (agy Nano Banana / Codex / 中转绘图)"]
    SRCH["image-search.js (Pixiv/Danbooru/Bing)"]
    FILE["file-transfer.js (文件下载/文本文件/闪传)"]
    REC["recent-images.js (30分钟补发缓存)"]
    SQ["onebot.SendQueue (限流/去重/长文合并)"]
  end

  subgraph Qzone["QQ 空间子系统"]
    QZD["qzone.QzoneDaily (14:30 CST 日更)"]
    QZC["qzone-comments.QzoneComments + qzone-feeds.js"]
  end

  subgraph Control["控制面与云端运维"]
    HEALTH["HTTP 127.0.0.1:3199 (/health)"]
    WEBUI["webui-api.js + src/webui/*"]
    OPS["deploy/linux/hakimi-ops-server.mjs (127.0.0.1:3212)"]
  end

  WS --> NORM
  NORM -->|加好友 / 进群 / 撤回| SOC
  NORM -->|主人本地指令| OWN
  NORM --> STORE
  NORM --> GATE --> BURST
  CATCH -->|离线私聊补回| BURST
  PRO -->|独占群聊主动巡检| Core

  BURST --> MEDIA
  BURST --> MEM
  STORE <--> MEM
  MEDIA --> BRAIN
  MEM --> BRAIN
  LESS --> BRAIN
  BRAIN -.->|配额/瞬时故障| FB
  BRAIN --> DIR
  FB --> DIR

  DIR -->|LIST/READ 续轮| QQA
  QQA --> HTTP
  DIR --> STK
  DIR --> IMG
  DIR --> SRCH
  DIR --> FILE
  DIR --> REC
  DIR --> REM
  DIR --> LESS

  STK --> SQ
  IMG --> SQ
  SRCH --> SQ
  FILE --> SQ
  REM --> SQ
  SOC --> SQ
  OWN -->|/状态 /记忆| SQ
  SQ --> HTTP
  SQ -->|onSent 回写| STORE
  SQ -->|onSent 缓存| REC

  QZD -->|日记 + 大脑 + 可选配图| HTTP
  QZC -->|Cookie + 空间流 + 媒体 + 大脑| HTTP

  OWN -->|/agy| OPS
  OPS -->|直连回传| HTTP
  WEBUI <--> STORE
  WEBUI <--> MEM
  WEBUI <--> STK
  WEBUI <--> REM
  WEBUI <--> QZD
  WEBUI <--> QZC
  HEALTH -.-> WEBUI
```

---

## 2. 模块分层与职责速览

仓库当前静态模块图**无循环依赖**，分为 7 个逻辑层：

| 分层 | 核心模块 | 职责说明 |
| --- | --- | --- |
| **入口与总编排** | `src/index.js` | 总装 `createBridge`、账号一致性核验、入站分发、Prompt 组装、指令调度、HTTP `/health` 与 WebUI 挂载、CLI 入口 |
| **配置与通用基础** | `src/config.js`, `src/local-list.js`, `src/directives.js`, `src/qq-faces.js`, `src/reply-style.js`, `src/repeat-chain.js`, `src/recent-images.js` | 对照 `config.example.json` 严格校验配置、脱敏器与按日日志、原子 JSON 列表存储、代码块感知的 `[[...]]` 指令解析、QQ 表情映射、口语化润色与复读检测 |
| **协议与触发调度** | `src/onebot.js`, `src/trigger.js`, `src/private-catchup.js`, `src/group-proactive.js`, `src/owner-commands.js`, `src/qq-actions.js` | OneBot v11 WS/HTTP 适配（含 SnowLuma 兼容）、`SendQueue` 限流与超时自查恢复、防刷屏与多段消息防抖合并（`BurstQueue`）、离线私聊补回、群巡检、主人 `/状态`/`/记忆`/`/agy` 调度、跨会话查询/发送 |
| **AI 大脑与沙箱** | `src/brain/agy.js`, `src/media-policy.js` | 隔离 `agy-profile` 与 `PreToolUse` 钩子校验、常驻 `stream-json` 进程池（LRU + 优先级排队）、配额冷却探测、OpenAI 兼容多模态降级；严格约束 `read_file`/`view_file` 仅限 `mediaDir` |
| **三层记忆与知识** | `src/memory/store.js`, `src/memory/manager.js`, `src/chat-lessons.js`, `src/stickers.js`, `scripts/import-sticker-pack.mjs` | `node:sqlite` WAL + FTS5（汉字 2-gram）消息台账与撤回代纪（`recall_epoch`）；L1 近期+检索 / L2 每日日记 / L3 群与用户 Markdown 画像；用户教学连招/梗/群事件；表情包库（MD5 去重、受保护包与 LRU 淘汰） |
| **媒体与异步管线** | `src/media.js`, `src/media-download.js`, `src/slice-media.py`, `src/image-search.js`, `src/image-gen.js`, `src/file-transfer.js` | 全局并发限流（图片=3/视频=1/ffmpeg=1/Pillow=1）、逐跳 DNS 公网校验与 IP 固定防 SSRF、卡片/B站/合并转发解析、Pillow 动图抽帧与长图重叠切片、多源搜图（Pixiv/Danbooru/Bing）、绘图队列（agy Nano Banana / Codex / Relay）、流式文件传输 |
| **定时、空间与运维** | `src/reminders.js`, `src/qzone.js`, `src/qzone-feeds.js`, `src/qzone-comments.js`, `src/webui-api.js`, `src/webui/*`, `deploy/linux/hakimi-ops-server.mjs` | 上海时区定时提醒、14:30 QQ 空间日更与每小时互动巡检、零框架本地控制台（`127.0.0.1:3199`）、独立 `/agy` 运维守护进程（`127.0.0.1:3212`） |

---

## 3. 关键安全与稳定性不变量

1. **撤回代纪（`recall_epoch`）与证据完整性**：任何消息撤回都会递增会话 `recall_epoch` 并中断该会话正在进行的模型回复或异步搜图；跨会话记忆引用通过 `evidenceIntact` 校验，防止已撤回内容泄露。
2. **公网下载防 SSRF**：`src/media-download.js` 在 DNS 解析前先校验 `QQ_AGY_BLOCKED_HOSTS`，解析后校验全部 IP 为公网地址并将命中的 IP 固定传入连接回调，逐跳重定向均重新校验。
3. **沙箱媒体钩子**：`agy` 进程以 `--sandbox --mode plan` 运行于独立的 `data/sandbox-cwd`，通过 `PreToolUse` 钩子（`src/media-policy.js`）强限制只允许 `search_web` 及指向 `mediaDir` 内部的 `read_file`/`view_file`（拒绝符号链接、硬链接、NTFS ADS 与未知参数）。
4. **本地控制面环回保护**：`/health` 与 WebUI 仅监听 `127.0.0.1`，严格校验 `Host`、`Origin`、`Referer` 均为环回地址，且 WebUI 修改操作采用 64 位十六进制令牌 + 内容哈希乐观锁。

---

## 4. `src/index.js`（~1,390 行）渐进式拆分蓝图

`src/index.js` 当前直接导入 24 个本地模块并承担 10 个职责区块。推荐按以下 **7 个低风险步骤** 逐步拆分，保持 `createBridge(config, deps)` 的外部契约与返回值结构不变，确保每一步完成后全量 `node --test` 维持 100% 通过：

| 步骤 | 目标新模块 | 迁出的职责区块 | 收益 |
| --- | --- | --- | --- |
| **1** | `src/fs-utils.js`、`src/persona.js` | 从 `memory/manager.js` 抽离 `atomicWrite`（统一 `mode: 0o600` 与符号链接防护）；从 `index.js` 抽离 `personaAt`、`safeParseMedia`、`localMediaPath`（统一按 Unicode 码点计算人设长度） | 消除 5 个无关模块对 `memory/manager.js` 的传递耦合 |
| **2** | `src/bridge/turn-prompt.js` | 意图正则、历史媒体回看策略、Prompt 组装与 15+ 提示段拼装 | 变为纯函数，可直接单测而无需拉起整座 Bridge |
| **3** | `src/bridge/turn-parse.js` | 全部 15+ 指令提取、互斥优先级（`resend > page/artist > drawing/search`，`textFile > resource`）、拒答清洗与口语化润色 | 将最易出回归的指令裁决逻辑与副作用解耦 |
| **4** | `src/bridge/connection.js` | `OneBotClient` 生命周期、`get_login_info` 账号一致性核验、`get_status` 在线轮询与 `waitForDeliveryConnection` | 将散落在 `createBridge` 中的 ~15 个可变连接状态收敛进单一状态机 |
| **5** | `src/bridge/turn-executor.js` | `brain.run` + `qqActions` 多步读取循环、表情收藏/教学/补发/提醒/异步绘图/搜图/传文件派发及统一 `stop()` 任务表 | 收敛 `searchTasks`/`drawingTasks`/`fileTasks`/`opsTasks` 生命周期 |
| **6** | `src/bridge/social.js`、`src/bridge/inbound.js` | 好友申请验证、复读检测、进群迎新、`answerOwner`/`answerAgyOps` 及 `receive(event)` 入站分发 | 清晰隔离社交互动、主人运维与常规对话主链 |
| **7** | `src/bridge/http-server.js` | `health()` 聚合与 `/health` + WebUI HTTP Server 装配 | `src/index.js` 瘦身至 ~200 行纯装配入口 + `main()` |

> **延伸建议**：同步将 `src/media.js`（1,000+ 行，被 9 个模块反向依赖）拆分为 `media-parsers.js`（HTML/卡片/B站/转发）、`media-av.js`（ffmpeg/ffprobe/Pillow/魔数检测）和 `media-service.js`（`MediaService` + `rkey` 缓存），大幅降低扇入耦合。
