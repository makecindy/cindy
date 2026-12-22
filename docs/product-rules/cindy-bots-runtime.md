# 伙伴工具装配

> **读取时机**：修改伙伴的 MCP 挂载、工具权限、Codex 能力路由或 IM 连接之前
> **适用路径**：`packages/maker-core/src/agents/codex/capability-routing.ts`、`apps/desktop/src/main/maker-host/**/{botMcpCatalog,botToolsetAvailability}*`

提示词只能承诺实际挂载的能力。伙伴显式加入 `collab` 工具集时，Codex 线程按 `cindy_orca` 的实际挂载结果开放工具；未加入、目录未记录或标为不可用时不开放。权限审核、Worker 归属及远程设备检查不变，也不新增伙伴聊天的协同界面入口。

伙伴可连接多个 IM 平台。飞书／Lark 可扫码或打开授权链接建 App；企业微信可扫码建智能机器人，也可手填 Bot ID 与 Secret。伙伴页和「设置 → IM 机器人」复用各渠道的扫码授权流程，凭证只在主进程落成连接；其他渠道在伙伴的「消息平台」页填写凭证。伙伴连接与独立个人机器人连接保持各自归属，不共用连接。

伙伴的账号级与项目记忆、访客轮次的记忆权限，以及共用的记忆页与保存回执，见 [Cindy 记忆](cindy-memory.md) §4、§7、§9。

## 私聊话题

伙伴可在自己的主对话或其私聊话题的账号轮次中，通过 `cindy_helper` 的 `list_tools` 查询 `bots` 类目。宿主根据当前会话绑定推导伙伴与主对话。普通任务、群聊、平台会话、例行任务和共享访客轮次没有此能力。

- `ensure_dm_thread` 传 `summary` 和稳定的 `idempotency_key`，在主对话写入摘要并创建话题。两项在同一事务提交。重试沿用同一个键和摘要，已创建的话题会返回同一个 ID。同键改摘要会报冲突。
- `ensure_dm_thread` 也接受单独的 `root_client_id`，用于为主对话中仍可见的已有消息打开或复用话题。消息清除、删除、撤回或回复被标记为失败后，旧锚点不再可用，对应话题停止列出和接受新投递。
- `list_dm_threads` 返回当前主对话的有效话题，包括尚未回复的话题。创建回执带 `thread_session_id`、`root_session_id`、`root_client_id`、`session_url` 和 `created`。同轮可将 `thread_session_id` 用于 `send_to_session` 的 `target_session_id`，投递沿用该工具的权限规则。

新摘要复用桌面和手机的消息推送与话题入口。宿主重启后从已提交的消息与话题绑定恢复，失败未提交时可用原参数重试。
