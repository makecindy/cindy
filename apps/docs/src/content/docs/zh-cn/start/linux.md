---
title: "在 Linux 上安装与修复更新"
description: "根据最初的安装方式选择更新入口。"
sidebar:
  order: 2
sources:
  - "docs/linux.md"
  - "apps/desktop/resources/linux/**"
verified: 2026-12-14
verifiedRevision: 7da23a485c10ef47748974dafb55ed8a0e580470
---

在终端运行 `uname -m` 查看架构。x86_64 对应 amd64，aarch64 对应 arm64。到[安装页](/docs/zh-cn/start/install/)选择对应的包。

- **Ubuntu 系统安装**：用软件安装程序或 apt 安装下载的 .deb。应用内下载更新后，重启安装时按系统提示授权。
- **Arch / Omarchy / Fedora 用户安装**：用下载页提供的命令，在已登录桌面的普通用户终端运行。用户安装需要可用的桌面密钥环。完成后从应用菜单启动。
- **发行版或 AUR 打包**：继续通过原来的包管理器更新。

看到「此安装无法自行更新」时，先确认原安装方式。恢复所需工具和目录写权限后重新检查，或用原安装方式升级。[详细的环境要求和恢复步骤](https://github.com/makecindy/cindy/blob/main/docs/linux.md)
