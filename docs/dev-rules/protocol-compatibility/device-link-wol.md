# 同局域网代理 WOL 远程唤醒与电源闭环（2026-12-03，提案，待维护者确认）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

新增同账号 invoke channel `device-link:wol:wake:v1`（`packages/device-link/src/wol.ts`），登记在
`REMOTE_INVOKE_ALLOWLIST` 与 `INVOKE_TIMEOUT_OVERRIDES_MS`（15 秒），不进入共享任务访客或供应商
分享白名单；Desktop 与 Node Host 的 `dispatch.ts` 均以 `isSameAccountController(src)` 拒绝非同账号来源
并返回 `CHANNEL_NOT_ALLOWED`。

## 请求与响应形状

- `{ op: "profile" }`：返回本机过滤后的物理私有 IPv4 局域网网卡列表（`mac`、`broadcastAddress`、
  `subnetCidr`，已排除回环、链路本地、公网、隧道、VPN、容器与虚拟网卡）及 `remotePowerEnabled`。
  **必须具备绑定到当前账号隔离桶与已认证设备身份（`src` `deviceId`）的独立代理授权**（本机
  `device-link-settings.json` 中的 `wolTrustedProxyDeviceIdsByAccount`，以 `hashWolAccountScope`
  分桶，默认空 fail-closed，切换账号后自动隔离且默认拒绝，不信任客户端自报的 `platform` 字段；
  未获授权的同账号设备一律返回 `[WOL_PROFILE_FORBIDDEN]`，仅允许调用脱敏 `op: "probe"` 摘要）。
  落盘于账号隔离的 `<userData>/device-link-wol-registry.json`（POSIX 权限 `0600`）；批次选定时捕获
  设备代次并登记活跃同步集合，权威目录读取与除名独立于服务共享的 4 路 `op: "profile"` 并发队列
  执行（多批重叠同步共享同一 4 路上限且不会被挂起的同步吞掉），Desktop 后台重连目录刷新与 IPC
  目录刷新共用逐设备 presence 新鲜度与控制证据判定（不因旧目录行覆盖更新的实时启用 presence），
  并在通过账号、序号、完整性及 `Array.isArray(result.devices)` 校验后提交成员更新；档案记录按所属
  目录范围（`directoryScopes`：官方目录 `'official'`、自建中转 `'relay:<hash>'`；历史遗留或
  `encryptedOnly` 传输子集同步档案不写来源标签）裁剪——快照同时区分设备行来源 `directoryScope` 与是否足以裁剪 `pruneAuthoritative`（部分、过期或 `encryptedOnly` 快照保留来源以绑定在途唤醒、但不执行裁剪；无来源快照遇到任意权威目录除名时在 `beforeSend` 取消发送）；最新、完整且新鲜的目录（`!partial && !stale && isLatestDirectorySnapshot`，非 `encryptedOnly`，含显式 `devices: []`）仅按自身覆盖范围裁剪对应目录的档案并只递增同目录代次（失效同目录的在途同步与在途唤醒，不递增全局代次，避免 A 目录除名误丢 B 目录正在返回的有效档案；在途同步与唤醒登记均绑定独立请求令牌，旧账号请求退出绝不误清切账号后的新请求登记），保留本次目录覆盖不到的其他中转档案与来源未知的旧档案；`op: "profile"` / `wake` 仅将完整新鲜的**全账号官方目录**（`accountDirectory`）的缺席视作账号外除名，自建中转、`encryptedOnly`、部分、过期、被取代或未就绪目录遇缺席代理/目标时返回可重试的 `[WOL_UNAVAILABLE]` 而非触发清档的 `[WOL_PROFILE_FORBIDDEN]`；删除设备、同目录范围权威除名（含首次尚未落盘的在途同步与权威空目录）、切换账号、Desktop 与 Node Host 收到已认证的在线禁用 presence 或目录明确在线禁用（与控制路径瞬时不可达严格分离，不因 UI 投影 `controlAvailable === false`
  误删）、或目标机在后续同步中显式拒绝（`WOL_PROFILE_FORBIDDEN` / `WOL_ACCESS_REVOKED` /
  `ACCESS_REVOKED` / `REMOTE_DISABLED`）时立即跨范围清理缓存与持久化档案（含来源未知旧档案）并使等待槽位及在途同步/唤醒
  失效（注册表严格区分文件不存在、成功读取与读取失败：读/写/重命名失败时进程内立即写入撤权墓碑
  阻止后续 `probe`/`wake` 读取旧档案、对连续目录刷新累计待落盘除名集合防止旧档案跳过同步复活、
  显式返回 `persisted: false` 且绝不以空回退覆写其他账号记录，待后续成功读取后合并删除；目标正常
  离线或瞬时超时仍保留缓存，确保离线唤醒可用）；原始 MAC 与局域网 IP 不写入公开／上报日志，不返回给
  移动端、渲染层或 Agent。
