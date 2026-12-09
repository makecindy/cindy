# Desktop 入口

继承根 [AGENTS.md](../../AGENTS.md)。
- 改 Desktop renderer 界面后运行 `pnpm ui:check --changed --theme all` 并核对 `overview.png`（标记 `UNCOVERED` 表示未验证）。
- 新增独立辅助 `BrowserWindow` 复用 `main/resource-usage-window/controller.ts` 的隐藏预热/双阶段就绪/隐藏复用/有界恢复基线（详见 [Electron 安全](../../docs/dev-rules/electron-security-and-process-boundaries.md)）。
