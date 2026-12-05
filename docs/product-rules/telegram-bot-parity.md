# Telegram 任务结果回传

> **读取时机**：修改个人或官方 Telegram 的任务回复、后台轮次回传或群聊授权之前
> **适用路径**：`packages/lizi-im/src/telegram/**`、`apps/desktop/src/main/im/telegram/**`、`apps/desktop/src/main/hook-control/**`

个人 Telegram 与官方 hook 的后台结果、代输入续接和远程后台命令唤醒使用同一套 [IM 轮次与续接回传规则](../dev-rules/im-turn-flow.md)。仍属于原入站轮次的结果不另发；回传不扩大渠道权限。

### 官方本人 DM 主动投递补充

官方 hook 的主动正文必须双方宣告 `telegram-dm-send-v1`，并有 `telegram-send-epoch:<UUID>`；`msg-op-v1` 单独只证明表情能力。实现正本：`hook-control/manager.ts` 的连接门控与 `telegramDelivery.ts` 的 owner-scoped 持久日志；配套服务端 owner-DM gateway 负责当前绑定/设备/lane 校验和单次 Bot API 发送。个人 bot 继续自己的 token transport，本次不改。

新回执附带 Telegram 实际 text/entities/chatId/tier，Host 仅在目标匹配时认定 sent；调用者对照冻结展示稿验证正文与格式。`formatVerified=false` 表示 Host 未替调用者做展示稿比较，不表示回执没有实际 entities。旧服务器不支持时直接拒发。发送前持久 claim、超时未知不重发、迟到回执核对原记录；进程 epoch 和 30 秒期限阻止服务端重启后旧帧再发。该能力为源码契约，不能据此宣称已在运行应用加载或完成真实投递。


主动发送入口通过 Host 的逐次 MCP 授权策略，不能由 scheduler server 的整体信任或调用方自报 runId 代替授权；Auto/Full Access 仍遵循宿主既有权限模式。持久成功回执以完整临时文件的原子、不可覆盖发布保存，旧 unknown/not_sent 写入不能覆盖成功证据；旧日志保持可读，回滚旧客户端可能只见原始 started，因此必须保留整个日志目录且不补发。HTML 请求收到匹配目标的真实 plain 回执仍记 sent，实际 tier 与 requestedTier 分别保留，由调用方验真格式。

回执实体还保留 `custom_emoji_id`、`user`（text_mention 的实际用户对象）、`unix_time` 与 `date_time_format`，两仓 parser 校验提供的字段形状；这些字段均可选，旧回执缺失时不补造。实际展示稿验证必须比较相关类型字段，不能只比较 offset/length；Host 的 formatVerified 始终为 false。

首次独占创建 claim 后、网络调用前的写入/fsync 失败会尽力关闭并清理本次 claim，显式重试可重新认领；不清理此前存在的损坏日志、started/unknown 或网络调用后的回执写入失败。清理自身失败仍拒发，不自动补发。

claim文件fsync后，POSIX路径在网络前同步其目录及全部祖先目录，覆盖递归新建或并发创建目录项；任一失败均阻止发送。Windows沿用仓内既有持久化路径的文件fsync（Node/libuv调用FlushFileBuffers），不调用不支持的目录fsync。该实现不承诺任意文件系统/硬件缓存/掉电的完全持久性，Windows原生与掉电测试仍需发布前验收。

Host二次状态检查在尚未提交任何帧时发现能力/epoch/绑定变化会返回明确not_sent；在途重复、已尝试写帧、断线或超时仍unknown。同key均不自动重发。

主动正文的 plain 与 HTML 单段在 MCP 和 Host 两层均限 4096 个 UTF-16 单位，超长在写 claim 和网络调用前拒绝，原幂等键仍可用于修正后的内容。调用者须先分段并为各段保存独立幂等键；HTML 采用保守的原始源码上限，标签/实体也计入 4096 预算，因此部分可见文本未超长的 HTML 仍须分段；拒绝时不截断或改写原文。本次不新增 HTML 解析器或自动分段。
