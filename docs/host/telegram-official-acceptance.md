# 云端 Cindy 官方 Telegram 验收

代码级审查已完成，未实测，待同事实测。使用隔离 Linux 测试实例、开发版桌面和 iOS 模拟器。请授权人准备一个独立的 Telegram 测试账号，对应的
Cindy 测试设备须已登录。个人机器人的 BotFather 令牌不用于本场景。

1. 由验收负责人部署和重启候选包。先只读核对测试机登录态、设备 ID 与账号设备目录。确认该设备身份独立，
   核对既有绑定 ID 和工作电脑归属作为前后对照。用 `cindy-host telegram official list` 读本机状态。若本机
   或测试 Telegram 账号已有其它绑定，停在此处。
2. 授权人在测试机的交互终端执行 `cindy-host telegram official connect`，仅在本人终端打开命令给出的
   一次性 Telegram 链接并点击 **Start**。绑定 token 位于链接的 `start` 参数中，不要手工改写或复制到聊天。
   官方连接若触发替换，Host 会自动取消本轮，终端会显示绑定未完成的失败结果；不要在 Telegram 侧重复确认。
   未完成时可用 `cindy-host telegram official cancel` 取消。链接只在授权人的终端呈现。
3. 回读 `cindy-host telegram official list`，记录本轮确认的绑定 ID。用开发桌面打开「Telegram → 我的其他设备」，
   用模拟器打开同一目标的设备详情。两边应显示「Cindy 官方 · 跟随本机启停」和相同连接状态。旧端省略官方状态。
   对照远程状态与服务日志，确认没有一次性链接或
   账号凭据。若服务端在 welcome、绑定或派发拒绝设备，记录阶段和脱敏拒绝码后停下。
4. 由验收负责人从测试 Telegram 账号发一条短消息。核对同一回合收到回复，Host 本机工作记录只新增
   一次。关闭控制端再发一条核对常驻。可在本机用 `cindy-host telegram official offline` 暂停接收、用
   `cindy-host telegram official online` 恢复同一绑定。由验收负责人重启测试机服务，确认本机仍显示已绑定，再发消息验证恢复。
5. `cindy-host telegram official remove <binding-id>` 只传步骤 3 记录的 ID。回读应显示未绑定。重启再核对一次，
   并按步骤 1 的记录校对其它绑定和工作电脑归属。测试账号的旧连接保留原样。

本轮云上实测由验收负责人安排，执行步骤见[IM 云上实测指南](im-cloud-acceptance-guide.md#官方-telegram)。伙伴任务路由随伙伴运行时另验。后续优先飞书／Lark 的个人应用和官方 hook，
之后依次为 Discord、Slack、钉钉、企业微信、微信、X。iMessage 归伙伴和 Mac 桥接阶段。
