# 云端 Cindy 个人飞书／Lark 应用验收

这一笔使用独立的 Linux 测试资料、测试应用和非主力测试账号。部署与重启由验收负责人安排；
桌面使用独立开发资料，手机使用模拟器。云上实机验收等待用户提供测试材料，生产入口回环使用
合成 App ID、App Secret 和 FeishuIM 替身完成。它覆盖实际 Host 入口、共用编排与账号凭据存储；
真实 FeishuIM 的平台行为按下面的步骤单独验收。

## 测试材料

- 飞书国内版和 Lark 国际版各一个可收消息的测试自建应用，记录各自的 App ID。App Secret
  仅由授权人在运行云端 Cindy 的主机上输入，不进入聊天、命令参数、诊断包或日志。
- 对应品牌各一个非主力测试账号，用于给测试应用发私聊；如需验证群权限，另建测试群。
- 验证双端连接冲突时，使用上述测试应用和独立桌面资料；不接入用户已有应用。

## 云端收发与恢复

1. 在主机上执行 `cindy-host feishu list`，确认未配置。授权人在本机终端输入 App Secret：

   ```bash
   set +x
   read -rs feishu_app_secret
   printf '%s\n' "$feishu_app_secret" | cindy-host feishu connect feishu cli_test_app
   unset feishu_app_secret
   ```

   把 `cli_test_app` 换为测试应用的 App ID。Lark 使用同一命令，把品牌参数换成 `lark`。
   只核对回读中的状态、品牌、App ID 和 ownerConfigured；不得打印或搜索 Secret 原文。
2. 用未认领的新测试应用，先确认 `ownerConfigured=false`。从测试账号向应用发第一条私聊，核对
   `ownerConfigured=true` 且收到回复，再用另一个测试账号核对不会替换已认领的主人。
   关闭控制端后再次发送，确认云端继续收发。远程任务列表应有
   `source=feishu` 的同一对话；只读 SQLite 核对发起消息和回复各有对应记录，内容仅在测试资料中检查。
3. 由验收负责人重启服务，确认 `feishu list` 仍显示已配置且可以继续原对话。诊断日志和远程状态
   只允许出现状态、品牌与 App ID。凭据金丝雀审计只输出命中数。
4. 在独立桌面上连接同一测试应用，核对第二个长连接按现有飞书冲突规则进入 `conflict`，不反复抢占。
   断开其中一端后，用 `cindy-host feishu reconnect` 主动恢复云端连接。
5. 执行 `cindy-host feishu remove`，确认状态未配置、连接停止；服务重启后仍未配置，旧消息不会再派发。
   对 Lark 重复第 1、2、5 步。按连接元数据核对 Lark 使用国际版 `open.larksuite.com`，飞书使用
   `open.feishu.cn`；记录域名即可，连接 URL 的查询参数不得写入记录。
6. 在独立测试群，用默认群设置验证主人 @ 机器人能回复、非主人按默认权限处理，以及话题消息回到
   同一话题。远程与 CLI 的单群成员和权限管理留待后续。

## 远程控制与权限

用现有桌面和手机的远程资源入口查询可领养机器人与频道设置。只返回频道、品牌和非秘密标识；
远程不能录入或更换 App Secret。旧控制端未声明能力时按既有降级处理。用真实 Device Link 回环
覆盖 owner 查询、访客／撤销访问拒绝与旧能力降级。公开 Device Link 不提供远程启动和密钥写入。

## 长连接负载与限制

未录入测试应用时不建立飞书长连接。已配置时每个 Host 实例维持一条飞书 SDK 长连接；
断线先由 SDK 按服务端下发的 `ReconnectInterval`、`ReconnectNonce` 和 `ReconnectCount`
重试，客户端无法从本仓代码给这一层写出固定的请求频率上界。SDK 报重试耗尽后，现有共用层按
1、2、4、8 秒递增，到 30 秒封顶，并乘 0.8–1.0 抖动，最密集约每 0.8 秒尝试一次；
连接冲突时停止。凭据被拒时，共用层不追加重试，SDK 层的行为取决于 SDK。
SDK 收到平台 welcome 后马上断线的情况可能
重置退避，属于桌面与 Host 共同的现有限制，需随平台连接策略一起治理。

伙伴消息路由尚未对齐；本笔仅验普通任务。应用注册和 App Secret 录入只在本机进行。
