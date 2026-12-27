---
title: "安装插件和使用 Skill"
description: "安装插件、连接账号，并在任务中使用已启用的能力。"
sidebar:
  order: 1
sources:
  - "apps/mobile/src/plugins/PluginAlertBell.tsx"
  - "apps/mobile/src/plugins/PluginPage.tsx"
  - "apps/desktop/src/main/cindy-brain/mobilePageService.ts"
  - "apps/desktop/src/renderer/components/settings/McpServerDialog.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/PluginAudiencePicker.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/ImportAudienceEmails.tsx"
  - "apps/desktop/src/renderer/features/plugin/audience/audienceEmailImport.ts"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "packages/cindy-tools/src/ghost/mcpServer.ts"
  - "docs/native-plugins-troubleshooting.md"
verified: 2026-12-27
verifiedRevision: e6b1c3cf459d05c8dddc49f9e6aef7e1107d0732
---

1. 在侧边栏打开 **插件**，进入 **插件市场**。你可以按用途（如「创作设计」）筛选，再选「官方」或「社区」，也可以搜索服务名称。打开详情查看所需权限，然后安装。
2. 如果详情页提示连接账号，点击连接，在服务自己的页面完成授权。回到 Cindy 检查所选账号。
3. 回到项目，描述要做的事。例如连接 GitHub 后，可以指定仓库，请 Cindy 读取某条 issue。若项目停用了该插件，可在该项目的插件设置中恢复。
4. Skill 提供处理一类任务的步骤。安装所需 Skill 后，在支持它的任务中输入其指令或描述要完成的工作。

安装后没有出现预期能力时，检查扩展类型、当前项目、启用状态和所选引擎。[插件与 Skill 加载排查](/docs/zh-cn/plugins/troubleshooting/)

## 在手机上接收插件提醒

先在 Cindy 中打开「消息与任务通知」，并允许手机显示 Cindy 通知。然后在手机上打开支持未读提醒的插件，点右上角的铃铛，选择「继续」。再点一次铃铛就能关闭这个插件在这台手机上的提醒。

通知只提示有新动态。点通知进入插件列表，打开带未读标记的插件查看内容。短时间内的多条更新可能只提醒一次。没看到铃铛时，请确认手机和电脑都已更新，且插件支持未读提醒。

## 登录自定义 MCP 服务

在执行工具的电脑上打开**设置 → 外部工具**，添加或编辑 HTTP 或 SSE 服务。令牌留空，不设置 Authorization 请求头，其他请求头可以保留。选择**保存并用 OAuth 登录**，或对已有条目直接选择**授权** / **重新登录**，在浏览器中完成授权。服务需提供 OAuth 资源元数据并支持动态客户端注册。条目会显示 OAuth 已连接或需重新登录；选择**断开**只清除已保存的 OAuth 凭证，不删除服务配置。授权被撤销后，可从条目重新登录。

## 给企业插件批量添加可见成员

在桌面端发布企业插件时，或在已发布的插件详情里修改**可见范围**时，选择**指定部门和成员**。已有选择时，先点**添加**。点**批量导入邮箱**，粘贴邮箱列表或选择不超过 1 MB 的 CSV、XLSX 文件。Excel 只读取第一个工作表。表格有多列时，把目标列命名为「邮箱」或「Email」。

核对预览里的新增地址和跳过的项目。邮箱总数不能超过 500 个。点**添加**后，原有部门和成员仍会保留。确认选择，再保存或确认发布。以后用这些邮箱加入组织的成员也能看到插件。

## 让 Cindy 卸载插件

在任务里告诉 Cindy 要卸载哪个插件。如果插件装在另一台同账号、已开启远程控制的电脑上，也告诉 Cindy 电脑名称。遇到同名插件时，选择要卸载的来源或版本。确认卡会显示具体安装和目标电脑，核对后再允许卸载。随 Cindy 提供的内置包可以由你在 **插件** 页手动卸载。
