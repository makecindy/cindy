# 插件持久 Library 能力

> **状态**：权威开发规则（authoritative）
> **读取时机**：新增或修改 library 能力（持久作品库）、binding / 目录选择、迁移、
> 回收站删除、SQLite 语句门、面板 `/library/` 投影、会话级只读 extraDirs 注入，
> 或任何触碰 `libraries/` / `libraries-binding.json` / `libraries-trash/` 落盘布局的改动之前
> **适用路径**：`apps/desktop/src/main/cindy-brain/**/{library,ghostLibrary}*`、
> `apps/desktop/src/main/maker-ipc/**/libraryExtraDir*`、
> `apps/desktop/src/renderer/features/plugin/GhostLibrarySection.tsx`、
> `packages/maker-core/src/agents/shared/**/library-native-read*`、
> `apps/desktop/vite.library-db-worker.config.ts`、
> `apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-files-and-library.md`、
> `apps/desktop/src/main/cindy-brain/**/{fsSlot,pickSlot,storageService}*`

`library: true` 给插件一个**用户作品级**的持久存储区，与 `fs: true` 私有储物柜
（256MiB/2000 文件配额、卸载即回收）是两个语义：不受配额约束（只受磁盘保留
水位与软水位约束）、**卸载插件不删数据**、删除必须走设置页独立确认。完整产品
语义与裁决记录见方案文档。安装直接使用系统管理的默认位置，不增加安装确认步骤；
用户可在插件详情页随时安全迁移。

## 事实来源

| 内容 | 权威来源 |
| --- | --- |
| 文件层基座（路径纪律 / 原子写 / 分块流 / 用量账本 / 状态机） | `apps/desktop/src/main/cindy-brain/libraryVault.ts` |
| 自定义位置 binding 与候选目录校验 | `apps/desktop/src/main/cindy-brain/libraryBinding.ts` |
| SQLite 语句门与执行核心（worker 与单测共用） | `apps/desktop/src/main/cindy-brain/libraryDbCore.ts` |
| per-plugin worker 入口 | `apps/desktop/src/main/cindy-brain/libraryDbWorker.ts` |
| 主进程 RPC 服务（发送前语句门 / dispose 收口） | `apps/desktop/src/main/cindy-brain/librarySqlService.ts` |
| 协议分派（资格审 / binding 根解析 / owner scope 复核） | `apps/desktop/src/main/cindy-brain/librarySlot.ts` |
| owner-scoped staging（独立于可迁移 Library 根） | `apps/desktop/src/main/cindy-brain/libraryStaging.ts` |
| 随时迁移状态机 | `apps/desktop/src/main/cindy-brain/libraryMigrate.ts` |
| 回收站删除通道 | `apps/desktop/src/main/cindy-brain/libraryTrash.ts` |
| 管子协议类型（`library-request`） | `apps/desktop/src/shared/ghost.ts`（`GhostPipeLibraryRequest/Result`） |
| 面板 `/library/` 投影 | `cindy-brain/runtime/electronSandboxAdapter.ts`（`serveGhostLibraryFile`） |
| 装配 / 生命周期挂点 / 设置面 IPC | `cindy-brain/index.ts`（`getGhostLibrarySlot`、`relocateGhostLibraryTo`、`getGhostLibraryOverview`） |
| 作者手册章节 | 内置 `cindy-plugin-creator/references/plugin-files-and-library.md` §4.10.1（兼容导出为 `FORGE_GUIDE`） |

## 落盘布局（owner-scoped，全部经 `ownerScopedUserDataPath`）

```
owners/<ownerKey>/
├── libraries/<ghostId>/          # 系统管理默认根
├── libraries-binding.json        # 自定义位置持久 binding（原子写）
├── libraries-trash/<ghostId>-<ts>/  # 删除通道的 30 天回收站
├── library-reattach.json         # 设置页「接回以前的作品数据」未完成时的日志
└── library-staging/<ghostId>/    # H1 上传 staging（不可随 Library 根迁移）
```

