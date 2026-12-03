# Cindy 宿主能力整体规划与准入规范

> **状态**：权威规划与准入规范（authoritative）
> **读取时机**：规划、新增、调整或重构任何插件／Agent 宿主能力（`ghost.json` 能力字段、`session_context`、`hostTools`、`cindy.*` 管子接口、卡片 `data-ghost-*` 属性、原生 UI 扩展点、脚本能力或跨端宿主接口）之前
> **适用路径**：`packages/plugin-protocol/**`、`apps/desktop/src/shared/ghost.ts`、`apps/desktop/src/shared/ghostPageBridge.ts`、`apps/desktop/src/main/cindy-brain/**`、`apps/desktop/src/main/mcp-integrations/ghost.ts`、`apps/desktop/src/main/mcp-integrations/hostToolCaller.ts`、`apps/host/src/plugins/**`、`packages/lizi-mcps/src/xdt-helper/**`

## 1. 长期北极星方向（2026-12 定案）

**总方向：宿主能力逐步放开。最终目标是 Cindy 的所有界面都可以通过插件来修改，所有信息都可以通过插件来获取。**

开放与规范不是对立面——恰恰因为最终目标是「界面全可改、信息全可取」，我们更不能靠一次性补丁堆砌能力：

1. **第一方与第三方走同一套开放原语**：PR 卡片、邮件、IM、画布等第一方高频体验不再向通用宿主内核塞专属特化（如领域专属 `data-ghost-*`、`cardActionDispatch` 里的硬编码状态机、或通用运行时里硬编码某个插件 ID），而是反推沉淀成所有插件都能复用的通用扩展点、实时数据槽与结构化能力。
2. **开放走「作用域 + 用户知情批准」，绝不绕过安全底线**：放开界面与信息获取，不改变安全底座——凭证明文仍由宿主保险库托管、调用者身份仍由宿主按真实通道验明、权限范围仍由用户明示批准、多账号与访客边界仍严格隔离（详见 [`plugin-security-and-authoring.md`](dev-rules/plugin-security-and-authoring.md)）。
3. **三端同构、诚实协商**：所有新能力以 `@cindy/plugin-protocol` 为唯一协议正本，在 Desktop 与 Node Host（`apps/host`）共用核心实现，在无头 Host 或 Mobile 暂不支持时通过统一能力协商诚实声明并显式降级，不让插件靠版本号或报错文案猜测。
4. **存量插件升级无感（P0 红线）**：收敛旧通道采取「冻结兼容层 + 新需求走主干道 + 无感迁移」，不破坏已安装／已启用的存量插件，不强制重装或重复确认。

---

## 2. 现状盘点与根因诊断（2026-12-03 基线）

基于 `cindy-src`（Desktop + Node Host + `plugin-protocol` + `lizi-mcps` + `maker-scheduler`）与 51 个真实插件（官方插件仓 37 + `cindy-xd-plugin` 11 + 微信 / Mivo 画布 / Antigravity 各 1）的盘点，过去半年自底向上迭代沉淀出 5 个结构性问题：

