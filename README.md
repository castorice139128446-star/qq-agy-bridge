# qq-agy-bridge（Linux 服务器版 · 适用 2 核 4G）

专为 **2 核 4G Linux 云服务器（Ubuntu 24.04 LTS x86_64）** 深度调优的 QQ OneBot v11 × [Antigravity CLI (`agy`)](https://antigravity.google/docs/cli/headless/) AI 机器人桥接程序。

全程基于 **Node.js 24 原生内置模块（零 npm 依赖）**，搭配 **Linux QQ 3.2.35（三重锁版防更新）** 与 **SnowLuma v2.4.2（OneBot v11 协议端）**，通过 `systemd` 四服务内存限额编排，可在 2 核 4G 服务器上 7×24 小时稳定运行（日常剩余可用内存约 1.8–2.3 GiB）。

---

## 推荐运行环境与版本清单

| 组件 | 推荐版本 / 规格 | 获取方式与说明 |
| --- | --- | --- |
| **云服务器** | **2 核 CPU / 4 GB 内存 / 40–60 GB SSD** + 2 GB Swap | 推荐 Ubuntu 24.04 LTS x86_64；海外机直连 Google `agy`，国内机可单独配置 `AGY_PROXY_URL` |
| **Node.js** | `>= 24.0.0`（实测 `v24.19.0`） | 零 npm 依赖，原生使用 `node:sqlite` / `fetch` / `WebSocket` / `node:test`；安装脚本自动部署 |
| **Antigravity CLI** | `agy` Linux x64 | 安装脚本自动部署至 `/usr/local/bin/agy`，仅在隔离沙箱内运行 |
| **Linux QQ** | **Linux QQ 3.2.35**（x86_64，内部版本号 `3.2.34-53644`） | 从腾讯官方渠道获取 Linux x64 对应版本并部署到 `/opt/QQ-3.2.35`（或 `/opt/QQ`）；**必须按文末方法停止 QQ 自动更新**，详见下方专门章节 |
| **SnowLuma** | **SnowLuma v2.4.2**（`linux-x64`） | 推荐协议端，支持 OneBot v11 及 QQ 语音 SILK 转 MP3。请遵守其官方 EULA 从 [SnowLuma GitHub Releases](https://github.com/SnowLuma/SnowLuma/releases) 自行下载官方包（本项目不二次分发第三方闭源组件）；亦兼容 NapCatQQ / LLOneBot / Lagrange |
| **媒体工具** | `ffmpeg` + `python3-pil` + `xvfb` + `scrot` + `xdotool` | 安装脚本自动安装，用于视频抽帧、语音转码、长图切片、GIF 抽帧及无头 QQ 扫码 |

---

## 核心功能

- **沙箱化 `agy` 进程池 + 多模态 OpenAI 兼容备用兜底**：
  - 常驻 `stream-json` 复用进程并支持 `--conversation` 会话恢复，支持常规聊天档与主人 `/pro` 深度档。
  - 启动强制校验 `PreToolUse` Hook 与目录级只读权限，仅开放 `search_web` 与受控 `media` 目录读取，严禁执行系统命令或写文件。
  - 支持配置 `brain.openaiFallback`（如 Gemini 官方 OpenAI 兼容接口 `gemini-3-flash-preview`）：当主账号额度耗尽或触发风控验证时自动无缝切备用，**原生多模态直传本轮图片/截图**，并对备用模式无法读取的媒体强制开启防瞎编护栏。
- **全能多模态理解（兼顾体验与省流）**：
  - **图片 & 超长截图**：自动拉取原图（支持 `rkey` 过期自动刷新），超长图经 Pillow 自动重叠切片。
  - **动图 GIF**：多帧动图自动抽 2–4 张关键帧供模型理解，同时保留原图用于收藏。
  - **QQ 语音**：优先走 SnowLuma `get_record` 直接转 MP3，兜底本地 `ffmpeg` 转码与语音转文字。
  - **QQ 视频双模式**：明确点名 / `@` / 引用 / 私聊看视频时提供完整音画；群聊顺带巡视仅抽 4 张无声关键帧并立刻删原片省流省额度。
  - **按需分段读文件**：日常消息仅展示 `[文件: 文件名]` 不下载；明确要求查看时才下载并按需分段读取 PDF / Word / PPT / Excel / 文本 / 代码，原文不污染长期记忆。
  - **卡片、视频号、B 站与合并转发**：提取分享卡与视频号页面 `<meta>`/JSON-LD、B 站视频信息、递归展开合并转发、公网网页摘要（逐跳 DNS 校验 + IP 固定防 SSRF）。
- **三层长期记忆 & 自然群聊体验**：
  - SQLite WAL + FTS5（中文二元切词）原始流水 + 近期工作窗 + 每日日记 + 群/好友跨会话全局画像，支持消息撤回屏蔽。
  - 群聊主动巡视、60 秒智能跟进窗口、突发消息防抖合批、戳一戳、复读机、群欢迎、快捷表情回应、机器人同伴防互刷、跨聊只读查询与代发传话。
- **社交扩展能力**：
  - 真人可教全局/本群接梗词典（`LEARN_MEME`，主人教的全局梗永久置顶常驻不被挤出或群友局部梗覆盖）、主人跨会话常驻备忘（`NOTE_OWNER` / `FORGET_OWNER_NOTE`）、表情+文字连招（`SAVE_COMBO`）、群短期事件备忘（`NOTE_EVENT`）。
  - 全网搜图（Pixiv 免会员热门分层搜索 + 翻页 + 同画师 + 引用升级无损原图 / Danbooru / Bing）。
  - AI 绘图（支持优先走 `agy` 内置 Nano Banana 快速生图 + Codex CLI + 中转 API 自动降级兜底，支持 `data/self-refs/` 形象参考图 `ref=self` 与本地补发原图）。
  - 本地表情包收藏（MD5 去重、受保护包与批量导入脚本 `scripts/import-sticker-pack.mjs`）、定时提醒、公开文件下载与 QQ 闪传。
  - QQ 空间自动日更（支持配图与防重发锁）+ 好友动态定时巡检点赞评论。
- **内置本地 WebUI 控制台**：仅监听 `127.0.0.1:3199`（64 位令牌认证），在线管理人设、好友/群画像、日记、空间记录、表情包、定时提醒与运行日志。

---

## 完整服务器部署与配置指南（2 核 4G · Ubuntu 24.04）

按以下 **8 步** 顺序操作即可在一台全新的 **2 核 4G Ubuntu 24.04 x86_64** 云服务器上跑通全部功能。

### 第 1 步：开启 2 GB Swap（强烈建议）

2 核 4G 服务器挂 Linux QQ + SnowLuma + Node 24 + `agy` 正常约占 1.4–1.8 GiB 内存，开启 2 GB Swap 可避免处理大图/视频或跑测试时触发 OOM：

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

### 第 2 步：克隆项目并运行安装脚本

```bash
git clone https://github.com/castorice139128446-star/qq-agy-bridge.git /tmp/qq-agy-bridge-src
cd /tmp/qq-agy-bridge-src

# 海外服务器（可直连 Google）直接运行：
sudo bash deploy/linux/install.sh --bridge "$PWD"

# 如果服务器在国内、需要为 agy 单独走代理（QQ 与 SnowLuma 仍保持直连）：
# sudo bash deploy/linux/install.sh --bridge "$PWD" --proxy http://127.0.0.1:7897
```

脚本会自动完成：
1. 创建低权限系统运行用户 `hakimi`（家目录 `/var/lib/hakimi`）；
2. 安装全部 Ubuntu 24.04 依赖（`Xvfb`、`scrot`、`xdotool`、`ffmpeg`、`python3-pil`、`bubblewrap` 及 Linux QQ 图形库）；
3. 安装 **Node.js 24** 与 **Linux `agy` CLI** 至 `/usr/local/bin/`；
4. 部署桥接程序到 `/opt/qq-agy-bridge`，并生成 4 个带 2C4G 内存配额的 `systemd` 服务。

---

### 第 3 步：安装 Linux QQ 3.2.35 并停止 QQ 自动更新

> **为什么要锁定版本并停止 QQ 自动更新？**  
> OneBot 协议端（SnowLuma）依赖特定 Linux QQ 版本的内部接口。Linux QQ 默认会在后台静默下载热更新包到 `~/.config/QQ/versions/`，一旦自动升级，协议端会立刻断连或无法注入。因此**必须锁定在对应版本（实测推荐 Linux QQ `3.2.35` / 内部包版本 `3.2.34-53644`）并彻底禁止自动更新**。

1. **安装 Linux QQ 3.2.35（x86_64）**：
   - 从官方渠道获取 Linux QQ `3.2.35`（`linuxqq_3.2.34-53644_amd64.deb` 或对应 x64 安装包）：
   ```bash
   # 方式 A：直接安装官方 .deb（默认安装到 /opt/QQ）
   sudo dpkg -i linuxqq_3.2.34-53644_amd64.deb || sudo apt-get install -f -y
   sudo mv /opt/QQ /opt/QQ-3.2.35

   # 方式 B：如果你已有解压版目录，直接放到 /opt/QQ-3.2.35
   # 确认可执行文件存在：
   ls -l /opt/QQ-3.2.35/qq
   ```
   *(若你想保留在 `/opt/QQ` 而不改名，安装时加 `--qq-dir /opt/QQ` 并在下面命令传入 `QQ_DIR=/opt/QQ` 即可。)*

2. **执行三重锁死更新脚本（停止 QQ 自动更新）**：
   ```bash
   sudo bash /opt/qq-agy-bridge/deploy/linux/lock-qq-updates.sh
   ```
   该脚本会同时施加 **3 道保护锁**：
   1. **程序目录只读**：将 `/opt/QQ-3.2.35` 归属设为 `root:root` 并去除写权限（`chmod -R a-w`），QQ 运行用户无法修改自身二进制；
   2. **钉死热更新目录**：清空 `/var/lib/hakimi/.config/QQ/versions/` 内的热更新缓存，写入固定版本 `config.json`（钉死 `3.2.34-53644`、`readyVersion: ""`），并设为 `root:root` 只读（`0555`/`0444`）；
   3. **ext4 内核级不可变锁（`chattr +i`）**：对 `versions/` 目录与 `config.json` 加上不可变属性 `+i`，从文件系统层面杜绝任何热更新写入。

   - **验证是否锁死成功**：
     ```bash
     lsattr -d /var/lib/hakimi/.config/QQ/versions /var/lib/hakimi/.config/QQ/versions/config.json
     # 输出中应能看到小写字母 i（例如 ----i---------e-------）
     ```
   - **将来需要手动升级 QQ 时如何解锁**：
     ```bash
     sudo chattr -R -i /var/lib/hakimi/.config/QQ/versions
     ```

---

### 第 4 步：安装与配置 SnowLuma v2.4.2（OneBot v11 协议端）

本项目推荐使用 **SnowLuma v2.4.2（Linux x64）** 作为 OneBot v11 协议端（原生支持 QQ 语音转 MP3、rkey 刷新与稳定重连）。

> **说明**：SnowLuma 包含专有二进制组件，依据其官方 `EULA.md` 本仓库不直接打包分发。请从官方页面自行下载并在首次运行时阅读同意其协议。

1. **下载并解压官方发行包**：
   - 前往 [SnowLuma GitHub Releases](https://github.com/SnowLuma/SnowLuma/releases) 下载 `SnowLuma-v2.4.2-linux-x64.tar.gz` 并上传到服务器（或直接下载）：
   ```bash
   sudo mkdir -p /opt/snowluma-2.4.2
   sudo tar -xzf SnowLuma-v2.4.2-linux-x64.tar.gz -C /opt/snowluma-2.4.2
   sudo mkdir -p /opt/snowluma-2.4.2/{config,data,logs}
   sudo chown -R root:root /opt/snowluma-2.4.2
   sudo chmod +x /opt/snowluma-2.4.2/launcher.sh /opt/snowluma-2.4.2/node
   sudo chown -R hakimi:hakimi /opt/snowluma-2.4.2/{config,data,logs}
   sudo chmod 0700 /opt/snowluma-2.4.2/{config,data,logs}
   ```
2. **启动虚拟桌面与 SnowLuma 并完成初始化**：
   ```bash
   sudo systemctl start hakimi-xdpy hakimi-snowluma
   sudo journalctl -u hakimi-snowluma -n 40 --no-pager
   ```
   - 在自己电脑执行 SSH 端口转发，安全访问 SnowLuma 控制台（**切勿把 5099 端口直接暴露到公网**）：
     ```bash
     ssh -L 5099:127.0.0.1:5099 <用户名>@<服务器IP>
     ```
   - 浏览器打开 `http://127.0.0.1:5099`，按界面提示阅读并同意 SnowLuma 官方协议，设置 WebUI 登录密码。
3. **在 SnowLuma 中配置 OneBot v11 连接**：
   - 启动 Linux QQ 并完成扫码登录（见第 6 步）后，在 SnowLuma WebUI 进入该 QQ 账号的 **OneBot v11 网络配置**，新建并启用以下两条服务端（**消息格式均选 `array`**）：

   | 类型 | 监听主机 | 端口 | Access Token | 说明 |
   | --- | --- | --- | --- | --- |
   | **HTTP 服务端** | `127.0.0.1` | `3000` | 自定义强随机密钥（如 `openssl rand -hex 24`） | 供桥接发消息、拉图/语音/文件 |
   | **正向 WebSocket 服务端** | `127.0.0.1` | `3001` | 与上面相同（或单独设置） | 供桥接实时接收群/私聊事件 |

   > 如果你使用 **NapCatQQ / LLOneBot / Lagrange**，同样只需在本机开启正向 WS 服务端与 HTTP 服务端，把对应端口和 Token 填进下面的 `config.json` 即可。

---

### 第 5 步：详细配置 `config.json` 与人设 `persona.md`

配置文件路径：`/opt/qq-agy-bridge/config.json`（权限 `0600`，归属 `hakimi:hakimi`）。  
人设文件路径：`/opt/qq-agy-bridge/data/persona.md`（修改后下一轮自动生效，无需重启；角色形象参考图可放 1–2 张到 `/opt/qq-agy-bridge/data/self-refs/`）。

```bash
sudo -u hakimi nano /opt/qq-agy-bridge/config.json
```

#### 核心配置项逐项详解

```json
{
  "bot": {
    "name": "小星",
    "aliases": ["小星", "星宝"],
    "selfId": "你的机器人QQ号"
  },
  "onebot": {
    "wsUrl": "ws://127.0.0.1:3001",
    "httpUrl": "http://127.0.0.1:3000",
    "accessToken": "填你在SnowLuma里设置的WS密钥",
    "httpToken": "填HTTP密钥（与WS一致可留空）"
  },
  "access": {
    "ownerIds": ["你的主人QQ号"],
    "groupWhitelist": ["允许聊天的群号1", "群号2"],
    "privateWhitelist": ["允许私聊的好友QQ号"],
    "allowOwnerPrivate": true,
    "allowAllGroups": false,
    "allowAllPrivate": false
  },
  "trigger": {
    "replyOnAt": true,
    "replyOnName": true,
    "replyOnReplyToBot": true,
    "replyOnPoke": true,
    "softAliases": ["猫猫"],
    "ignoreBotIds": ["需要完全忽略的刷屏机器人QQ号"],
    "knownBotIds": ["允许少量互动的同伴机器人QQ号"],
    "maxBotTurns": 4,
    "burstDebounceMs": 1000,
    "followUpWindowMs": 60000
  },
  "brain": {
    "maxWorkers": 2,
    "maxIdleWorkers": 1,
    "idleMs": 300000,
    "agyBin": "/usr/local/bin/agy",
    "chat": { "model": "gemini-helium-medium", "effort": "medium", "sandbox": true, "timeoutMs": 45000 },
    "deep": { "model": "gemini-helium-high", "effort": "high", "sandbox": true, "timeoutMs": 90000, "triggerPrefix": "/pro" },
    "summarizer": { "model": "gemini-4-hydrogen-low", "effort": "low", "sandbox": true, "timeoutMs": 45000 },
    "openaiFallback": {
      "enabled": true,
      "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
      "apiKey": "你的Gemini_API_Key（可选，留空并设enabled:false则不启用备用）",
      "model": "gemini-3-flash-preview"
    }
  },
  "imageGen": {
    "enabled": true,
    "agy": { "enabled": true, "model": "gemini-helium-low", "timeoutMs": 120000, "cooldownMs": 900000 },
    "codex": { "enabled": false, "bin": "codex", "timeoutMs": 300000, "cooldownMs": 900000 },
    "relay": {
      "baseUrl": "https://你的绘图API中转地址/v1",
      "apiKey": "你的绘图API_Key",
      "model": "gpt-image-2.5-flare",
      "timeoutMs": 900000,
      "downloadTimeoutMs": 180000
    }
  },
  "imageSearch": { "enabled": true, "maxCountPerTurn": 4 },
  "qzoneDaily": { "enabled": true, "hour": 14, "minute": 30, "topics": [] },
  "qzoneComments": { "enabled": true, "intervalMs": 3600000, "likeFriends": true },
  "fileTransfer": { "enabled": true, "maxFileBytes": 524288000, "flashThresholdBytes": 104857600 },
  "webui": { "enabled": true },
  "healthPort": 3199
}
```

#### 关键项说明
- **`brain.chat / deep / summarizer` 模型名**：可先在服务器上运行 `sudo -u hakimi agy models` 查看当前账号可用模型 ID 并按需填写（2 核 4G 建议保持 `maxWorkers: 2`、`maxIdleWorkers: 1` 控内存）。
- **`brain.openaiFallback`（强烈推荐开启）**：当 `agy` 周额度用完或 Google 账号临时触发风控验证时自动无缝兜底，且支持多模态直传本轮图片/视频截图；待主账号恢复后自动切回 `agy`。
- **`imageGen.agy / codex / relay`**：支持按 **`agy`（Antigravity 内置 Nano Banana） → `codex` → `relay` 中转** 自动顺序降级。开启 `imageGen.agy.enabled: true` 可优先走 `agy` 会员内置 Nano Banana 快速出图，限额或失败时自动冷却并切换 `relay` 中转兜底；不需要绘图可将 `imageGen.enabled` 设为 `false`。
- **国内服务器独立代理**：只需编辑 `/etc/hakimi/proxy.env` 取消注释 `AGY_PROXY_URL=http://你的代理:端口` 并重启 `hakimi-bridge`。该代理**仅注入 `agy` 子进程**，Linux QQ、SnowLuma 和桥接本身全部保持直连。
- **`qzoneDaily.topics`（可选）**：填写希望机器人偏好的游戏或兴趣话题列表（如 `["原神", "星穹铁道", "无畏契约"]`），会自动用于空间日更选题和群热点事件记录；留空 `[]` 则完全按人设与日常自由发挥。
- **可选 `/agy` 远程运维**：如需在 QQ 里发 `/agy <指令>` 远程维护服务器，可配置 `agyOps` 并托管 `deploy/linux/hakimi-ops-server.mjs`。

---

### 第 6 步：登录 `agy` 与 Linux QQ 扫码

1. **无头登录 `agy`（登录态隔离在 `/opt/qq-agy-bridge/data/agy-profile`）**：
   ```bash
   sudo bash /opt/qq-agy-bridge/deploy/linux/agy-login.sh
   ```
   复制终端打印的 Google OAuth 链接到自己电脑浏览器完成授权，把得到的授权码粘回终端即可。

2. **启动 Linux QQ 并抓取高清扫码图**：
   ```bash
   sudo systemctl start hakimi-qq
   sleep 8
   sudo bash /opt/qq-agy-bridge/deploy/linux/grab-qr.sh --out /tmp/qq-qr.png
   ```
   - 脚本会自动检测虚拟桌面 `:99` 上的 QQ 登录窗，**自动勾选「自动登录」**，若二维码过期会自动点刷新，并输出 2 倍放大高清图到 `/tmp/qq-qr.png`。
   - 用 `scp` 下载 `/tmp/qq-qr.png` 到电脑扫码登录，扫完记得删掉临时图：
     ```bash
     # 在自己电脑终端下载扫码图：
     scp <用户名>@<服务器IP>:/tmp/qq-qr.png ./qq-qr.png
     # 扫码成功后在服务器清理：
     sudo rm -f /tmp/qq-qr.png
     ```

---

### 第 7 步：启动桥接并验证健康状态

```bash
sudo systemctl start hakimi-bridge
curl -s http://127.0.0.1:3199/health | python3 -m json.tool
```

确认返回 JSON 中同时满足：
- `"onebot": { "state": "connected", "accountVerified": true, "ready": true }`
- `"brain": { "policyReady": true }`

查看机器人本地控制台（同样通过 SSH 端口转发，无需对外开放端口）：
```bash
# 1. 在服务器读取 64 位 WebUI 访问令牌：
sudo cat /opt/qq-agy-bridge/data/webui.token

# 2. 在自己电脑终端建立 SSH 隧道（同时转发机器人控制台 3199 与 SnowLuma 5099）：
ssh -L 3199:127.0.0.1:3199 -L 5099:127.0.0.1:5099 <用户名>@<服务器IP>
```
浏览器打开 `http://127.0.0.1:3199` 粘贴令牌即可管理人设、记忆、表情包、空间、定时提醒与实时日志。

---

### 第 8 步：日常运维与安全重启

```bash
# 查看 4 个服务状态与实时日志
sudo systemctl status hakimi-xdpy hakimi-snowluma hakimi-qq hakimi-bridge --no-pager
sudo journalctl -u hakimi-bridge -f

# 改代码后的安全重启（检查可用内存 ≥ 500MiB → 低内存串行跑完全量测试 → 重启 → 校验 /health，失败自动回滚）
sudo bash /opt/qq-agy-bridge/deploy/linux/hakimi-safe-restart.sh

# 导出私有记忆与配置备份（仅含 qq-agy-bridge 数据，权限 0600）
sudo bash /opt/qq-agy-bridge/deploy/linux/export-server-bundle.sh /root/qq-agy-backup.tar.gz
```

---

## 2 核 4G 内存配额与安全边界

| 服务 | `MemoryHigh` | `MemoryMax` | 权限边界 |
| --- | --- | --- | --- |
| `hakimi-xdpy` | 256M | 384M | 仅本机 `:99`，`-nolisten tcp` |
| `hakimi-snowluma` | 384M | 512M | 仅绑定 `127.0.0.1`，代码只读 |
| `hakimi-qq` | 950M | 1350M | 程序目录只读 + `versions` 三重锁死 |
| `hakimi-bridge` | 900M | 1200M | `UMask=0077`，代码只读，`agy` 仅允许只读媒体与搜索 |

- **SSRF 防护**：所有网页、图片和文件下载逐跳校验 DNS 结果并固定目标 IP，拒绝内网/回环/元数据地址；可通过环境变量 `QQ_AGY_BLOCKED_HOSTS`（逗号分隔 IP/主机名）额外封禁指定主机。
- **日志脱敏**：OneBot Token、API Key、WebUI 令牌与 Cookie 自动在日志与接口输出中脱敏。

---

## 目录结构与测试

```text
qq-agy-bridge/
├── config.example.json               # 完整配置模板（默认对齐 SnowLuma 3000/3001）
├── package.json                      # Node.js 24 ESM 零依赖工程
├── start.sh                          # Linux 启动入口
├── data/
│   ├── persona.example.md            # 人设模板
│   └── self-refs/README.txt          # 角色形象参考图说明
├── deploy/linux/                     # Ubuntu 24.04 (2C4G) 完整服务器部署套件
│   ├── README.md                     # 服务器运维速查手册
│   ├── install.sh                    # 一键装依赖与 4 个 systemd 服务
│   ├── lock-qq-updates.sh            # Linux QQ 3.2.35 三重锁死更新脚本
│   ├── agy-login.sh                  # agy 隔离无头登录脚本
│   ├── grab-qr.sh                    # 虚拟桌面自动抓 QQ 高清扫码图
│   ├── hakimi-safe-restart.sh        # 测试门禁 + 健康校验 + 自动回滚重启
│   ├── export-server-bundle.sh       # 记忆与配置私有备份脚本
│   └── hakimi-ops-server.mjs         # 可选 QQ /agy 远程运维守护进程
├── scripts/
│   └── import-sticker-pack.mjs       # 本地表情包批量导入工具
├── src/                              # 桥接核心源码（零 npm 依赖）
└── tests/                            # 27 个测试文件，417 项零依赖原生测试
```

运行全部 417 项测试（基于本地回环端口与 Mock，无需真实 QQ 或网络）：

```bash
npm test
# 或
node --test
```

---

## License

[MIT](LICENSE)
