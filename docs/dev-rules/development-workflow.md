# 开发工作流与文档治理

> **读取时机**：调查代码现状或提改动建议、新建 worktree（含对照检出）、worktree 会话开发、准备提交/直推或修改规则文档之前
> **适用路径**：`AGENTS.md`、`{apps,packages}/**/AGENTS.md`、`REVIEW.md`、`docs/dev-rules/**`、`scripts/rule-index.mjs`

- 手动新建 worktree（含验收用的 baseline/candidate）只放 `<主检出>/.cindy-worktrees/<任务短名>`，禁止使用平行目录、`~/Library`、系统临时目录或嵌套在其他 linked worktree 内。复用已有任务 worktree，用完用 `git worktree remove` 清理，保留活跃会话目录和带 `.worktree-keep` 的目录。启用自动清理后，Cindy 可回收闲置达阈值、干净且无保护的 worktree，前提是已合入或无未推送提交。需长期保留的放 `.worktree-keep`。
- 调查代码现状、提改动建议或动手修改前，先用 `git fetch origin refs/heads/main:refs/remotes/origin/main` 更新 `origin/main`，再用 `git rev-list --count HEAD..origin/main` 看当前检出落后多少。落后时以最新代码为准：用 `git show origin/main:<路径>` 读取，或基于 `origin/main` 新建 worktree，不在旧检出上下结论，也不为更新检出覆盖用户改动。再查近期已合入的提交和 PR 有没有同类改动。拉取失败或有意基于旧提交、其他分支时，在结论或 PR 中说明。
- 新工作从最新 `origin/main` 切出；PR 默认 squash 合并（判断已合入看 PR 状态而非 `git branch --merged`）。
- 规则触发写在规则文档开头引用块（`读取时机`/`适用路径`），跑 `pnpm rules:index` 生成索引，不往根 `AGENTS.md` 堆条目；能机判的规则直接写代码/CI 门禁而非散文。