这里的 `<ghostId>` 是实例键（`installedGhostStoragePart`）：升级前的旧安装是裸 id，
namespace 之后的新安装是 `_ns__<org>__<id>` / `_root__<id>`。

自定义根 = `<用户所选父目录>/<ghostId>`（binding 记录 realpath 快照 + 文件
identity + generation）。库内宿主命名空间 `.cindy-library/`（meta/usage/tmp/
backups）对插件不可达——路径语法段首不许点，协议层天然隔离。

## 不变量

1. **不可用 ≠ 空**：meta 损坏 → `unavailable(corrupt)`；binding 漂移 →
   `binding-moved` / `disk-missing`。宿主不自动重建、不清空、不回退写默认根、
   不触发 GC、不判素材已删。缓存中的 custom 会话在真实根消失后必须现解
   binding：`open`/`status` 报 unavailable，不得 `mkdir` 重建空库。custom vault.open
   不得 recursive mkdir 已消失的用户父目录（父目录不在 → `disk-missing`）；仅在父目录仍在时
   允许创建 `<parent>/<ghostId>` 子目录。建根边界须复核 binding 的 realpath/dev/ino：同路径新对象是
   `binding-moved`，不得初始化空库或把 extraDir 授权到错误根。已挂 extraDir 后若 open 进入 drift，必须
   实际撤 grant。自动 open 失败要把 drift 记进 session，同盘归位后仅 `status` 也须恢复。合法 default
   首次创建仍可 mkdir。被 rename 走的原件仍在旧目录，不称已删除。同一磁盘对象归位后既有 `open`/`status`
   恢复，删后重建的同路径是 `binding-moved` 不是原盘回归。Windows st_ino=0 检不出同路径重建，已知限制。
   既有 Library meta 的插件身份与当前物理实例不一致时不得打开；namespace 物理搬迁
   必须随数据同步更新 meta 身份，恢复重试可重复执行但不得认领其它插件的库。
   插件侧同样语义写进了 FORGE_GUIDE。
2. **卸载不删**：uninstall 只标 orphaned + 作废会话；binding 保留（用户亲选
   事实不因重装消失）。删除 = 设置页独立破坏性确认 + `trashGhostLibrary`
   （rename 进回收站，漂移时 NOT_FOUND 不误删）。内置插件退役清理
   （`cleanupRetiredGhostData`）**不得**触及 Library。
   **重装接回**：企业市场首次安装若找不到可复用的实例记录，市场账本又证明裸 id 下的
   旧库属于同一插件编号、同一组织（升级前已卸载、未打 namespace 标记），安装直接收回
   裸 id 键，旧库与 binding 原样接上；证明不了但裸 id 下有旧库时，由 Main 在安装确认
   之后询问用户（后台 / 默认安装不询问，按新键）。已经拿到新键空库的实例，可在设置页
   「接回以前的作品数据」：当前库与 staging 进回收站，旧库改名到当前实例键，meta 改身份
   并清掉 orphaned；没有 `.cindy-library` 的旧目录按「来源不明」提示，接回时补写 meta。
   动手前写 `library-reattach.json`（写完刷盘所在目录），每步可重跑，下次作品库请求或打开
   设置页时续完；续完失败只拦日志里的两个库，其他插件照常读写。所有改名与 meta 改写
   刷盘后才删日志。自定义位置的旧库在写日志前先确认能按目录身份搬（不提供 inode 的卷
   直接拒绝）、目标没有 binding 且自定义父目录下没有同名目录；
   换库前停插件运行时并卸下面板；面板与后台页走同源 BroadcastChannel，Main 不在中间，
   所以 Main 还会关掉该实例分区里仍开着的页面并等它们销毁。换完再关一次旧页、清掉
   该实例的 Electron 分区存储（内存分区，面板与后台共用，不清会把旧库的缓存写进新库），
   再重启运行时、让面板从磁盘重新挂上。清分区重试后仍失败，插件保持停止、作品库保持
   拦截，提示用户重启 Cindy；Main 记下该实例，面板挂载、插件运行时与 Node 运行时启动
   （含 /wake、重载、常驻拉起）都拒绝，直到应用重启。未完成的接回只在真正打开作品库的请求里续完（能力查询与
   资格不符的请求不触发）；报给界面的失败只用通用文案，原始错误留在 Main 日志。
   属于其他组织或仍在启用的记录不让出裸 id；裸 id 被启用中的安装（如本地版）占用时，
   设置页只提示占用、不给接回；接回只动作品库与 staging，不碰密钥、账号、KV 与私有目录。
   接回日志用 bigint lstat 取得 dev/ino，以规范十进制字符串保存，保留 Node 返回的负号，
   避免 Windows 64 位 inode 经 Number 舍入后把同路径替换目录误认成原库。新写入保留 v1
   外层，`newLibrary/newStaging` 为 null，完整身份放在附加的 `precise` 对象中。旧版忽略
   附加字段后仍能读出两库身份，且不会按舍入数字回收目录；目的地占用时保留现场与日志，
   沿用只拦相关两库的恢复失败边界，新版可继续恢复。此前的 v2 字符串日志也继续读取。
   无附加字段的 v1 数字日志：安全整数可精确核对；已失去精度、仍需回收当前位置时保留
   目录与日志并拒绝续完，不根据舍入值移动数据。回收站目标已存在或当前位置已移走时仍
   可重放。正常完成后日志删除，被换下的库继续遵循原有回收站保留规则。
