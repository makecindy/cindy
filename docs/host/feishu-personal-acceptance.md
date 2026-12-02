# 云端 Cindy 个人飞书／Lark 应用验收

代码级审查已完成，未实测，待同事实测。这一笔使用独立的 Linux 测试资料、测试应用和非主力测试账号。部署与重启由验收负责人安排；
桌面使用独立开发资料，手机使用模拟器。真实平台实测尚未完成，生产入口回环使用
合成 App ID、App Secret 和 FeishuIM 替身完成。它覆盖实际 Host 入口、共用编排与账号凭据存储；完整步骤见[IM 云上实测指南](im-cloud-acceptance-guide.md#个人飞书lark)。
真实 FeishuIM 的平台行为按下面的步骤单独验收。

## 测试材料

- 飞书国内版和 Lark 国际版各一个可收消息的测试自建应用，记录各自的 App ID。App Secret
  仅由授权人在运行云端 Cindy 的主机上输入，不进入聊天、命令参数、诊断包或日志。
- 对应品牌各两个非主力测试账号，用于验证主人与另一成员的私聊；如需验证群权限，另建测试群。
- 验证两端切换时，使用上述测试应用和独立桌面资料，每次只启用一端。

`--owner-open-id` 接受该应用下测试成员的 `open_id`。应用管理员先开通并发布「通过手机号或邮箱获取用户 ID」
权限（`contact:user.id:readonly`），再用测试应用身份在开放平台调试
`POST /open-apis/contact/v3/users/batch_get_id?user_id_type=open_id`，按测试成员邮箱查询。
查询结果只在授权人的终端使用。也可省略 `--owner-open-id`，先把应用可用范围限制为唯一的测试成员，
再由该成员发第一条私聊完成认领。

应用在开发者后台必须完成这些配置：企业自建应用、机器人能力、事件订阅切换为长连接并订阅
`im.message.receive_v1`，卡片回调使用长连接并订阅 `card.action.trigger`，并授予私聊和群 @ 消息读取、
发送消息、资源下载、群信息等权限。长连接模式只能在执行 `connect` 后保存。应用需创建并发布版本，
可用范围包含测试账号。一个应用只在一处启用，切换时先停止原 Host 服务并确认不再收消息，再在另一端连接。

## 云端收发与恢复

1. 在主机上执行 `cindy-host feishu list`，确认未配置。授权人在本机终端输入 App Secret：

   ```bash
   set +x
   read -rs feishu_app_secret
   printf '%s\n' "$feishu_app_secret" | cindy-host feishu connect feishu cli_0123456789abcdef --owner-open-id ou_test_owner
   unset feishu_app_secret
   ```

   把 App ID 和 `ou_test_owner` 换为测试应用及测试成员的标识。App ID 使用长连接 SDK 接受的 `cli_` 加 16 位十六进制格式。
   验证 Lark 时把品牌参数换成 `lark`。回读只核对状态、品牌、App ID 和 `ownerConfigured`。
2. 由预设主人发一条私聊并确认收到回复。若省略预设参数，由唯一可用的测试成员发第一条私聊完成认领并确认收到回复。
   确认 `ownerConfigured=true` 后，将第二个测试账号加入可用范围，让其发一条私聊。核对未创建该账号发起的任务，
   再由原主人发一条私聊，确认原对话继续收到回复。
   关闭控制端后再次发送，确认云端继续收发。远程任务列表应有
   `source=feishu` 的同一对话；只读 SQLite 核对发起消息和回复各有对应记录，内容仅在测试资料中检查。
3. 由验收负责人重启服务，确认 `feishu list` 仍显示已配置且可以继续原对话。诊断日志和远程状态
   只允许出现状态、品牌与 App ID。凭据金丝雀审计只输出命中数。
4. 在云端停止 Host 服务并确认原端已断开，再在独立桌面连接同一测试应用并验证收发。切回云端时先在桌面断开应用，
   再启动 Host。若 Host 已启动但连接未恢复，执行 `cindy-host feishu reconnect`。平台会在并存连接之间随机派发消息，
   因此整个切换过程保持单端启用。
5. 执行 `cindy-host feishu remove`，确认状态未配置、连接停止；服务重启后仍未配置，旧消息不会再派发。
   对 Lark 重复第 1、2、5 步。按 `cindy-host feishu list` 的 `service` 字段核对品牌，连接 URL 的查询参数不得写入记录。
6. 在独立测试群，用默认群设置验证主人 @ 机器人能回复、非主人按默认权限处理，以及话题消息回到
   同一话题。远程与 CLI 的单群成员和权限管理留待后续。

## 远程控制与权限

用现有桌面和手机的远程资源入口查询可领养机器人与频道设置。只返回频道、品牌和非秘密标识；
远程不能录入或更换 App Secret。旧控制端未声明能力时按既有降级处理。用真实 Device Link 回环
覆盖 owner 查询、访客／撤销访问拒绝与旧能力降级。公开 Device Link 不提供远程启动和密钥写入。

## 长连接负载与限制

未录入测试应用时不建立飞书长连接。已配置时每个 Host 实例维持一条飞书 SDK 长连接；
断线先由 SDK 按服务端下发的 `ReconnectInterval`、`ReconnectNonce` 和 `ReconnectCount`
重试，客户端无法从本仓代码给这一层写出固定的请求频率上界。system busy（`code=1`）、连接配置拒绝（`code=403`）、网络错误
和 SDK 重试耗尽会交给共用层按 1、2、4、8 秒递增，到 30 秒封顶，并乘 0.8–1.0 抖动；
认证失败（`code=514`）和连接冲突停止，其他不可识别的平台错误也停止。该恢复逻辑由桌面和 Host 共用，桌面原来遇到
system busy 或 403 会停止，现在会按同一退避恢复。
SDK 收到平台 welcome 后马上断线的情况可能
重置退避，属于桌面与 Host 共同的现有限制，需随平台连接策略一起治理。

伙伴消息路由尚未对齐；本笔仅验普通任务。应用注册和 App Secret 录入只在本机进行。
