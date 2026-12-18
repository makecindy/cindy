---
title: "连接 SSH 远端机器"
description: "添加主机，核对身份，并排查密钥代理问题。"
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx"
  - "apps/desktop/src/renderer/components/settings/SshKeySetupDialog.tsx"
  - "packages/maker-remote-ssh/src/sshAuthentication.ts"
  - "packages/maker-remote-ssh/src/bootstrap/installer.ts"
verified: 2026-12-17
verifiedRevision: b7b01a200683a23375b365e39b75954c06caae31
---

在电脑上准备好主机名、端口、用户名和服务器认可的 SSH 密钥。请向服务器管理员取得主机指纹，方便首次连接时核对。

1. 打开 **设置 → 远程连接**，展开 **SSH 远程主机**。点 **添加** 并填写主机信息。客户端模式下无法在这里添加、编辑或移除主机。如需连接已有主机，点刷新图标重新读取 SSH 配置，再从列表中选择主机。
2. 使用系统密钥代理时选择 **SSH agent（推荐）**。可以在 **管理密钥** 中查看密钥是否已加载，并按需解锁。
3. 连接主机，通过可信渠道核对显示的指纹。连接成功后，在支持的任务中选择这台主机和远端目录。

添加远程项目时，如果窗口要求你授权访问已有项目，请先选择项目并允许访问。输入尚不存在的子目录路径后，按回车会保留路径和当前列表。点 **添加项目** 并确认即可创建目录。列表中的符号链接无法打开，请选择实际目录。

搜到 `SSH_AGENT_UNAVAILABLE` 时，在本机终端运行 `ssh-add -l` 查看代理里的密钥。如果提示主机密钥已变化，先用服务器控制台核实新指纹，再决定是否更新信任记录。[按错误代码查找](/docs/zh-cn/reference/errors/)

启动 Claude Code 任务时若看到 `ENOTEMPTY (rename)`，说明 npm 无法替换远端的非空目录。请管理员检查冲突目录，以及正在运行的会话是否仍在使用其中的文件。处理好冲突后，可以在主机详情中手动重试安装。同一主机自动启动任务时，最多会在一分钟内复用这条错误。
