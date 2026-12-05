# IM 轮次与续接回传

> **读取时机**：修改 IM 任务派发、插话、轮次回传或宿主续接之前
> **适用路径**：`apps/desktop/src/main/im/**`、`apps/desktop/src/main/hook-control/**`、`apps/desktop/src/main/maker-ipc/channelTurnSignal.ts`、`apps/desktop/src/main/input-handoff/**`

- **同一轮不重复发**：个人渠道和官方 hook 共用 `channelTurnSignal.ts` 的回传判据；仍属原 IM 轮次的结果由该轮次发送。后台唤醒继承最近实际派发来源，自动任务按 `turnOrigin`。
- **宿主续接只回原去向**：代输入发起时、远程后台命令唤醒时分别记下最近有效的回传去向。原轮次不回传，或记录后派发了留在 Cindy 的轮次或插话（包括派发后退回的发送），续接留在 Cindy；后来的 IM 消息不会改变去向。官方 hook 支持任务冷启动，个人渠道仅回传仍接线的运行实例，进程重启后不恢复去向。
- **绑定实际派发**：`captureHostWakeRoute` 记录任务级去向，`runHostWake` 绑定宿主创建的输入；只在该输入取得轮次租约且即将派发时校验回传。重试继承去向，编辑、合批或外部请求复用输入 ID 不继承。个人 Telegram 续接只获得该聊天的回复媒体租约，不继承提问人的渠道权限。
- **不改变既有例外**：伙伴账号授权卡续接留在 Cindy；本规则不延续已结束自动任务的静默标记。
