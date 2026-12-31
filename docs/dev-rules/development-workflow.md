# 开发工作流与文档治理

> **读取时机**：评估改动必要性与范围、调查代码现状或提改动建议、新建 worktree（含对照检出）、worktree 会话开发、准备提交 PR 或修改规则文档之前
> **适用路径**：`AGENTS.md`、`{apps,packages}/**/AGENTS.md`、`CONTRIBUTING.md`、`CONTRIBUTING.en.md`、`REVIEW.md`、`.github/PULL_REQUEST_TEMPLATE.md`、`docs/dev-rules/**`、`scripts/rule-index.mjs`

## 改动准入与 PR 拒绝原则

动手改代码与提 PR 前，所有开发者与开发 AI 必须先过准入关，避免把不该进本体的需求越改越重、来回拉扯：

- **先判必要性，再写代码**：先问「不做会怎样」，是否把低频或小众需求强加给全体用户。CI 绿灯、单测写得多或已经投入多轮迭代，都不构成合入理由。
- **体量、维护债与收益成比例**：优先复用现有能力，避免重度定制与跨模块耦合；改动文件数、代码行数及新增 IPC 通道、设置项、依赖与常驻资源开销必须与真实用户价值匹配。能做成插件或主题的能力一律放插件/主题，不塞进本体（分工边界见 [核心产品原则](../product-rules/core-product-principles.md) §4）。
- **宁缺毋滥，拒绝「越改越重」与夹带冗余**：若一个边缘或偏重功能为了「完整」必须不断追加大量通道、多端适配或重型状态机，应收缩范围或直接放弃，而不是越补越重。方向不对、体量与收益严重失衡，或呈「少量有意义改动夹带大量冗余/大改」的 PR 会被直接拒绝；外部 PR 将说明理由后直接关闭，不再反复返工拉扯——确有高价值最小子问题时，请另开最小 PR。
- **公共体验与历史一致性**：主界面只留帮用户干活和减噪的元素，纯装饰、彩蛋、无意义微动效请放入主题或插件；动到界面须附改前/改后的浅色与深色真实截图。改动前先查 git 历史与同类 PR，无充足理由不反复推翻既有裁决；**严禁在 PR 里自行修改 [`DESIGN.md`](../design-rules/DESIGN.md) 或[产品规则文档](../product-rules/core-product-principles.md)来为本 PR 背书**（规范修订须先经明确产品决策并独立评审）。
- **外部贡献与 CI 边界**：为控制仓库 CI 算力负担，首次外部贡献者的 PR 仅在审查确认方向与代码达标后统一放行 CI，不提前为未过审 PR 跑全量 CI。外部作者修改完成后无需干等 `action_required`，完成本地验证即可直接请求复审。

## Git、Worktree 与文档治理

- 手动新建 worktree（含验收用的 baseline/candidate）只放 `<主检出>/.cindy-worktrees/<任务短名>`，禁止使用平行目录、`~/Library`、系统临时目录或嵌套在其他 linked worktree 内。复用已有任务 worktree，用完用 `git worktree remove` 清理，保留活跃会话目录和带 `.worktree-keep` 的目录。启用自动清理后，Cindy 可回收闲置达阈值、干净且无保护的 worktree，前提是已合入或无未推送提交。需长期保留的放 `.worktree-keep`。
- 调查代码现状、提改动建议或动手修改前，先用 `git fetch origin refs/heads/main:refs/remotes/origin/main` 更新 `origin/main`，再用 `git rev-list --count HEAD..origin/main` 看当前检出落后多少。落后时以最新代码为准：用 `git show origin/main:<路径>` 读取，或基于 `origin/main` 新建 worktree，不在旧检出上下结论，也不为更新检出覆盖用户改动。再查近期已合入的提交和 PR 有没有同类改动。拉取失败或有意基于旧提交、其他分支时，在结论或 PR 中说明。
- 新工作从最新 `origin/main` 切出；PR 默认 squash 合并（判断已合入看 PR 状态而非 `git branch --merged`）。
- 规则触发写在规则文档开头引用块（`读取时机`/`适用路径`），跑 `pnpm rules:index` 生成索引，不往根 `AGENTS.md` 堆条目；能机判的规则直接写代码/CI 门禁而非散文。
