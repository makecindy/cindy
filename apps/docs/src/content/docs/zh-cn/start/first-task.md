---
title: "开始第一个任务"
description: "选择登录方式和模型，用一段文本确认任务可以运行。"
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/features/first-run-guide/FirstRunGuide.tsx"
  - "docs/offline-buddy-setup.md"
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/renderer/components/settings/AppearanceSection.tsx"
  - "apps/desktop/src/renderer/components/login/LoginBrandStage.tsx"
verified: 2026-12-24
verifiedRevision: 1cdb0672cd3867043d5e01851af2e0952129901a
---

1. 打开 Cindy。想从手机继续任务，先登录 Cindy 账号。只想在这台电脑上使用，可以选 **跳过登录**。本机模式仍需一个可用模型才能回答。
2. 在[模型供应商](/docs/zh-cn/models/overview/)连接一个来源。回到新任务，在输入框旁的模型选择器选中它提供的模型。
3. 贴一小段自己的文字，输入「把这段话整理成三条待办」，然后发送。收到三条待办后，可以在同一任务里追问「把第二条再拆成两步」。
4. 需要处理电脑文件时，新建任务并选择文件所在的项目目录。在消息里写明文件名和希望得到的结果。

想重新打开初次使用引导，可以去 **设置 → 通用**。关于本机模式下的伙伴，请看[离线设置伙伴](/docs/zh-cn/work/offline-buddy/)。

## 让启动页使用主题插画

在 **设置 → 外观** 打开 **启动页插画跟随主题**，下次启动 Cindy 时就会看到当前主题提供的插画。这个开关默认关闭，不影响聊天背景。主题没有提供插画、图片加载失败或你关闭开关时，Cindy 会显示默认插画。如果组织设置了专属启动页，优先显示组织启动页。