1. **「当次任务调用」与「全账号自主能力」之间断层**：`hostTools`（`cindy.host.call`）将插件一律视为无当前任务的全账号调用方（`sessionId` 恒为空，`set_current_session_title` 等当前任务工具直接拒插件），导致权限两极分化——为了查/改当前这一个任务，插件要么申请全账号 `history`/`control`，要么往 `args.session_context` 塞单点布尔值，或返回 `todo` 逼着 LLM 充当传话筒调 `cindy_helper` 再二次回调插件。
2. **平行通道膨胀与利用率失衡**：任务/会话编排存在 8 套重叠通道（`cindy.agent.*`、`cindy.tasks.*`、`cindy.targets.*`、`cindy.observe.*`、`cindy.companions.*`、`cindy.workspace`、`cindy.sessionStates`、`cindy.host.call`）；模型选择有 6 套入口；能力词汇表分裂为 3 套（Manifest v3 顶层字段 + 27 个 `*Slot.ts`、`agent.hostTools` 15 组 [真实 51 个插件仅用 `scheduler` 与 `storage` 2 组]、`SCRIPT_CAPABILITIES` 7 个写死域名串）；授权模型在整包安装确认与 6 个旧 `agent.*` 运行期二次弹窗间分裂。
3. **领域特化污染通用宿主层，通用不变量却缺失**：通用 `cardSanitizer.ts` 积累了 24 个 `data-ghost-*` 属性（含 6 个 PR 专属），`cardActionDispatch.ts` 硬编码 `mail:` 状态机，`cindy-brain` 含 1,356 行硬编码 `cindy-github` 的 `prPublishFallback.ts`；反过来，任务自动改名保护（持久化 `title_source` + 已打标签跳过）、定时任务插件归属元数据、附件 MIME/扩展名描述、文件原子写/CAS 等通用不变量却长期缺位。
4. **缺少统一能力协商与基础设施短板**：插件被迫混用 7 种探测方式（`minCindyVersion`、`typeof cindy.*`、`cindy.tasks.capabilities()`、`control-points`、`/agent-models`、需声明 `discovery` 的 `host_services`、甚至正则匹配英文 Zod 报错字符串）；`contextBridge` 吞掉 Error `.code`、单次 `cindy.host.call` 仍需多文件新鲜 open 验签（尽管 #14865 已消除全量扫描与重复 JSON 解析）等基础短板迫使插件写大量绕路代码。
5. **协议与文档漂移**：`packages/plugin-protocol/src/manifest.ts` 与 `apps/desktop/src/shared/ghost.ts` 双份维护出现漂移（如 `GHOST_SUBSCRIBE_TOPICS` 漏 `'activity'`）；`cindy-plugin-creator/references/` 膨胀到 51 份文件且存在多处与代码矛盾的陈旧表述。

---

## 3. 目标架构：四根支柱

### 支柱一：三级作用域权限坐标系（让信息与操作按最小权限逐步放开）

| 作用域 | 身份与信任边界 | 典型能力 | 授权口径 |
|---|---|---|---|
| **Tier 0 · 宿主只读事实** | 零用户内容、零凭证、零路径、零跨插件探针 | 统一宿主能力协商 `cindy.host.capabilities()`、`app-context`（语言 / 主题 / 宿主形态） | **免声明，默认可读**（仅返回宿主公开特性与本插件自身已声明服务的可用性） |
| **Tier 1 · 当次调用任务窄作用域（`call-scoped`）** | **必须绑定宿主签发的在途 `callId` 或受信 `card-action` 会话票据**，只作用于当前这一条任务，调用结束即失效 | ① 结构化只读任务快照（`TaskContextSnapshot`）<br>② 当前任务受控动作：自动改名（`mode: 'auto'`，宿主守门）、归档当前任务、建 worktree、建共享邀请、任务交接<br>③ 当前会话 workdir 读写 | 跟随单次任务上下文轻声明或复用当前任务 Agent 授权，**无需申请全账号 `history` / `control`** |
| **Tier 2 · 全账号自主能力** | 插件在后台、面板、主视图或自动化中自主跨任务／跨项目／跨设备访问 | 统一收口的 `host.call` 数据面与控制面（任务、消息、标签、项目、模型、用量、设置、工作区、设备、自动化、伙伴、存储、文件、终端、浏览器等）+ 订阅事件流 | **统一整包安装／升级一次性确认** + 高风险分级披露（逐步并轨遗留的运行期二次弹窗） |

同时将 `storage` / `files` 等非 Agent 能力从 `agent.hostTools` 下逻辑解耦（兼容保留既有 `agent.hostTools` 声明），纯工具／画布插件不必为了读文件背上 `agent` 能力标签。

