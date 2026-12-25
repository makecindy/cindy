# 自动化侧栏索引轻量投影与增量传输

> 通用规则见[跨端协议兼容](../protocol-compatibility.md)。

- **`INVOKE_DELTA_CHANNELS` 扩展**：`maker:schedule:list-sidebar-index-runs` 加入 `INVOKE_DELTA_CHANNELS`，与 `local-db:sessions:list` 共用 `transfer.delta` 列表补丁协议（顶层对象 → `runs` / `inflightRunIds` / `inflightPolicies` 数组，深度 2）。旧被控端忽略 `transfer.delta: 1` 照常返回 gzip 或 `notModified` 全文；旧控制端不声明 `delta: 1`，行为不变。`InvokeDeltaBases` 提升单对端条目与字符预算，避免两个列表通道互相淘汰基准。
- **可选轻量投影 `{ compact: true }`**：`maker:schedule:list-sidebar-index-runs` 接受可选首参 `{ compact: true }`（移动端默认携带；桌面端及旧控制端不传保持原全量契约）。Desktop 与 Node Host 共用的 `scheduleOperationsCore.ts`、`storage.ts` 和 `dispatch.ts` 同时支持该选项：
  - 行集保留全部活跃会话（`sessions.status = 'active'`）的最新映射、未读非中止非已恢复终态 run、未恢复失败 run、全部 `running` run（供 `inflightPolicies` 归属恢复）及最近 50 条已归档会话的最新映射（供移动端自动化分组视图使用），剔除已删除和海量历史归档会话；
  - 字段省略移动端侧栏与失败横幅不消费的 `workingDir`、`projectConfigId`、`scheduleSource`、`costAttribution`、`canSwitchPluginEngine` 与 `failureRecovered: false`，已恢复/中断行不带冗余诊断字段，未恢复失败的 `errorMsg` 截断至 512 字符，`inflightRunIds` 置空数组。
  - 调度器标记为静默的短暂检查失败保留在运行历史中。完整与轻量索引均保留最新映射上的 `preRunTransientQuiet: true`，任务横幅和未读提醒跳过这些行。筛选最近未恢复失败时同样跳过静默行，保留之前尚未解决的错误。升级提醒的轮次和缺少标记的旧端数据沿用原有判断。
- **历史查询**：移动端仅在进入自动化组「查看全部运行」时用原有无参请求读取完整归属，避免该页面受最近 50 条归档的全设备上限影响。历史与首页轻量索引的缓存、单飞相互隔离；两者都受设备索引失效约束。
- **参数键隔离**：`normalizeRemoteListingArgsKey` 与 `invokeRequestKey` 将 `[]` / `[null]` / `[{}]` / `[{ compact: false }]` 归一为同一非轻量键，并与 `[{ compact: true }]` 严格隔离，确保单飞合并与增量基准互不串味。
- **兼容与自建中转**：新控制端连旧主机时，旧主机忽略多余入参返回全量结果，控制端透明兼容；旧控制端连新主机时保持原全量结果。不新增通道、数据库迁移或中转帧；自建中转（`packages/device-link-relay`）原样透传加密帧，已通过 `pnpm --filter @cindy/device-link-relay run interop` 验证。
- **任务清单按需重读**：移动端把 `maker:schedule:list` 的 `summaryOnly` 结果按设备保留最多 5 分钟。运行开始、结束、绑定任务和被跳过时只重读运行状态，并用运行行里的名称、状态和下次运行时间更新已有清单；跳过事件自带的下次运行时间直接写入。调度器重启、事件无法识别、链路恢复、换账号或清单过期时，重新读取整份清单。只跑脚本、没有会话的运行，`completed` 带空的 `sessionId`，按正常结束处理，不算无法识别；缺少该字段时仍算。
- **单条任务重读**：收到带 `scheduleId` 的 `changed`（没有对应 `skipped` 的也算）时，移动端保留清单并记下这条任务，下次装载索引时用已有的 `maker:schedule:get` 逐条重读，写入前只留下 `summaryOnly` 的字段。返回 `null` 表示任务已删除或属于伙伴，从清单移除；清单里没有的任务加入清单。读取期间又变化的任务留到下次再读。
  - 一次待重读的任务超过 8 条、被控端不支持该通道、返回内容不对，或读取失败时，放弃已有清单，改读整份。读取超时、断线或电脑无响应时先结束本次装载，由原有重试读整份清单，不在同一次尝试里追加更大的请求。
  - 逐条读取串行执行并按后台请求排队，只影响这台设备的自动任务索引。不新增通道、参数或返回字段，新旧两端的行为不变。
- **任务清单差异传输**：`maker:schedule:list` 加入 `INVOKE_DELTA_CHANNELS`。两端都支持时才返回差异，任一端是旧版时照旧返回 gzip 全文或 `notModified`。
