---
title: "定时执行任务"
description: "设置时间、执行设备与任务说明，查看一次实际运行。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "apps/desktop/src/main/scheduler-host/project-automation-loader.ts"
  - "apps/desktop/src/main/scheduler-host/teammateScheduleModel.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

在想执行任务的电脑上打开自动化，也可以直接对 Cindy 说：「每周五下午五点，在这个项目统计本周完成的事项。」

1. 在创建表单里核对时间、时区、重复规则和工作目录。
2. 写清每次要读取的文件、完成条件和结果要放在哪里。保存后检查下次运行时间。
3. 到时间后打开运行记录，核对实际执行设备和输出。需要临时停止时暂停该项自动化。

电脑必须在线并运行 Cindy。跨时区使用时，以自动化里保存的时区为准。

绑定使用 ACP 插件引擎的伙伴主对话时，请清空模型覆盖，沿用伙伴当前模型；显式覆盖会在保存时被拒绝。若伙伴之后切到 ACP，可请 Cindy 检查已绑定的自动化：`schedule_get`、`schedule_list` 会用 `modelSelectionWarning` 提示失效覆盖。修复时，在同一次 `schedule_update` 中将 `modelAgentKind`、`model`、`providerId`、`effort`、`modelAgentDeviceId` 设为 `null`，并将 `fastMode` 设为 `false`。此限制针对伙伴主对话；普通桌面 ACP 任务仍支持临时模型选择。