3. **owner 隔离**：会话绑定 `activeOwnerScopeKey` 每请求比对；切换在途由
   `interruptGhostCallsForAccountBoundary` 的 `disposeAll` 收口（在途写入随串行
   链归属原 owner）。根解析每次经 binding store 现解。
   Host 的 bind/unbind/relocate/revert-default 与换源归档共用安装变更队列，复制及 binding
   提交必须在同一队列操作内完成；排队前捕获安装目标，出队后复核，目标变化时拒绝旧操作。
   owner mutation 租约只稳定账号归属，不能替代此互斥队列。
4. **路径纪律**：相对路径四层校验（`isSafeGhostRelativePath` →
   `validateLibraryRelPath` → `isInsideDir` → realpath 祖先收敛），目标 lstat
   不穿透 symlink。写入 = staging + fsync + rename + dev/ino identity 复验
   （对齐 `dirDeposit.writeNewSaveFile` 范式）。
   用量在同一串行队列内增量计算，每 32 次变更原子更新 `usage.json`，不强制落盘。
   老账本无 `checkpoint` 字段：合法时照旧复用，现存的大库不会因为升级而被强制重扫。
   新账本将计数和 `checkpoint: "clean" | "dirty"` 原子写在一起。打开已有库只读；
   有可信账本时第一次变更前须持久写入 `dirty`，已无可信账本时不额外同步。
   切换账号、停用、迁库及 Desktop 的异步退出收尾等待在途变更，最终写入并同步
   `clean` 账本。SQLite 会绕过文件层，宿主只记录已访问数据库及其 WAL、SHM 和 journal
   的变化，关闭 SQLite 后按这些路径补齐用量，不因正常关闭对超限旧库做全量重扫。
   无法可靠核算的变更才用原有的有界扫描，扫描不完整时不写 `clean`。
   缺失、损坏或 `dirty` 的账本重扫，`clean` 账本免扫。超过原扫描上限或子目录无法核算时，
   文件写入被拒，文件读取仍可用；SQLite 沿用独立的语句和磁盘水位检查。宿主不持久化部分计数，
   此时返回的用量只是上次账本值（无账本则为 0）。
   清理超限条目或恢复读取权限后，显式重新打开会重试扫描；扫描完成即可恢复文件写入，
   正常会话重复打开不重扫。
   Windows 同步账本文件体，但没有目录 fsync，断电不保证目录项的落盘顺序。
   设置页优先读已有会话的有效用量，否则只读最近磁盘快照，不开库、不触发扫描。
   新版异常退出后降级，旧版可能沿用陈旧快照；旧版不识别 `checkpoint`，再次写入会按旧格式保存，
   这一降级链路可能留下用量偏差。作品文件的原子写、强制落盘和成功回执不变。
