# 开发环境与依赖准备

> **读取时机**：首次克隆、新 worktree 安装依赖或修改依赖配置之前
> **适用路径**：`pnpm-workspace.yaml`、`.npmrc`、`.nvmrc`、`scripts/ensure-deps.mjs`

- 环境版本以根 `package.json` `engines`/`packageManager` 为准；新 worktree 独立执行 `pnpm install`（勿加 `--ignore-scripts`，勿跨 checkout 复制 `node_modules`）。
- Desktop runtime pin（`tools/<kind>/latest.json` 与 Claude Agent SDK）由每日 `vendor-update` CI（`scripts/vendor-update.mjs`）升级：取发布满 24 小时的上游版本并校验上游校验和，在无凭证 job 里用真实二进制跑冒烟与 maker-core `integration` tier，失败的组件留在原 pin，其余开 PR。普通改动不手改 pin；改 pin 的 PR 同样要过这个测试门（本机 `pnpm vendors:gate`）。Codex 只升到 `native-auto-review-policy.ts` 已核验的版本。有版本打包缺省 `--vendors pinned`，只核对 pin 的 SHA-256 与大小，不执行上游代码。
- macOS 构建与签名可以分机：不持有密钥的打包机跑 `package-desktop.mjs --version … --region … --stage build`，产出未签名 zip 与 `signing.mode = pending` 的 build-info（要开 Touch ID 时设公开的 `APPLE_TEAM_ID`）；签名机跑 `pnpm --dir apps/desktop release:sign --build-info <文件>`，核对 zip 的 SHA-256 与大小后签名、公证、出 DMG 与热更 ZIP，不跑 forge、pnpm install 或任何 Agent 运行时代码。分机只让密钥离开打包机，不证明包的内容，打包机仍按发版环境管理。Windows 继续用 `CINDY_WIN_SIGN_CMD`，Linux 包不签名。
- 不要用 `--no-sandbox` 绕过 Linux Electron SUID sandbox；Mobile 编译需 Rust >= 1.88。
