# Cindy 客户端仓：Agent 入口

本仓含 `apps/*` 与 `packages/*`（服务端另仓，勿跨仓改；见 [repo-map.md](docs/dev-rules/repo-map.md)）。

## 产品方向

Cindy 是面向大众用户的开源 AI 助手，连接模型、工具与设备，帮助用户在自己的文件与应用中完成工作。我们追求极致的体验：用户面前的每一分简单，都是产品在背后承担的复杂和匠心。做艰难却正确的事：修根因，不靠缓存、超时或上限遮掩；热点逼近硬件极限，只留实测收益；冷门修复从简。取舍见[产品原则](docs/product-rules/core-product-principles.md)、[设计规范](docs/design-rules/DESIGN.md)、[架构原则](docs/dev-rules/architecture-invariants.md)与[开发工作流](docs/dev-rules/development-workflow.md)。

## 自动化门禁

- 提交前按改动选跑 `pnpm check:*`：`engineering-guards`、`test-hygiene`、`host-channels`、`design-inventory`、`i18n`、`i18n-glossary`、`brand-terminology`；改数据库加 `pnpm --filter desktop db:validate`
- 动手前查规则 `pnpm rules:for <路径…>`，提 PR 前跑 `pnpm rules:changed`（[规则索引](docs/dev-rules/rule-index.md)）
- 分层验证与类型检查：`pnpm test:unit:related`、`pnpm --filter <包名> typecheck`、`pnpm check:dev-docs`；不只靠 mock 单测，按改动补对应 `ui:check`/E2E/真实运行或实测验收（细则见[开发工作流](docs/dev-rules/development-workflow.md)）

## 安全红线与协作边界

- 调查或改动前先 fetch 对齐 `origin/main`，查 `git status`，先读代码与测试。
- 凭证、令牌、授权文件与私钥严禁写入仓库或日志。错误处理与日志见[通用工程规范](docs/dev-rules/engineering-conventions.md)。
- 未经用户明确授权，不删除数据、覆盖改动、push、发布或合并。
- 改高风险面先说明或确认：系统提示词、`cindy-updater`/下载器、跨端 wire 协议、SQLite schema/migration、存量插件兼容、Pi 原生非退化、日志脱敏白名单。
- PR-first，提交须带 DCO（`git commit -s`）。提 PR 前对照[开发工作流](docs/dev-rules/development-workflow.md)与 [REVIEW.md](REVIEW.md) 独立自审完整 diff、核实关联 Issue，如实报告未验证项与既有失败，禁止 skip 或弱化断言。