5. **SQL 白名单**：better-sqlite3 无 set_authorizer，唯一可靠防线是首词允许
   清单（deny-by-default）+ prepare 单语句 + 事务/迁移/备份全宿主管理。
   ATTACH/VACUUM INTO/PRAGMA/事务语句一律 `DB_STATEMENT_REJECTED`。改白名单
   前必须重新论证「该语句类型无法嵌进 SELECT/触发器/视图」。
6. **票据不升级**：`dir`/`save_dir` 十分钟内存票据与 Library binding 不共享
   存储与校验入口。
7. **结果集上限**：2000 行 / 16MiB 序列化（`DB_ROW_LIMIT`）；分块流 Commit 核
   对宿主实算 sha256——`write`/`writeCommit`/`read` 返回的 sha256 是未来网络
   同步的素材完整性地基，不得移除。
8. **迁移安全**：precheck（校验 + 空间 ≥ 用量×1.2 + 目标非空拒）→ copying
   （.sqlite 走在线 backup）→ verifying（清单逐项对账 + quick_check）→
   switching（binding generation+1 原子写）→ grace（旧目录改名保留 14 天）。
   任一步失败 binding 未切换、原位置原样。
9. **面板投影**：`cindy-ghost://<ghostId>/library/<relPath>` 与电子脑 read 同
   源校验，失败折叠 404；内容可变故 `Cache-Control: no-cache`（与内容寻址的
   `/media/` 长缓存刻意不同）。
10. **known limitation（如实告知，不假装覆盖）**：Windows 上 binding 的文件
    identity（st_ino）多为 0，「同路径删后重建」检不出（POSIX 可检出）；映射
    网络盘符检测需要 Win32 API，v1 只拒 UNC 路径。
11. **Agent 只读 extraDirs（会话级，PR0）**：当前 Mivo 会话且 library 可用时，宿主把
    library 根 realpath 静默写入该会话只读 extraDirs。只读、不弹 picker / 确认卡、
    不改权限档。library 专用槽不占用户 EXTRA_DIRS_MAX=10。回执 / 握手 / probe 禁绝对
    路径，相对键 `library:assets/<2>/<hash>/blob.<ext>`。路径不跨 turn 缓存。
    confirmed 只认宿主 `librarySlot.write` / `writeCommit` ACK 的 64-hex sha256。
    成功写入回执兼容可选 `libraryGeneration` / `libraryIdentity`：必须在 await 之前从
    真正执行写入的 session 或 `writeBegin` 按 streamId 捕获的 epoch 带出，禁止事后拼当前
    全局身份。`libraryIdentity` 是 64-hex opaque 值，须区分 owner / 迁根 / 自定义 A→B→A，且不得
    出现 owner 原值或绝对根。二元组只表示绑定身份：默认 D→自定义 C→默认 D、owner X→Y→X
    回到同一默认 binding 时两端可以复用同一对字段，这不证明当前激活有效。激活有效期由插件
    用握手切换窗口判定（见到不同二元组或 unavailable 后，旧回执即使稍后与当前握手再次相等
    也不得 confirmed）。宿主不为此新增字段或持久单调计数。旧插件忽略新可选字段仍可用；缺
    字段旧回执由 PR4 安全恢复，禁止因此要求重装或重授权。仓内无 `libraryConfirmed.ts`（不
    存在），不得发明该文件。
    宿主用当前已授权 extraDir 绝对根解析 `library:assets/<2>/<hash>/blob.<ext>`；插件
    open/status/MCP 回执不得带绝对根。Host-only `LIBRARY_READ_ROOT` 元数据随任务 extraDirs
    保留专用槽身份，不能从普通用户目录猜根或由 Renderer JSON 提供。三 harness 只向当前
    任务投影实际授权根；Pi 当轮在工具结果后从权限快照补映射。解析实现位于 maker-core 的
    `agents/shared/library-native-read.ts`，由生产发送上下文消费；native 工具仍负责实际读取
    与权限执行，映射本身不授予权限。bootstrap 校验及收窄持久记录仍保留专用槽和 10 个用户目录。
    Claude 中途授权下一 turn resume+fork 生效；Codex
    低于 0.144.6 不得假授权；Pi 当轮热更新权限文件。
