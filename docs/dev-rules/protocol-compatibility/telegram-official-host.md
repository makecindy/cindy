# 自用 Host 的官方 Telegram 状态与本机授权

Node Host 以已验证的账号和设备身份连接现有 Telegram hook 服务。它使用所在区域的端点清单及桌面共用的
hello、welcome、绑定、派发和终稿帧。Node Host 仅使用本机服务持有的账号凭据，未知区域端点按不可用处理。

同账号控制端沿用 `device-link:telegram:status`。可选字段 `official` 只含 `enabled`、
`status`、`bindingState`、`available` 四项。手机的设备详情从 `teammates` 集合的
`management:settings` → `caps` 读同一份状态，另带按控制端语言选择的本机管理提示。
旧端可省略两个可选字段。个人 bot 的状态和下线语义照旧。新字段经现有同账号、远程控制开关、
撤权和范围检查，通用中转按原样转发，沿用现有帧和通道。
官方授权、取消和精确解绑都在本机进行。浏览器和远程控制端无此写入口，CIS 专用通道仍按原准入。
控制端回包中没有链接、尝试号、绑定号和身份凭据。

初次 HTTP 401 触发一次刷新。刷新暂时失败沿用当前连接的退避。成功刷新后再次收到 401、升级收到 403 或
hello 收到 4001 时，才记录脱敏阶段和拒绝码并停下该连接。已绑定的用户纠正身份后可在本机重新上线。
普通来信附件写入当前账号的 IM 附件目录，随对应任务删除。

桌面沿用 Telegram 设备列表的原有读取。手机只在已选设备可控制且设备详情获得焦点时读取，
连接或页面恢复会重新读取，离开页面即停止，无定时轮询。

回环用例走正式 Host Device Link 和两类现有控制端接线。官方授权与任务另由 Native CLI、
本地 Host HTTP、真实回环 WebSocket 和当前账号数据库联验。实机步骤见
[云端官方 Telegram 验收](../../host/telegram-official-acceptance.md)。
