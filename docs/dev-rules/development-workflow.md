# 开发工作流与文档治理

> **读取时机**：评估改动必要性与范围、修 bug 或优化性能、调查代码现状或提改动建议、新建 worktree（含对照检出）、worktree 会话开发、准备提交 PR 或修改规则文档之前
> **适用路径**：`AGENTS.md`、`{apps,packages}/**/AGENTS.md`、`CONTRIBUTING.md`、`CONTRIBUTING.en.md`、`REVIEW.md`、`.github/PULL_REQUEST_TEMPLATE.md`、`docs/dev-rules/**`、`scripts/rule-index.mjs`

## 代码改动与 PR 取舍原则

我们希望把代码审查和讨论精力留在真正帮到用户的改动上，也尽量避免贡献者在不太可能合入的方向上反复投入。动手改代码与提 PR 之前，请先对照以下取舍原则：

- **从真实问题出发，先想必要性与复用**：动手前先问三个问题——不做是不是也能实现？最小化怎么做、怎样最大化复用现有能力？如果确实必要，是否照顾到全体用户的共同体验？Cindy 是面向大众的开源产品，不宜把低频或小众需求变成强加给所有人的复杂度，也不宜引入过重的结构定制。合入与否看用户价值与长期维护代价是否平衡，而不以改动量、测试数或迭代轮次衡量。
- **保持核心轻薄，把个性与扩展留给生态**：改动文件数、代码体量，以及新增 IPC 通道、配置项、依赖或常驻资源开销，应与真实用户收益相称。更适合做成插件、主题或 Skill 的能力（如垂直场景、个性外观与趣味点缀），放在生态里比塞进 Core 更自由，也更利于主干长期演进（能力分工见 [核心产品原则](../product-rules/core-product-principles.md) §4）。
- **尊重彼此的时间，早对齐、少折腾**：如果某个方向整体维护成本偏高，或者为了把边缘功能补「完整」反而要不断追加通道、多端适配或复杂状态机（让大改动里只包含一小部分核心价值），维护者会坦诚说明取舍并尽早收口——必要时会直接关闭 PR，避免作者在不适合的方向上继续消耗精力与 token。若其中确有清晰、独立的高价值小问题，欢迎拆成聚焦的小 PR 单独提交。
- **尊重历史上下文与共同的设计约定**：调整既有交互或行为前，先查看相关文件的 git 历史与近期同类 PR——许多看似「没动过」的细节背后往往已经历过多轮权衡。主界面保持简洁克制，聚焦帮用户完成工作与降低噪声；涉及界面改动时，请附改前/改后的浅色与深色真实截图，便于直观评审。[核心产品原则](../product-rules/core-product-principles.md)与 [`DESIGN.md`](../design-rules/DESIGN.md) 是全仓共同约定，需要调整时先独立讨论达成共识，不在功能或修复 PR 中顺带改写规范。
- **首次外部贡献的审阅与 CI 节奏**：为把公共 CI 资源留给已经对齐方向的改动，首次外部贡献者的 PR 会在维护者确认方向与实现合适后安排运行完整 CI。推送修改并完成本地验证后即可直接请求复审，无需等待 `action_required`。

## 根因与性能

- **修根因，不走捷径**：做艰难却正确的事，直面痛苦，拒绝权宜之计。缓存、超时、限制和上限都只是拐杖，直到代码本身足够快。确实要留的（外部服务不受我们控制，或用来守安全与资源边界），说清它在守什么，别让它盖住我们自己的慢或错。
- **把热点推向物理极限**：热点路径和规模化场景，不接受第一个能跑通的结果。先弄清硬件在带宽、周期、核心或帧时间上的极限，再大力迭代去接近它，只保留经过测量的收益。
- **冷门修复保持简单**：不在热点上的 bug，用最直接的改法修掉根因，不借机铺开优化或重构。

## 提 PR 前独立自审与分层验收

进入维护者或自动评审前，先在本地走完自审与分层验收闭环，不把本可自查发现的问题留到评审阶段：

