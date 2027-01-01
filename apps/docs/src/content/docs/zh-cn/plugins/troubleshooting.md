---
title: "安装的插件或 Skill 没有出现"
description: "按扩展类型、任务引擎与工作目录定位加载问题。"
sidebar:
  order: 2
sources:
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

先确认安装的是 Cindy 插件、引擎原生插件，还是 Skill。Cindy 插件可以在侧边栏的 **插件** 中查找，原生扩展则需要对应引擎加载。

1. 记下原任务使用的引擎、执行设备和工作目录，在同一环境检查扩展是否安装并启用。
2. 若刚修改了原生扩展或 Skill，在同一目录新建该引擎的任务，再试一次指令。
3. 仍失败时，记录扩展名、安装来源、预期出现的命令、实际提示，以及新任务的结果。
如果更新或停用 Cindy 插件后显示**插件已启用，但当前不可用**，请退出并重启 Cindy 后再试。如果 Cindy 以后台服务方式运行，关闭窗口不会重启后台服务：后台服务由 Cindy 自己启动时，提示旁会有**重启后台服务**按钮，也可以在**设置 → 通用 → 实验性功能**里点**重启 Cindy 后台服务**。Cindy 会关闭并带着新的后台服务重新打开。有任务正在运行时，Cindy 会先问你是否中断这些任务。如果旧的后台服务停不下来，Cindy 不会关闭，并会告诉你稍后再试或重启电脑。开机自动启动的后台服务或单独安装的后台服务，请改为重启电脑。

[原生插件与 Skill 加载指南](https://github.com/makecindy/cindy/blob/main/docs/native-plugins-troubleshooting.md)
