# 云端 Cindy 个人 Telegram 机器人验收

代码级审查已完成，未实测，待同事实测。使用独立的 Linux 测试资料和已登录的云端 Cindy。测试需要专用的 BotFather 令牌和对应测试用户的 Telegram 数字 ID。部署、重启和测试凭据由验收负责人安排。桌面与手机使用开发版和 iOS 模拟器。完整步骤见[IM 云上实测指南](im-cloud-acceptance-guide.md#个人-telegram)。

## 录入与收发

1. SSH 到测试主机，并确认 CLI 与正在运行的服务使用同一个 `CINDY_HOST_DATA_DIR` 和 `CINDY_HOST_REGION`。先用 `cindy-host telegram list` 查看状态，再在 bash 中用隐藏输入录入令牌。测试机器人不能设置 webhook，也不能同时在其他电脑启用。把示例中的数字替换为测试用户 ID。

   ```bash
   set +x
   read -rs telegram_bot_token
   printf '%s\n' "$telegram_bot_token" | cindy-host telegram connect 123456
   unset telegram_bot_token
   ```

   测试用户先向机器人发送 `/start`，再继续后面的收发步骤。国内区 Host 访问 `api.telegram.org` 可能需要配置隔离的出站代理，代理凭据仍只能经隐藏输入或 stdin 录入。

2. 用测试用户发一条私聊，确认机器人回复，且桌面远程任务列表能读到同一任务和聊天记录。关闭桌面和模拟器，再发一条消息，确认机器人继续回复。选一个已配置模型，用原对话继续一次。个人 Telegram 机器人只在一处启用，换到另一台电脑前先执行 `cindy-host telegram offline`，确认旧端不再轮询，再在新端连接。
3. 由验收负责人重启测试服务，确认 `telegram list` 重新显示已连接，原 Telegram 对话还能继续。查看本机状态、设备端状态和诊断日志，确认只出现状态与非秘密标识。用测试环境内的令牌匹配检查输出和日志，只记录命中数。

## 安全删除 webhook

如果 `getWebhookInfo` 发现测试机器人仍有 webhook，先停止其它接收端，再由授权人用隐藏输入清除。不要把令牌放进命令参数、shell 历史或聊天。`curl -K -` 从标准输入读取配置，令牌只经过内存管道：

```bash
set +x
read -rs telegram_bot_token
printf 'url = "https://api.telegram.org/bot%s/deleteWebhook"\n' "$telegram_bot_token" |
  curl --silent --show-error -K -
unset telegram_bot_token
```

回读 `getWebhookInfo` 确认 `url` 为空，再继续 `cindy-host telegram connect`。反馈只写结果，不上传响应中的秘密字段。

## 同账号设备管理

1. 开启测试设备的远程控制。在开发桌面绑定同一测试机器人后，使用「我的其他设备」里的让位操作将云端机器人下线。确认状态改为离线、轮询停止，`telegram list` 仍显示已配置。
2. 核对公开 Device Link 的上线请求被明确拒绝。远程伙伴资源的设备级查询只返回可发现的机器人和非秘密标识。测试撤销设备访问后重复查询和下线，预期请求被拒绝。
3. 用 `cindy-host telegram online` 恢复。以测试机器人在另一台开发设备上制造同令牌轮询冲突，核对状态进入冲突，主动下线其中一端后剩余接收器恢复。凭据轮换依照本机录入流程。
4. 用 `cindy-host telegram remove` 移除。核对 CLI 状态为未配置，机器人停止响应，服务重启后仍为未配置。

自动测试用回环 Bot API、生产任务编排、临时 SQLite 和合成凭据覆盖录入、收发、派发被拒后的回合清理、重启及让位。Device Link 测试还覆盖现有桌面和手机通道、同账号读与下线、上线拒绝、已撤销设备重试、两种访客范围以及 CIS 私有通道拒绝。

伙伴部分未对齐。伙伴自己的连接和领养操作随伙伴运行时上线。官方 Telegram 绑定和分派由下一笔接入单独验证。
