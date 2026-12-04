# 用量历史跨设备合并

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

新增只读 invoke `maker:usage:device-rows`（Desktop ↔ Desktop，已登记 allowlist）。请求可选
`{ sinceDay: 'YYYY-MM-DD', tasksBase?: string }`；被控端回 `{ format: 'usage-device-rows-v1', todayKey, sinceDay,
rowsGz, tasksToken?, tasksDelta?: { removedTaskIds: string[] } }`，`rowsGz` 为本机 `daily_spend` / `daily_model_usage` / `daily_session_usage` 原始行
及可见任务的当前标题、模型、供应商、上下文与最后活跃时间 JSON 的 gzip + base64。
未带 `tasksBase`（首次全量或旧控制端）或被控端内存基准未命中时，`rows.tasks` 返回全部记过用量的可见任务完整集合（不带 `tasksDelta`），控制端整体覆盖；
新控制端增量同步携带上次收到的 `tasksBase` 且命中同账号作用域的有界基准缓存（`createUsageTaskDeltaCache`）时，`rows.tasks` 只含新增或字段变更的任务元数据，
同时经 `tasksDelta.removedTaskIds` 告知已删除或转隐藏的任务 ID，控制端在本地缓存上合并变更并连同移除任务的旧行一起丢弃（旧被控端忽略 `tasksBase` 并省略 `tasksDelta`，新控制端自动按完整集合合并）。
任务元数据与 `local-db:sessions:list` 走同一远端 Bot 可见性判据，隐藏伙伴的任务及其行不外发；
压缩后仍超帧预算回 `{ format, oversize: true }`。只含按天 × 模型、按天 × 任务的 token 与金额及任务展示元数据，不含消息内容或凭证；handler 无 sender 依赖、无副作用。控制端按账号缓存每台电脑最近一次读到的行，
增量从缓存 `todayKey` 前一天起拉；被控端回的 `sinceDay` 与请求不一致时按全量替换。
新增端到端可选能力 `background-link-v1`（`DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1`，link-open 与
link-accept 双向声明，不改 relay）。Desktop 控制端在本机没有订阅对端任何会话控制 topic（`session:*`，不含仅用于侧边栏列表同步的 `sessions`）时建链即声明
（`apps/desktop/src/main/device-link/backgroundLink.ts`，所有建链与自动重开入口共用这一判据）；新被控端
见到后不装 legacy `'*'`，不因建链订阅普通推送、点亮被控横幅或阻挡无人值守更新重启，控制端之后显式 subscribe
照常生效；同账号后台链路上的目录失效是[单独的协商路径](orca-remote-worker.md#auto-审批的模型目录查证)。
旧被控端忽略该能力、照旧装 legacy `'*'`，所以用量读取走 `remoteBackgroundInvoke`：
0.1.93 及更早的正式版或版本未知的电脑不建链；新建链路时对端未在 link-accept 声明支持，且本机仍无订阅，
就立即关闭这条链路并按需要更新处理，同一版本不再重试。已就绪的链路直接复用。
旧控制端（含旧版 Mobile）不声明该能力，行为不变。新版 Mobile 仅在同账号、非 scoped 的
`link-open` / `subscribe` 声明 `background-link-v1` 与 `orca-catalog-invalidations-v1`，用于
[模型组与供应商组目录刷新](orca-remote-worker.md#mobile-目录刷新)；分享和其他 scoped 链路不声明这两项。
旧被控端回 `CHANNEL_NOT_ALLOWED`，控制端把该电脑标为需要更新，不影响其它电脑；旧控制端
不调用新通道，行为不变。手机不参与读取，也未新增入口。本机 `maker:usage:history` 仍只对
受信 renderer 开放。不改 relay、帧限制或服务器权限，服务端无需改动。实现见
`apps/desktop/src/main/usage/usageDeviceRows.ts` 与 `peerUsageSync.ts`。

插件引擎的模型行继续使用 usage-device-rows-v1。已具名行沿用可选 providerId 作为插件引擎实例键，新增可选 engineName 作为展示快照。旧端可忽略名称，控制端按已有 providerId 分桶。缺少插件标识的历史行显示本地化的「插件引擎」。本机用量键区分同日、同模型、同币种的不同插件引擎，读取时还原模型 ID 再生成设备行。SQLite 表结构与既有行无需迁移。插件实例键和名称仅在本机及同账号设备之间使用。

手机菜单栏快照继续沿用三个内置槽、辅助槽和可选第五个插件 Token 槽。金额仍使用可选 acpEstimate 和 acpMissingPrice，旧快照缺值时按零和未标注处理。快照各模型沿用桌面账本归一化后的显示名。