---

### 支柱二：双轨全开放蓝图（界面全可改 + 信息全可取）

#### 1. 界面全可修改演进路径（Unified Extensible UI）

以 `mcpApps.host` 现有 17 个原生 UI 扩展点为基础，逐步覆盖 Cindy 的全部界面区域，做到**任意区域可由插件扩展、注入或替换视图**，且推进 Desktop + Mobile 同构：

| 界面层次 | 目标开放形态 | 约束与演进原则 |
|---|---|---|
| **导航与框架层** | 侧边栏导航项、侧边栏分区、窗口标题栏、状态栏、设置分区、独立主视图（`mainView`） | 统一走 `mcpApps.host` 声明式扩展点 + 用户可见的启用/排序控制；宿主保留退出、安全提示与账号身份栏等不可伪造锚点 |
| **任务与对话层** | 任务列表项装饰/操作菜单、对话头部、输入区头部/工具栏/补全/附件、右侧任务页（`taskView`） | 扩展点按目标任务作用域推送与按需更新（`ui.hasConsumers` / `ui.updateContribution`），不让不可见页面空跑 |
| **消息与卡片层** | 消息体、工具体、消息操作栏/菜单、轮次尾区、轻量交互卡 + 通用实时数据槽（`data-ghost-live-slot`）+ 富交互小程序（`mcpApps.ui`） | 轻量静态/按钮交互走标准 `card` 通用原语，富交互与动态面板走 `mcpApps.ui`；**不再向通用卡片净化器塞任何业务领域专属属性** |
| **交互弹层层** | 原生确认框、结构化表单、模型选择器、目录/文件选择器、预览容器 | 统一走宿主受控原语，跨 Desktop / Mobile 一致降级 |

#### 2. 信息全可获取演进路径（Unified Data Access）

按「Tier 0 → Tier 1 → Tier 2」逐层放开 Cindy 的全部结构化信息面：

- **Tier 0（免权限）**：宿主形态、版本、界面语言与主题、支持的界面/功能特性开关、本插件自身已声明服务的可用性。
- **Tier 1（当前任务窄作用域）**：统一由 `buildTaskContextSnapshot(sessionId)` 一次性提供低敏感只读任务快照（`workspace_kind`、`task_kind`、`has_tags`、`title_customized`、`goal_active`、`pinned`、`archived`、`hidden`、`has_worktree` 等），Desktop 与 Node Host 共用同一查询，终结往 `session_context` 零散塞字段的做法；后续逐步支持在途 `callId` 绑定下的当前任务受限元信息读取。
- **Tier 2（全账号授权数据面）**：复用 Agent 同一套 `cindy_helper` / `cindy_scheduler` 处理器，经 `cindy.host.call` + 订阅流按清晰分组向用户批准的插件开放任务、聊天记录、标签、项目、工作区、模型目录与偏好、用量统计、设备与远程状态、伙伴、自动化、存储与媒体等全部信息读取与写入；凭证明文永远不透出沙箱。

#### 3. 将通用业务不变量收回宿主

凡跨多个插件/Skill 共同依赖的产品规则，由宿主统一守门，不再要求各插件重复兜底：

1. **任务自动改名守门**：`sessions` 表持久化 `title_source`（`'default' | 'auto' | 'user'`）；`set_current_session_title` 支持 `mode: 'explicit' | 'auto'`。宿主只在任务活跃、未打有效标签且标题来源明确为 `'default'` 或 `'auto'` 时原子改名，否则返回 `skipped: true, skip_reason`。新建任务的初始标题记为 `'default'`；历史、导入等来源不明的标题保留 `NULL`，不回填，也按用户标题保护（`user_customized`）。
2. **定时任务插件归属元数据（`cindy_scheduler`）**：原生支持宿主盖章的 `ownerPlugin`、`externalKey`（幂等防重）、受限 `metadata` 与 `expectedRevision`（CAS），消灭在 `prompt` 中埋暗号和 20 字段 diff。
3. **附件与媒体自描述（`AttachmentDescriptor`）**：交接附件统一附带宿主探测的 `mime`、`ext`、`size`，消灭盲探扩展名与插件自写文件头嗅探。
4. **插件存储原子写与并发控制**：`cindy.fs` / `storage` 补齐 `writeAtomic` 与 `expectedRevision`（CAS）。

