---
title: "按报错查找解决办法"
description: "复制错误代码，检查模型或设备，再收集诊断信息。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/AboutSection.tsx"
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/main/remote-ssh/connect-failure.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

复制报错里的代码，用本站搜索或打开[错误代码速查](/docs/zh-cn/reference/errors/)。速查中的提示与当前仓库桌面版的文案一起更新。

- **模型返回 400**：先在原任务中记下模型和来源。在模型连接设置核对服务地址、接口协议和模型 ID，然后在新任务里用一条纯文字消息重试。供应商返回的说明可以区分模型不支持某项输入和请求参数错误。
- **手机找不到电脑**：核对账号和版本，检查电脑是否在线以及是否开启同账号设备控制。[手机连接步骤](/docs/zh-cn/devices/mobile/)
- **SSH 密钥代理不可用**：打开远端机器的 **管理密钥**，检查所选密钥对应的代理。[SSH 连接步骤](/docs/zh-cn/devices/ssh/)
- **`LAZY_CREATE_FAILED`**：任务会话启动失败。查看代码后面更具体的报错；如果提示账号额度受限，先检查该账号的可用额度，或选择其他可用连接后重试。

## 反馈问题

在 **设置 → 关于** 查看版本和 **日志目录**。重现一次问题并记下时间。在[问题反馈](https://github.com/makecindy/cindy/issues/new/choose)中提供系统、版本、重现步骤、预期结果、实际报错，以及相应时段的日志片段。发送前移除密钥、账号和私人文件内容。
