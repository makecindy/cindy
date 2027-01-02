---
title: "定时执行任务"
description: "设置时间、执行设备与任务说明，查看一次实际运行。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/chat/UnreadFailedScheduleBanner.tsx"
  - "packages/maker-shared/src/scheduleModel.ts"
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/renderer/features/cc-agent/hooks/useSessionLifecycleActions.ts"
  - "apps/desktop/src/renderer/features/cc-agent/workdir-browse/WorkdirBrowseRoute.tsx"
  - "apps/desktop/src/main/scheduler-host/quietRunArchive.ts"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "apps/desktop/src/main/scheduler-host/pre-run-hook.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/remote.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/index.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/webhookEndpointCore.ts"
verified: 2026-12-13
verifiedRevision: a17f7783c4720e2aeb91336003f9f927c049d9e2
---

在想执行任务的电脑上打开自动化，也可以直接对 Cindy 说：「每周五下午五点，在这个项目统计本周完成的事项。」

1. 在创建表单里核对时间、时区、重复规则和工作目录。
2. 写清每次要读取的文件、完成条件和结果要放在哪里。保存后检查下次运行时间。
3. 到时间后打开运行记录，核对实际执行设备和输出。需要临时停止时暂停该项自动化。

电脑必须在线并运行 Cindy。跨时区使用时，以自动化里保存的时区为准。

在桌面端编辑另一台电脑上的自动化时，打开模型选择器，可以选择自动化所在电脑收到的共享供应商，再选择模型。保存后重新打开，仍会显示所选来源。要改回使用该电脑自己的模型，请在选择器中切回该电脑的供应商。

绑定使用 ACP 插件引擎的伙伴主对话时，请清空模型覆盖，沿用伙伴当前模型；显式覆盖会在保存时被拒绝。若伙伴之后切到 ACP，可请 Cindy 检查已绑定的自动化：`schedule_get`、`schedule_list` 会用 `modelSelectionWarning` 提示失效覆盖。修复时，在同一次 `schedule_update` 中将 `modelAgentKind`、`model`、`providerId`、`effort`、`modelAgentDeviceId` 设为 `null`，并将 `fastMode` 设为 `false`。此限制针对伙伴主对话；普通桌面 ACP 任务仍支持临时模型选择。

## 启动前检查失败怎么办

如果提示「启动前检查未通过，本轮未开始」，先核对自动化名称和检查脚本。Cindy 会在能识别时显示脚本文件名、错误码和连续失败次数。正常跳过不会计入失败次数。旧版电脑保存的记录可能只有简短提示。

展开「错误详情」查看原始报错，点「诊断」把本次检查信息带到诊断草稿。核对后再发送。检查失败时，任务正文没有执行。

如果看到 `MODULE_NOT_FOUND` 或 `Cannot find module`，先核对报错里的路径和自动化的工作目录。即使输出开头有其他警告，缺失的文件也可能是检查中止的原因。若有多条同名自动化，逐条核对路径，只暂停已确认指向废弃工作区的那一条。

## 一次性自动任务错过了时间

只运行一次的自动化，如果到时间没有运行，不会顺延到明年。通常是因为电脑关机，或 Cindy 没有打开。下次打开 Cindy 时，关联的任务会回到收件箱的 **待处理**，并写明错过的是哪次。

- **现在补跑**：马上运行一次。任务正忙时不会开始，等它空下来再试。
- **改时间**：选择一年内的新日期和时间。
- **不跑了**：取消这一次，不影响任务里的对话。

没有关联任务的自动化，会在桌面端 **待处理** 的顶部提示。

## 归档后，自动化还会运行吗？

会。归档只是收起任务。关联的自动化下次运行时会恢复任务。如果这一轮静默结束，期间你也没有操作任务，任务会按原归档时间放回。只想暂时停用时，请到「自动化」暂停它。

在桌面端归档任务时，如果确认框里有 **删除关联的自动化**，勾选前请核对名称。确认后，Cindy 会先暂停选中的自动化，归档成功后再删除。删除后无法恢复。

如果提示归档未完成，请到「自动化」核对运行状态，恢复你希望继续运行的项目。如果任务已归档但自动化未删除，请核对名称后手动删除。

## 查看手动 Webhook 的接收地址

打开自动化详情，在「GitHub · 手动 Webhook」中展开「连接设置」。首次取得地址前，详情显示「正在准备接收地址…」。如果已有地址连续十分钟无法刷新，详情会隐藏地址，并提示「接收地址暂时不可用。」刷新成功后，原地址会自动出现。
