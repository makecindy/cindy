---
title: "安装插件和使用 Skill"
description: "安装插件、连接账号，并在任务中使用已启用的能力。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/cindy-brain/PluginSessionBadge.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SidebarFilterPopover.tsx"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-20
verifiedRevision: 667fd6e9e8a88f82d9c56e61d1a26c382afa9bbb
---

1. 在侧边栏打开 **插件**，进入 **插件市场**。你可以按用途（如「创作设计」）筛选，再选「官方」或「社区」，也可以搜索服务名称。打开详情查看所需权限，然后安装。
2. 如果详情页提示连接账号，点击连接，在服务自己的页面完成授权。回到 Cindy 检查所选账号。
3. 回到项目，描述要做的事。例如连接 GitHub 后，可以指定仓库，请 Cindy 读取某条 issue。若项目停用了该插件，可在该项目的插件设置中恢复。
4. Skill 提供处理一类任务的步骤。安装所需 Skill 后，在支持它的任务中输入其指令或描述要完成的工作。

安装后没有出现预期能力时，检查扩展类型、当前项目、启用状态和所选引擎。[插件与 Skill 加载排查](/docs/zh-cn/plugins/troubleshooting/)

## 在任务时间旁查看插件徽标

启用支持徽标的插件后，置顶卡片、单行和双行列表都可以在本机任务的时间旁显示简短状态。将鼠标移到徽标上，可以查看插件名和提示含义。缓存倒计时采用插件估算的到期时间，到期后自动消失。

在侧栏筛选菜单的 **任务信息** 中取消勾选 **插件徽标** 即可关闭。关闭 **时间** 或行内空间不足时，徽标也会隐藏。

## 让 Cindy 卸载插件

在任务里告诉 Cindy 要卸载哪个插件。如果插件装在另一台同账号、已开启远程控制的电脑上，也告诉 Cindy 电脑名称。遇到同名插件时，选择要卸载的来源或版本。确认卡会显示具体安装和目标电脑，核对后再允许卸载。随 Cindy 提供的内置包可以由你在 **插件** 页手动卸载。
