# Desktop 开发与验证

> **读取时机**：启动/重启/调试 Desktop 或修改 `ui:check` 工具之前
> **适用路径**：`scripts/restart-desktop-remote.mjs`、`scripts/desktop-dev-runner.mjs`、`apps/desktop/scripts/ui-page/**`

- worktree 下改动不会热更到其他 checkout 启动的 dev 实例；需独立运行验证时用 `pnpm restart:desktop:remote -- --isolated=@worktree`（以 `DESKTOP_DEV_VERDICT=ready` 为准），Renderer UI 改动优先跑 `pnpm ui:check --changed --theme all`。
