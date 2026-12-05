# 开发工作流与文档治理

> **读取时机**：worktree 会话开发、准备提交/直推或修改规则文档之前
> **适用路径**：`AGENTS.md`、`{apps,packages}/**/AGENTS.md`、`REVIEW.md`、`docs/dev-rules/**`、`scripts/rule-index.mjs`

- 复用已有任务 worktree，不手动 `git worktree remove` 活跃会话目录（含 `.worktree-keep`）；新工作从最新 `origin/main` 切出；PR 默认 squash 合并（判断已合入看 PR 状态而非 `git branch --merged`）。
- 规则触发写在规则文档开头引用块（`读取时机`/`适用路径`），跑 `pnpm rules:index` 生成索引，不往根 `AGENTS.md` 堆条目；能机判的规则直接写代码/CI 门禁而非散文。
