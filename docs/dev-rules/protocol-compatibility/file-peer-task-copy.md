# 任务复制附件经 file-peer 通道（`purpose: 'task-copy'`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- `device-link:file-peer` 的 `caps` 与 `stream-open` 请求可追加可选字段 `purpose: 'task-copy'`。`parseFilePeerRequest` 只保留这个精确值，其余值或类型一律丢弃。`offer` 的 `purpose` 仍只认 `'plugin-package'`。
- 不带 `purpose` 的 `caps`、`stream-open` 与所有其他动作，回复和分派都与改动前一致：
  - Node Host 有插件包通道时，交给插件包通道；没有时报 `FILE_PEER_UNAVAILABLE`。
  - 手机端仍看不到 `attachments` 与 `streamTransport`，继续回退加密媒体通道。
  - 桌面端插件远程安装仍按 `pluginPackages` 走 `offer`。
- Node Host 只在请求带 `purpose: 'task-copy'` 时：
  - 回任务附件能力，即 `purpose: 'task-copy'`、`attachments`、`streamAttachments`、`streamTransport`、`verifiedDiscard`、`taskAttachmentMaxBytes`；
  - 开任务附件租约。

  后续的 `stream-rpc`、`attachment` 与 `close` 按连接归属分派。准入仍限同账号普通控制端、远程控制开启、未撤销。自建中转配置为 `unreadable` 时一律拒绝；带直连偏好的请求仍拒绝；自建中转配置为 `active` 时，只有对应当前活动中转的 Host 私有加密通道在线且目标设备在线才放行，仅加密偏好由该私有加密通道满足，官方 Agent-Net 线路不参与。
- Node Host 在自建中转配置为 `active` 时，维护一条到当前活动中转的 Agent-Net 连接，供任务复制附件使用：
  - 连接前核对凭据存储中的身份：根公钥必须等于活动配置的 `ownerPublicKey`，网络编号必须为 `private:<relayId>`，证书设备编号、账号主体、角色和有效期必须匹配当前 Host 与活动配置，中转地址不得是官方 Agent-Net 地址。旧式中转配置或缺少 `agentNet` 身份时继续拒绝。
  - 连接使用 `udp: false`、`lanDiscovery: false`，发送 `hello` 时声明 `remoteControlEnabled: false`，任务附件流量只走 `AgentNetSessionLinks` 的会话帧，不改变现有 `FILE_PEER_CHANNEL` 负载。
  - 入站只接受同账号普通设备的会话 `link-open` 与任务复制 `FILE_PEER_CHANNEL` 请求（`caps`、`stream-open` 需带 `purpose: 'task-copy'`）；其他频道或插件包请求返回 `CHANNEL_NOT_ALLOWED`。
  - 同一私有身份建立第二条连接时替代第一条；Desktop 占用 Host 配置或 Host 委托给守护进程、配置、账号或设置变化时关闭本地通道；断线后按退避间隔重连。
- 上传和清理开始时固定线路（官方或 Host 私有自建中转）。固定线路后的 `caps`、`stream-open`、`stream-rpc`、`attachment`、取消与 `close` 全部走该线路；线路切换、停用或通道断开时返回 `MIGRATION_RELAY_BLOCKED`（网络断开为 `MIGRATION_DISCONNECTED`），不回退到官方线路。
- 接收端在租约中记录来源线路，拒绝跨线路的 `stream-rpc`、`attachment` 与 `close`；自建中转配置为 `active` 时拒绝从官方线路到达的任务附件请求。
- 桌面端任务复制发送附件时，`caps` 与 `stream-open` 都带这个字段：
  - 收到带同一 `purpose` 的回复，才按任务附件处理。这时忽略 `pluginPackages`、只走 `stream-open` 流，上传结束、失败或取消都关闭连接并释放 Node Host 租约，其他文件流量不复用这条连接。
  - 回复同时声明 `streaming` 与 `streamTransport` 就走流，不要求先有 Agent-Net 会话：有会话时经会话，没有时经普通 Device Link `invoke` 承载 `stream-rpc`。两者都没有才回退 relay-OSS。
  - 回复不带 `purpose` 时，完全沿用原判断：桌面到桌面照旧，遇到 `pluginPackages` 就回退 relay-OSS。
  - 每个文件发送前，先用带 `purpose` 的 `caps` 读出 Node Host 声明的 `taskAttachmentMaxBytes`，按它切分片段；超限片段不开租约。回复不带 `purpose` 时，片段大小照旧。
  - 任务复制的失败退避单独计算，和同一对端的普通文件读取、插件安装互不影响。
- 旧端降级：
  - 旧桌面端和旧 Node Host 会丢弃这个字段，按原样回通用能力。新桌面端发往旧 Node Host 时回退 relay-OSS，结果和今天一样被拒。
  - 旧桌面端不带 `purpose`，发往新 Node Host 时拿到的仍是插件包能力或 `FILE_PEER_UNAVAILABLE`，回退 relay-OSS。Node Host 不留文件、不开租约。
- 发布顺序：两端各自发布即可，没有先后要求。
- 不新增 relay 帧、Agent-Net 流类型或数据库迁移：
  - 自建中转按原样透传 `invoke` 的 `payload`（`packages/device-link-relay/src/hub.ts` 的转发），不做字段级校验；
  - 共享 invoke 策略只看 `action`，不看 `purpose`。
  - Host 私有自建中转通道复用现有 Agent-Net 会话帧，不增加线上协议字段；收发两端 Host 都需支持该通道，旧 Host 未建立私有通道时在自建中转 `active` 下仍按拦截处理，不改走官方线路。
- 回归入口：
  - Host `apps/host/src/device-link/taskCopyPeerAttachmentCore.test.ts`：无插件包通道，用真实桌面端发送端；并通过真实自建 Agent-Net 中转覆盖上传/校验/清理、身份校验失败、途中切换/停用/断开、取消清理、接收端拒绝官方线路与私有通道频道限制；
  - Host `apps/host/src/plugins/remote-management.test.mjs`：有插件包通道，Agent-Net，插件安装与任务附件并行；
  - Desktop `task-migration/__tests__/service.test.ts`：`sendPart` 带 `purpose`，取消能打断分片上限探测；
  - Desktop `device-link/__tests__/filePeer.test.ts`：建流后被拒的任务附件连接会释放，紧接着的插件上传照常；
  - device-link `__tests__/filePeer.test.ts`：解析。
