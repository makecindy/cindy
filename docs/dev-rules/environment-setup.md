# 开发环境与依赖准备

> **读取时机**：首次克隆、新 worktree 安装依赖、配置隔离测试环境或修改依赖配置之前
> **适用路径**：`pnpm-workspace.yaml`、`.npmrc`、`.nvmrc`、`scripts/ensure-deps.mjs`、`scripts/run-isolated-test.mjs`

- 环境版本以根 `package.json` `engines`/`packageManager` 为准；新 worktree 独立执行 `pnpm install`（勿加 `--ignore-scripts`，勿跨 checkout 复制 `node_modules`）。
- 隔离测试统一使用 `pnpm test:isolated -- <命令>`（`scripts/run-isolated-test.mjs`），不要各任务手写临时包装脚本：默认拒收继承的 `GIT_*` 环境变量（防子进程误写宿主 `.git` 元数据），把 `HOME`/`TMPDIR`/`XDG_*`/`NODE_COMPILE_CACHE` 隔离进独占临时目录；macOS 同卷复用离线依赖优先用 APFS 写时复制克隆（`cloneDirectoryCow`），禁止反复物理解压大型依赖归档。
- 隔离测试默认设 `TSX_DISABLE_CACHE=1`（防共享 `/tmp/tsx-<uid>` 缓存溢出）。只有 `node --test` 的文件数多于实际并发（通配符或不写文件按多算），或运行 `pnpm test` 这类没点名测试文件的包脚本时，才改用本轮 `TMPDIR` 里的缓存，任何 `--cleanup` 模式结束时都会删除。用 `bash -c` 包一层时启动器看不到文件数，一律关闭；切目录请用 `--cwd`。测试给子进程自建环境变量时须带上 `TMPDIR`（Windows 为 `TEMP`），否则会写回共享目录。
- 隔离测试需要保留失败现场时默认执行 `--cleanup slim`：删除能重建的 `node_modules`、`offline-deps`、`deps.tar`、tsx 缓存与 Node 编译缓存（`tmp/node-compile-cache`），仅保留轻量日志、脚本与回执。`all` 删除整个沙箱，`none` 只删 tsx 缓存。反复使用同一个 `--sandbox` 时，`slim` 之后的下一轮要重新编译；想复用编译缓存就用 `--cleanup none`，用完自行删除沙箱。
- Desktop runtime pin（`tools/<kind>/latest.json` 与 Claude Agent SDK）由每日 `vendor-update` CI（`scripts/vendor-update.mjs`）升级：取发布满 24 小时的上游版本并校验上游校验和，在无凭证 job 里用真实二进制跑冒烟与 maker-core `integration` tier，失败的组件留在原 pin，其余开 PR。普通改动不手改 pin；改 pin 的 PR 同样要过这个测试门（本机 `pnpm vendors:gate`）。Codex 只升到 `native-auto-review-policy.ts` 已核验的版本。有版本打包缺省 `--vendors pinned`，只核对 pin 的 SHA-256 与大小，不执行上游代码。
- macOS 构建与签名可以分机：不持有密钥的打包机跑 `package-desktop.mjs --version … --region … --stage build`，产出未签名 zip 与 `signing.mode = pending` 的 build-info（要开 Touch ID 时设公开的 `APPLE_TEAM_ID`）；签名机跑 `pnpm --dir apps/desktop release:sign --build-info <文件>`，核对 zip 的 SHA-256 与大小后签名、公证、出 DMG 与热更 ZIP，不跑 forge、pnpm install 或任何 Agent 运行时代码。分机只让密钥离开打包机，不证明包的内容，打包机仍按发版环境管理。Windows 继续用 `CINDY_WIN_SIGN_CMD`，Linux 包不签名。
- 只在打包后才出现的启动失败（模块加载顺序、原生模块解包、资源布局）由 `packaged-desktop-startup` 拦截：它真正打包并启动 App，确认数据库能打开、界面进入工作区、同一数据目录能再次启动。影响 Desktop 产物的 PR 跑 Linux 并计入 `verify`；主干与 CodeQL 同一次运行跑三个平台（macOS 为 x64，arm64 需本机复现），`scripts/get-release-ready-commit.mjs` 只返回三个平台都通过的提交。本机复现：`NODE_ENV=production pnpm --filter desktop package`（与正式包一致，缺少它会漏掉 Electron fuses）后执行 `pnpm --filter desktop package:startup`，全程使用隔离的临时数据目录且不联网。
- 不要用 `--no-sandbox` 绕过 Linux Electron SUID sandbox；Mobile 编译需 Rust >= 1.88。
