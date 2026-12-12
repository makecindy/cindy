# Device Link 撤销合同

`@cindy/maker-shared/device-link-revocation`（`src/deviceLinkRevocation.ts`）是 Desktop 设置写者、
Host 只读消费者和分享出站读取共用的撤销合同。模块只含纯函数，所有文件、网络和锁的 I/O 由调用方执行。

## 目标与映射

撤销目标是四类只读元组，规范键为 `JSON.stringify(target)`。owner 与 profile 不进键，由读取范围单独绑定。

| 目标 | 来源 | 影响范围 |
| --- | --- | --- |
| `['owner']` | 既有权威入口的 owner 级全局关闭，由该入口直接提供。换号不经此键，由 owner 和代次隔离 | 当前 owner 的全部出站请求。阶段 4 没有对应的设置开关，`closeControlSettingTarget` 只返回计数补丁。 |
| `['device', deviceId]` | `disabledControlDeviceIds` 中的规范物理设备 ID | 该设备，以及以它为 `hostDeviceId` 的全部分享。 |
| `['share', shareId]` | `disabledControlDeviceIds` 中的逻辑 `share:<id>` | 仅该分享。同一主机的其他分享不受影响。 |
| `['share-peer', shareId, hostDeviceId]` | 已鉴权的分享 host peer 发出的终止 `link-close` | 仅该 scoped peer 的内存关闭代次，不写设置。 |

`normalizeControlSettingTarget(raw, verify)` 只接受调用方核实过的物理设备 ID 或 `share:<id>`。
ID 必须是 1–256 字符、首尾无空白的字符串，否则返回 `null` 或抛 `TypeError`。

## 写入与持久计数

- `closeControlSettingTarget(settings, target)` 返回开关补丁和恰好一个关闭计数补丁。计数从已保存的正整数加一，
  缺失或非法时从 0 起算。开关补丁会去重，`['owner']` 没有开关补丁。
- 阶段 4 由 Desktop 现有设置写者按原格式只应用开关，并沿用原有关链与通知。持久计数补丁暂不落盘，
  要等获准的权威事务一并发布开关与计数。
- `recordAuthenticatedSharePeerClose(closeEpochs, peer, reason)` 只推进 `share-peer` 内存键，并返回新的 Map。
  `transport-timeout` 保留恢复语义，原样返回。该函数不触碰任何持久键。

## 读取时序

1. 调用方读取当前权威的已提交设置，读取过程不初始化、不修复、不删除文件，并带上实际 owner 和 profile 标识。
2. `captureRevocation(target, settings, scope)` 的判定顺序：
   - 设置不可用时返回 `unknown/settings-unavailable`；
   - owner 不一致时返回 `unknown/owner-changed`；
   - profile 不一致时返回 `unknown/profile-changed`；
   - 已提交关闭时返回 `closed`，`closedBy` 指明生效的设置目标；
   - 设置带 `evidence.format === 'revocation-counts-v1'` 的权威计数时返回 `current`，`stamp` 绑定 owner、profile、目标和下列计数：
     同账号设备读 `['owner']`、`['device', id]`；分享读 `['owner']`、`['device', hostDeviceId]`（物理映射）、`['share', shareId]`，
     另加调用方传入的 `closeEpochs` 中该 `share-peer` 的内存关闭代次；
   - 该格式下缺键按 0 计；计数不是非负安全整数或 `counts` 不是对象时返回 `unknown/evidence-invalid`；
   - 其余情况（含旧格式与未知格式）返回 `unknown/evidence-unavailable`。
3. 首发、重送、续发前和消费结果前，用当前权威状态调用 `assertRevocationCurrent(capture, settings, scope, closeEpochs)`。
   任何非 `current` 的捕获、或 `stamp` 变化（关→开推进了计数、降级到旧格式、scoped close）都抛 `DeviceLinkRevocationError`。
   重新读到关闭时，错误优先携带关闭捕获。

阶段 4 生产不提供权威计数。开启值无法证明捕获之后没有发生过关→开，因此生产从不返回 `current`；
测试装配经 Host 的 `revocationEvidence` 端口注入计数，验证 `current` 路径。

## Host 消费方式

`createHostDeviceLink` 的 `settingsAuthority` 缺省为 `'host'`，行为与此前一致。设为 `'desktop'` 时：

- 撤销捕获只经 `inspectDeviceLinkSettings` 读取，并以构造时的 owner 键和 profile 目录物理身份（路径、dev、ino、birthtime）
  作为读取范围；
- `device-link.ts` 其余读取仍用 `readDeviceLinkSettings`。此模式下不可读文件照样保留，不会 unlink；
- 文件缺失或损坏时撤销捕获按 unknown 处理，不删除、不修复，原字节保留；
- owner 代次变化（包括 A→B→A）或 profile 目录被替换时，结果为 unknown；
- `/remote` 的 enable、disable、agent-net-on/off、revoke、ssh-access-on/off/default 在 owner 校验之后、
  任何写入、同步、rejoin 或网络请求之前返回 `PRECONDITION_FAILED`（「请在 Desktop 处理此设置」）；
  设置存储的写方法同样拒绝。

生产 Host 暂不启用 `'desktop'`。

## Host 出站读取

`invokeGuardedDeviceRead({ peer, channel, args, flightKey, revocationStamp, signal, assertCurrent })` 是 B/G 共用的受守卫读取：

- 首次发送、SDK 重送和消费结果前都调用 `signal.throwIfAborted()` 与调用方的同步 `assertCurrent`；
- 冷链路按 `[owner, hold 代次, 关闭代次, revocationStamp, flightKey]` 划分单飞，`revocationStamp` 精确比较，
  权限世代不同的请求即使 `flightKey` 相同也不合并；建链至少需要一名仍有效的等待者；
- 关闭代次对同账号设备取已鉴权 `link-close` 计数，对分享 host peer 取 `share-peer` 内存关闭代次；
- 通道白名单、参数与结果校验、成员授权和失败刷新归调用方。

同账号目录沿用 `invokeGuardedProviderCatalog`，传入键仍为 `JSON.stringify([peer, holdGeneration, deviceAccessGeneration, linkCloseEpoch ?? 0])`，
缺省 hold 代次编码为 `null`。`'desktop'` 模式下额外要求设备捕获为 `current`，并以其 `stamp` 作为 `revocationStamp`；缺省模式传空串。

`invokeGuardedAgentStatus` 只在 `'desktop'` 模式、捕获为 `current`、且本次接受的链路（同一连接、连接代次与链路代次）声明
`agent-status-binary-only-v1` 时发送 `maker:agent:status` 的 `[agentKind, { binaryOnly: true }]`；其余情况不发状态查询。

关闭登记：来自 scoped peer 的 `link-close` 只有在来源解码为分享 host peer、该 peer 此前在本实例接受过链路、
且 `receivedShareHost(shareId)` 返回相同的 `hostDeviceId` 时，才调用 `recordAuthenticatedSharePeerClose`；
`transport-timeout`、guest 角色、未接受过链路或主机不符的帧不登记。scoped peer 的通用 push 仍不分发。
生产 Host 不装配 `revocationEvidence` 与 `receivedShareHost`。
