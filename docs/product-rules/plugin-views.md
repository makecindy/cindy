# 插件交互视图

> **读取时机**：为插件或自定义 MCP 页面命名、设计新能力或调整跨设备体验之前
> **适用路径**：`apps/desktop/src/main/mcp-apps/**`、`packages/plugin-protocol/src/toolUi.ts`、`apps/desktop/src/renderer/cindy-brain/PluginUiView.tsx`、`apps/desktop/src/renderer/components/chat/McpAppCard.tsx`、`apps/mobile/src/session/McpAppCard.tsx`

插件和自定义 MCP 共用的界面称为「交互视图」（Interactive view）；只指插件时称为「插件交互视图」（Plugin view）。沿用代码和 SDK 中的既有名称，包括 `mcpApps` 字段。

面向用户界面、对外文档、内置技能、模型上下文与审批提示不得使用「MCP App / MCP Apps」，统一使用「交互视图 / 插件交互视图」（Interactive view / Plugin view）。

新能力只给插件交互视图；自定义 MCP 页面保留现有能力，不再扩展。插件声明的原生页面不在本文范围内，沿用原有规则。

桌面客户端默认使用 V2 保留策略。需要紧急回退时，在启动前设置 `CINDY_ENABLE_MCP_APP_RETENTION_V2=0`，重新启动桌面客户端后使用旧策略。

一项能力必须同时满足以下五条，才能按「没有副作用」开放：

1. 不接触用户数据或用户文件，不放宽联网范围。
2. 已装插件和现有交互视图的行为不变。
3. 不改变桌面与手机之间的通信方式。
4. 不常驻占用资源。
5. 只在该交互视图自己的隔离页面里生效。

这类能力由插件声明后才开启。安装确认列出声明的能力，用户无需逐项确认；已装插件升级时，仅当新增声明满足以上五条，且不扩大已批准的权限范围，才无需重新批准。若新版本扩大权限，仍须在更新前获得批准。

仅在本机生效的能力，在远程电脑和手机上不能只显示空白页面：页面离不开这项能力时，宿主直接提示当前设备不可用，并指明应在哪台电脑上使用；页面能自行降级时，宿主通过能力协商如实告知不支持，由页面降级。
