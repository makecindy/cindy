# SSH 终端经设备连接隧道（`device-link:ssh-tunnel:v1`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- 被控端的 SSH 访问状态（`device-link:ssh-access:v1` 的回包）仅在 `endpoint` 存在时追加可选 `transports: ['tunnel']`；解析只认 `'tunnel'`，其余值或非数组一律忽略。旧控制端忽略该字段；新控制端遇到不声明它的旧被控端，在没有地址可达时仍按原逻辑记为 `blocked: 'UNKNOWN'`。
- 新增同账号普通通道 `device-link:ssh-tunnel:v1`：`open {tunnelId}`、`write {tunnelId, seq, data}`、`read {tunnelId, offset}`、`close {tunnelId}`，回包依次为 `{tunnelId}`、`{seq}`、`{offset, data, eof}`、`{closed: true}`。`tunnelId` 由控制端生成（16–64 位 `[A-Za-z0-9_-]`），`data` 为严格 Base64，单条不超过 32 KiB 原始字节；错误码为 `SSH_TUNNEL_UNAVAILABLE`、`SSH_TUNNEL_INVALID`、`SSH_TUNNEL_LIMIT`、`SSH_TUNNEL_CLOSED`。
- 被控端（Desktop 与 Node Host 共用 `sshTunnelTarget.ts`）沿用 SSH 访问的准入：同账号、非手机、远程控制开启、未撤销，且该设备已登记密钥并仍在 SSH 访问范围内；只连本机 `127.0.0.1` 上 sshd 的端口，不接受请求给出的主机或端口。每台控制端最多 4 条、全机最多 16 条；未读下行达 1 MiB 时暂停读 sshd。`write` 的 `seq` 严格递增，重放旧序号只确认不重写，跳号即关闭；`read` 用 `offset` 确认已收字节，未确认部分可重读，无数据时最多挂起 10 秒后返回空。2 分钟无读写、断链、撤销、SSH 访问或远程控制关闭时关闭隧道，结果不进远程调用结果缓存。
- 整条通道走普通优先级；`read` 与 `close` 不占控制端排队名额，`read` 记为长轮询并可在会话重置后重放。控制端先走原有直连探测，只有在没有地址可达且被控端声明 `tunnel` 时才在 `127.0.0.1` 的临时端口开本地转发，SSH 配置写 `HostName 127.0.0.1`、`Port <本地端口>`，主机密钥固定项与直连一致。重启后优先复用原端口，被占用时改写主机条目；设备离开就绪状态即停止转发。不新增 relay 帧、Agent-Net 流类型或数据库迁移，自建中转按原通道透传。
