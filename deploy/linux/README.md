# Linux 云服务器部署与运维指南（适用 2 核 4G · Ubuntu 24.04 x86_64）

本目录提供一套专为 **2 核 4G Linux 服务器（Ubuntu 24.04 x86_64）** 调优的 `systemd` 生产部署脚本，完整说明与新手逐步教程请优先查看根目录 [README.md](../../README.md)。

---

## 一、服务编排、权限隔离与 2C4G 内存配额

| 服务名 | 作用 | 网络策略 | 2C4G 内存限制 | 本机监听端口 |
| --- | --- | --- | --- | --- |
| `hakimi-xdpy` | 虚拟桌面 `Xvfb :99`（供 Linux QQ 渲染登录窗） | 仅本机 | High 256M / Max 384M | 无 |
| `hakimi-snowluma` | SnowLuma v2.4.2 OneBot v11 协议端 | **直连** | High 384M / Max 512M | `127.0.0.1:5099` (WebUI)、`3000` (HTTP)、`3001` (WS) |
| `hakimi-qq` | Linux QQ 3.2.35（内部版 `3.2.34-53644`，已锁死更新） | **直连** | High 950M / Max 1350M | 无 |
| `hakimi-bridge` | `qq-agy-bridge` 主程序（Node 24 + `agy` 沙箱进程池） | 仅 `agy` 子进程按需读 `AGY_PROXY_URL`，其余直连 | High 900M / Max 1200M | `127.0.0.1:3199` (WebUI + `/health`) |

- **最小权限隔离**：程序源码、Node、`agy` 与部署脚本由 `root`（或独立运维账号 `hakimi-ops`）拥有，运行账号 `hakimi` 对源码只读；`data/`（`0700`/`0600`）与 `config.json`（`0600`）仅归 `hakimi` 私有，且 `UMask=0077`。
- **强烈建议开启 2 GB Swap**：在 2 核 4G 机器上用于兜底瞬时内存尖峰（如大视频抽帧、大图处理或跑全量测试）。

---

## 二、脚本清单

| 脚本 | 用途 |
| --- | --- |
| [`install.sh`](install.sh) | 安装系统依赖（含 `Xvfb`、`ffmpeg`、`Pillow`、`bubblewrap`、Node 24、`agy`）、部署 `/opt/qq-agy-bridge` 并生成 4 个 2C4G 调优的 `systemd` 服务 |
| [`lock-qq-updates.sh`](lock-qq-updates.sh) | 对 Linux QQ 3.2.35 施加**三重锁死更新**（程序目录禁写 + 钉死 `versions/config.json` + ext4 `chattr +i` 不可变锁） |
| [`agy-login.sh`](agy-login.sh) | 在 `data/agy-profile` 隔离目录内以 `--no-browser` 模式登录 `agy`（自动读取 `/etc/hakimi/proxy.env`） |
| [`grab-qr.sh`](grab-qr.sh) | 从虚拟桌面 `:99` 截取 Linux QQ 登录二维码（自动勾选「自动登录」、二维码过期自动点击刷新并放大 2 倍输出高清图） |
| [`hakimi-safe-restart.sh`](hakimi-safe-restart.sh) | 生产安全重启门禁：检查可用内存 ≥ 500 MiB → 低内存串行运行全量 415 项 `node --test` → 重启 `hakimi-bridge` → 等待 `/health` 就绪（失败自动回滚 Git） |
| [`export-server-bundle.sh`](export-server-bundle.sh) | 导出 `qq-agy-bridge` 私有备份（SQLite 崩溃一致快照 + 记忆 + 表情包 + `config.json`，权限 `0600`，不含第三方二进制） |
| [`hakimi-ops-server.mjs`](hakimi-ops-server.mjs) | 可选远程运维服务：配合 `config.json` 的 `agyOps`，允许主人在 QQ 里用 `/agy <指令>` 远程维护服务器 |

---

## 三、常用运维命令

```bash
# 查看 4 个核心服务运行状态
sudo systemctl status hakimi-xdpy hakimi-snowluma hakimi-qq hakimi-bridge --no-pager

# 查看桥接实时日志
sudo journalctl -u hakimi-bridge -f

# 查看机器人健康状态（onebot.ready=true 且 brain.policyReady=true 即正常）
curl -s http://127.0.0.1:3199/health | python3 -m json.tool

# 查看内存与 Swap 占用
free -h

# 抓取 QQ 扫码登录图（如掉登录需重扫）
sudo bash /opt/qq-agy-bridge/deploy/linux/grab-qr.sh --refresh --out /tmp/qq-qr.png

# 改完代码后跑测试并安全重启
sudo bash /opt/qq-agy-bridge/deploy/linux/hakimi-safe-restart.sh

# 导出私有数据备份（迁移换服务器时使用）
sudo bash /opt/qq-agy-bridge/deploy/linux/export-server-bundle.sh /root/qq-agy-backup.tar.gz
```

---

## 四、SSH 端口转发安全访问 WebUI（无需开放公网端口）

在自己电脑终端运行：

```bash
ssh -L 3199:127.0.0.1:3199 -L 5099:127.0.0.1:5099 <用户名>@<服务器IP>
```

然后在自己电脑浏览器打开：
- **机器人控制台**：`http://127.0.0.1:3199`（令牌在服务器 `/opt/qq-agy-bridge/data/webui.token`）
- **SnowLuma 控制台**：`http://127.0.0.1:5099`
