# Electron 进程边界与 Renderer 安全

> **读取时机**：修改 Renderer、preload、BrowserWindow、WebView、IPC 授权、外链或新增独立辅助窗口之前
> **适用路径**：`apps/desktop/src/preload/**`、`apps/desktop/src/main/security/**`、`apps/desktop/src/main/webview-security.ts`、`apps/desktop/src/main/bootstrap-electron.ts`、`apps/desktop/src/main/secondary-windows.ts`、`apps/desktop/src/main/*-window/**`、`apps/desktop/src/main/**/window.ts`、`apps/desktop/src/main/**/*Ipc.ts`、`apps/desktop/src/main/maker-ipc/{register,channels}.ts`

（Renderer 禁 `electron`/`node:*`、BrowserWindow 10 项安全字段、`createSecureWebPreferences`、preload 禁裸 `ipcRenderer`、单 CSP `onHeadersReceived`、Electron Fuses 均已由 `pnpm check:engineering-guards` 强制。）

- **IPC 授权边界**：新增 `ipcMain.handle/on` 必须验证 `event.senderFrame`（如 `assertTrustedAppRendererSender`）与运行时 payload 校验（`ipcValidate`），不信任 Renderer 传入的身份、路径或权限结论，不向 Renderer 返回堆栈、凭证、内部绝对路径或敏感响应。该限制适用于跨 IPC 返回给 Renderer 的错误信息，Main 的记录责任点仍须在转换前按[工程规范](engineering-conventions.md)留下本机诊断，普通上下文记单行安全摘要，敏感上下文仅记固定操作名、失败阶段与受控诊断码。
- **外链与导航**：`shell.openExternal` 仅接受经 `URL` 解析的 `http:`/`https:` 或静态白名单协议；新远程 session 同时配置 `setPermissionRequestHandler` 与 `setPermissionCheckHandler` 默认拒绝。
- **Markdown 内嵌 HTML**：保持 `skipHtml` 开启。无 DOM 解析仅提取 HTML 容器的文本、段落和换行，不透传属性、样式或链接，不保留 `script` / `style` / `iframe` / `object` 等子树。表格保留文字行，`details` 直接显示标题和正文；安全的独立图片沿用既有路径，不新增嵌套资源加载。文本提取在本地路径和任务深链转换之后运行，不触发文件查找或生成可点击入口。每段保留自己的源码位置，只遍历原始 Markdown 节点；宽块必须保持线性遍历，并保留 20 万段落回归的正文和兄弟节点断言。
- **独立辅助窗口生命周期基线（§3.1）**：复用 `main/resource-usage-window/controller.ts` 模式——`show: false` 隐藏预热、等业务内容就绪 IPC 再 `show()`（不以 `ready-to-show` 代替）、关闭转 `hide()` 并暂停后台轮询与重置瞬时交互态、独立轻量入口与收窄 preload、崩溃重建有上限。
- **侧栏独立窗口的显隐**：在 macOS 上，控制器调用 `show()`、`showInactive()` 或 `hide()` 后，窗口可见性可能已经改变，对应的原生事件却没有触发。分离整个侧栏或单个页签时，主动显隐后都要把窗口实际状态同步给该窗口的 Renderer，否则重新显示的页面可能一直空白。
