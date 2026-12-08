# 交互视图工程规则

> **读取时机**：修改交互视图隔离、授权、跨端兼容、作者契约，或相关共享消息投影、设备通道、安装批准、权限展示之前
> **适用路径**：`apps/desktop/src/main/mcp-apps/**`、`apps/desktop/src/main/mcp-integrations/pluginAppRegistryCore.ts`、`apps/desktop/src/main/device-link/{sharedTaskDispatch,sharedTaskMessageOrigin}.ts`、`apps/desktop/src/renderer/components/chat/McpAppCard.tsx`、`apps/desktop/src/renderer/cindy-brain/PluginUiView.tsx`、`apps/mobile/src/session/{McpAppCard,McpAppViews,NativeMcpAppSurface}.tsx`、`apps/mobile/src/session/{mcpAppView,mcpAppNativeDocument}.ts`、`apps/mobile/modules/cindy-html-preview/**`、`apps/host/src/plugins/gateway.ts`、`packages/maker-shared/src/{mcpApps,mcpAppSdk,mcpAppSdkCache,mcpAppController}.ts`、`packages/plugin-protocol/src/{toolUi,appCsp,hostUi,manifest}.ts`、`packages/plugin-protocol/scripts/authorManifest.mjs`、`packages/plugin-protocol/author/**`

- **隔离。** 宿主桥只交给可信代理。页面保留自身来源时，必须与宿主、代理都不同源；没有独立资源 URL 时不授予 `allow-same-origin`。特权请求须核验实际发起帧、调用方和当前 View，页面及子页面不能取得代理权限。
- **页面权限。** 宿主校验外部来源并按用途生成 CSP。插件各类外部来源均受限于 `network.hosts`；自定义 MCP 无此清单约束。页面可以处理 submit，或用 `method=dialog` 关闭对话框；会导航或外发的原生提交一律禁止。本机计算能力按资源声明启用，不放宽联网或设备权限，不开启 JavaScript `eval`。隔离页另限摄像头、麦克风、定位及写剪贴板。
- **归属与审批。** 普通工具卡只能从宿主标记的有效助手消息打开。执行端掌握 MCP 连接、账号、工具可见性和授权；工具卡与具名插件页面分别授权。查看端可获准打开链接，不能代为授权。操作生效前、异步结果交付前，复核任务归属、来源（含卡片及配置版本）和当前文档；同一 View 换页，旧审批、请求和回复即失效。断线后不自动重放工具调用或发消息。页面专用工具和结果 `_meta` 不因展示为卡片而传给模型。
- **本机与远程。** 由可信调用通道判定本机身份。执行电脑专属的能力或上下文，远程端不宣称也不提供；执行入口独立校验。宿主按声明的使用条件决定是否提示，页面按实际能力降级。插件文件只可在当前 View 所属的已批准安装版本及为它声明的范围内读取；校验发起帧，限制路径和读取量，View 失效后拒绝在途读取。见[产品规则](../product-rules/plugin-views.md)。
- **跨端兼容。** 按[协议兼容规则](protocol-compatibility.md)，新增可选字段须先经旧端解析器或兼容用例验证；若旧端拒绝未知键，先协商再发送，或沿用旧格式。缺必需通道才提示升级；缺可选能力按已有能力运行，不能退回执行任意 HTML。共享访客查看普通历史工具卡时，执行端在历史与推送出口只发可展示摘要，不向查看端下发原始结果。插件任务主页面另按该任务的读取、交互权限处理。
- **存量批准。** 旧记录缺字段仍可读，不据此推断新授权或要求重新批准原有能力。新增声明不等于扩权；新增域名、可调用工具等真实扩权仍按批准差异处理。见[插件安全与存量兼容规则](plugin-security-and-authoring.md)。
- **作者契约。** 作者声明和 Schema 须与已发布修订的公开字段一致；已发布修订不原地修改。宿主提供官方 SDK 时，须与执行端 AppBridge 使用同一版本的 `@modelcontextprotocol/ext-apps`，并保留作者已有的模块映射。缺可选 SDK 时仍可打开自带 SDK 的页面。见[插件界面作者手册](../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-host-ui.md)。

## 保留名称

永久保留标准名称（`@modelcontextprotocol/ext-apps`、`io.modelcontextprotocol/ui` 及标准字段）、清单 `mcpApps` 和已发布作者契约字段、手机或旧端使用的通道（ `maker:mcp-apps:v1`）与字段、历史消息字段（ `mcpApp`、`mcpAppHistory`）。
保留页面 scheme `cindy-mcp-app`，资源地址和来源校验依赖它。内部目录、文件、组件、函数和翻译键可随 Host 迁移改名。
