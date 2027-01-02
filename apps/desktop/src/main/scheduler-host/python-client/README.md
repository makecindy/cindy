# Cindy Desktop「仅运行脚本」Python 客户端

Cindy 自动化任务支持 **script 执行模式**:触发时不起 agent、零 token,宿主直接
spawn 你的脚本;脚本通过 stdin/stdout 的 JSONL 协议(`cindy-script/1`)回调
宿主的受限能力(GitHub / Jira / 飞书 / 会话派发 / 分享设置与用量读取),能力按任务级白名单授予、默认全拒。

本目录与 Desktop 定时器的 `scheduler-host` 共置，是 Python 协议客户端的
**权威副本**，同时包含一份可执行的接入验收脚本：

| 文件 | 说明 |
|---|---|
| `protocol.py` | 协议层(JSONL 双工；含 stdout fd 接管与 UTF-8 兜底)，**不用改** |
| `maker_client.py` | 能力封装(`jira_*` / `feishu_*` / `sessions_dispatch` / 通用 `call_rpc`)，**不用改** |
| `demo.py` | 最小可执行接入脚本（一次性模式），拷走后修改业务逻辑 |
| `demo_resident.py` | 常驻模式模板（`run_events` + 状态读写），拷走后修改业务逻辑（在仓库源码 `python-client/` 目录内，不随安装包分发） |

> 下游项目(如 proj-workflow 的 auto-jira-dispatch)按拷贝分发这两个客户端文件；
> 协议或能力面变更时以本目录为准同步。

## 快速开始

1. 把三个文件拷到你的项目里,改 `demo.py` 写业务;
2. Cindy 里「创建自动化」→ 执行方式切「**仅运行脚本**」→ 脚本命令填
   `python demo.py` → 选项目目录(= 脚本 cwd)→ 勾选需要的能力 → 定时或手动;
   也可以直接对 agent 说一句「建个自动化,每 5 分钟跑 python demo.py,给它读取
   飞书的权限」;
3. 点「立即运行」验证,结果文本显示在任务的运行历史里。

## 可用能力(默认全拒,按任务勾选)

| 能力 | 方法 | 说明 |
|---|---|---|
| (免授权) | `host_capabilities()` | 自省:返回本任务已授予的能力与完整方法目录,脚本先 list 再决定怎么 call |
| `jira.read` | `jira_issue_get(key, fields?, out_file?)` / `jira_issues_search_jql(jql, fields?, max_results?, next_page_token?, out_file?)` | 读 Jira(走已连接的 Atlassian 账号;**需要 XD Atlassian 意识装入且唤醒**);`out_file` = 大结果整包落盘到任务工作目录的相对路径,返回 `saved_to` 后从自己 cwd 读回 |
| `jira.comment` | `jira_issue_add_comment(key, body_text=…, body_adf=…)` | 写 Jira 评论(同上);`body_text` 纯文本与 `body_adf`(ADF 文档对象,支持真实 @mention)恰好二选一 |
| `feishu.read` | `feishu_recent_chats(count≤50)` / `feishu_recent_messages(chat_id, count≤50, start_time?)` | 按活跃倒序列最近会话;拉指定会话最近消息(新→旧,含 sender_name,`start_time` 做增量游标)。走应用内飞书登录态,token 不下发脚本 |
| `sessions.dispatch` | `sessions_dispatch(message, title?, target_session_id?, silent?)` | 创建或唤醒 Cindy 会话并投递消息；新会话配置继承任务本身（agent/model/目录），脚本无法伪造；`silent=True` 时本轮静默（正常完成不通知、不进收件箱「待处理」） |
| `state.get` | `state_read(key)` | 读本自动化自己状态文件里的一个键：返回 `{"found": bool, "value": …}`，键不存在或文件未创建时 `found=false`、`value=null`。与其他自动化完全隔离 |
| `state.set` | `state_write(key, value)` | 合并写入本自动化状态文件的一个键并原子落盘；整个文件上限 256 KB，超限整体拒绝（`STATE_TOO_LARGE`）且原状态不变 |
| `notify` | `call_rpc("notify", {"title": title, "body": body})` | 通过桌面通知渠道发送，每个执行体每小时最多 10 条。仅在宿主支持且用户启用通知时显示 |
| `github.read` | `call_rpc("github.get_pr_status" / "github.get_pr_changes" / "github.get_pr_details", params)` | 读取 GitHub PR；不关联任务 |
| `settings.read` | `call_rpc("settings.list_provider_share_members" / "settings.get_provider_share_model_access", params)` | 读取自己分享的成员与模型范围；不修改 |
| `usage.read` | `call_rpc("usage.get_subscription_usage" / "usage.get_provider_usage_history" / "usage.get_provider_group", params)` | 读取订阅额度、用量记录与电脑组状态；不修改 |

