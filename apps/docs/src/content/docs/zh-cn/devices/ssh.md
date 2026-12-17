---
title: "连接 SSH 远端机器"
description: "添加主机，核对身份，并排查密钥代理问题。"
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx"
  - "apps/desktop/src/renderer/components/settings/SshKeySetupDialog.tsx"
  - "packages/maker-remote-ssh/src/sshAuthentication.ts"
  - "packages/maker-remote-ssh/src/bootstrap/installer.ts"
verified: 2026-12-12
verifiedRevision: 9e6bb0bc76025e64f0bc2724dd5a26f368e74fae
---

在电脑上准备好主机名、端口、用户名和服务器认可的 SSH 密钥。请向服务器管理员取得主机指纹，方便首次连接时核对。

1. 在设置中找到 **远端机器**，点 **添加**，填入主机信息。
2. 使用系统密钥代理时选择 **SSH agent（推荐）**。可以在 **管理密钥** 中查看密钥是否已加载，并按需解锁。
3. 连接主机，通过可信渠道核对显示的指纹。连接成功后，在支持的任务中选择这台主机和远端目录。

在连接到后台服务的桌面客户端中，打开 **添加远程项目 → 浏览文件夹**，选择已有项目并允许当前窗口访问。只能在项目内浏览，不能打开符号链接。输入尚不存在的子目录后按回车，会保留路径和原来的列表。要创建该目录，点 **添加项目** 并确认。

搜到 `SSH_AGENT_UNAVAILABLE` 时，在本机终端运行 `ssh-add -l` 查看代理里的密钥。如果提示主机密钥已变化，先用服务器控制台核实新指纹，再决定是否更新信任记录。[按错误代码查找](/docs/zh-cn/reference/errors/)

启动 Claude Code 任务时若看到 `ENOTEMPTY (rename)`，说明 npm 无法替换远端的非空目录。请管理员检查冲突目录，以及正在运行的会话是否仍在使用其中的文件。处理好冲突后，可以在主机详情中手动重试安装。同一主机自动启动任务时，最多会在一分钟内复用这条错误。
