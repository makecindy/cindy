# 单任务归档时丢弃 worktree 未提交更改

桌面归档预检沿用 `worktree:removal-preview`。被控端返回可选的
`canDiscardChanges: true` 时，控制端才会在脏 worktree 的单任务归档确认中展示
「丢弃未提交的更改」。同账号远程控制沿用原有 `local-db:sessions:patch-meta`，
其中 `discardWorktreeChanges: true` 仅能与 `status: 'archived'` 一起提交，
且只作用于该任务自己登记的托管 worktree。

缺少能力标记、预检失败或用户未勾选时，继续按原有规则保存快照。旧控制端忽略
预检新增字段。旧被控端会拒绝带未知字段的状态写入，控制端不会重试成另一个用户意图。
新增字段在原有设备隧道内传输，自建中转和云端中转继续只转发加密数据，无需升级。

被控端先完成归档的状态写入，才在已有的持久回收记录上登记丢弃意图和内容快照。
目录成功回收后从恢复记录移除该快照，并释放其 Git 引用。目录回收仍受任务归属、
运行时、目录身份及其他活跃引用的保护。如果回收前检出内容有变化，则保存新内容供恢复。

## 归档预检结构化状态与旧端降级

`worktree:removal-preview` 响应体在原有 `{ hasWorktree, dirty, unmerged?, canDiscardChanges? }`
基础上向后兼容追加可选字段 `state?: 'clean' | 'dirty' | 'git-operation' | 'timed-out' | 'check-failed'`
与 `orphanRebaseHead?: true`：

- 仅有孤立 `REBASE_HEAD`（无 `rebase-merge/` 或 `rebase-apply/`）且工作区干净时返回
  `{ hasWorktree: true, dirty: false, state: 'clean', orphanRebaseHead: true }`，不删盘上标记，
  回收快照仍保留 `REBASE_HEAD` 供还原。
- 预检超时或失败（`state: 'timed-out' | 'check-failed'`）必须继续携带旧字段 `dirty: true`
  且省略 `canDiscardChanges`，确保只读旧字段的旧桌面端与手机端保持 fail-closed、不静默归档，
  且不向用户提供丢弃勾选项。
- 新控制端对交互式归档确认入口（桌面单条/批量归档与删除、Agent Island）优先按 `state`
  区分未提交改动、进行中 Git 操作/冲突、预检超时与预检失败；对后台/离线非交互门禁（桌面与手机
  离线收件箱回放、手机静默自动归档），`dirty` 与 `git-operation` 均安全拦截不静默归档（离线回放
  沿用既有退回待处理提示交由用户手动确认）。全部新控制端对 `null`、`undefined`、非对象、缺少布尔
  `hasWorktree`/`dirty`、`state: 'clean'` 与 `dirty: true` 冲突或未识别 `state` 一律 fail-closed 为
  未确认，仅在显式 `hasWorktree === false`、`state === 'clean'` 且 `dirty === false`，或旧端无
  `state` 且 `dirty === false` 时判定干净。
- 旧控制端忽略未知可选字段；新控制端连旧被控端时回退读取 `{ dirty, unmerged, canDiscardChanges }`。
  通道复用既有 `worktree:removal-preview` 白名单，官方与自建中转原样透传加密载荷，无需升级。

## 远程桌面任务的工作树恢复

桌面控制端通过 `worktree:restore-status` 查询任务所在设备，点击恢复或应用快照时调用
`worktree:restore-for-session`。两个请求都只传会话 ID，由被控端解析托管目录并校验恢复条件。
旧版被控端拒绝状态查询时隐藏按钮。官方和自建中转沿用已有加密请求转发。

## 关闭已关联的侧边追问

确认关闭右侧追问标签后，桌面通过同一个 `local-db:sessions:patch-meta` 发送
`{ status: 'archived', archiveSideChatParentId: parentId }`。宿主使用原始来源、已关联标记和父任务 ID
校验意图，只归档追问自身，并沿用保留工作目录改动的归档与协同停止流程。宿主将关闭意图和归档
写在同一事务内，标记存在时阻止排队派发。停止本机 Worker 后清除标记，再广播归档完成。
失败时可显式重试，宿主重启也按该标记补完。通过普通任务入口归档不写关闭意图，继续保留协同。
旧宿主在窄口径字段白名单处拒绝未知字段，控制端保留追问标签和任务，
不会降级为普通归档。自建和官方中转均原样转发加密的 invoke 参数，无需升级。

## 手机上的侧边追问

执行设备在能力表中声明 `supportsSideChatChildId` 时，手机先生成 UUID v4，用该 ID 打开输入框和保存待发消息，
同时向 `maker:side-chat:v1` 发送 `[{ parentSessionId, childId }]`。执行设备仍按已完成的回复分叉历史。
成功后由原输入框接管子任务，发件箱按原顺序派发。创建失败可使用同一 ID 重试；
执行设备只复用仍关联同一父任务的活跃追问，拒绝冲突的 ID。手机返回父任务后，仍可从追问列表找回草稿。
旧手机和未声明该能力的执行设备沿用 `[parentSessionId]` 请求，创建成功后进入子任务。
官方和自建中转均沿用已有加密调用通道。
