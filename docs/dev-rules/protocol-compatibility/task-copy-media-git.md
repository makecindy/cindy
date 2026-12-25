# 任务复制的图片与 Git 历史

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- 接收端 Node Host 在 `preflight` 回包追加可选能力位 `peerMedia: 1`，表示它能在导入时核对并登记会话包里的授权图片。
- 发送端仅当快照含图片、且对端声明 `peerMedia: 1` 时才上传；旧对端缺位时在上传前以 `MIGRATION_UNSUPPORTED` 拒绝，不写记录。
- 单 ACP 项目的本地 Git 历史只随「移动」传递：`preflight.resources.repositoryBytes` 填实际大小，`receive.files.repository` 携带 bundle，工作区清单携带 `git` 描述。
- 旧 Node Host 对非零 `repositoryBytes` 在 `preflight` 即返回 `MIGRATION_UNSUPPORTED`，发送端不会上传。普通复制遇到 `.git` 仍在发送前拒绝。
- 接收端把图片与仓库的核对凭据写进本机回执，在提交入库时和自动续跑开始前核对；仅 Git 索引缓存刷新可以通过，暂存内容、模式或图片引用改变时返回 `MIGRATION_ID_CONFLICT`。任务已在接收端照常使用（未开自动续跑，或续跑已开始）后，`receipt` 不再重新核对，接收端之后的提交、回退或改图不会让源端收尾失败。
- 带 Git 历史的包只接受「移动」；普通复制携带仓库时接收端在恢复前以 `MIGRATION_UNSUPPORTED` 拒绝。
- 发送端在重发被打断的移动前做同样核对，只容忍索引缓存刷新。
- 复制与移动重发已保存的 `receive` 前，发送端都按首发规则重新核对其中每张图片：仍被源任务消息引用、仍授权给源任务（同 `assertTaskImageGrants`）、经 `readTaskImage` 重读的内容仍匹配上传时的哈希。任一项不满足返回 `MIGRATION_ID_CONFLICT`，不发 `receive`、不改记录，用户仍可取消并清理对端分片。移动在图片重读之后才做既有修订（消息、工作区、Git）与绑定核对，读图期间源任务变化仍分别报 `MIGRATION_WORKSPACE_CHANGED`、`MIGRATION_TASK_BOUND`（去掉图片引用的消息变化先报 `MIGRATION_ID_CONFLICT`）；此后到发出重发只剩同步再核：图片引用、授权与文件固定，移动另核官方绑定与运行状态。接收端已有回执（`active`）时照常按回执收尾，不再重发或重复导入，之后撤销授权不影响收尾。
- 待发记录的 `peerImages` 保存首发上传的图片地址（无图为空数组），并计入清理校验和；旧版本写下、缺该字段的记录在源任务消息仍引用任何媒体时拒绝重发（可取消），无引用时照常重发。接收端只核对本机回执，不会也无法复核源端授权，重发前的核对只能由发送端完成。
- 自建中转按原样透传 `invoke` 载荷；没有数据库迁移。
- 回归入口：Host `apps/host/src/assembly/task-copy.test.ts` 与 `task-copy-receiver.test.ts`。
