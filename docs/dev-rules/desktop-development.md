# Desktop 开发与验证

> **读取时机**：修改 Desktop 渲染层（尤其是常驻视图与高频热路径）、启动/重启/调试 Desktop 或修改 `ui:check` 工具之前
> **适用路径**：`apps/desktop/src/renderer/**`、`apps/desktop/scripts/ui-page/**`、`scripts/restart-desktop-remote.mjs`、`scripts/desktop-dev-runner.mjs`、`scripts/dev-terminal.mjs`

## 常驻视图与渲染热路径防泄漏

- **禁在常驻大组件里写交错依赖的 `useCallback` 闭包链**：侧栏、主布局、会话主视图、输入框、右侧栏外壳、列表行等长期挂载组件（如 `CCAgentSidebarUpper`、`MainLayout`、`CCAgentSessionView`、`ChatInput`、`RightSidebarShell`、`SessionItem`）在窗口存活期内不会卸载。同一次渲染内创建的闭包共享同一个 V8 Context，多个 `useCallback`（或 `useMemo` 内捕获回调）依赖交错变化时会互相链式留住历次旧渲染作用域，导致旧会话列表、消息与 DOM 持续滞留。
  - 只被本组件内部调用的逻辑写成普通函数；无组件实例依赖的筛选、排序、投影与渲染辅助函数提升为模块顶层纯函数并显式传参。
  - 交给子组件或仅在事件／副作用里调用、无需靠引用变化触发下游 `useEffect` 的回调，改用 `useStableCallback`（`apps/desktop/src/renderer/hooks/useStableCallback.ts`；它在 `useInsertionEffect` 同步更新，**不可在渲染期间调用**）。
  - 仅当引用变化本身必须触发副作用时才保留 `useCallback`，并收窄依赖，避免把大对象与高频变动回调混入同一闭包链。改动这些常驻文件前先查该文件既有写法惯例与近期性能／内存修复历史，不把已清零的 `useCallback` 链写回。
- **防高频重建、状态队列与监听留存**：
  - 定时任务索引、流式增量和广播驱动的 store／hook（如 `useAutomationScheduleSessionIndex`、`makerChatStore`）刷新时按内容比对，未变化条目与外层容器（`Map`／`Array`／对象）复用旧引用，整份未变时跳过 `setState` 与广播，避免每次事件重建对象图、放大重绘与闭包链累积或引发下游 `useEffect` 反复触发。
  - 渲染层队列、乐观状态、待处理表与缓存必须有界，并在会话切换、组件卸载或窗口隐藏时及时清理；事件订阅、`MutationObserver`／`ResizeObserver`、`requestAnimationFrame` 与定时器须在卸载时清理干净，节流分支不得残留 detached DOM 引用；窗口隐藏或右侧栏／页签折叠时暂停后台刷新（同时监听主进程窗口隐藏广播，不只看 `document.visibilityState`）。
- **内存与性能回归验证**：修复常驻视图或渲染热路径的内存泄漏／隐蔽性能回归时，除局部单测外，补真实组件 `WeakRef` + GC 回收回归测试，或使用 `apps/desktop/scripts/benchmark-electron-memory.mjs` / `apps/desktop/scripts/take-heap-snapshot.mjs` 做真实堆快照与前后实测对比，并同步沉淀防复发护栏（如 `scripts/check-engineering-guards.mjs` 静态守卫或回归测试）。

## 运行验证与调试环境

- worktree 下改动不会热更到其他 checkout 启动的 dev 实例；Renderer 界面与交互改动优先跑 `pnpm ui:check --changed --theme all`（修旧问题加 `--compare` 对照）并核对 `overview.png`；`ui:check` 报告里 `not covered` 的跨进程、登录、发送、滚动、切换或快捷键路径，须补对应 E2E（如 `apps/desktop/scripts/*.e2e.mjs` / Playwright）或 `pnpm restart:desktop:remote -- --isolated=@worktree`（以 `DESKTOP_DEV_VERDICT=ready` 为准）真实运行验证。
- macOS 上需要独立系统终端时，开发版和受监督个人版默认在已安装的 Ghostty 中复用窗口、新开命名标签页，不抢焦点。用 `CINDY_DEV_TERMINAL=auto|ghostty|terminal` 切换；自动模式只在标签页尚未创建时回退到 `Terminal.app`，避免重复启动。标签页由 `/bin/zsh` 执行启动脚本后退出，不依赖用户默认 shell，也不用会保留已退出标签页的 Ghostty surface `command` 模式。
- 清理旧实例的标签页时，只查询正在运行的 Ghostty 或 `Terminal.app`，按旧实例的精确 TTY 匹配；Ghostty 匹配并关闭后不再查询 `Terminal.app`。无法确认终端进程状态时跳过并记录原因，不启动未运行的终端。
- 交互式终端手动启动时，可给 `restart:desktop:remote` / `restart:desktop:local` / `dev:host` / `mobile:sim:start` 传 `--detach-terminal` 或设置 `CINDY_DEV_TERMINAL_DETACH=1`（环境开关仅对交互式 TTY 生效，防无头调用方退出误判；派生标签页写入 `CINDY_DEV_TERMINAL_SPAWNED=1` 防递归，`--reuse-terminal` 始终优先）；其他根 `package.json` 脚本可用 `pnpm dev:terminal <script> [args...]` 直接在 Ghostty 命名标签页中启动。
