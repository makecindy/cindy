# 任务列表的自动化来源标记

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录任务来源在列表、详情与实时更新中的兼容约定。

桌面执行端与 Node Host 在现有会话列表与详情投影中可附带布尔字段
`lastUserTurnFromAutomation`。常规任务取最近一条有效用户消息的来源，排除已回退、
处于清空时间边界内、崩溃自动续跑以及宿主状态续接的行。后台命令完成、代输入结束和授权完成
都属于宿主状态续接。真实自动化消息即使采用隐藏指令封装，也开出一个新轮次并返回 `true`。
官方 IM hook、其它来源或没有有效用户消息时返回 `false`。由调度器创建的任务直接返回
`true`，控制端也继续按已有的任务来源判定这类任务。

已有的会话更新可带同名字段。桌面用 `local-db:sessions:patched`，Node Host 用现有
`session_changed` 投影。字段只描述展示所需的来源，不参与权限、订阅准入或自动化执行。
收到不包含该字段的增量更新时，控制端保留已有值。桌面远程列表镜像与 Mobile 首页缓存
保留显式 `true`、`false`，并让旧缓存中的缺省字段仍然缺省。

旧主机省略字段。新版 Desktop 与 Mobile 在有既存调度快照时使用兼容判据：当前有启用中的
自动跟进绑定、任务已有运行记录、且任务不是伙伴主对话。缺少调度证据时沿用已有的任务来源
筛选。主机明确返回 `false` 时，控制端不使用自动跟进兜底。旧控制端忽略可选字段，延续原筛选。

字段位于现有 invoke 响应和会话更新 payload 内部。自建中转沿用通用透传，不需要升级；
未增加 channel、relay 帧、能力协商、网络请求、数据库 schema 或 Mobile 原生依赖。
协议覆盖见 Desktop 的 `sidebarTaskFilters.test.ts`、`mirrorCacheStore.test.ts` 及
Mobile 的 `homeAutomationHideFilter.test.ts`、`mobileHomeListCache.test.ts`。
