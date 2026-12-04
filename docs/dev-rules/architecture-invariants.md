# 架构原则与不变量

> **读取时机**：修改主界面布局树或桌面/Node Host 共用主体端口装配之前
> **适用路径**：`apps/host/**`、`apps/desktop/src/main/**/*.desktop.ts`、`apps/desktop/src/main/**/*Core.ts`、`apps/desktop/src/main/layout/**`、`apps/desktop/src/shared/layoutTree.ts`、`apps/desktop/src/renderer/panels/registry.ts`

（包解耦、Main 禁动态 `import()`、`*Core.ts` 禁 import Electron/`*.desktop` 已由 `pnpm check:engineering-guards` 机械门禁。）

- **布局树**：面板身份是 `panelKind` 而非左/右位置；`chat-main` 唯一、不可关闭/折叠、最小宽 400px；含 webview 的边组离页时只能 `setPanelKindParked` 停放不可卸载（否则重载 webContents，#8081），停放前后保持同 key 同类型。
- **双启动器共用主体**：给 `*Core.ts` 新增端口/依赖时，Desktop（`*.desktop.ts`）与 Node Host（`apps/host`）必须同步接入，并运行 `pnpm --filter @cindy/host test && pnpm --filter @cindy/host typecheck`；端口使用转调闭包，不在模块加载时固化函数引用。
- **测试目录替身**：测 `os.homedir()` 时注入替身，不要只改 `process.env.HOME`（threads 池下 libuv 不读线程 env）。
