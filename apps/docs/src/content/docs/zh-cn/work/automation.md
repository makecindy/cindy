---
title: "定时执行任务"
description: "设置时间、执行设备与任务说明，查看一次实际运行。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/chat/UnreadFailedScheduleBanner.tsx"
  - "packages/maker-shared/src/scheduleModel.ts"
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/remote.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/index.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/webhookEndpointCore.ts"
verified: 2026-12-12
verifiedRevision: 1251d698c6ab86669e1e4a8364a798a33937d88f
---

在想执行任务的电脑上打开自动化，也可以直接对 Cindy 说：「每周五下午五点，在这个项目统计本周完成的事项。」

1. 在创建表单里核对时间、时区、重复规则和工作目录。
2. 写清每次要读取的文件、完成条件和结果要放在哪里。保存后检查下次运行时间。
3. 到时间后打开运行记录，核对实际执行设备和输出。需要临时停止时暂停该项自动化。

电脑必须在线并运行 Cindy。跨时区使用时，以自动化里保存的时区为准。

## 调整 Webhook 的运行间隔

在桌面端编辑普通 Webhook 自动化，展开高级设置，填写「最小运行间隔（秒）」并保存。留空使用默认的 300 秒。设为 0 可取消桌面端冷却，同一批事件仍会等待 15 秒再运行。这个设置适用于普通 Webhook。

绑定使用 ACP 插件引擎的伙伴主对话时，请清空模型覆盖，沿用伙伴当前模型；显式覆盖会在保存时被拒绝。若伙伴之后切到 ACP，可请 Cindy 检查已绑定的自动化：`schedule_get`、`schedule_list` 会用 `modelSelectionWarning` 提示失效覆盖。修复时，在同一次 `schedule_update` 中将 `modelAgentKind`、`model`、`providerId`、`effort`、`modelAgentDeviceId` 设为 `null`，并将 `fastMode` 设为 `false`。此限制针对伙伴主对话；普通桌面 ACP 任务仍支持临时模型选择。

## 启动前检查失败怎么办

如果提示「启动前检查未通过，本轮未开始」，先核对自动化名称和检查脚本。Cindy 会在能识别时显示脚本文件名、错误码和连续失败次数。正常跳过不会计入失败次数。旧版电脑保存的记录可能只有简短提示。

展开「错误详情」查看原始报错，点「诊断」把本次检查信息带到诊断草稿。核对后再发送。检查失败时，任务正文没有执行。

## 查看手动 Webhook 的接收地址

打开自动化详情，在「GitHub · 手动 Webhook」中展开「连接设置」。首次取得地址前，详情显示「正在准备接收地址…」。如果已有地址连续十分钟无法刷新，详情会隐藏地址，并提示「接收地址暂时不可用。」刷新成功后，原地址会自动出现。
