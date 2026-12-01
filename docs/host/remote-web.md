# 从其他设备使用无头 Host 网页客户端

> 想用一条命令直接启动并复用桌面客户端配置（支持局域网 IP + 密码登录或 HTTPS 域名 + 密码登录），请优先看 [一键启动 Cindy Host 网页端](quick-start-web.md)。

Host 可以在没有桌面环境的 Linux 上运行。网页客户端由 Host 本身提供；远程连接通过 TLS 反向代理转发到 Host 的 loopback 端口。Host 仍只监听 `127.0.0.1:3456`，远端浏览器需要一次性配对或已配置的网页访问密码，不能匿名访问任务数据。

## 配置

先按 [Linux 发布包](README.md#linux-发布包) 或 [快速开始](README.md#快速开始)准备 Host 和网页构建产物，再配置反向代理。下面是 Caddy 示例，Caddy 负责 HTTPS：

```caddyfile
cindy.example.com {
    reverse_proxy 127.0.0.1:3456
}
```

在 Host 的 systemd 用户单元 `[Service]` 中增加精确的公开 origin：

```ini
Environment=CINDY_HOST_ALLOW_ORIGINS=https://cindy.example.com
```

Host 对配置的 HTTPS origin 自动使用 `Secure` 会话 Cookie。只配置自有域名，并限制代理/防火墙的访问范围；建议通过 VPN 或代理的访问策略限制使用者。不要把 Host 端口直接开放到公网。修改配置后运行 `systemctl --user daemon-reload && systemctl --user restart cindy-host`。

`CINDY_HOST_ALLOW_ORIGINS` 接受逗号分隔的精确 HTTPS origin，例如 `https://cindy.example.com,https://cindy-alt.example.com`；不接受路径、通配符或 HTTP。浏览器的 Host 与 Origin 都必须符合配置。未配对的请求仍不能读取 Host 数据。

## 配对远程浏览器

在 Host 仓库工作目录运行下面命令。它使用该 profile 的本机 bearer token 向 loopback Host 请求一个 60 秒、只能兑换一次的配对码，然后只在终端打印带 fragment 的 HTTPS 配对链接：

```bash
pnpm host:open -- --url https://cindy.example.com
```

把终端链接通过可信方式发给要使用的设备并尽快打开。不要把链接写入工单、聊天记录或长期 shell 日志。浏览器兑换后会得到 12 小时的 `HttpOnly; Secure; SameSite=Strict` Cookie；配对码位于 URL fragment，不会随 HTTP 请求发送给代理。

在 Host 本机使用 `pnpm host:open` 的原行为不变：它打开本机浏览器，也不会把配对链接打印到 stdout。`--url` 仅接受 HTTPS origin（本机 loopback 可用 HTTP 进行开发验证）。

## 验证

```bash
curl -fsS https://cindy.example.com/health
```

网页入口会显示 Cindy Host 的连接页；未配对时 `/api` 请求返回 `401`。成功配对后，浏览器可以打开现有网页客户端并使用其支持的 Host 功能。当前这是基础网页版，不代表桌面完整功能已迁移到 Host；功能边界见[阶段路线](headless-runtime-plan.md)。
