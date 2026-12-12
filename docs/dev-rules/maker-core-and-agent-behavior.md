# maker-core 与 Agent 行为边界

> **读取时机**：修改 `packages/maker-core/**` 或进入模型 system 段的提示词之前
> **适用路径**：`packages/maker-core/**`、`apps/desktop/src/main/maker-host/*prompt*.md`

确定性流程与权限边界由代码保证，模型只做需要推理的决策；修改进入 system 段的提示词须核对 prompt cache 稳定性并先向用户说明风险。

**提示词称谓规范**：进入模型上下文的系统提示词、渠道／来源说明、引用／话题背景与工具描述中，用户输入统一使用 `user` / `用户` 或直呼姓名，严禁使用「主人」「主仆」「仆人」以及 `master` / `your owner` / `my owner` 等主仆关系措辞（由 `pnpm check:brand-terminology` 门禁阻断）。

**后台命令状态**：本机 Claude Code 的后台命令以会话任务快照为准，不依赖开始、结束事件成对到达。后台工作监听将状态同步到 Agent Island 和 Node Host 活动追踪器，因此本机、远程控制端和手机任务列表一致显示运行中；SSH 远程工作区尚未接入。

**Codex 原生审批策略**：线程级 `auto_review.policy` 只覆盖核验过的版本，保留原生租户策略优先权及用户／项目自定义策略，不修改 sandbox、审批者或用户配置。未知版本保留原生策略；升级打包版本时用 `native-auto-review-policy.test.ts` 检查版本表（Codex 0.174.0、0.175.0、0.177.1 已核验，复用 0.153.4 的租户策略）。0.177.1 与 0.153.4 的原生 reviewer 请求中，默认租户策略段逐字节一致（含段落边界空白，SHA-256 `5511e690e4dd77e56ce8c7f7d2bbe913f4c2564b9a55627d27a46805fcc28e35`）。

**重复工具调用复核**：辅助模型在后台复核，Agent 不暂停；模型回答 STOP 时中断，CONTINUE 时给予 20 次普通结果的宽限。复核缺席、无候选、失败、超时或回答无效时，仅当调度工具连续四次以相同参数收到相同的结构化 `INVALID_ARGS` 拒绝才中断；成功轮询、截图与可恢复错误仍有宽限。每个 turn 最多复核三次（Claude Code 子代理共享），用尽后按复核缺席处理，硬上限仍有效。日志 `outcome` 记录模型判断、失败或跳过原因，`decision` 记录守卫动作。

**记忆索引与缓存**：Claude Code 的记忆索引快照由 `MakerMemoryManager.getPromptIndex` 生成，账号级在前、项目在后，置于逐轮用户提示词之前。作用域和索引规则见 [Cindy 记忆](../product-rules/cindy-memory.md)。

**同轮插话**：共享 `Session.steer` 仅在交给原生 handle 的普通输入末尾追加固定上下文说明；提醒模型同时考虑原请求与新增内容，替换要求时以新要求为准。不改 system prompt、显示／落库原文、来源、授权或审核意图（审核使用追加前的 `AUTO_REVIEW_SOURCE_CONTENT`）；普通排队发送、原生斜杠命令、空输入和宿主内部控制信号保持原样。

**普通提问入口**：2026-12 起 Claude 的 `ask_user_question_async` 在 `tools/list` 带 `_meta['anthropic/alwaysLoad']: true`（API `defer_loading: false`），本机 SDK MCP 与 SSH HTTP bridge 共用入口，首轮直接可见；其余 MCP 工具（含 `manage_user_questions`）仍按需加载。原因：2026-11-06 将 ENABLE_TOOL_SEARCH 从 auto 改为 true 后，异步提问藏在搜索后，原生同步提问仍完整可见。本机 2026-11-16 至 2026-12-05 记录同步提问 125 次、异步不到 10 次；其中 2026-11-30 至 2026-12-05 有 4 张同步卡等待超过 30 分钟、合计 16.5 小时，另有 2 张未答；同步等待还会让其他任务发来的消息排队。77% 同步卡带推荐选项，60% 属于 PR 推送、合并、草稿等行动确认。默认异步提问，只有开始工作前需要澄清用户最新请求才用同步提问；征求推送、发布等行动许可时完成独立工作后结束本轮，等待回答再执行。选择标准仅写在工具说明中，不改系统提示词，不替代工具权限弹窗或计划审批。Pi 直接注册同名工具并共用说明；Codex 保留原生提问入口。

**会话上下文上限**：伙伴级默认上下文上限只在伙伴设置里配置；伙伴自己的值存伙伴资料 `capabilities.contextWindowBudget`（非法值丢弃＝跟随默认），本机默认存 owner 作用域 `buddy-context-window-default.json`。优先级唯一口径「显式带值（远程／IM／定时任务）> 任务级已保存档位 > 伙伴自己的值 > 本机默认上下文上限 > 模型级上限／目录默认」，由 `sessionContextBudgetCore.ts` 的 `applySessionContextWindowBudgetToCreateOpts` 一处收敛，并按目录物理上限与用户在该路由上设过的模型级上限夹紧。伙伴级只覆盖伙伴自己的会话，本机默认只在确认是伙伴会话后套用；读不出、端口缺席（Node Host 没有伙伴库）一律按未设置处理，会话照常启动。改动后用 `sessionContextBudgetPriority.test.ts`、`botContextWindowBudgetDefault.test.ts`、`sessionContextWindowBudgetReconcile.test.ts` 与 setter 守卫检查口径。
