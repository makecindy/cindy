---
title: "定时执行任务"
description: "设置时间、执行设备与任务说明，查看一次实际运行。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

在想执行任务的电脑上打开自动化，也可以直接对 Cindy 说：「每周五下午五点，在这个项目统计本周完成的事项。」

1. 在创建表单里核对时间、时区、重复规则和工作目录。
2. 写清每次要读取的文件、完成条件和结果要放在哪里。保存后检查下次运行时间。
3. 到时间后打开运行记录，核对实际执行设备和输出。需要临时停止时暂停该项自动化。

电脑必须在线并运行 Cindy。跨时区使用时，以自动化里保存的时区为准。
