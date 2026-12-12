# Cindy 客户端仓：Agent 入口

本仓负责 `apps/desktop`、`apps/mobile`、`apps/host`、`apps/cindy-headless`、`apps/remote-daemon` 与共享 `packages/*`（服务端另仓，勿擅自跨仓改；模块与入口见 [repo-map.md](docs/dev-rules/repo-map.md)）。

## 产品方向

Cindy 是面向大众用户的开源 AI 助手，连接模型、工具与设备，帮助用户在自己的文件与应用中完成工作。我们追求极致的体验：用户面前的每一分简单，都是产品在背后承担的复杂和匠心。产品、UI 与架构的取舍，以[产品原则](docs/product-rules/core-product-principles.md)、[设计规范](docs/design-rules/DESIGN.md)与[架构原则](docs/dev-rules/architecture-invariants.md)为准。

## 自动化门禁（以代码与 CI 为准）

- 架构/安全/IPC/动效/inode/Memo/零普通注释：`pnpm check:engineering-guards`
- 单测卫生与性能基线：`pnpm check:test-hygiene`
- SQLite 迁移完整性、CJS、冻结、无 UDF、零注释：`pnpm --filter desktop db:validate`
- Host 通道与设计盘点：`pnpm check:host-channels`、`pnpm check:design-inventory`
- i18n 与术语：`pnpm check:i18n`、`pnpm check:i18n-glossary`、`pnpm check:brand-terminology`
- 改路径前查规则：`pnpm rules:for <路径…>`（[规则索引](docs/dev-rules/rule-index.md)）
- 定向验证与类型检查：`pnpm test:unit:related`、`pnpm --filter <包名> typecheck`、`pnpm check:dev-docs`

## 不可约简的安全红线与协作边界

- 先查 `git status`，不覆盖用户改动；先读代码与测试再动手。
- 手建 worktree 放主检出 `.cindy-worktrees/`。
- 凭证、令牌、授权文件与私钥严禁写入仓库或日志。
- 未经用户明确授权，不执行删除数据、覆盖改动、push、发布或合并。
- 改以下高风险面先说明风险或确认：系统提示词、`cindy-updater`/下载器、跨端 wire 协议、SQLite schema/migration、存量插件兼容（升级免操作照旧可用，漏迁移 = P0）、Pi 原生非退化、日志脱敏白名单。
- 源码与测试零普通注释，靠命名与测试自证，仅留机器/CI 指令（`check:engineering-guards`）。
- 全仓禁「主人」「主仆」「仆人」及 `master`/`your owner`；直呼姓名或用 `user`/用户（`check:brand-terminology` 拦 PR）。
- 交付遵循 PR-first、每个 commit 带 DCO（`git commit -s`），如实报告未验证项或既有失败，不得通过 skip/弱化断言制造通过。
