# 架构原则与不变量

> **读取时机**：修改主界面布局树、双启动器端口装配、Orca 注意力状态或回报派发、跨端 Inbox 分组或自定义 `React.memo` 比较器之前；新增主进程 IPC 通道或本机能力之前
> **适用路径**：`apps/host/**`、`apps/desktop/src/main/**/*.desktop.ts`、`apps/desktop/src/main/**/*Core.ts`、`apps/desktop/src/main/**` 下注册 IPC 的位置、`apps/desktop/src/main/maker-ipc/**`、`apps/desktop/src/main/layout/**`、`apps/desktop/src/shared/layoutTree.ts`、`apps/desktop/src/renderer/panels/registry.ts`、`apps/desktop/src/renderer/features/cc-agent/**`、`apps/desktop/src/renderer/features/right-sidebar/plugins/orca-workers/**`、`apps/mobile/src/session/HomeSurface.tsx`、`packages/maker-shared/src/liveTaskPriority.ts`

（包解耦、Main 禁动态 `import()`、`*Core.ts` 禁 import Electron/`*.desktop`、自定义 `React.memo` comparator 漏比较 prop 均已由 `pnpm check:engineering-guards` 机械门禁。）

- **布局树**：面板身份是 `panelKind` 而非左/右位置；`chat-main` 唯一、不可关闭/折叠、最小宽 400px；含 webview 的边组离页时只能 `setPanelKindParked` 停放不可卸载（否则重载 webContents，#8081），停放前后保持同 key 同类型。
- **双启动器共用主体**：给 `*Core.ts` 或共享服务（如 `sessionControlService.ts`）新增端口/依赖时，Desktop（`*.desktop.ts` / `apps/desktop/src/main/maker-ipc/register.ts`）与 Node Host（`apps/host/src/agent/session-control.ts`）必须同步接入必填类型依赖（禁给静默默认回退），并运行 `pnpm --filter @cindy/host test && pnpm --filter @cindy/host typecheck`；端口使用转调闭包，不在模块加载时固化函数引用。
- **主进程本机能力**：新增主进程 IPC 通道或本机能力时，先登记 Host 合同，在 Host 实现零 Electron 核心，Desktop 嵌入模式复用同一核心。只在 `apps/desktop/src/main` 注册的新通道会被 `pnpm check:host-channels` 按待迁移基线只减不增拦下；窗口能力按 `OWNERSHIP_RULES` 归 B，不受此限。
  - 动态代理在 `scripts/host-channel-coverage.mjs` 的 `IPC_PROXY_INPUTS` 登记函数及其通道参数，补调用点的正反用例。调用方传字面量、可静态展开的常量数组／对象或共享 Host 注册表，使 CI 能逐项核对键。遇到 unresolved，按报出的源码行改为显式通道或补上输入解析，提交前跑 `pnpm check:host-channels`。审查时仍须核对转发目标、观测包装和运行时行为。
- **子系统状态真源**：
  - **Orca Worker 注意力**：已读/待关注红点唯一真源是 `apps/desktop/src/renderer/features/cc-agent/lib/workerAttentionStore.ts` 的确认状态，禁止与 `worker.status === 'done'` 等运行态做 `||` 拼接。
  - **Inbox / Home 分组**：Desktop 与 Mobile 的待处理/工作中分组共用 `packages/maker-shared/src/liveTaskPriority.ts`（`taskInboxSection` / `liveTaskPriorityRank`）与 `packages/maker-shared/src/mobileHome.ts`，不要在单端另写并行分组规则。
  - **收件箱「完成」**：读过不算处理；待处理任务须点「完成」或「稍后处理」才离开。普通任务点「完成」归档；单独置顶或绑定启用中自动化的任务不归档、不回收工作目录，由任务所属宿主记录 `inboxHandledAt`，回到置顶区或进行中。宿主只在提交的活动时间仍匹配时写入，避免迟到确认盖过新活动；写入失败留在待处理。新结果、需回应或失败的自动化轮次等新活动可使任务回到待处理，静默自动化不推进活动时间。旧宿主缺字段时沿用旧规则，控制端不发送新字段；新宿主以 `null` 表示从未完成。
  - **自定义 `React.memo` 比较器**：给带手动字段比对 comparator 的 memo 组件（如 `GeneratedFilesCard`、`WorkToolActivityRow` 等）新增解构 prop 时必须同步更新 comparator，避免静默不重渲染（已由 `pnpm check:engineering-guards` 的 `memoCustomComparatorPropCoverage` 机械门禁）。
- **Orca 回报合批**：`queuedTurnBatch.ts` 只合并队首连续、派发设置一致的合格消息，不等新消息、不重排。仅宿主标记的 Worker 主动回报可跨发送方合批，且须去同一 Lead；不得与系统兜底回报混批。只合并模型输入，逐条保留 Worker 身份、历史来源与可见内容；混合来源后的队列提示按条标注来源，不把后续消息归为队首发送方。真人输入和独立授权的请求逐条派发。
- **测试目录替身**：测 `os.homedir()` 时注入替身，不要只改 `process.env.HOME`（threads 池下 libuv 不读线程 env）。
