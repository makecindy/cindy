# 一键启动 Cindy Host 网页端（与桌面客户端共享配置）

本文档说明如何用一条命令把本机的 Cindy 变成「后台服务端 + 网页端」，并在本机或另一台电脑的浏览器中直接访问和使用同一套账号、供应商、模型、任务与设置。

## 核心原理

- **共享同一份配置**：`pnpm --filter @cindy/host web`（或直接运行 `node scripts/host-web.mjs`）会自动查找并复用你本机已安装 Cindy 桌面客户端的数据目录（如 Linux 下的 `~/.config/CindyGlobal`、macOS 下的 `~/Library/Application Support/CindyGlobal`、中国区为 `Cindy`）。
- **网页端与客户端一致**：网页端直接由 Host 提供，读取和写入的是同一份数据库、加密密钥、供应商排序/显隐与设置，**不需要在网页端重新配置供应商**。
- **不降低默认安全**：默认仅监听 `127.0.0.1`；只有显式开启局域网模式（`--lan` / `--bind`）或配置密码（`--password`）时，才启用网页密码登录（恒定时间校验 + 每分钟最多 10 次失败限速，登录成功后发放 12 小时 `HttpOnly; SameSite=Strict` 会话 Cookie）。

---

## 最短路径（三个动作）

```bash
# 1) 启动（自动复用桌面客户端的同一份配置；--lan 时会给出访问地址和一个随机密码）
pnpm --filter @cindy/host web -- --lan

# 2) 在另一台电脑的浏览器打开终端打印的地址，例如 http://<这台机器的局域网IP>:3456

# 3) 输入终端显示的密码 → 进入与桌面客户端一致的界面（12 小时内免重复登录）
```

想固定密码就加 `--password <至少8位>`；`--password` 会出现在 shell 历史和 `ps` 里，共用机器上更稳妥的写法是只给本次命令设环境变量：

```bash
CINDY_HOST_WEB_PASSWORD='<你的密码>' pnpm --filter @cindy/host web -- --lan
```

只在 Tailscale 内使用、又不想暴露到局域网其他机器时，用 `--bind <Tailscale-IP>` 代替 `--lan`。不要在没有密码的情况下绑定 `0.0.0.0`，也不要把明文 `http://` 端口直接开放到公网；公网访问仍走下面的 HTTPS 反代方式。

## 三种常用方式（各只需一条命令）

> 如果仓库里尚未构建网页静态文件，启动脚本会自动构建一次（`apps/desktop/.vite/renderer/main_window`），之后再次启动无需重编。

### 1. 局域网 / Tailscale 跨设备直接访问（最简单）

在同一局域网或 Tailscale 内网的另一台电脑，直接输入这台机器的 IP 地址和密码即可使用，**不需要配域名、证书或反代**：

```bash
# 方式 1：自动生成一个随机访问密码（启动后直接显示在终端）
pnpm --filter @cindy/host web -- --lan

# 方式 2：自己指定固定密码（至少 8 位）
pnpm --filter @cindy/host web -- --lan --password your-strong-password
```

启动完成后，终端会直接打印可直接打开的地址与密码，例如：

```text
Cindy Host 网页端已就绪（与桌面客户端共享同一套配置）
配置目录: ~/.config/CindyGlobal
本机地址: http://127.0.0.1:3456
其他电脑访问地址:
  - http://<局域网IP>:3456
  - http://<Tailscale-IP>:3456
网页登录密码: your-strong-password
```

在任意其他电脑的浏览器里打开上方地址 → 输入密码 → 立即进入与桌面客户端一致的 Cindy 界面（12 小时内免重复登录）。

> 安全建议：如果这台机器同时连着公网网卡和 Tailscale，推荐用 `--bind <Tailscale-IP>` 只监听内网网卡，例如：
> `pnpm --filter @cindy/host web -- --bind <Tailscale-IP> --password your-strong-password`

---

### 2. 本机一键打开网页版

只想在本机浏览器里使用（不对外暴露端口）：

```bash
pnpm --filter @cindy/host web
```

Host 仅监听 `127.0.0.1:3456`，就绪后会自动在默认浏览器中打开已配对的 Cindy 网页端；如果当前处于无图形界面的终端，会自动打印一次性配对链接。

---

### 3. 公网 / 固定域名访问（配合 HTTPS 反代）

如果你有自己的域名（通过 Caddy、Nginx、Cloudflare Tunnel 或 `tailscale serve` 提供 HTTPS），并把域名反代到 `127.0.0.1:3456`：

```bash
pnpm --filter @cindy/host web -- --url https://cindy.example.com --password your-strong-password
```

