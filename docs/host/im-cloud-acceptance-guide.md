# IM 云上实测指南

本指南供同事在隔离测试资料中复验个人与官方 Telegram、飞书／Lark、Discord。当前各渠道均已完成生产入口回环，代码级审查已完成，尚未完成真实平台实测。每次实测使用专用测试账号、测试应用或机器人，不接入用户正在使用的绑定。

## 先做一次的准备

以下材料可供六项验收共用。平台授权、登录批准和秘密录入由持有账号的同事本人完成。

- 一台可运行候选 Host 包的 Linux 测试设备、一个独立的 Cindy 测试账号、一台同账号的开发桌面和按需使用的 iOS 模拟器。先记录区域、Host 与桌面设备身份、候选包版本，以及六个渠道的初始状态和已有绑定。
- 一个非主力 Telegram 测试账号和数字 ID，一只专用 BotFather 测试机器人及其用户名。该账号不能已有本轮官方 Telegram 绑定。
- 国内飞书和国际 Lark 各一个测试自建应用、App ID、两个非主力测试成员和一个测试群。应用管理员需开启机器人能力、长连接事件和收发权限。事件订阅需包含 `im.message.receive_v1`，卡片回调需包含 `card.action.trigger`，并授予私聊和群 @ 消息读取、发送消息、资源下载、群信息等权限。完成配置并发布版本后测试收发。一个应用只在一处启用，切换时先停止原端。
- 一个测试组织内同时可用的组织应用和 Cindy 商店应用，两个 App ID，以及可操作这两个应用的测试成员。它们用于官方飞书／Lark 的并存、选机和逐条解绑。
- 一个专用个人 Discord 测试机器人、一个未关联官方 Cindy 应用的测试用户 A、另一个测试用户 B、一个测试服务器、两个文字频道和一个文字线程。个人机器人用 `bot` scope 邀请，并授予查看频道、发送消息、在话题中发消息、添加反应、附加文件和嵌入链接权限。私聊测试用户和机器人必须在同一个服务器。开启开发者模式复制用户 ID。个人机器人在两个频道都应有查看、发消息和读历史权限，验收时只放行其中一个频道。测试成员还需能把官方应用添加到该服务器。
- 供个人 Discord 使用的隔离 HTTP(S) CONNECT 代理。Host 先读运行服务的 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`
  及小写环境变量，再按平台读取系统代理设置；Linux systemd 用服务 drop-in 或权限为 `0600` 的 `EnvironmentFile`，
  源码运行时用启动 Host 的 shell 环境。若不做代理实测，可在反馈中明确标记未验证代理路径。代理凭据由授权人通过目标主机的隐藏输入或既有秘密配置渠道录入，不放进命令参数或聊天。

Bot Token、App Secret、代理口令、Cindy 登录凭据、授权链接、关联码和票据只能通过隐藏输入或 stdin 录入。不要把秘密放进聊天、命令参数、shell 历史、截图、日志或反馈。反馈只写脱敏后的状态、数量、时间和标识后缀。

## 共用的执行顺序

1. **准备和基线，约 15 分钟。** 验收负责人部署候选包，确认 Host 健康、区域端点和设备身份，读取每个渠道的 `list` 状态。若发现测试账号、机器人或应用已有未知绑定，先停下并反馈，不替换已有绑定。
2. **个人渠道，约 45 分钟。** 按 Telegram → 飞书／Lark → Discord 配置个人连接。每个渠道使用不同的短测试标记，分别核对一次私聊、一次任务回复和控制端离线后的常驻收发。
3. **官方渠道，约 45 分钟。** 按 Telegram → 飞书／Lark → Discord 发起官方授权。替换提示由 Host 自动取消，不在平台侧确认。官方绑定只记录本轮 `bindingId`，后续只用该 ID 解绑。
4. **共用恢复和清理，约 30 分钟。** 让控制端离线，重启 Host 一次，逐渠道确认有效连接仍能收发。最后只清理本轮测试绑定和测试应用，重启后再次确认状态为空或回到基线。

## 个人 Telegram

对应验收文档：[个人 Telegram 验收](telegram-personal-acceptance.md)。

1. 在 Host 执行 `cindy-host telegram list`，确认未配置。确认 CLI 与服务使用同一个 `CINDY_HOST_DATA_DIR` 和 `CINDY_HOST_REGION`，测试机器人没有 webhook，也没有在其他电脑启用。使用隐藏输入把 BotFather Token 通过 stdin 传给 `cindy-host telegram connect <测试用户数字 ID>`，命令参数只放数字 ID。
2. 测试用户先向机器人发送 `/start`，再发一条带唯一标记的私聊，确认 Host 创建一个 Telegram 来源任务并回复一次。桌面读取同一任务和消息，关闭桌面与模拟器后再发一条，确认 Host 继续回复。国内区 Host 访问 `api.telegram.org` 可能需要隔离出站代理。
3. 重启 Host，确认 `telegram list` 仍为已配置并能继续原对话。用测试 Token 做本机输出和日志金丝雀审计，只反馈命中数，预期为 0。
4. 用开发桌面的「我的其他设备」让云端机器人下线，确认 `cindy-host telegram list` 显示离线后再在桌面连接同一机器人。确认桌面能回复后，先断开桌面连接，再执行 `cindy-host telegram online` 恢复云端。
5. 执行 `cindy-host telegram remove`，确认机器人停止响应，重启后仍未配置。

若 `getWebhookInfo` 发现测试机器人仍有 webhook，先停掉其它接收端，再由授权人用隐藏输入清除。不要把令牌放进命令参数、shell 历史或聊天：

```bash
set +x
read -rs telegram_bot_token
printf 'url = "https://api.telegram.org/bot%s/deleteWebhook"\n' "$telegram_bot_token" | curl --silent --show-error -K -
unset telegram_bot_token
```

回读 `getWebhookInfo` 确认 `url` 为空后再连接，反馈只写脱敏结果。

## 官方 Telegram

对应验收文档：[官方 Telegram 验收](telegram-official-acceptance.md)。

1. 执行 `cindy-host telegram official list`，确认测试设备没有本轮绑定。执行 `cindy-host telegram official connect`，只在发起授权的终端打开一次性链接并点击 **Start**。
2. 若服务端发现会替换已有绑定，会自动取消本轮，终端显示绑定未完成的失败结果；不要在 Telegram 侧重复确认。授权完成后执行 `list`，记录本轮绑定 ID 和 `authoritative` 状态。
3. 在开发桌面和模拟器读取同一目标设备的官方 Telegram 状态。关闭控制端，从测试账号发送消息，确认 Host 收到一次回复。执行 `cindy-host telegram official offline`、`cindy-host telegram official online` 各一次，确认同一绑定暂停和恢复。
4. 重启 Host 后再次发送消息，确认绑定恢复。执行 `cindy-host telegram official remove <本轮 binding-id>`，重启后确认未绑定，其他既有绑定和工作电脑归属不变。

## 个人飞书／Lark

对应验收文档：[个人飞书／Lark 验收](feishu-personal-acceptance.md)。

1. 对飞书和 Lark 分别执行 `cindy-host feishu list`，确认未配置。若要预设主人，先由应用管理员开通并发布「通过手机号或邮箱获取用户 ID」权限（`contact:user.id:readonly`），再用该测试应用身份在开放平台的接口调试台按邮箱查询用户，选择 `user_id_type=open_id`。使用隐藏输入把 App Secret 通过 stdin 传给 `cindy-host feishu connect feishu <App ID> --owner-open-id <测试成员 open_id>`，Lark 版本把品牌参数换成 `lark`。App ID 使用 `cli_` 加 16 位十六进制格式。若省略 `--owner-open-id`，先把应用可用范围限制为唯一测试成员。在 `connect` 后保存长连接订阅并发布版本。
2. 由预设主人发一条私聊，确认收到回复。若省略预设参数，由唯一可用的测试成员发第一条私聊完成认领并确认收到回复。确认 `ownerConfigured=true` 后，将第二个测试账号加入可用范围并发一条私聊，确认未为该账号创建任务，原主人仍能在原对话收到回复。测试群中再发一次 @ 消息和一次话题消息，确认回复留在原话题。
3. 关闭控制端后各发一条消息，确认 Host 继续收发。重启 Host，确认 `feishu list` 仍显示已配置并能继续原对话。输出和日志只应出现状态、品牌和 App ID，秘密金丝雀命中数为 0。
4. 旧端可操作时，先停止旧 Host 服务或在旧桌面断开应用，确认长连接关闭后再启用新端。
   旧端确定已停止且断开时，可以用同一应用的有效凭据在空资料的新端独立连接。
   仅在 Cindy 中显示离线或无法控制旧端时，旧端仍可能接收，两端并存时平台可能随机分流。
   按[双端验收步骤](feishu-personal-acceptance.md#云端收发与恢复)核对连接数和新消息的唯一回复，使用 `cindy-host feishu list` 的 `service` 字段核对品牌。
5. 执行 `cindy-host feishu remove`，确认连接停止，重启后仍未配置。对另一个品牌重复步骤 1、2、5。

## 官方飞书／Lark

对应验收文档：[官方飞书／Lark 验收](feishu-official-acceptance.md)。

1. 对测试组织的组织应用和商店应用分别执行 `cindy-host feishu official list`，确认未绑定。对每个 App ID 执行 `cindy-host feishu official connect <App ID>`，授权人只在本人终端打开当次授权链接。
2. 若服务端发现会替换已有绑定，Host 会自动取消本轮，终端显示绑定未完成的失败结果；不要在飞书侧继续确认。授权完成后读取 `list`，等待 `authoritative: true`，记录应用类型、品牌和本轮确切 `bindingId`。两个应用应各有一条绑定，若服务端只返回单绑定视图，记录原文并标记并存未验证。
3. 对每条绑定执行 `cindy-host feishu official select <binding-id>`，确认 `canSelect: true`，把工作电脑设为测试 Host。再在开发桌面把同一应用选回桌面，核对两端选择一致。重启 Host 和重复读取列表不得改变选择。
4. 关闭控制端，从两个应用各发一条短消息，确认分别创建任务并回复。重启 Host 后再各发一条，确认绑定恢复。
5. 先解绑一个 `bindingId`，确认它停止派发而另一个仍能收发。再解绑另一个，重启后确认未配置。记录组织应用和商店应用是否都能独立续用。

## 个人 Discord

对应验收文档：[个人 Discord 验收](discord-personal-acceptance.md)。

1. 先在开发桌面的 Discord 设置中解绑机器人，在 Host 执行 `cindy-host discord list`，确认未配置。使用隐藏输入把 Bot Token 通过 stdin 传给 `read -rs T; printf %s "$T" | cindy-host discord connect <测试用户 A 的数字 ID>`。机器人需用 `bot` scope 邀请，私聊用户和机器人必须同在一个服务器。
2. 用户 A 发一条私信，确认只创建一条 Discord 来源任务并收到一条回复。用户 B 发私信，确认不创建任务。通过 Device Link 打开频道目录，只放行一个测试频道，确认两个频道分别按白名单处理，线程回复留在原线程。
   测试时直接 @ 机器人的用户消息才会触发；只 @ 机器人的托管角色不会触发，需另用直接用户 @ 验证。
3. 关闭控制端后继续发私信和频道消息，确认 Host 常驻收发。重启 Host 后再发一条，确认连接恢复。若测试代理可用，分别记录首次连接和 Resume 的 CONNECT 次数及直连次数，代理配置时直连应为 0；未配置代理的直连对照仍应成功。
4. 对 CLI、状态、设置文件和日志做 Token、Basic 授权值和测试标记审计，只反馈命中数。执行 `cindy-host discord remove`，重启后确认未配置，再在隔离桌面重新连接一次做先停后切换对账。

## 官方 Discord

对应验收文档：[官方 Discord 验收](discord-official-acceptance.md)。

1. 在 Host 实际读取的区域清单中确认存在 `discordHookWsUrl`。执行 `cindy-host discord official list`，确认未绑定且未建立连接。然后执行 `cindy-host discord official connect`。若端点缺失，CLI 显示 `HOOK_ENDPOINT_UNAVAILABLE`，此项验收停止。正常时只在发起授权的终端读取添加应用的链接和关联码。
2. 测试用户 A 将官方应用添加到测试服务器，在私信中提交关联码或使用测试服务器的 `/bind`。先单独验证 `cindy-host discord official cancel`，再重新发起。若收到替换提示，Host 会自动取消本轮，终端显示绑定未完成的失败结果，Discord 侧不要确认。频道内能否直接 @ Cindy 取决于官方应用安装时的默认频道设置。
3. 读取 `list`，等待 `authoritative: true`，核对应用、用户和本轮 `bindingId`。关闭控制端，在私信和测试频道各发一条消息，确认各创建一个任务并各回复一次。重启 Host 后再发一条，确认绑定恢复。
4. 执行 `cindy-host discord official remove <本轮 binding-id>`，确认连接停止且不再收发。重启后仍未绑定，测试桌面的原有绑定和路由应与步骤 1 一致。

## 出现问题时怎么反馈

先停止当前渠道，不要重试授权、确认替换或解绑其他绑定。反馈以下信息即可：

- 渠道、个人或官方、品牌／区域、候选包版本或提交号、测试标记、发生步骤和本地时间。
- `list` 或状态输出中的非秘密字段、`authoritative`、`connectionId`、`bindingId` 的末尾几位，以及是否重启或断开控制端。
- 任务数、用户消息数、回复数和是否重复。用「0／1／多次」描述，不粘贴消息正文或账号资料。
- 若身份被拒，记录发生阶段（升级、hello、绑定、派发等）和脱敏拒绝码后停止。不要调高权限，不要修改服务端配置。
- 附上脱敏日志片段、命令退出码和凭据金丝雀命中数。日志中出现 Token、Secret、Basic 授权值、授权链接、关联码或票据时，不要上传原文，先删除秘密并报告「发现敏感信息」。

验收完成后只清理本轮测试资料和绑定，保留原有账号、应用、设备和工作电脑归属。将每项结果回填对应的[个人 Telegram](telegram-personal-acceptance.md)、[官方 Telegram](telegram-official-acceptance.md)、[个人飞书／Lark](feishu-personal-acceptance.md)、[官方飞书／Lark](feishu-official-acceptance.md)、[个人 Discord](discord-personal-acceptance.md)或[官方 Discord](discord-official-acceptance.md)验收文档，并在[云端状态页](cloud-cindy-status.md)注明实测日期、候选版本和「同事实测」结论。
