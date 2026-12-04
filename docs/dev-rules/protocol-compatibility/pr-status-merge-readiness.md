# PR 状态的合并就绪字段

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

`PrStatusResult`（`git-context:pr-status`，含 device-link 远程会话）成功结果新增可选 `mergeState`、`reviewDecision`，
取自同一次 GraphQL 汇总查询的 `mergeStateStatus` / `reviewDecision`，不增加请求。GitHub 插件 PR 卡片的状态位
（`data-ghost-pr-status`）用它显示「可以合并 / 有冲突 / 等待审批」。旧控制端忽略字段；新控制端连接旧宿主时字段缺失，
卡片省掉这一项而不是猜测。不改握手、白名单、relay 或服务端，无数据库迁移。
回归入口：`gitContextPrStatusService.test.ts`、`ghostCardPrStatus.test.ts`。

`git-context:pr-status` / `git-context:mr-status` 的回答不再带可选 `metadata`（PR 正文、作者与审阅人对象）。
任何控制端与本机界面都不读它，只有宿主内的 GitHub 读取工具（`get_pr_changes`）需要，它们直接调用状态服务，不经这条通道。
远程日志里每次回答平均约 11 KB，是仅次于 Agent 事件的第二大回包流。旧宿主仍会带上，新旧控制端都忽略；不改握手、
白名单、relay 或服务端。回归入口：`gitContextPrStatusService.test.ts`。

插件卡片可在 `div` / `span` / `button` 上标 `data-ghost-pr-open-only="owner/repo#N"`：标题栏同源状态为已合并或已关闭时，
电脑端藏起这些元素，手机投影在宿主侧把它们连同文字、`live` 与按钮一起去掉，所以新旧手机都无需改动；查不到状态时照常显示。
手机只对含 PR 状态位或 PR 链接的卡片定时重读，带该标记的卡片需保留其中之一（GitHub 插件的 PR 卡片标题始终链接到 PR）。旧宿主的净化器丢掉这个属性，卡片维持原快照。不改握手、白名单、relay 或服务端，无数据库迁移。
回归入口：`cardSanitizer.test.ts`、`cardRemoteResource.test.ts`、`ghostCardPrStatus.test.ts`。

插件卡片可在合并按钮上标 `data-ghost-pr-merge-ready="owner/repo#N"`（仅限带动作的 `button`）：当 PR 尚在等 CI 或评审变为可合并时，
插件把休眠按钮写成 `style="display:none"` 并改用 `data-ghost-pr-merge-action="pr:merge"`（不带 `data-ghost-action`，旧宿主和旧手机都不会露出）；
新电脑端净化器在合法 `data-ghost-pr-merge-ready` 存在时把该动作提升为 `data-ghost-action`，随后电脑端卡片与手机投影都按标题栏同源状态实时显隐——
状态为 `open` 且 `mergeState === 'CLEAN'` 时露出，明确非 `CLEAN` 或已结束时隐藏，查不到状态或旧宿主缺 `mergeState` 时回退到插件初始快照的显隐。
点击后仍由插件重新向平台核实提交、分支与权限再展示确认条。不改握手、白名单、relay 或服务端，无数据库迁移。
回归入口：`cardSanitizer.test.ts`、`cardRemoteResource.test.ts`、`ghostCardPrStatus.test.ts`。

插件卡片可放一颗归档任务按钮：`button` 上标 `data-ghost-task-archive="owner/repo#N"`（不得同时带 `data-ghost-action`
或 `data-ghost-link`，否则净化器丢掉这个标记），可选 `data-ghost-task-archive-state="merged|closed"`（插件读到的状态快照）
与空值 `data-ghost-task-archive-auto`（用户开了「合并后自动归档」）。插件把它写成 `display:none`，文字放在 `aria-label`
并用自己的 `::before` 画出来。新电脑端按标题栏同源状态确认任务全部关联 PR 已合并后以 `inline-flex` 露出，并将 `aria-label` 更新为「立即归档」（查不到状态时不显示），
点击不回传插件，由任务页走与标题栏归档相同的流程，只作用于卡片所在任务。带 `-auto`、宿主自己查到已合并，且任务页满足静态资格（`canAutoArchiveOnLeave`：普通任务页、本机任务、任务还是活跃的、没有被远程写入拦截）时，
自动归档待生效。卡片提供提示与「取消」。任务打开就记录本次访问，合并前打开也算，卡片在历史中未加载也能归档。
点「取消」或待生效之后发送新消息会取消本次归档；官方 IM Hook 的真人消息按用户消息处理，自动化与插件代发不算。
离开最后一个任务视图时，宿主从本任务的有效卡片读取开关，只查本任务关联的 PR。全部合并才允许归档，未合并且已开启的任务每五分钟复查；
重新打开任务会撤销在途检查。运行中或有活跃自动化时继续等待。IM 接管、有草稿、工作目录未确认干净或用户已回来时保留任务。
访问与待检查状态保存在客户端内存中，退出进程后需要重新打开任务。成功归档沿用任务列表的撤销操作。

手机通过既有 `plugin-results` 资源读取任务级归档状态（`query: task-auto-archive`），返回关闭、等待或可归档。对已开启的任务还返回宿主最新真人消息的不可逆版本标记；复查期间标记变化就保留任务。
等待状态带 `hasUnmergedPr: true`，或关闭状态带 `optedOut: true`（宿主确认无有效卡片开启自动归档）时，才结束旧取消周期。
普通关闭状态（例如 IM 接管）、查询失败或旧宿主缺少可选字段时保留取消。旧手机忽略新增字段，仍不会在关闭状态下归档。
桌面和手机最终复核读到等待都沿用同一次复查。离开后只认宿主的真人消息版本，缓存回收不影响判断，普通调度通知不更新标记。
手机从另一任务进入文件页时，原任务仍保持离开状态。
宿主在查询前后检查授权与账号，PR 状态与标题栏同源，使用同一批次限制和 30 个 PR 上限。
手机在写入前再次核对宿主状态、手机草稿、自动化与工作目录。旧版手机仍走原卡片投影；
新版手机连接仅支持卡片读取的宿主时，仍可复核本次已加载的归档卡片。未新增远程通道、权限、服务端字段或数据库迁移。
回归入口：`cardSanitizer.test.ts`、`cardRemoteResource.test.ts`、`ghostCardPrStatus.test.ts`、`useGhostCardTaskArchive.test.tsx`、
Mobile `pluginCardActions.test.tsx`、`useTaskAutoArchive.test.tsx`、`archiveScheduleConfirm.test.ts`。