- **规则命中与独立自审**：提 PR 前运行 `pnpm rules:changed`，逐份核对命中的领域规则；再对照本文「代码改动与 PR 取舍原则」「根因与性能」与根目录 [`REVIEW.md`](../../REVIEW.md) 独立通读完整 diff 做一遍自审。
- **核实关联 Issue**：在 PR 中引用关联 Issue（如 `Fixes` / `Refs`）前，先读原 Issue 正文与讨论，确认其确实描述当前改动解决的同一故障或需求，不拿无关或过期的 Issue 包装改动必要性。
- **改动核心常驻视图／热路径先查历史，修复同步沉淀护栏**：修改常驻视图、核心状态中心或渲染／主进程热路径前，先通过 `git log` 核对同文件既有写法惯例与近期性能／内存修复历史（例如桌面与移动端常驻大组件禁用交错依赖的 `useCallback` 闭包链、避免刷新整表重建，详见 [Desktop 开发与验证](desktop-development.md) 与 [Mobile 开发与冷更边界](mobile-development.md)），防止功能改动写回旧回归。修复内存泄漏或隐蔽性能回归时，同步沉淀防复发护栏（优先落可机查的 `scripts/check-engineering-guards.mjs` 静态守卫或可复现根因的回归测试）。
- **按改动类型执行 E2E 与真实运行验收（不只靠 mock 单测）**：mock 单元测试只覆盖局部逻辑，不能替代真实运行态与跨边界验证。按改动类型补齐对应层次验收并在 PR 中写明实际命令、环境与结果：
  - **界面与交互改动**：Desktop 跑 `pnpm ui:check --changed --theme all`（修旧问题加 `--compare`）；`ui:check` 报告 `not covered` 或涉及跨进程、导航、焦点、键盘、拖拽与完整链路时，补对应 Playwright／E2E 脚本（如 `apps/desktop/scripts/*.e2e.mjs`、`pnpm test:e2e`）或 `pnpm restart:desktop:remote -- --isolated=@worktree` 真实运行验证；Mobile 走模拟器／真机或 `apps/mobile/scripts/maestro-e2e.mjs` 实测；Harmony 按 [原生鸿蒙手机开发与验收](harmony-development.md) 实测。
  - **性能与内存改动**：补真实回收验证或前后实测基准（如真实组件 `WeakRef` + GC 回归测试、Desktop `apps/desktop/scripts/benchmark-electron-memory.mjs` / `take-heap-snapshot.mjs`，或 Mobile `hermesc -O` 优化包堆快照与 `collectGarbage.ts`），用实测数据证明收益与回收。
  - **跨端、协议与存储改动**：核对全部受影响端（Desktop / Host / Mobile / Harmony）的真实读写闭环与向后兼容（如 `pnpm --filter @cindy/host test`、`pnpm --filter desktop db:validate`、`pnpm test:integration`）。
  - 确因环境或硬件限制无法执行的高相关验证，必须在 PR 的「未执行的验证」中如实说明原因与剩余风险，不得静默跳过或以 mock 单测冒充真实运行结果。

## Git、Worktree 与文档治理

- 手动新建 worktree（含验收用的 baseline/candidate）只放 `<主检出>/.cindy-worktrees/<任务短名>`，禁止使用平行目录、`~/Library`、系统临时目录或嵌套在其他 linked worktree 内。复用已有任务 worktree，用完用 `git worktree remove` 清理，保留活跃会话目录和带 `.worktree-keep` 的目录。启用自动清理后，Cindy 可回收闲置达阈值、干净且无保护的 worktree，前提是已合入或无未推送提交。需长期保留的放 `.worktree-keep`。
- 调查代码现状、提改动建议或动手修改前，先用 `git fetch origin refs/heads/main:refs/remotes/origin/main` 更新 `origin/main`，再用 `git rev-list --count HEAD..origin/main` 看当前检出落后多少。落后时以最新代码为准：用 `git show origin/main:<路径>` 读取，或基于 `origin/main` 新建 worktree，不在旧检出上下结论，也不为更新检出覆盖用户改动。再查近期已合入的提交和 PR 有没有同类改动。拉取失败或有意基于旧提交、其他分支时，在结论或 PR 中说明。
- 新工作从最新 `origin/main` 切出；PR 默认 squash 合并（判断已合入看 PR 状态而非 `git branch --merged`）。
- 规则触发写在规则文档开头引用块（`读取时机`/`适用路径`），跑 `pnpm rules:index` 生成索引，不往根 `AGENTS.md` 堆条目；能机判的规则直接写代码/CI 门禁而非散文。
