# Desktop 入口

继承根 [AGENTS.md](../../AGENTS.md)。
- 改 Desktop renderer 界面后运行 `pnpm ui:check --changed --theme all` 并核对 `overview.png`（标记 `UNCOVERED` 表示未验证）；`ui:check` 未覆盖的跨进程交互、性能或内存改动补对应 E2E 或真实运行验证。
- 改常驻视图或渲染热路径前先读 [Desktop 开发与验证](../../docs/dev-rules/desktop-development.md)（防 `useCallback` 闭包链与状态队列留存泄漏），并核对同文件既有写法与近期性能/内存修复历史。
- 新增独立辅助 `BrowserWindow` 复用 `main/resource-usage-window/controller.ts` 的隐藏预热/双阶段就绪/隐藏复用/有界恢复基线（详见 [Electron 安全](../../docs/dev-rules/electron-security-and-process-boundaries.md)）。
