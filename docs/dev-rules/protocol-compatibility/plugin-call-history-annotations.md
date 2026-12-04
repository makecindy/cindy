# 插件调用摘要的历史元数据

`local-db:messages:view` 的叶子 `HistoryWorkSummary` 可选增加 `pluginCalls`，
每项只带 `clientId`、可选 `replyToClientId`、`toolName`、可选 `toolUseId`、`ghostId`、可选 `namespace`
和 `settled`。不包含插件参数、结果正文或署名信息；子代理内部调用不提升到主任务摘要。
省略 namespace 保留旧消息未限定身份，显式 null 表示根命名空间，两者不能互换。

元数据由现有 SQL outline 和共享历史投影生成，随既有分页、revision、增量和缓存传输，
不新增读取、轮询、channel、批准或数据库 migration。Renderer 优先使用显式归属，旧调用才依历史页顺序，
再合并原始顺序中的可见实时尾部；已被历史接管的同一调用不因旧 live 副本换位置而改归属。
完成状态按调用 ID 合并，不把同插件的另一次未完成调用标为已完成。

旧客户端忽略可选字段；旧 Host 不返回它，新客户端继续原有工具明细路径，未加载的旧端
历史仍可能需要展开后才有调用卡，不为补齐元数据自动读全量正文。现有字段及版本号不变。
Node Host 使用同一共享投影，完整消息读取也能生成此字段。

Device Link 的历史增量对摘要字段整体复制，relay 只透明转发已有加密 payload；没有帧格式、
鉴权、连接恢复或协商变化，自建中转无需升级。参见
[历史页增量读取](device-link-history-view-delta.md)。

验证入口：Desktop `historyViewOutline.test.ts`、`historyViewReader.test.ts`、
`collectGhostCallsByUserTurn.test.ts`，共享 `historyView.test.ts` 与既有
`historyWorkPatch.test.ts`；真实 Desktop 验收折叠、回复结束与重进任务。