## GitHub、分享设置与用量读取

这三类能力没有专用封装，用 `maker_client.call_rpc(method, params)` 调用，`params` 是字典。以下说明仅适用于 Desktop，不代表 Host 可用。先查 `host_capabilities()` 返回的 `granted`。方法的 `available` 不保证连接、账号或服务就绪，调用仍可能失败。

```python
pr = {"repo": "example-org/example-repo", "number": 1}  # 或 {"url": "https://github.com/example-org/example-repo/pull/1"}
maker_client.call_rpc("github.get_pr_status", {"pr": pr})
maker_client.call_rpc("github.get_pr_changes", {"pr": pr})
maker_client.call_rpc("github.get_pr_details", {"pr": pr, "kind": "checks", "limit": 50})

maker_client.call_rpc("settings.list_provider_share_members", {})
maker_client.call_rpc("settings.get_provider_share_model_access", {"providerId": provider_id, "memberId": member_id})

maker_client.call_rpc("usage.get_subscription_usage", {})
maker_client.call_rpc("usage.get_provider_usage_history", {"providerId": provider_id})
maker_client.call_rpc("usage.get_provider_group", {"providerId": provider_id})
```

GitHub 参数与返回：

- `freshness` 可为 `cached_or_refresh` 或 `refresh`。脚本只能在执行电脑上读取，`device` 省略或传 `local`。
- `get_pr_details` 必须传 `kind`：`checks`、`threads`、`comments`、`reviews` 或 `rules`；`limit` 为 1–100，默认 50。
- `get_pr_changes` 首次调用只建立基线，`events` 为空。下次把返回的 `next_cursor` 传给 `after`。`get_pr_details` 翻页也用这两个字段，`has_more` 为真表示还有下一页。
- 先检查返回的 `ok`；`ok` 为 `False` 时看 `errorCode`。`partial` 为真表示数据不完整（`get_pr_changes` 的在 `snapshot` 内）。

分享设置与用量参数：

- 上述方法可加 `device` 指定同账号已授权电脑的 ID；省略表示本机。不接受额外参数。
- `providerId` 在 `get_subscription_usage` 和 `list_provider_share_members` 中可省略，传入时只筛选该供应商。订阅额度的 `providerId` 限 1–40 个小写字母、数字、`_` 或 `-`。
- `get_provider_usage_history` 和 `get_provider_group` 必须传 `providerId`；`get_provider_share_model_access` 必须传 `providerId` 和 `memberId`。
- 成员列表的每项只有 `shareId`、`providerId`、`memberId`、`name`、`status`。模型范围返回 `models`、`providerModels`、`availableModels` 及读取位置；`models` 为 `null` 表示跟随供应商范围，`[]` 表示全部禁止。
- 订阅额度的账号项含本地账号标识、供应商、连接状态、套餐、额度窗口、更新时间和数据状态，不含登录邮箱、账号目录或凭证。
- 用量记录包含按天、模型的 token 与估算费用，可能含其他电脑的 ID 与名称、分享成员的 `shareId` 和 `memberId`，结果不是匿名数据。`coverageStart` 非空表示回包有裁剪；缺失不能当作零。
- 电脑组返回配置与成员状态、已知额度，含成员和设备标识及名称；`providerName` 仅在形如 `Claude · …` 或 `OpenAI · …` 时去掉后半部分；自定义名称、`label` 和其他名称原样返回，结果不是匿名数据。缺少额度表示未知。

这些方法不提供任务聊天正文。GitHub 详情中的评论和评审是 PR 内容。

## 查询同一自动化的投递记录

向已有任务投递时，先保存每条消息的唯一键。为脚本授予已有的 `sessions.dispatch` 能力后，可用 `call_rpc` 查询。下例的两次调用可在同一自动化的不同轮次执行。

