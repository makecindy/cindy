# 同账号远程确认插件文件访问授权（2026-12-01，未发布）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

`ghost_grant_confirm` 快照增加可选 `remoteConfirmSupported: true`。新宿主向同账号控制端
保留目标插件名、通道语义及待授权文件清单，允许控制端沿既有 `maker:resolve-interaction`
回传 `{ kind: 'ghost_grant_confirm', confirmed, allowDirs? }` 完成允许或拒绝；宿主仍按
pending 表核验请求归属。文件授权使用独立的 `ghost-grant-` ID，请求、重连快照与撤卡保持
同一 ID。为满足 Device Link 4 MiB 单帧上限，远程投影对 `ghost_grant_confirm` 重建白名单
字段并将 `previewDataUrl` 限制在单条 64 KiB、单次推送或整份 `GET_PENDING_INTERACTIONS`
响应总计 256 KiB 内，超限预览被省略但完整保留全部文件路径与元信息。`mcp_setup`（投影为
不带该标记的 `ghost_grant_confirm`）与 `rename_sessions_confirm` 继续使用 `desktop-confirm-`
脱敏 ID 和原有本机拒绝边界。共享任务访客不能接收真实 `ghost_grant_confirm` 推送、离线
补发队列项、`ghost-grant-` 撤卡或快照，也不能提交该确认。

新控制端连旧宿主时没有 `remoteConfirmSupported: true`，保留回电脑端处理的只读提示；
同账号控制端统一使用同一个 `ghost-grant-` ID（推送、快照与撤卡始终一致），内联图片预览
仅向已识别为桌面（`darwin`/`win32`/`linux`）或 Web（`web`）的控制端按单条 64 KiB、单帧/
整份快照总计 256 KiB 附带，手机端（`ios`/`android`）及平台未知的控制端自动省略
`previewDataUrl` 缩略图。手机端继续以只读卡展示，且 `interactionBlocksRemoteComposer` 对
`ghost_grant_confirm` 保持 `false` 不锁死输入框（桌面远程控制端同样保留输入框可见）。旧桌面控制端同样回退为只读提示。
两端升级后可在同账号控制端直接确认，无新增 channel、握手、轮询或服务端接口；
官方与自建 relay 继续透传既有交互帧，无需升级。回归覆盖投影、撤卡、来源校验、
共享任务访客拒绝、控制端重连对账与 Host 单元测试。