---

### 支柱三：统一能力协商与调用契约

1. **统一 Tier 0 能力协商 `cindy.host.capabilities()`**：
   - 复用既有 `host-request` 管子通道（`{ type: 'host-request', kind: 'capabilities' }`），不新开顶层 pipe 类型；Desktop 与 Node Host 共享同一契约（定义于 `@cindy/plugin-protocol`）。
   - 返回 `protocolVersion`、`hostVersion`、`hostKind`（`'desktop' | 'headless'`）、`surfaces`、`features`（具名布尔特性位，如 `task.autoRenameGuard`、`task.contextSnapshot`、`scheduler.dedicatedSession`、`scheduler.modelGroup`、`scheduler.prTrigger`、`models.remoteRoutes`、`tasks.hiddenTasks`、`card.liveSlots` 等）以及**本插件已声明**的 `hostTools` 服务可用性与工具清单（避免向未声明插件暴露用户本机启用的其他宿主服务指纹）。
2. **统一返回信封与底座修复**：
   - 新原语统一结构化返回 `{ ok: true, ... } | { ok: false, errorCode, message }`（或统一错误结构），避免 Electron `contextBridge` 剥离 Error `.code`。
   - 在保持逐字节新鲜校验安全语义前提下，进一步收敛 `cindy.host.call` 单次调用中对同一回执的重复校验路径（#14865 已消除全量扫描与 JSON 重复解析），保持热路径性能与实时授权语义。
   - 持续把 Desktop 侧散落的 pipe handler 收进共享的 `executionPipe.ts`，消除 Desktop 与 Node Host 的行为分叉。

---

### 支柱四：通道收口与「通用层零领域特化」红线

| 能力领域 | 主干道（新增走这里） | 冻结兼容层（保存量，不再扩新能力） | 禁区（Review 驳回） |
|---|---|---|---|
| **任务/会话** | 当前任务走 **Tier 1 `call-scoped`**；跨任务自主读写控制走 **`host.call`**；自有托管任务/IM/伙伴工作流走 `cindy.tasks / targets / companions` | `cindy.sessionStates`、`cindy.observe`、`cindy.workspace`、`cindy.agent.requestSchedule` | 禁止为单点查询新开 `*Slot.ts` 或新开顶层 pipe 消息类型 |
| **界面与卡片** | 原生界面扩展走 **`mcpApps.host`**；富交互面板/卡片走 **`mcpApps.ui`**；轻量聊天卡片走标准通用 `card` 原语（抽象为通用实时槽 / 通用任务动作） | 存量 PR/Mail 卡片属性、旧零桥 `panel`/`mainView`/`taskView` | **禁止再向 `cardSanitizer` / `cardActionDispatch` / `cindy-brain` 新增业务领域专属属性（如 `data-ghost-pr-*`、`mail:`）或硬编码某插件 ID** |
| **模型选择** | 底层统一 Model Catalog & Picker Core；作者面收敛为「只读目录 + 原生选型」主入口 | 其余历史选模型端点 | 禁止新增第 7 套模型查询/选择入口 |
| **脚本自动化** | `SCRIPT_CAPABILITIES` 后端处理器与权限口径对齐 `hostTools` | 现有 7 个历史字符串保留别名 | 禁止继续往 `SCRIPT_CAPABILITIES` 硬编码单一业务域串 |

---

## 4. 新增宿主能力「五问准入闸」

