# Desktop 开发与验证

> **读取时机**：启动/重启/调试 Desktop 或修改 `ui:check` 工具之前
> **适用路径**：`scripts/restart-desktop-remote.mjs`、`scripts/desktop-dev-runner.mjs`、`scripts/dev-terminal.mjs`、`apps/desktop/scripts/ui-page/**`

- worktree 下改动不会热更到其他 checkout 启动的 dev 实例；需独立运行验证时用 `pnpm restart:desktop:remote -- --isolated=@worktree`（以 `DESKTOP_DEV_VERDICT=ready` 为准），Renderer UI 改动优先跑 `pnpm ui:check --changed --theme all`。
- macOS 上需要独立系统终端时，开发版和受监督个人版默认在已安装的 Ghostty 中复用窗口、新开命名标签页，不抢焦点。用 `CINDY_DEV_TERMINAL=auto|ghostty|terminal` 切换；自动模式只在标签页尚未创建时回退到 `Terminal.app`，避免重复启动。标签页由 `/bin/zsh` 执行启动脚本后退出，不依赖用户默认 shell，也不用会保留已退出标签页的 Ghostty surface `command` 模式。
- 清理旧实例的标签页时，只查询正在运行的 Ghostty 或 `Terminal.app`，按旧实例的精确 TTY 匹配；Ghostty 匹配并关闭后不再查询 `Terminal.app`。无法确认终端进程状态时跳过并记录原因，不启动未运行的终端。
- 交互式终端手动启动时，可给 `restart:desktop:remote` / `restart:desktop:local` / `dev:host` / `mobile:sim:start` 传 `--detach-terminal` 或设置 `CINDY_DEV_TERMINAL_DETACH=1`（环境开关仅对交互式 TTY 生效，防无头调用方退出误判；派生标签页写入 `CINDY_DEV_TERMINAL_SPAWNED=1` 防递归，`--reuse-terminal` 始终优先）；其他根 `package.json` 脚本可用 `pnpm dev:terminal <script> [args...]` 直接在 Ghostty 命名标签页中启动。

## Windows 任务栏唤醒

打包版从任务栏固定项无参启动时，在竞争 Electron 单实例锁前，通过本地管道向同锁域的提权实例交接固定的 `cindy://focus`，只恢复窗口，不导航。收到排队回执后才退出新进程；带参或无回执时仍走原启动流程。

固定项指向安装版而提权实例是个人版本时，安装版仅把 `active.json` 中的监听标记作为路由提示。校验个人版本完整性和运行中实例的镜像后，以普通权限启动同镜像的一次性进程，只转发聚焦请求，不加载主应用，也不放宽管道的用户、登录会话或镜像校验。等待回执最多 5 秒；旧版本、校验失败或无回执时沿用原仲裁。不迁移 profile 或修改固定项。

跨权限交接用提权 Windows 终端验证：构建 `apps/desktop/native/windows-taskbar/Cargo.toml`，再运行 `node apps/desktop/scripts/check-windows-deep-link-handoff.mjs --addon=<产物路径> --electron`。夹具不修改安装版、正式 profile 或系统协议关联。回执只证明请求已入队，窗口是否切到前台仍需用打包版从任务栏验收。
