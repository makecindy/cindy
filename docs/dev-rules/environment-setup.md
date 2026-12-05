# 开发环境与依赖准备

> **读取时机**：首次克隆、新 worktree 安装依赖或修改依赖配置之前
> **适用路径**：`pnpm-workspace.yaml`、`.npmrc`、`.nvmrc`、`scripts/ensure-deps.mjs`

- 环境版本以根 `package.json` `engines`/`packageManager` 为准；新 worktree 独立执行 `pnpm install`（勿加 `--ignore-scripts`，勿跨 checkout 复制 `node_modules`）。
- 不要擅自修改 `tools/<kind>/latest.json` 二进制版本 pin；不要用 `--no-sandbox` 绕过 Linux Electron SUID sandbox；Mobile 编译需 Rust >= 1.88。