```python
identity = {"target_session_id": target_id, "idempotency_key": event_id}
result = maker_client.call_rpc("sessions.dispatch", {**identity, "message": message})
```

即使发送脚本超时、没拿到 `delivery_id`，后续也只查询原键。若已保存 `delivery_id`，可一并传入核对。绑定任务可省略目标 ID。

```python
receipt = maker_client.call_rpc("sessions.delivery_status", identity)
```

`state` 为 `pending` 表示队列中仍有记录，`accepted` 表示已有持久化记录，`removed` 表示已取消或移除。遇到 `unknown` 或查询失败时，保留原键稍后再查，不能据此自动重发。记录不能证明模型执行完成、用户已读或手机收到通知。旧版可用 `host.capabilities` 检查查询方法是否可用。

## 必须遵守的约定

- **stdout 只属于协议**:任何诊断输出走 stderr(宿主截留 64KB 进
  `apps/desktop/logs/main-*.log` 的 `[script-runner]` 条目)。`protocol.py` 会做
  fd 级接管兜底(脚本/三方库/子进程的杂音 print 都改道 stderr),但不要依赖它。
- **结果走 `emit_complete(result_text)`**:必须恰好发一次,exit code 必须为 0,
  否则整轮记 failed。
- **错误码是结构化的**:`MakerClientError.code` 可能是 `CAPABILITY_DENIED`(没勾
  能力)/ `METHOD_NOT_FOUND` / `INVALID_ARGS` / `HOST_NOT_READY` / `GHOST_ASLEEP`
  (意识沉睡)/ `AUTH_EXPIRED`(登录态过期)等,按需分支处理。
- **大结果集两条路**:宿主对单次响应有体积上限——`jira_issues_search_jql` 可以
  用 `next_page_token` 翻页(参考 auto-jira-dispatch 的 `_search_all_issues`:
  截断时减半页重试),也可以传 `out_file` 让意识把整包落盘到任务工作目录
  (如 `out_file="reports/jira.json"`,返回 `saved_to` 相对路径,脚本从自己
  cwd 读回);`jira_issue_get` 同样支持。落盘路径由宿主校验,必须是工作目录内
  的相对路径。
- 环境变量经过白名单过滤（PATH/HOME 等基础项保留，凭证类一律不透传）；任务可配
  整轮超时，超时杀整棵进程树。

## 常驻模式（自动化持续运行）

一次性脚本「触发 → 跑完 → 退出」；常驻模式下宿主在 `start` 帧里声明
`lifecycle=resident`，进程保持存活，由宿主按触发条件推送事件。参考
`demo_resident.py`：

```python
import maker_client

def handle(event):
    # event 由宿主派发，形如 {"seq", "runId", "trigger", "firedAt", "metadata"}
    # （trigger 取值与 metadata 字段由宿主事件派发面定稿，示例仅为示意）
    prev = maker_client.state_read("cursor")   # 本自动化私有状态
    maker_client.state_write("cursor", {"last_seq": event["seq"]})
    return "处理了事件 %s" % event["seq"]       # 作为 event_result 的 summary

maker_client.run_events(handle)
```

- `run_events(handle)` 接管进程主循环：自动回 `ready` 帧、按宿主建议节奏
  （`heartbeatIntervalMs`，建议值低于 1 秒不采纳、回退缺省 30 秒）自动发
  `heartbeat`、把每个 `event` 交给 handler，并以 `event_result` 应答；收到 `stop` 帧或输入结束
  即收尾回 `complete` 并退出。事件逐个顺序派发（单工作线程）：handler 未返回前不会派发下一个事件。
  handler 返回字符串作 summary（≤8KB），返回 `None` 同样成功，返回 `dict` 可含 `summary`/`quiet` 字段，
  抛异常按 `ok=false` 结构化上报；宿主对某事件发 `cancel` 时该事件的结果
  作废并回 `CANCELLED`。
- handler 里可以照常 `call_rpc` / `jira_*` / `state_*`（在飞 call 上限 16、
  单帧 256KB 等约束不变）；`emit_complete` 在常驻模式下不可用。
- 心跳只是存活信号，不携带业务数据；宿主消失（stdin 断开）时客户端立即退出。

## 模式示例:bot 入口(扫"任意人发给我的新消息"→ 关键指令驱动)

