# 云端 Cindy 官方 Discord 验收

代码级审查已完成，未实测，待同事实测。需要一套独立的 Cindy 测试账号和 Linux 云端设备、一台同账号的测试桌面，
一个从未关联 Cindy 官方 Discord 的非主力 Discord 用户，以及允许该用户添加 Cindy 应用的
测试服务器和频道。测试桌面可保持已有测试绑定，用另一个非主力 Discord 用户做前后对照。
验收使用已启用官方 `/discord` 的区域服务。无需个人机器人的 Bot Token。

部署前从 Host 实际读取的区域清单确认存在 `discordHookWsUrl`。缺失时 CLI 应显示类型化错误
`HOOK_ENDPOINT_UNAVAILABLE`（官方 Discord hook 端点未配置），停止验收并记录区域和候选版本，不要把它当作通用连接失败重试。CLI 只会在终端打印添加 Cindy 应用的链接，
测试者必须实际把应用添加到测试服务器；频道内能否直接 @ Cindy 还取决于官方应用安装时的默认频道设置。

1. 由验收负责人部署候选包。记录云端区域、设备身份和测试桌面的现有绑定。云端
   `cindy-host discord official list` 应显示 `disabled`，未授权时无官方 Discord 连接。
2. 授权人在云端交互终端运行 `cindy-host discord official connect`。重定向输出应在发起前被拒绝。
   用测试 Discord 用户按终端提示添加应用，将关联码私信给 Cindy，或执行 `/bind code:<关联码>`。
   先验证一次 `cindy-host discord official cancel`，再重新发起并关联。Host 收到本轮替换提示后
   会自动取消。若 Discord 提示替换已有绑定，停止该轮并回读原有绑定。连接中断时，Discord 可能在
   Host 收到提示之前就显示替换按钮，此时不要在 Discord 上确认。
   授权期间断线时，从本机用 `cindy-host discord official list` 查询恢复后的绑定。若本轮已关联，
   继续下一步。若重连确认未绑定并关闭连接，重新运行 `cindy-host discord official connect`，
   在 Discord 中提交新码。
3. 用 `cindy-host discord official list` 回读，看到 `authoritative: true` 后核对应用、用户和本轮
   `bindingId`。一次性关联码和添加应用链接只从发起授权的终端读取。检查列表、设置文件和日志，
   记录脱敏检查结果。
4. 关闭控制端，在 Discord 私信及测试频道各发一条测试消息（频道内直接 @ Cindy）。核对云端各
   建一个任务并收到一次回复。由验收负责人重启云端，再发一条消息核对既有绑定恢复。
5. 用 `cindy-host discord official remove <binding-id>` 解绑本轮确切 ID。回读状态，确认
   已断开且不再收发。重启后仍未绑定，测试桌面的原有绑定和路由与步骤 1 一致。

云端默认不发送每次重启、上下线或断开私信通知，避免后台维护和重启向主人重复刷屏；连接状态仍以
`cindy-host discord official list` 和任务收发为准。桌面设置保留原有通知偏好。

实测步骤见[IM 云上实测指南](im-cloud-acceptance-guide.md#官方-discord)。若服务在升级、hello、绑定或派发阶段拒绝身份，记录阶段和脱敏后的拒绝码并停止。派发前若服务端已拒绝
路由，使用服务侧可核实的结果。对 Host 上的跨应用或跨用户派发，核对拒绝回执与零任务写入。
