# 远程任务的本地网页转发（`device-link:web-tunnel:v1`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- 新增同账号普通通道 `device-link:web-tunnel:v1`：`authorize {sessionId, host, port, pluginPreview?}`、`open {grantId, tunnelId}`、`write {tunnelId, seq, data}`、`read {tunnelId, offset}`、`close {tunnelId}`、`release {grantId}`，回包依次为 `{grantId, linkedOrigins?}`、`{tunnelId}`、`{seq}`、`{offset, data, eof}`、`{closed: true}`、`{released: true}`。`host` 只接受 `localhost` 与 `127.0.0.1`；连接帧的编号、分块、重放与确认规则同 [SSH 隧道](ssh-device-tunnel.md)，两者共用 `tunnelStreams.ts`。
- `open` 只接受 `grantId`，不接受主机或端口。端口由被控端在 `authorize` 时核验：任务仍打开，普通链接要求任务不在 SSH 主机上运行且地址出现在该任务未回退的用户或助手消息中。插件预览要求该地址仍有登记。两种授权均要求端口不属于 Cindy 且本机环回地址有服务应答。`localhost` 先连 `127.0.0.1` 再连 `::1`。每次 `open` 与每 30 秒复核任务和端口归属。
- 端口归属的判断范围是当前进程及其代理线程监听的端口，加上 Cindy 管理的浏览器调试端口段；其他 Cindy 子进程的端口不在此列，仍受各自的访问凭证保护。
- 准入沿用普通同账号通道：远程控制开启、未撤销、非手机、非共享任务访客。旧被控端返回 `CHANNEL_NOT_ALLOWED`，控制端提示更新对方的 Cindy，不回退到其他通道。
- 每台控制端最多 12 个端口、32 条连接，被控端全机最多 64 条连接。旧被控端仍按 4 个端口、16 条连接和全机 32 条连接执行，超出时回 `WEB_TUNNEL_LIMIT`，控制端先让出最早的页面再重试；经中转时每台控制端限 1 MiB/s，直连不限速。任务归档或删除、断链、撤销、远程控制关闭、30 分钟无数据时回收，结果不进远程调用结果缓存。
- 错误码为 `WEB_TUNNEL_UNAVAILABLE`、`WEB_TUNNEL_INVALID`、`WEB_TUNNEL_TASK_UNAVAILABLE`、`WEB_TUNNEL_RUNS_ELSEWHERE`、`WEB_TUNNEL_NOT_IN_TASK`、`WEB_TUNNEL_PORT_BLOCKED`、`WEB_TUNNEL_UNREACHABLE`、`WEB_TUNNEL_LIMIT`、`WEB_TUNNEL_CLOSED`；未知码按不可用处理。
- 控制端的入口（`webGateway.ts`）只监听 `127.0.0.1` 的临时端口，用随机的 `*.localhost` 主机名隔离 Cookie 与同站请求；系统无法解析该名称时改用 `127.0.0.1`，并只转发该网站自己设置过的 Cookie。一次性地址换取 `HttpOnly; SameSite=Strict` Cookie，之后每个请求都核对 `Host`、`Origin`、`Sec-Fetch-Site`，WebSocket 必须带本页 `Origin`。跳转到其他本地端口会被拦下，不会落到控制端自己的端口。
- 插件预览登记（`pluginPreviewAddresses.ts`）：`cindy.preview` 校验通过后，被控端按任务记下 `url` 的源和 `linkedOrigins`（同一页面还会用到的本机源，最多 3 个，均须命中 `preview.hosts`）。登记只在内存里，账号切换、插件停用或白名单不再允许时立即失效，每次 `open` 与每 30 秒复核。登记过的地址不受「任务在 SSH 主机上运行」限制，因为插件服务就在被控端本机。
- 插件预览在 `authorize` 中带 `pluginPreview: true`，新被控端返回 `linkedOrigins`（无附加地址时返回空数组）。预览和任务链接对同一地址各自授权，续期保留原来的授权类型。旧控制端省略该字段，继续按任务消息授权。旧被控端忽略请求字段且不返回 `linkedOrigins`，控制端因此拒绝按此方式打开预览，旧式插件卡片仍可使用其原有预览入口。控制端逐个授权附加地址并各开一个入口，组成一组，同时建立和结束，一律使用随机 `*.localhost` 主机名。
- 组内主页面的校验不变。其余入口供页面内嵌，沙盒 iframe 的源是 `null`，带不上 `SameSite=Strict` Cookie，因此改为核对不可猜的 `Host`，且 `Origin` 只能缺省、为 `null` 或属于本组。
- 组内每个上游请求带 `X-Cindy-Linked-Origins`，值为 JSON `{"<被控端源>": "<控制端源>"}`，含主页面自身；浏览器自带的同名请求头会被去掉。网站据此生成页面链接、CSP 与 `frame-ancestors`。入口只改写 `Origin`、`Referer`、`Location` 与 `Access-Control-Allow-Origin`，不改写响应正文。组内代理响应统一设置 `Referrer-Policy: no-referrer`，覆盖上游的同名策略。
- 插件预览入口在断链后保留，单源与多源预览恢复后遇到 `WEB_TUNNEL_CLOSED` 时都重新 `authorize`。断链期间的 `text/event-stream` 请求直接断开，让页面自行重连。重新授权被拒时关闭预览及其关联入口。普通任务链接仍随断链结束。
- 不新增 relay 帧、Agent-Net 流类型或数据库迁移，自建中转按原通道透传。
