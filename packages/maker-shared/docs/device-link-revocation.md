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
   - 其余情况返回 `unknown/evidence-unavailable`。
3. 首发、重送、续发前和消费结果前，用当前权威状态调用 `assertRevocationCurrent(capture, settings, scope)`。
   任何非 `current` 的捕获都抛 `DeviceLinkRevocationError`。重新读到关闭时，错误优先携带关闭捕获。

阶段 4 不持久化撤销证据。开启值无法证明捕获之后没有发生过关→开，因此从不返回 `current`，
`current` 变体只作为后续包的合同保留。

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