- `{ op: "probe" }`：只返回代理端本机私有子网 `selfSubnets`、当前账号内已登记且处于同一私有子网的可唤醒
  `wakeableTargets: [{ deviceId, subnetCidrs, updatedAt }]` 及 `remotePowerEnabled`，不含任何原始 MAC。
- `{ op: "wake", targetDeviceId, port?: 7 | 9 }`：只接受已登记设备 ID，协议层显式拒绝携带任意 `mac`、
  `broadcastAddress` 或 `subnetCidr` 字段的请求。代理端逐项核验：① `targetDeviceId` 属于当前账号已登记
  非手机设备；② 账号隔离持久化库中存在该设备已验证的合法单播 MAC（排除全零、广播与多播 MAC）；③ 目标
  至少一个网卡与代理端当前活跃物理网卡位于同一 RFC1918 私有 IPv4 子网；④ 通过防滥用频控（单目标 10 秒冷却
  且 5 分钟最多 5 次；单控制端 5 分钟最多 10 次；在 UDP 发送前同步占槽，防止并发绕过）；⑤ 在每个 UDP
  socket `bind` 完成之后、`socket.send` 之前最后一次复核控制端授权、账号范围、目标代次/有效档案与服务存活
  状态，一旦失效立即关闭 socket 且不发包。通过后构造标准 102 字节 UDP 魔术包（`6x 0xFF + 16x MAC`）向匹配
  子网的定向广播地址发送（默认 UDP 9 端口）。目标已在线时幂等返回 `alreadyOnline: true`、`packetsSent: 0`。
- `{ op: "power", action: "sleep" | "restart" }`：默认关闭。目标电脑须由本机用户在「设置 → 通用 → 离开电脑时」
  中显式开启 `remotePowerControlEnabled`（默认 `false`），否则返回 `[WOL_POWER_CONTROL_DISABLED]`；控制端
  发起前须做二次确认，执行侧带 30 秒频控。延迟执行前再次复核开关、控制端授权与账号状态，并在关开关、撤权、
  切账号或停止 Host 时立即取消待执行动作。

## 旧端降级与自建中转

- 旧代理端无此 channel，按既有 allowlist 返回 `CHANNEL_NOT_ALLOWED`（消息含 `not allowed remotely`）或
  `UNSUPPORTED_CAPABILITY`。Desktop、Mobile 与 Agent 工具仅对通道未登记/能力不支持映射为
  `WOL_PROXY_UPDATE_REQUIRED`，不将传输策略或权限拒绝（如 `Encrypted transport required`、`Untrusted transport mode`、
  `Transport disabled by current host policy`）误判为代理端版本过旧。Desktop 与 Node Host 共用的 `wolServiceCore`
  （`syncOnlinePeers` / `getControllerStatusSnapshot` / `wakeTargetFromController` / `requestRemotePowerFromController`）
  以及 Mobile `wolStore` 按对端链路代次与观测到的 `appVersion` 对 `WOL_PROXY_UPDATE_REQUIRED` 做有界内存负缓存，
  避免每轮目录刷新或状态探测反复向旧端发送被拒请求，同时保持 `outdatedProxyDeviceIds` 与 `proxyUpdateRequired`
  语义不变；对端离线、链路重置、版本变化、本机断连或切账号时清除该负缓存并重新探测一次（不清除已落盘的 MAC/子网档案）。
- 复用既有 `invoke` / `invoke-result` 帧，不新增 relay 帧 `kind`、顶层字段或能力协商变更。官方中转与已部署
  自建中转（`packages/device-link-relay`）均按既有通用转发透传，无需升级中转程序或修改服务端。
- 回归覆盖：`packages/device-link/src/__tests__/wol.test.ts`、`apps/desktop/src/main/device-link/__tests__/wolService.test.ts`、
  `apps/mobile/src/__tests__/wolStore.test.ts`、`packages/lizi-mcps/src/__tests__/listMachinesTool.test.ts`，以及
  `@cindy/device-link-relay` 单测与 `interop` 互通测试。真实局域网物理机休眠后的硬件 WOL 唤醒需另行实机验收。
