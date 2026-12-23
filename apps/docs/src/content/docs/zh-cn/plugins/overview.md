---
title: "安装插件和使用 Skill"
description: "安装插件、连接账号，并在任务中使用已启用的能力。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/sidebar/SidebarNavigationCustomize.tsx"
  - "apps/desktop/src/renderer/components/sidebar/SidebarTopNav.tsx"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

1. 在侧边栏打开 **插件**，进入 **插件市场**。你可以按用途（如「创作设计」）筛选，再选「官方」或「社区」，也可以搜索服务名称。打开详情查看所需权限，然后安装。
2. 如果详情页提示连接账号，点击连接，在服务自己的页面完成授权。回到 Cindy 检查所选账号。
3. 回到项目，描述要做的事。例如连接 GitHub 后，可以指定仓库，请 Cindy 读取某条 issue。若项目停用了该插件，可在该项目的插件设置中恢复。
4. Skill 提供处理一类任务的步骤。安装所需 Skill 后，在支持它的任务中输入其指令或描述要完成的工作。

安装后没有出现预期能力时，检查扩展类型、当前项目、启用状态和所选引擎。[插件与 Skill 加载排查](/docs/zh-cn/plugins/troubleshooting/)

## 在桌面侧栏固定插件

1. 展开侧栏，打开 **更多 → 自定义**。勾选要显示的插件主视图，再点它旁边的图钉。
2. 点 **完成** 保存。最多可固定三个插件；滚动侧栏时，它们仍显示在 **新建** 下方。其他入口的顺序不变。
3. 要让插件回到原来的位置，在 **自定义** 中再次点它旁边的图钉，再点 **完成**。点 **取消** 保留已保存的布局。点 **恢复默认** 后再点 **完成**，可清除所有固定项并恢复默认侧栏布局。

暂时不可用的插件会保留固定设置；新增固定项需要腾出位置时，才会移除它的固定设置。

## 让 Cindy 卸载插件

在任务里告诉 Cindy 要卸载哪个插件。如果插件装在另一台同账号、已开启远程控制的电脑上，也告诉 Cindy 电脑名称。遇到同名插件时，选择要卸载的来源或版本。确认卡会显示具体安装和目标电脑，核对后再允许卸载。随 Cindy 提供的内置包可以由你在 **插件** 页手动卸载。
