# Cindy 客户端仓：Agent 入口

本仓含 `apps/`（desktop/mobile/harmony/host/cindy-headless/remote-daemon）与 `packages/*`（服务端另仓，勿跨仓改；[repo-map.md](docs/dev-rules/repo-map.md)）。

## 产品方向

Cindy 是面向大众用户的开源 AI 助手，连接模型、工具与设备，帮助用户在自己的文件与应用中完成工作。我们追求极致的体验：用户面前的每一分简单，都是产品在背后承担的复杂和匠心。产品、UI、架构与改动准入，见[产品原则](docs/product-rules/core-product-principles.md)、[设计规范](docs/design-rules/DESIGN.md)、[架构原则](docs/dev-rules/architecture-invariants.md)与[开发工作流](docs/dev-rules/development-workflow.md)。

## 自动化门禁（以代码/CI 为准）

- 架构/安全/IPC/动效/inode/Memo/零普通注释：`pnpm check:engineering-guards`
- 单测卫生与基线：`pnpm check:test-hygiene`
- SQLite 迁移/CJS/冻结/无 UDF/零注释：`pnpm --filter desktop db:validate`
- Host 通道/设计盘点：`pnpm check:host-channels`、`pnpm check:design-inventory`
- i18n/术语：`pnpm check:i18n`、`pnpm check:i18n-glossary`、`pnpm check:brand-terminology`
- 改前查规则：`pnpm rules:for <路径…>`（[规则索引](docs/dev-rules/rule-index.md)）
- 定向测试/类型/文档：`pnpm test:unit:related`、`pnpm --filter <包名> typecheck`、`pnpm check:dev-docs`

## 不可约简的安全红线与协作边界

- 调查或改前先 fetch 对齐 `origin/main`；查 `git status`，不覆写用户改动，先读代码与测试。
- 凭证/令牌/授权/私钥禁入仓或日志。[异常转换](docs/dev-rules/engineering-conventions.md)对外收敛、对内保真，敏感诊断限受控码，单点节流记录。
- 未经授权不删数据、不覆写改动、不 push、发布或合并。
- 高风险面改前须说明或确认：系统提示词、`cindy-updater`/下载器、跨端 wire 协议、SQLite schema/migration、存量插件兼容（升级免操作照旧可用，漏迁移 = P0）、Pi 原生非退化、日志脱敏白名单。
- 源码与测试靠命名自证，注释仅留机器/CI 指令。
- 全仓禁「主人」「主仆」「仆人」及 `master`/`your owner`，直呼姓名或用 `user`/用户。
- PR-first，提交须带 DCO（`git commit -s`）；先判必要性与收益体量，禁自改 `DESIGN.md` 或产品规则为 PR 背书；如实报未验证项与既有失败，禁 skip 或弱化断言。
