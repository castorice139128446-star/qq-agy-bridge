# 吉米奈（qq-agy-bridge）Linux 模拟与 2核4G 上云指南

本套部署同时适用于：
- **当前电脑本地模拟**：WSL2 + Ubuntu 24.04（原生 `systemd`，4 个独立服务）
- **未来真实云服务器**：**Ubuntu 24.04 x86_64、2 核 4G**（建议搭配 40–60 GB SSD 与 1–2 GB 应急 Swap）

## 架构、权限与端口

| 服务 | 作用 | 网络策略 | 内存上限（2C4G） | 监听端口 |
| --- | --- | --- | --- | --- |
| `hakimi-xdpy` | 虚拟桌面 `Xvfb :99` | 本地 | High 256M / Max 384M | — |
| `hakimi-snowluma` | SnowLuma 2.4.0 OneBot v11 协议端 | **直连（不走代理）** | High 384M / Max 512M | `127.0.0.1:5099` (WebUI)、`3000` (HTTP)、`3001` (WS) |
| `hakimi-qq` | Linux QQ 3.2.35（内部版 `3.2.34-53644`，已三重锁死更新） | **直连（不走代理）** | High 950M / Max 1350M | — |
| `hakimi-bridge` | `qq-agy-bridge`（Node 24 + `agy` + Gemini Helium） | 仅 `agy` 子进程读取 `AGY_PROXY_URL`；其余 HTTP/媒体直连 | High 900M / Max 1200M | `127.0.0.1:3199` (WebUI + `/health`) |

> **安全权限隔离**：所有程序代码、Node、`agy` 与部署脚本均由 `root:root` 拥有（`755`/`644`，运行账户只读）；运行用户 `hakimi` 仅拥有 `data/`（`700`/`600`）与 `config.json`（`600`），且服务默认 `UMask=0077`。

---

## 一、本机（WSL2 模拟服务器）日常用法

在项目根目录双击即可：
- **`启动Linux模拟服务器.bat`**：拉起 WSL2 与全部 4 个服务，并保持后台运行（最小化即可；关闭窗口后 WSL2 会在空闲一段时间后休眠）。
- **`打开Linux控制台.bat`**：自动读取 Linux 内的 WebUI 令牌并在浏览器打开 `http://127.0.0.1:3199`。
- **`抓取Linux-QQ扫码图.bat`**：若以后 QQ 掉登录，双击即可从虚拟桌面 `:99` 自动刷新并弹出高清扫码图（已自动勾选「自动登录」）。
- **SnowLuma 后台**：浏览器直接打开 `http://127.0.0.1:5099`（使用你设置的密码）。

---

## 二、未来迁移到真实 2 核 4G Ubuntu 24.04 云服务器（3 步）

### 1. 在本机导出最新迁移包（包含最新记忆、表情包、锁版 QQ 与纯净 SnowLuma）

> 注意：迁移包内含 OneBot 令牌与私聊记忆，请妥善保管并在上传完成后及时删除临时压缩包。

在 Windows PowerShell 运行：

```powershell
wsl -d Ubuntu-24.04 -u root -- bash /opt/qq-agy-bridge/deploy/linux/export-server-bundle.sh /mnt/c/Users/<你的用户名>/Desktop/hakimi-linux-bundle.tar.gz
```

### 2. 上传到新 Ubuntu 24.04（2 核 4G）服务器并一键安装

把压缩包传到新服务器后，以 `root` 执行：

```bash
tar -xzf hakimi-linux-bundle.tar.gz
sudo bash bundle/install.sh --stage "$PWD/bundle" --bridge "$PWD/bundle/qq-agy-bridge"
```

- 如果服务器在国内需要给 `agy` 走代理，可追加 `--proxy http://你的代理地址:端口`（写入 `/etc/hakimi/proxy.env` 的 `AGY_PROXY_URL`，**仅作用于 `agy` 子进程，QQ、SnowLuma 和桥接直连流量完全不受影响**）。如果是海外直连服务器则无需传 `--proxy`。
- 建议在新服务器顺手开 1–2 GB Swap 兜底：
  ```bash
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
  ```

### 3. 登录 `agy` 和 QQ 并启动

```bash
# 1) 登录 agy（无浏览器模式，复制终端链接到本机浏览器授权后贴回验证码）
sudo bash /opt/qq-agy-bridge/deploy/linux/agy-login.sh

# 2) 启动虚拟桌面、SnowLuma 和 QQ
sudo systemctl start hakimi-xdpy hakimi-snowluma hakimi-qq

# 3) 抓取 QQ 二维码（把 /tmp/qq-qr.png 下载到本机扫一下，已自动勾好“自动登录”，扫完删除 /tmp/qq-qr.png）
sudo bash /opt/qq-agy-bridge/deploy/linux/grab-qr.sh --out /tmp/qq-qr.png

# 4) 扫码确认后启动机器人主程序
sudo systemctl start hakimi-bridge

# 5) 检查健康状态（看到 onebot.ready:true 和 brain.policyReady:true 即完成）
curl -s http://127.0.0.1:3199/health
```

> 远程查看新服务器的控制台时，在自己电脑上用 SSH 端口转发最安全（无需对外开放任何端口）：
> `ssh -L 3199:127.0.0.1:3199 -L 5099:127.0.0.1:5099 root@你的服务器IP`
