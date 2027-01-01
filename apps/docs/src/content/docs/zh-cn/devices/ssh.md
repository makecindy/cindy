---
title: "连接 SSH 远端机器"
description: "了解首次连接何时会提示核对指纹，添加 SSH 主机并排查连接问题。"
sidebar:
  order: 3
sources:
  - "apps/desktop/src/renderer/components/settings/RemoteSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/AddRemoteProjectDialog.tsx"
  - "apps/desktop/src/renderer/components/settings/SshKeySetupDialog.tsx"
  - "apps/desktop/src/main/remote-ssh/index.ts"
  - "apps/desktop/src/main/host-platform/ssh-window.desktop.ts"
  - "apps/desktop/src/main/mcp-integrations/mcp-providers.ts"
  - "apps/host/src/assembly/builtin-ssh.ts"
  - "apps/host/src/ssh/pool.ts"
  - "packages/lizi-mcps/src/ssh/add_host.ts"
  - "packages/maker-remote-ssh/src/RemoteHost.ts"
  - "packages/maker-remote-ssh/src/hostKeys.ts"
  - "packages/maker-remote-ssh/src/sshConfig.ts"
  - "packages/maker-remote-ssh/src/sshAuthentication.ts"
  - "packages/maker-remote-ssh/src/bootstrap/installer.ts"
verified: 2026-12-31
verifiedRevision: 2af4b8ef1a640c0155c533fe2ed7119f8fa90923
---

## 首次连接前

先向管理员索取主机公钥的完整 `SHA256:` 指纹，或从可信的服务器控制台获取。确认指纹对应你要连接的主机和端口。

**如果必须预置可信主机公钥，并在用户认证前自动拒绝未知或不匹配的密钥，请在这里停下。** 下列普通 SSH 主机入口都不提供这种设置。Cindy 使用自己的信任记录，不读取系统的 `~/.ssh/known_hosts`。不要为了查看指纹而先试连，也不要调用 `ssh_add_host`。

打开 **设置 → 远程连接**，展开 **SSH 远程主机**。如果必须在认证前人工比对首次收到的指纹，请使用下方的客户端模式。独立运行的桌面版不会等待你确认。

Cindy 按主机名和端口查找普通主机的指纹。只要与已存指纹一致，两种模式都会直接继续认证，换个别名也不会弹出确认窗口。如果不确定运行模式或已有记录是否可信，请勿连接。

## 独立运行的桌面版

1. 点 **添加**，填写别名、主机名、端口和用户名。使用系统密钥代理时，选 **SSH agent（推荐）**，可在 **管理密钥** 中检查并解锁登录密钥。**固定使用指定密钥（可选）** 只限制用于登录的密钥，不能预置服务器的主机公钥。
2. 点 **添加机器** 只保存配置并刷新列表，不会试连。
3. 点 **连接** 时，如果 Cindy 还没有这台主机的记录，会自动保存收到的指纹，随后发起用户认证，没有指纹确认或取消提示。启用 **自动连接** 后，Cindy 启动时也会按同样的规则连接。
4. 如果指纹变了，Cindy 会在认证前阻止连接。点 **核对主机密钥** 查看原指纹和新指纹。无法核实时选 **保留原密钥**。只有通过可信渠道确认更换且新指纹完全一致，才选 **信任新密钥并重连**。

## 客户端模式（桌面版连接到 Cindy Host）

1. 设置页会提示「客户端模式下无法添加、编辑或移除主机」。点刷新图标重新读取 Host 所在电脑的 `~/.ssh/config`，找到已配置的主机，点 **连接**。
2. 如果 Cindy 尚未记录指纹，桌面窗口会在首次用户认证请求前显示主机、端口和指纹。如果密钥已变更，窗口会在认证前显示原指纹和新指纹。
3. 核对主机、端口和完整指纹。若密钥有变，还要向管理员确认更换原因。核实无误后点 **信任此指纹** 保存并继续。指纹不符或无法核实时，点 **取消**。取消或无法取得确认时，本次连接会停止，不发送用户认证请求，也不更新信任记录。

## 通过助手添加主机

`ssh_add_host` 保存主机后会自动试连一次。独立运行的桌面版会自动信任首次收到的指纹。由 Host 执行时，如果指纹尚未记录或已变更，请在桌面窗口按上述步骤核验。点 **取消** 会停止试连，已添加的主机仍在列表中。

## 连接后与故障排查

连接成功后，在支持的任务中选择这台主机和远端目录。

添加远程项目时，如果窗口要求你授权访问已有项目，请先选择项目并允许访问。输入尚不存在的子目录路径后，按回车会保留路径和当前列表。点 **添加项目** 并确认即可创建目录。列表中的符号链接无法打开，请选择实际目录。

遇到 `SSH_AGENT_UNAVAILABLE` 时，在本机终端运行 `ssh-add -l` 查看代理里的密钥。[按错误代码查找](/docs/zh-cn/reference/errors/)

启动 Claude Code 任务时若看到 `ENOTEMPTY (rename)`，安装器会先隔离残留的 Claude 包目录，最多重试安装一次。仍在使用中的文件会保留在隔离目录中，避免中断已有会话。如果重试仍然失败，请让管理员检查远端运行时目录和仍在运行的会话，然后在主机详情中重试安装。同一主机自动启动任务时，最多会在一分钟内复用这条错误。