凡在 `cindy-src` 新增或扩展宿主能力，开发与 Review 必须逐项确认以下 5 问（同步纳入 [`plugin-security-and-authoring.md`](dev-rules/plugin-security-and-authoring.md) Review 清单）：

1. **归属问**：这是某个插件的临时兜底，还是所有插件／Skill 共用的**宿主级通用不变量**或**通用扩展原语**？（通用不变量收回宿主；业务特化留在插件）
2. **作用域问**：属于 **Tier 0**（零权宿主事实）、**Tier 1**（绑定在途 `callId` / 受信 `card-action` 的当前任务窄作用域）还是 **Tier 2**（全账号自主能力）？严禁为窄需求开全账号权限，也严禁为了避开权限往 `session_context` 塞单点补丁。
3. **通道问**：是否复用主干通道与 `@cindy/plugin-protocol` 正本？严禁新开平行 `*Slot.ts`、平行 HTTP 端点或领域专属 `data-ghost-*`。
4. **三端与协商问**：Desktop、Node Host（`apps/host`）、Mobile／远程各自行为是否明确，并已在 `cindy.host.capabilities()` 诚实声明？插件能否零猜测确定性适配？
5. **兼容与手册问**：是否满足存量插件升级无感（P0 红线），且同步更新 `@cindy/plugin-protocol`、`apps/desktop/src/shared/ghost.ts`、`cindy-plugin-creator` 参考手册与测试？

---

## 5. 分阶段实施路线与当前状态

| 阶段 | 核心交付 | 状态 |
|---|---|---|
| **Phase 0 · 规范落仓与止血清理** | ① 落正式整体规划与北极星方向（本文 + 核心产品原则 + 安全 Review 五问准入闸）<br>② 修复 12 处协议／文档漂移（含 `plugin-protocol` 补齐 `activity` 订阅主题、`protocol-compatibility.md` 补全 `usage`/`github` 等）<br>③ 新增 `@cindy/plugin-protocol` ↔ `desktop/shared/ghost.ts` 枚举 SSOT 一致性单测 | **已完成（2026-12-03）** |
| **Phase 1 · 三件核心底座** | ① `sessions.title_source` 持久化 + `set_current_session_title(mode: 'auto' \| 'explicit')` 宿主原子守门（已打标签 / 用户改名 / 非活跃自动跳过）<br>② Desktop + Node Host 共用统一 `buildTaskContextSnapshot`（一次性补齐低敏感只读任务元信息，终结 `session_context` 打补丁）<br>③ 上线 Tier 0 零权 `cindy.host.capabilities()`（Desktop + Node Host 同构） | **已完成（2026-12-03）** |
| **Phase 2 · Tier 1 窄作用域与高频不变量** | ① `hostToolSlot` / `hostToolCaller` 绑定在途 `callId` 与 `card-action` 会话票据，开放当前任务窄动作（改名、归档、worktree、共享邀请、任务交接），消灭 LLM `todo` 传话筒<br>② `cindy_scheduler` 补 `ownerPlugin` / `externalKey` / `metadata` / `expectedRevision`<br>③ 补齐附件 `mime/ext`、`cindy.fs` 原子写、修复 `contextBridge` Error `.code` 并继续收敛热路径单次调用重复回执校验 | 规划中 |
| **Phase 3 · 界面全扩展推进、通道整合与手册重组** | ① 沿「所有界面皆可插件修改」扩展 `mcpApps.host` 原生扩展点与 Mobile 同构覆盖；卡片抽离通用实时槽 `data-ghost-live-slot` 与通用任务动作<br>② 将 6 个遗留 `agent.*` 运行期二次弹窗无感并轨到整包安装确认；`storage` / `files` 从 `agent.hostTools` 逻辑解耦<br>③ 对齐 `SCRIPT_CAPABILITIES` 与 `hostTools` 后端；将 51 份作者参考手册重组为主干道导航 + 兼容附录 | 规划中 |