飞书没有单一"收件箱"API,标准做法是两步轮询(定时任务每 1-5 分钟一轮):

```python
cursor = load_cursor()  # 本地文件存上次扫描时间与已处理 message_id
chats = maker_client.feishu_recent_chats(count=20)          # 最近活跃会话
for chat in chats.get("chats", chats.get("items", [])):
    msgs = maker_client.feishu_recent_messages(
        chat["chat_id"], count=20, start_time=cursor.time)   # 增量拉新
    for m in new_only(msgs, cursor):                         # 去重
        if "#maker" in text_of(m):                           # 关键指令
            maker_client.sessions_dispatch(message=build_task(m))
save_cursor(cursor)
```

注意 `ByActiveTimeDesc` 排序下翻页可能漏群(飞书官方语义),轮询场景每轮从第一页
重扫 + 本地游标去重即可覆盖。

## 协议帧规格(其它语言接入用;Python 直接用 `protocol.py`)

stdin/stdout 各一路 JSONL,每行一帧。新脚本的出站帧使用
`"protocol": "cindy-script/1"`。为让已部署的旧脚本仍能启动,host 的初始
`start` 帧暂时使用 `xdt-maker-script/1`;客户端首次回帧后,host 会按客户端选用的
协议返回后续 `call_result`。当前 host 会通过 `CINDY_SCRIPT_PROTOCOL=1` 环境标记
声明支持新名称;新版 Python 客户端据此发送新名称,连接只有旧标记的旧 host 时则
自动沿用旧名称。

```jsonc
// host → script(stdin)
{"protocol":"xdt-maker-script/1","type":"start","context":{"scheduleId":"...","scheduleName":"...","runId":"...","firedAt":1710000000000,"workingDir":"..."}}
{"protocol":"cindy-script/1","type":"call_result","id":"py-1","ok":true,"result":{...}}
{"protocol":"cindy-script/1","type":"call_result","id":"py-2","ok":false,"error":{"code":"CAPABILITY_DENIED","message":"..."}}

// script → host(stdout)
{"protocol":"cindy-script/1","type":"call","id":"py-1","method":"jira.get","params":{"issue_key":"DING-1"}}
{"protocol":"cindy-script/1","type":"complete","resultText":"处理了 3 条","primarySessionId":null}
```

常驻模式追加以下帧（一次性脚本忽略即可，host 在一次性模式下不发送也不接受）。协议按加法演进：新帧只增不改，旧一次性脚本与旧客户端拷贝行为不变；持续运行需新版客户端（旧拷贝无 `run_events`）。

```jsonc
// host → script
{"protocol":"cindy-script/1","type":"start","context":{…},"lifecycle":"resident","heartbeatIntervalMs":30000}
{"protocol":"cindy-script/1","type":"event","seq":3,"trigger":"schedule","runId":"…","firedAt":1710000000000}
{"protocol":"cindy-script/1","type":"cancel","seq":3,"reason":"superseded"}
{"protocol":"cindy-script/1","type":"stop","reason":"schedule-paused"}

// script → host
{"protocol":"cindy-script/1","type":"ready","lifecycle":"resident","heartbeatIntervalMs":30000}
{"protocol":"cindy-script/1","type":"heartbeat","memoryBytes":52428800}
{"protocol":"cindy-script/1","type":"event_result","seq":3,"ok":true,"summary":"处理了 1 条"}
{"protocol":"cindy-script/1","type":"event_result","seq":4,"ok":false,"error":{"code":"CANCELLED","message":"…"},"quiet":true}
```

约束:单帧 ≤256KB;并发 in-flight call ≤16(超发返回 `TOO_MANY_REQUESTS`);
`complete` 只能发一次;stdout 出现任何非协议内容整轮判协议违规。编码恒为 UTF-8
（两端均是;`protocol.py` 已处理 Windows 下的 locale 默认编码问题)。常驻模式
下宿主在 ready 前收到 `complete`/host call 会直接杀进程（脚本过旧或非常驻
脚本——不会重试），收到重复 ready、无主 event_result 等会话级违规则丢弃该帧
并记日志;ready 后的非法字段（如 `event_result`
缺 `seq`/`ok`、`heartbeat.memoryBytes` 非数）都会被 host
拒绝:会话级违规丢弃该帧并记日志,致命违规杀进程。