- Host 仍然只监听 `127.0.0.1:3456`，不会直接暴露明文端口到公网。
- 自动把 `https://cindy.example.com` 加入 `CINDY_HOST_ALLOW_ORIGINS` 并启用 `Secure` Cookie。
- 在任何一台电脑浏览器直接打开 `https://cindy.example.com`，输入密码即可进入（同时也继续兼容一次性配对命令 `pnpm host:open -- --url https://cindy.example.com`）。

更多反代与 systemd 配置细节见 [从其他设备使用无头 Host 网页客户端](remote-web.md) 与 [systemd 运维](systemd.md)。

---

## 桌面客户端与 Host 的共存说明

由于桌面客户端和 Host 读写的是同一份数据库与凭证目录：

| 当前状态 | 网页端行为 |
| --- | --- |
| **独立桌面客户端未运行**（推荐） | 网页端可完整读写：查看/创建任务、发消息、修改供应商排序/显隐与设置。 |
| **独立桌面客户端正在运行** | 自动进入**只读并存保护模式**：网页端可以看到所有任务和供应商，但发送消息和写设置会被安全拦截，防止双进程并发写坏数据库。 |
| **桌面客户端以客户端模式连接 Host** | 两者可同时完整读写：先启动 Host，再用 `CINDY_HOST_API=http://127.0.0.1:3456` 启动桌面端（详见 [Electron 客户端模式](electron-client-mode.md)）。 |

---

## 常用参数与环境变量对照

| CLI 参数 | 等价环境变量 | 说明 |
| --- | --- | --- |
| `--lan` | `CINDY_HOST_BIND=0.0.0.0` | 监听所有网卡供局域网/内网访问；未传密码时自动生成 16 位随机密码 |
| `--bind <IP>` | `CINDY_HOST_BIND=<IP>` | 仅监听指定网卡 IP（非回环地址强制要求设置密码或可信 HTTPS Origin） |
| `--port <端口>` | `CINDY_HOST_PORT=<端口>` | 修改监听端口（默认 `3456`） |
| `--password <密码>` | `CINDY_HOST_WEB_PASSWORD=<密码>` | 开启网页密码登录（至少 8 位）；不设置时保持原一次性配对模式 |
| `--url <HTTPS地址>` | `CINDY_HOST_ALLOW_ORIGINS=<地址>` | 允许通过该精确 HTTPS 反代域名访问 |
| `--data-dir <目录>` | `CINDY_HOST_DATA_DIR=<目录>` | 指定要共享的数据目录（默认自动复用桌面客户端目录） |
| `--owner <ID>` | `CINDY_HOST_OWNER=<ID>` | 数据目录中存在多个账号库时显式指定要加载的账号 |
| `--region <global\|cn>` | `CINDY_HOST_REGION=<global\|cn>` | 选择国际版（默认）或中国版配置目录 |
| `--no-open` | — | 启动后不自动打开本机浏览器 |

---

## 后台常驻（Linux systemd 示例）

如果希望电脑开机后 Host 一直在后台运行、随时用另一台电脑打开网页即用，可在 `~/.config/systemd/user/cindy-host.service` 中配置环境变量（完整单元模板见 [systemd.md](systemd.md)）：

```ini
[Service]
Environment=CINDY_HOST_DATA_DIR=%h/.config/CindyGlobal
Environment=CINDY_HOST_BIND=0.0.0.0
Environment=CINDY_HOST_PORT=3456
Environment=CINDY_HOST_WEB_PASSWORD=请替换为至少8位强密码
```

修改后生效：

```bash
systemctl --user daemon-reload
systemctl --user enable --now cindy-host
```

> 切勿把包含真实密码的 unit 文件或脚本提交到任何 Git 仓库。

---

## 常见问题

1. **打开网页后提示需要配置供应商或看不到已有任务？**
   - 检查启动日志里显示的「配置目录」是不是你桌面客户端实际使用的目录（如 `~/.config/CindyGlobal` 或 `~/.config/Cindy`）；如不是，用 `--data-dir <目录>` 指定。
   - 若目录里有多个账号数据库文件（`cindy-*.db`），通过 `--owner <账号ID>` 指定具体账号。
2. **网页端能看到内容，但发送消息或改设置时提示被桌面占用？**
   - 说明本机还有一个独立运行的 Cindy 桌面客户端正在占用同一份数据目录。关闭独立桌面客户端后，Host 会自动解除只读保护，无需重启网页即可继续使用。
3. **局域网另一台电脑打不开 `http://<IP>:3456`？**
   - 确认启动时加了 `--lan`（或 `--bind <IP>`），并检查本机防火墙是否放行了对应端口（默认 `3456/tcp`）。
4. **如何让已登录的浏览器立即下线？**
   - 在网页端点击退出登录，或重启 Host（所有内存会话 Cookie 会立即失效）。
