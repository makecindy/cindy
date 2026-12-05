---
title: "接入模型"
description: "用 Cindy AI、订阅账号、API Key 或本机服务发出第一条消息。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/renderer/components/settings/ProviderConnectionDialog.tsx"
  - "packages/model-providers/src/providerPresetOAuth.ts"
  - "apps/desktop/src/main/local-model-runtime/localConnectDetect.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

打开 **设置 → 模型供应商**，选择你已经有权限使用的来源。

- **Cindy AI**：登录 Cindy 后查看该连接的状态、可用模型和余额。企业账号可用的模型取决于组织开通的服务。
- **已有订阅**：点 **添加供应商**，在 **订阅账号** 中选择服务，依提示在浏览器登录或输入一次性设备码。授权后回到 Cindy 选择模型。
- **API Key**：在 **添加供应商** 中搜索服务名称，把供应商签发的密钥填入连接表单，选择账号可用的模型并保存。
- **本机或自托管服务**：先启动模型服务并加载模型。在向导里选择检测到的服务，或点 **没找到？添加自定义**，填写服务实际提供的接口地址和模型 ID。

回到新任务，用模型选择器选择刚连接的模型，发送「回复一个‘好’」。如果连接已保存但模型未出现，检查它是否已启用，以及当前任务选择的引擎是否支持该模型。[模型错误排查](/docs/zh-cn/troubleshooting/overview/)
