---
title: "在 Linux 上安装与修复更新"
description: "根据最初的安装方式选择更新入口。"
sidebar:
  order: 2
sources:
  - "docs/linux.md"
  - "apps/desktop/resources/linux/**"
  - "docs/host/first-reply.md"
  - "apps/host/src/login-cli.mjs"
  - "apps/host/src/auth/phone-login.mjs"
  - "apps/host/src/auth/login.mjs"
verified: 2026-12-17
verifiedRevision: e21cf6b22b041eb9201c2365ad2dd180a4d45bfd
---

在终端运行 `uname -m` 查看架构。x86_64 对应 amd64，aarch64 对应 arm64。到[安装页](/docs/zh-cn/start/install/)选择对应的包。

- **Ubuntu 系统安装**：用软件安装程序或 apt 安装下载的 .deb。应用内下载更新后，重启安装时按系统提示授权。
- **Arch / Omarchy / Fedora 用户安装**：用下载页提供的命令，在已登录桌面的普通用户终端运行。用户安装需要可用的桌面密钥环。完成后从应用菜单启动。
- **发行版或 AUR 打包**：继续通过原来的包管理器更新。

看到「此安装无法自行更新」时，先确认原安装方式。恢复所需工具和目录写权限后重新检查，或用原安装方式升级。[详细的环境要求和恢复步骤](https://github.com/makecindy/cindy/blob/main/docs/linux.md)

## 通过 SSH 登录独立的 Cindy Host

如果你单独安装了 [Cindy Host](https://github.com/makecindy/cindy/blob/main/docs/host/first-reply.md)，请先确认系统密钥环已解锁，Host 与个人账号的区域一致。

1. 在交互式 SSH 终端运行 `cindy-host login --help`。如果帮助中有 `--method=phone`，运行 `cindy-host login --method=phone`。
2. 阅读并同意条款和隐私政策后，输入手机号，按回车请求短信。再输入六位验证码并按回车。两次输入都不会显示，按 Ctrl+C 可取消。
3. 看到登录成功提示后，如果 Host 已经在运行，请按提示重启。

如果当前版本或区域不支持短信登录，或需要网页人机验证，可运行 `cindy-host login --no-open`，选择可用的社交登录方式，在另一台设备的浏览器中打开授权链接。请勿分享链接。
