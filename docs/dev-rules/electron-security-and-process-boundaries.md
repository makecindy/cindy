# Electron 进程边界与 Renderer 安全

> **读取时机**：修改 Renderer、preload、BrowserWindow、WebView、IPC 授权、外链或新增独立辅助窗口之前
> **适用路径**：`apps/desktop/src/preload/**`、`apps/desktop/src/main/security/**`、`apps/desktop/src/main/webview-security.ts`、`apps/desktop/src/main/bootstrap-electron.ts`、`apps/desktop/src/main/secondary-windows.ts`、`apps/desktop/src/main/*-window/**`、`apps/desktop/src/main/**/window.ts`、`apps/desktop/src/main/**/*Ipc.ts`、`apps/desktop/src/main/maker-ipc/{register,channels}.ts`

（Renderer 禁 `electron`/`node:*`、BrowserWindow 10 项安全字段、`createSecureWebPreferences`、preload 禁裸 `ipcRenderer`、单 CSP `onHeadersReceived`、Electron Fuses 均已由 `pnpm check:engineering-guards` 强制。）

- **IPC 授权边界**：新增 `ipcMain.handle/on` 必须验证 `event.senderFrame`（如 `assertTrustedAppRendererSender`）与运行时 payload 校验（`ipcValidate`），不信任 Renderer 传入的身份、路径或权限结论，不向 Renderer 返回堆栈/凭证/内部绝对路径。
- **外链与导航**：`shell.openExternal` 仅接受经 `URL` 解析的 `http:`/`https:` 或静态白名单协议；第三方自定义 URL Scheme（如 `eudic://`、`obsidian://`、`anki://`、`pab://`）须经独立受控入口（`shell:open-custom-external` 或 MCP App `ui/open-link`）硬拦截高危/内部协议、拒绝内嵌凭据与超长地址，并在首次打开时经主进程原生确认框展示协议名与完整目标 URL，仅在用户明确确认一次或加入协议白名单后放行；新远程 session 同时配置 `setPermissionRequestHandler` 与 `setPermissionCheckHandler` 默认拒绝。
- **独立辅助窗口生命周期基线（§3.1）**：复用 `main/resource-usage-window/controller.ts` 模式——`show: false` 隐藏预热、等业务内容就绪 IPC 再 `show()`（不以 `ready-to-show` 代替）、关闭转 `hide()` 并暂停后台轮询与重置瞬时交互态、独立轻量入口与收窄 preload、崩溃重建有上限。