12. **切根像素与限额**：正本文件名是 `blob`（路径 `assets/<2>/<hash>/blob.<ext>`），
    不是 `<hash>.<ext>`。同目录 sidecar `meta.json` / `preview.webp` 禁止当像素。
    16MiB 是 library 分块阈值（更大走 writeBegin），cindy-media 单件 50MiB、配额
    1GiB。library 软水位 8GiB + 磁盘保留 1GiB + 5 万文件保险丝。
13. **只读操作能力合同（capabilities）**：`{op:'capabilities'}` 在资格审与 op 合法性
    校验之后、会话创建之前返回，不捕获 owner、不解析库根、不 open vault、不弹窗、
    不碰剪贴板、不泄漏 owner 或绝对库路径。成功形态固定为
    `{ok:true, op:'capabilities', capabilities:{version:1, operations:[...clipboardWrite/saveAs, staging.*], staging:{version:1,...limits}}}`。
    `operations` 只表达**实现支持**，不等于此刻有窗口、已授权或库可用。
    staging 操作与 capabilities 在 Library open/root/authorizedReadonly 门之前分派，
    仍验当前 owner 与已启用 library 能力；只有 `staging.release` 核验当前 Library ACK。
    `disposeGhost` / `disposeAll` 先置 `relocating` 再排空该 ghost 在途 `staging.release`（tombstone/fsync 期间 Library 会话保持稳定），新的 release 在闸上拒绝；bind/unbind/relocate/delete 都先置 relocating 再 dispose，不把 owner mutation lease 当迁库锁。首次 mint staging 根时，耐久还要 fsync 新建根在其父目录中的 entry，只 fsync 根 inode 不算。Windows 仍报 `fsynced:false`。
    staging 根按 owner×ghost 捕获后不漂移；坏/不可读 manifest 返回 `LIBRARY_UNAVAILABLE`，不得报空或释放对应空间。
    新原件在 blob 就位前经 Vault 写下 `intent.json`（owner/ghost/id/task/revision/hash/bytes/mime/recovery）；崩溃后 new Store 只从这份可信 intent 校验 bytes/hash 再补 `manifest.json`+dirfsync，不从 blob 猜归属。不完整或冲突 fail-closed 并保留源。本 PR 新原件必有 intent；历史无 intent 的 orphan blob 只隔离计费，不 TTL 删除、不声称可恢复。原件只在 Library ACK 且调用者已保存画布后释放。
    恢复与 release 走流式 hash，禁止 `readFile` 整文件入内存。null owner 拒。
    消费规则：仅 `version===1` 且 `operations` 为字符串数组才有效；额外字段忽略，未知
    operation 忽略，已知项保留；有效 v1 清单缺少某项才是 unsupported；缺字段、错类型、
    `version` 非 1、或旧宿主 unknown-op 一律 unknown。旧插件无需重装或重授权。
    实际操作失败仍用旧 `errorCode`，另加稳定 `reason`：无 handler=`IMPLEMENTATION_UNSUPPORTED`，
    无窗口=`NO_VISIBLE_WINDOW`，权限=`PERMISSION_DENIED`，库不可用=`LIBRARY_UNAVAILABLE`
    （含 vault 透传的 open/status 失败），非法请求=`INVALID_REQUEST`（含非法/越界
    `dbPath` 与未知 op），取消=`CANCELLED`。成功 `open`/`status` 的 `state:'unavailable'`
    仍用结果体 `reason`（如 `disk-missing`），不是失败 `reason` 枚举。查询/传输层本地分类
    `TIMEOUT` / `TRANSPORT_ERROR`。插件不得解析人类 `message` 猜类别。合入 `makecindy/cindy` 的
    插件基座改动按 [`plugin-security-and-authoring.md`](plugin-security-and-authoring.md) 第 5 节走
    白名单人工 Approve（fork 合并与上游同步边界同见该节与
    [`development-workflow.md`](development-workflow.md)）。合同示例：

    ```ts
    // 旧宿主 unknown-op：没有 capabilities，不得当成全部支持或版本过旧
    classifyGhostLibraryOperationSupport(
      { ok: false, errorCode: 'PATH_INVALID', message: 'op 必须是 open / status / …' },
      'clipboardWrite',
    ) === 'unknown'

    // 新版支持：只说明实现存在，不等于此刻有窗口 / 已授权 / 库可用
    classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: ['clipboardWrite', 'saveAs'] } },
      'clipboardWrite',
    ) === 'supported'

    // 新版无窗口：旧 errorCode 仍是 UNSUPPORTED，reason 才区分窗口缺失
    { ok: false, errorCode: 'UNSUPPORTED', reason: 'NO_VISIBLE_WINDOW' }

    // 新版拒权：能力查询与实际操作都不得越过资格审
    { ok: false, errorCode: 'NOT_DECLARED', reason: 'PERMISSION_DENIED' }

    // 错类型：数组内混入非字符串，整体 unknown，不得把其中合法项当有效 v1
    classifyGhostLibraryOperationSupport(
      { ok: true, op: 'capabilities', capabilities: { version: 1, operations: ['saveAs', 123] } },
      'saveAs',
    ) === 'unknown'
    ```

