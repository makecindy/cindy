# 开发环境与依赖准备

> **读取时机**：首次克隆、新 worktree 安装依赖、配置隔离测试环境或修改依赖配置之前
> **适用路径**：`pnpm-workspace.yaml`、`.npmrc`、`.nvmrc`、`scripts/ensure-deps.mjs`、`scripts/run-isolated-test.mjs`

- 环境版本以根 `package.json` `engines`/`packageManager` 为准；新 worktree 独立执行 `pnpm install`（勿加 `--ignore-scripts`，勿跨 checkout 复制 `node_modules`）。
- 本机执行 `pnpm --filter @cindy/host test`、`test:shard`、`test:files` 时，每批最多用 3 个测试进程，与同一用户、同一系统临时目录下的 Vitest、类型检查和构建共享自动计算的额度。通过 `pnpm test:isolated -- pnpm --filter @cindy/host test` 运行时，外层先申请额度再创建隔离环境。CI 沿用原并发策略。
- 隔离测试统一使用 `pnpm test:isolated -- <命令>`（`scripts/run-isolated-test.mjs`），不要各任务手写临时包装脚本：默认拒收继承的 `GIT_*` 环境变量（防子进程误写宿主 `.git` 元数据），把 `HOME`/`TMPDIR`/`XDG_*`/`NODE_COMPILE_CACHE` 隔离进独占临时目录；显式传入 `--sandbox <dir>` 时仅接受不存在、空目录或带 `.cindy-isolated-sandbox.json` 归属标记的物理目录（其余情况以退出码 78 拒绝且不做清理）；macOS 同卷复用离线依赖优先用 APFS 写时复制克隆（`cloneDirectoryCow`），禁止反复物理解压大型依赖归档。
- 隔离测试默认设 `TSX_DISABLE_CACHE=1`（防共享 `/tmp/tsx-<uid>` 缓存溢出）。只有 `node --test` 的文件数多于实际并发（通配符或不写文件按多算），或运行 `pnpm test` 这类没点名测试文件的包脚本时，才改用本轮 `TMPDIR` 里的缓存，任何 `--cleanup` 模式结束时都会删除。用 `bash -c` 包一层时启动器看不到文件数，一律关闭；切目录请用 `--cwd`。测试给子进程自建环境变量时须带上 `TMPDIR`（Windows 为 `TEMP`），否则会写回共享目录。
- 隔离测试需要保留失败现场时默认执行 `--cleanup slim`：删除能重建的 `node_modules`、`offline-deps`、`deps.tar`、tsx 缓存与 Node 编译缓存（`tmp/node-compile-cache`），仅保留轻量日志、脚本与回执。`all` 删除整个沙箱，`none` 只删 tsx 缓存。反复使用同一个 `--sandbox` 时，`slim` 之后的下一轮要重新编译；想复用编译缓存就用 `--cleanup none`，用完自行删除沙箱。
- Desktop runtime pin（`tools/<kind>/latest.json` 与 Claude Agent SDK）由每日 `vendor-update` CI（`scripts/vendor-update.mjs`）升级：取发布满 24 小时的上游版本并校验上游校验和，在无凭证 job 里用真实二进制跑冒烟与 maker-core `integration` tier，失败的组件留在原 pin，其余开 PR。普通改动不手改 pin；改 pin 的 PR 同样要过这个测试门（本机 `pnpm vendors:gate`）。Codex 只升到 `native-auto-review-policy.ts` 已核验的版本。有版本打包缺省 `--vendors pinned`，只核对 pin 的 SHA-256 与大小，不执行上游代码。
- macOS 构建与签名可以分机：不持有密钥的打包机跑 `package-desktop.mjs --version … --region … --stage build`，产出未签名 zip 与 `signing.mode = pending` 的 build-info（要开 Touch ID 时设公开的 `APPLE_TEAM_ID`）；签名机跑 `pnpm --dir apps/desktop release:sign --build-info <文件>`，核对 zip 的 SHA-256 与大小后签名、公证、出 DMG 与热更 ZIP，不跑 forge、pnpm install 或任何 Agent 运行时代码。分机只让密钥离开打包机，不证明包的内容，打包机仍按发版环境管理。内置 Host 的包，打包和签名都必须传 `--managed-host-sha256`，填签 Host 时独立记下的摘要，对不上就停，见 [Host 签名交付](../../scripts/host-signing/README.md)。Windows 继续用 `CINDY_WIN_SIGN_CMD`，Linux 包不签名。
- **发版启动检查**：有版本的包必须从最终安装包（签名公证后的 DMG、Windows 热更 ZIP、deb）里取出 App，用全新数据启动到主界面，退出后用同一份数据再启动一次。通过前 `build-info.json` 的 `files` 为空、文件列在 `unverifiedFiles`；没通过会删除本次产物，日志和截图留在 `apps/desktop/release/startup-evidence/`。检查全程用隔离的临时数据且不联网，不读写打包机上真实的 Cindy 目录。`--skip-smoke` 只对不带 `--version` 的本地包和 CI 功能包有效，有版本的包会直接报错。
  - 单机打包：`package-desktop.mjs` 在打包前确认本机能启动目标架构，打完自动检查，不用多敲命令。
  - 分机签名：签名机不启动 App。`release:sign` 之后把产物目录拷到能启动它的 Mac，执行 `pnpm --dir apps/desktop release:verify-startup --build-info <文件>`，通过后才有可发布文件。
  - 上传灰度前执行 `pnpm --dir apps/desktop release:verify-startup --build-info <文件> --check`：不启动 App，只核对已通过检查、文件没被替换过，不满足就以非零退出。
  - macOS：需要已登录的桌面会话。Apple 芯片机器打 x64 要装 Rosetta（`softwareupdate --install-rosetta --agree-to-license`）；Intel 机器启动不了 arm64 包，要分机检查。
  - Linux：不需要桌面，自动使用虚拟显示和独立 D-Bus 会话，`sudo apt-get install -y xvfb xauth dbus dpkg coreutils`。单次启动最多 2 分钟，整个检查最多 5 分半，到点强制结束整组进程，不会卡住打包机。用 root 打包，或系统禁止普通用户使用 user namespace（Ubuntu 24.04 默认如此）时，只在检查时关闭 Chromium 沙箱。
  - Windows：在能运行桌面程序的会话里打包；检查用与安装包同一份内容的热更 ZIP，不在打包机上运行安装程序，也不改文件关联和右键菜单。「应用数据」文件夹被系统策略重定向到固定位置的机器不能做这项检查，打包前会报错。
  - 内置 Host 的包（`--managed-host`）：macOS 已支持发版启动检查——校验最终包内 `cindy-host` 完整性与桌面 pin 后，以隔离临时资料目录和 `--use-mock-keychain` / `--no-protocol-registration` 真实启动两次（首次传统桌面进入工作区 + 启动包内 Host 后第二次以客户端附着 Host 确认窗口打开与连接成功，结束前干净停掉 Host）。跨真实系统重启的首次托管交接不在本检查中绕过重启门禁，留给隔离 Mac 真机验收。Windows / Linux 的内置 Host 包暂仍标为未通过，不能发布。
  - macOS / Linux 的 Host 包里，每个目录和文件都要让其他用户能读，安装的人和使用的人可能不同，Linux deb 装完归 root。构建时会补上缺的读权限，构建 Host 包和放进 Desktop 后都会检查，不满足就停下并列出路径。
  - 内置 Host 的包默认不切换：`--managed-host-switch off|on|stop` 决定还没开始切换的电脑怎么做，不传就是 `off`，结果写进 `build-info.json` 的 `managedHostSwitch`。`off`：用户在「设置 → 通用 → 实验性功能」打开后才切；`on`：默认切，用户可以关；`stop`：都不切，也不显示开关。已经切换和切到一半的电脑不看这个值，照常走完。`--handover-to-host` 只让这一次启动开始切换，给隔离测试机用。切换没能开始（包内 Host 核对不过、交接凭证没写成）时，开关自动关回，Cindy 照常打开。
- 不要用 `--no-sandbox` 绕过 Linux Electron SUID sandbox；Mobile 编译需 Rust >= 1.88。
