# 远程任务的本地网页转发（`device-link:web-tunnel:v1`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- 新增同账号普通通道 `device-link:web-tunnel:v1`：`authorize {sessionId, host, port}`、`open {grantId, tunnelId}`、`write {tunnelId, seq, data}`、`read {tunnelId, offset}`、`close {tunnelId}`、`release {grantId}`，回包依次为 `{grantId}`、`{tunnelId}`、`{seq}`、`{offset, data, eof}`、`{closed: true}`、`{released: true}`。`host` 只接受 `localhost` 与 `127.0.0.1`；连接帧的编号、分块、重放与确认规则同 [SSH 隧道](ssh-device-tunnel.md)，两者共用 `tunnelStreams.ts`。
- `open` 只接受 `grantId`，不接受主机或端口。端口由被控端在 `authorize` 时核验：任务仍打开、不在 SSH 主机上运行、地址出现在该任务未回退的用户或助手消息中、端口不属于 Cindy，且本机环回地址有服务应答。`localhost` 先连 `127.0.0.1` 再连 `::1`。每次 `open` 与每 30 秒复核任务和端口归属。
- 端口归属的判断范围是当前进程及其代理线程监听的端口，加上 Cindy 管理的浏览器调试端口段；其他 Cindy 子进程的端口不在此列，仍受各自的访问凭证保护。
- 准入沿用普通同账号通道：远程控制开启、未撤销、非手机、非共享任务访客。旧被控端返回 `CHANNEL_NOT_ALLOWED`，控制端提示更新对方的 Cindy，不回退到其他通道。
- 每台控制端最多 4 个端口、16 条连接，被控端全机最多 32 条连接；经中转时每台控制端限 1 MiB/s，直连不限速。任务归档或删除、断链、撤销、远程控制关闭、30 分钟无数据时回收，结果不进远程调用结果缓存。
- 错误码为 `WEB_TUNNEL_UNAVAILABLE`、`WEB_TUNNEL_INVALID`、`WEB_TUNNEL_TASK_UNAVAILABLE`、`WEB_TUNNEL_RUNS_ELSEWHERE`、`WEB_TUNNEL_NOT_IN_TASK`、`WEB_TUNNEL_PORT_BLOCKED`、`WEB_TUNNEL_UNREACHABLE`、`WEB_TUNNEL_LIMIT`、`WEB_TUNNEL_CLOSED`；未知码按不可用处理。
- 控制端的入口（`webGateway.ts`）只监听 `127.0.0.1` 的临时端口，用随机的 `*.localhost` 主机名隔离 Cookie 与同站请求；系统无法解析该名称时改用 `127.0.0.1`，并只转发该网站自己设置过的 Cookie。一次性地址换取 `HttpOnly; SameSite=Strict` Cookie，之后每个请求都核对 `Host`、`Origin`、`Sec-Fetch-Site`，WebSocket 必须带本页 `Origin`。跳转到其他本地端口会被拦下，不会落到控制端自己的端口。
- 不新增 relay 帧、Agent-Net 流类型或数据库迁移，自建中转按原通道透传。
