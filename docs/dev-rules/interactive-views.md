# 交互视图工程规则

> **读取时机**：改动交互视图隔离、授权、跨端兼容、作者契约或共享消息投影、设备通道、安装批准、权限展示前
> **适用路径**：`apps/desktop/src/main/mcp-apps/**`、`apps/desktop/src/main/mcp-integrations/pluginAppRegistryCore.ts`、`apps/desktop/src/main/device-link/{sharedTaskDispatch,sharedTaskMessageOrigin}.ts`、`apps/desktop/src/renderer/components/chat/McpAppCard.tsx`、`apps/desktop/src/renderer/cindy-brain/PluginUiView.tsx`、`apps/mobile/src/session/{McpAppCard,McpAppViews,NativeMcpAppSurface}.tsx`、`apps/mobile/src/session/{mcpAppView,mcpAppNativeDocument}.ts`、`apps/mobile/modules/cindy-html-preview/**`、`apps/host/src/plugins/gateway.ts`、`packages/maker-shared/src/{mcpApps,mcpAppSdk,mcpAppSdkCache,mcpAppController}.ts`、`packages/plugin-protocol/src/{toolUi,appCsp,hostUi,manifest}.ts`、`packages/plugin-protocol/scripts/authorManifest.mjs`、`packages/plugin-protocol/author/**`

- **隔离。** 宿主桥只给可信代理。页面保留来源时须与宿主、代理不同源；无独立资源 URL 不给 `allow-same-origin`。特权请求核验发起帧、调用方、当前 View，页面和子页无代理权。桌面可信代理的直接插件子帧沿用入口导航限制。成功加载后若 CSP 拒绝换页并以错误文档替换子帧，释放旧视图并按已保存状态重新打开。独立来源页面的代理消息须核验窗口和来源，回包指定该来源。已有不透明源页面仍使用其独立的沙箱消息路径。
- **页面权限。** 宿主分用途校验来源、生成 CSP。插件外部来源限于 `network.hosts`，自定义 MCP 无此清单约束。可处理 submit 或用 `method=dialog` 关闭对话框，禁止导航或外发的原生提交。本机计算按资源声明启用，不扩张网络、设备权限，不开 JavaScript `eval`；摄像头、麦克风、定位和写剪贴板另受限制。
- **归属与审批。** 普通工具卡只从宿主标记的有效助手消息打开。执行端掌握 MCP 连接、账号、工具可见性和授权；工具卡与具名页分别授权。查看端可获准打开链接，不能代为授权。操作生效及异步交付前复核任务、来源（含卡片、配置版本）和当前文档；换页后旧审批、请求、回复失效。断线不重放工具调用或消息。页面专用工具、结果 `_meta` 不因展示为卡片而传给模型。
- **本机与远程。** 可信通道判定本机身份；执行端专属能力和上下文，远程端不宣称也不提供，执行入口独立校验。宿主按使用条件提示，页面按实际能力降级。只读当前 View 已批准安装版本为它声明的文件；核验帧、限制路径和读取量，View 失效即拒绝在途读取。见[产品规则](../product-rules/plugin-views.md)。
- **跨端兼容。** 新增可选字段先用旧解析器或兼容用例验证；拒绝未知键时先协商或沿用旧格式。缺必需通道提示升级，缺可选能力则降级，禁止回退执行 HTML。共享访客的普通卡片历史和推送只由执行端发可展示摘要。插件任务主页按任务读取、交互权限处理。见[协议兼容](protocol-compatibility.md)。
- **存量批准。** 旧记录缺字段仍可读，不推断新授权、不重批原有能力。新增声明不等于扩权；新增域名、可调用工具等扩权按[批准差异](plugin-security-and-authoring.md)处理。
- **作者契约。** 作者声明和 Schema 须符合已发布修订的公开字段，不原地改版。宿主 SDK 与执行端 AppBridge 用同版本 `@modelcontextprotocol/ext-apps`，保留作者映射；缺可选 SDK 仍可打开自带 SDK 的页面。见[手册](../../apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-host-ui.md)。

## 桌面中转页与外壳

- 外壳挂载并隐藏、显示或移除 iframe，接收通知前核对发送窗口。资源就绪、资源交互、隐藏期间活动和初始工具活动还须匹配当前中转页来源。显示组件根据通知更新首帧、尺寸和全屏状态，并决定何时关闭。
- 直连中转页向外壳报告握手开始、初始化完成、资源就绪、工具结果送达、初始工具活动、尺寸、Escape、宿主上下文、故障、资源交互和隐藏期间活动。宿主上下文取自宿主，页面须经资源窗口发送允许转发的状态。外壳向中转页发送主题、窗口暂停状态以及保留视图的关闭指令，发送目标为当前中转页来源，中转页核对发送窗口是父窗口。
- 宠物视图使用透明、不可点击的 iframe。外壳向中转页发送 `cindy:composer-pet`，并在核对发送窗口、来源和字段后接收 `cindy:pet-position` 与 `cindy:pet-visibility`。
- 直连中转页通过 `/bridge` 转交业务请求、响应和关闭握手。旧代理的 `sandbox-proxy-ready` 握手与 JSON-RPC 仍走原代理通道。手机端沿用自己的代理握手。

## 改名约束

清单 `mcpApps`、作者契约字段、SDK 导入名和 Cindy 能力键可随新作者契约修订改名，旧名永久兼容。已装版本按批准记录还原的清单与候选清单，均先归一别名再计算权限指纹和授权差异，不能因改名要求重新批准。
跨端通道（ `maker:mcp-apps:v1`）、存储字段（ `mcpApp`、`mcpAppHistory`）须新旧都能读，按版本协商格式。改页面来源 `cindy-mcp-app` 前须评估存储、地址与来源校验。
标准线路名（`io.modelcontextprotocol/ui`、`ui/` 方法、`_meta.ui`）不改；作者入口可用别名。内部目录、文件、组件、函数、翻译键随 Host 迁移改名。
改带旧名的文件或目录前，先在 `makecindy/cindy-lizi-skills` 的 `review-pr/config/pr-rules.json` 追加新路径，保留旧路径：维护者确认用 `signoffGate.pluginBase.paths`，仅展示标签用 `statusLabels.labels["touches:plugin-base"].extraPaths`。规则生效后再提改名 PR，同步本文件和 `docs/product-rules/plugin-views.md` 的适用路径、重新生成 rule-index，并更新 `scripts/ci-changes.mjs`、`scripts/ci-desktop-related.mjs`、`scripts/engineering-guards-baseline.json`、`scripts/test-workspaces.config.mjs` 的引用。合并后验证新路径能打上 `touches:plugin-base`，强门路径能触发维护者确认，再移除旧路径。
新能力、新名称须双向验证：老插件在新客户端免重批、行为不变；新插件在老客户端可降级，否则声明 `minCindyVersion`，并在页面里探测能力、提示升级，不可白屏或报错。
