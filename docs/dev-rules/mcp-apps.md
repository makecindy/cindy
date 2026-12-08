# 交互视图（MCP Apps）工程规则

> **读取时机**：修改交互视图的沙箱、执行权限、本机与远程能力、跨版本协议或作者契约之前
> **适用路径**：`apps/desktop/src/main/mcp-apps/**`、`packages/plugin-protocol/src/toolUi.ts`、`apps/desktop/src/renderer/components/chat/McpAppCard.tsx`、`apps/desktop/src/renderer/cindy-brain/PluginUiView.tsx`、`apps/mobile/src/session/McpAppCard.tsx`、`apps/mobile/src/session/mcpAppNativeDocument.ts`、`packages/maker-shared/src/mcpAppController.ts`

- **页面始终按不受信任的第三方网页处理。** 桌面使用独立的 `cindy-mcp-app` scheme，宿主外层 iframe 加载可信代理，代理再用不同源的 iframe 加载页面。手机的原生 WebView 同样隔开代理与页面来源。保留 `allow-scripts allow-same-origin allow-forms` 的前提是这层来源隔离；不可把页面放回宿主来源，也不可把宿主桥直接交给页面。
- **页面声明的是允许访问的域，不是整份 CSP。** 宿主校验声明后按用途生成 CSP，外部连接、资源与子页面的许可不能相互替代。表单控件可用，但原生提交必须被 `form-action 'none'` 拦下。即便页面需要运行 WASM，也不为 JavaScript 打开 `unsafe-eval`。
- **执行电脑决定谁可以做什么。** MCP 连接、当前账号、工具可见性和操作审批都由执行端掌握。远程查看端负责显示和转发页面请求，不可用自己持有的账号、连接或权限代做。宿主把 View 绑定到调用方、账号和实际来源；任务卡片还要绑定任务、消息卡片及服务配置版本。异步等待后仍须复核，撤权后不能靠旧 View 继续操作。工具调用和发消息在断线时可能已经执行，不能因没收到回执而自动重放。
- **本机身份由宿主从调用通道判定。** 页面参数不能把远程请求变成本机请求。只给执行电脑的能力，既要在能力协商中排除远程端，也要在执行入口校验。页面能降级时按实际支持情况协商；缺了能力就无法使用时，提示用户去哪台电脑打开。见[插件交互视图产品规则](../product-rules/plugin-views.md)。
- **跨端兼容不降低隔离级别。** 按[协议兼容规则](protocol-compatibility.md)追加可选字段，旧端忽略未知字段。新查看端遇到旧执行端缺少必需的视图协议时，拒绝打开并提示更新；不得回退到直接渲染任意 HTML。共享任务访客查看普通历史工具卡片时只拿摘要，不凭历史消息创建交互实例。插件任务主页面另按该任务的读取、交互授权处理。
- **保留旧批准的效力，不凭缺失字段授予新权限。** 旧批准记录缺字段仍可读取，不能因此要求用户重新批准原有能力，也不能把旧批准解释为已经同意新增授权。安装、默认下发及扩权的具体判据沿用[插件安全与存量兼容规则](plugin-security-and-authoring.md)。
- **作者与宿主使用同一份已发布契约。** 已发布的作者清单契约不可原地修改，有变化发布新修订。宿主提供给页面的 SDK 和宿主自己的 AppBridge 必须来自同一版本的官方 `@modelcontextprotocol/ext-apps`。页面如何声明和探测能力见[插件界面作者手册](../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-host-ui.md)。