## 跨插件副本与统一存储 seam

`storageService.ts` 的 `HostStorageProvider` 统一路由已有 KV、fs:data、Library、handoff 和媒体，
`storageProviders.ts` 只做适配；Library 的 binding、SQL、原子写、迁移和卸载不删语义保持。
整体安装批准有效且启用的插件声明 `storage` 后调用 helper `storage_request`，不追加组批准，不能代报调用方或直接读另一个实例。
分享原子内容快照时，不再弹调用确认；宿主核对双方与实际大小，复核源摘要后调用原 handoff.import；
目标必须同账号本机、namespace 已确认且同组织范围。个人 root/local 属个人范围。
接收方拿到自己的 handoff 引用，不获得源 Library 根或后续读取权。准备快照期间不持安装迁移锁，
最终写入短暂复用 handoff hold，IO 失败保留结果未知语义及原 owner 根补偿。作者参数见 §4.10.4。

## Review 清单

1. 路径/SQL 是否仍只经白名单与相对键？有没有新的绝对路径出口？（saveAs 成功 path 必须是库内相对键，不得把用户另存目标送进沙箱；extraDirs 握手/回执/probe 同禁）
2. 失败路径是否保持「不可用 ≠ 空」「任一步失败原位原样」？
3. 生命周期挂点（uninstall/setEnabled/owner 边界）是否补了对应的 dispose？
4. i18n 五语与中文标点门禁、FORGE_GUIDE §4.10.1 是否同步？
5. 会话级 extraDirs 是否只读、静默、专用槽不占 EXTRA_DIRS_MAX=10？confirmed 是否只认 writeCommit ACK，有没有发明 `libraryConfirmed.ts`？
6. capabilities 是否在会话创建前返回？是否把 PERMISSION / UNAVAILABLE / 无窗口误判成旧宿主？失败 `reason` 是否稳定、旧 `errorCode` 是否保留？

最小验证入口：

```bash
pnpm --filter desktop exec vitest run src/main/cindy-brain/__tests__/library
pnpm --filter desktop typecheck
```
