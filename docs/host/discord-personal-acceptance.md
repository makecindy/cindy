# 云端 Cindy 个人 Discord 机器人验收

代码级审查已完成，未实测，待同事实测。用独立云端资料和开发版桌面复验。平时可以关掉控制端，机器人在运行它的那台电脑上继续收发。完整步骤见[IM 云上实测指南](im-cloud-acceptance-guide.md#个人-discord)。
这笔覆盖普通任务的自动回复。Host 上的 Agent 暂不能直接使用桌面的 `cindy_discord` 工具，伙伴消息路由尚未对齐。
云端默认不发送每次重启、上下线或断开私信通知，避免后台维护刷屏；桌面仍按设置保留原有通知偏好。

## 测试材料

- 一只专用 Discord 测试机器人及其 Bot Token。授权人在测试主机通过隐藏输入将凭据交给 CLI 的 stdin。
  只在换回独立桌面时，通过桌面 Discord 设置的凭据框录入同一个测试令牌。测试记录中只保留脱敏状态。
- 一个非主力的 Discord 测试用户，记录数字用户 ID。另备一个独立测试服务器，创建两个文字频道，并给
  测试机器人可见、发消息与读历史的权限。准备第二个测试用户核对未授权来信。机器人无需打开 Message Content
  特权 intent 即可接收私信及频道内直接 @ 它的消息。

在 Discord Developer Portal 用 `bot` scope 生成邀请链接，并授予测试机器人查看频道、发送消息、在话题中发消息、
添加反应、附加文件和嵌入链接权限。私聊验收要求测试用户和机器人位于同一个服务器。开启 Discord 开发者模式，
通过用户资料菜单复制数字用户 ID。Token 不放在命令参数中。

个人 Discord 的 Host 出站代理先读取运行 Host 服务的环境变量 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`
及其小写形式，再按平台读取可用的系统代理设置。Linux 服务用 systemd 时，在 Host 的服务 drop-in 或权限为
`0600` 的 `EnvironmentFile` 中配置代理；源码运行时就在启动 Host 的 shell 环境中配置。不要把代理口令写入
命令参数、聊天或日志，使用服务的隐藏秘密配置渠道后再重启 Host 使配置生效。验收时从 `discord list` 和
CONNECT 观测确认实际路径，不上传代理地址中的用户名或口令。

## 切换接收端并对账

1. 确认原接收端。桌面在「设置 → IM 机器人 → Discord」卡片选择「解绑」并确认，确保本地连接已断开。
   同时使用多个接收端会执行多次并可能重复回复。关闭设置页并不能断开机器人。
2. 在云端主机运行 `cindy-host discord list`，核对尚未配置。将隐藏输入直接接到
   `read -rs T; printf %s "$T" | cindy-host discord connect <Discord 用户 ID>` 的 stdin。命令退出码应为 0，状态为 `connected`，
   显示应用 ID 与单接收端提示。向机器人发一条带唯一测试标记的私信，核对只有云端出现一条 `source=discord`
   的任务，且 SQLite 中该测试标记对应一条用户输入，Discord 收到一条终稿。未配置用户发私信时不应创建任务。
3. 通过已授权的同账号 Device Link 的 `teammates` 集合动作 `management:settings` 查当前连接和频道目录。
   在 `caps` 中确认 `channels.im.personalDiscord.*`，用 `status` 返回的 `connectionId` 调 `listChannels`，
   再用 `setChannelAccess` 打开第一个测试频道、保留第二个关闭。绑定的测试用户在两边分别直接 @ 机器人，
   确认只有白名单频道收到回复。线程随父频道取得准入，回复留在原线程。撤销控制端后，旧连接 ID 和已撤权设备
   都不能用来修改白名单。回看白名单和目标频道，确认未发生写入。
4. 关闭独立桌面与模拟器的控制连接，再发一条消息，确认云端继续收发。由验收负责人重启云端服务。
   `discord list` 应继续显示已配置，下一条私信回到原对话。对输出、设置文件和日志用只返回命中数的凭据审计，
   合格值为 0。CLI、参数、状态与远程结果中均不回显 Token。
5. 换回桌面时，先在云端执行 `cindy-host discord remove`，确认 `discord list` 显示未配置。由验收负责人重启
   服务，确认仍未配置。然后在独立桌面的 Discord 设置中连接，发一条新的测试消息，对账应只有桌面收到一轮。
   清理时只解绑这次的测试机器人。用户已有连接不参与测试。

## 回环证据

- `apps/host/src/telegram.test.mjs` 通过真实 Host 控制服务和 Discord SDK，对接回环 REST 与 Gateway，
  使用独立资料、合成凭据和替身模型。验证云端和桌面先停后开的切换、每条测试消息的执行与回复计数、
  加密保存、占用期间拒绝写入、移除后重启，以及凭据金丝雀。配置 HTTPS 代理时，首次握手与断线后的
  `RESUME` 均使用 CONNECT，两次均无直连尝试。清除代理后，Host 下次启动使用直连。真实环境尚未实测，
  用真实代理和 Discord Gateway 复验这三条路径。
- `apps/host/src/device-link.test.mjs` 通过真实 Device Link 回环覆盖两端同账号管理、连接归属与访客/撤权拒绝。
  频道目录只读 SDK 在内存中已有的缓存，白名单每次写只更新当前账号的本地配置。旧端未声明能力时保留既有降级。
- 双端同时在线已在另外两个独立运行时上复现。同一 Gateway 消息触发两条任务各执行一轮，两端都尝试发送
  终稿。Discord 的 nonce 短时去重可能减少实际看到的回复，无法避免两端都执行。此场景用于记录限制。
