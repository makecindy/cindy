## 4.13 会话上下文(sessionContext 能力)

围着用户项目干活的插件(构建/检查/同步类)需要知道"现在是哪个会话、项目在哪个
文件夹"。声明 `"sessionContext": true` 后,agent 派活(tool-call)时主机把**宿主铸造**
的上下文注入 `args.session_context`:

```js
cindy.onHostMessage(async (msg) => {
  if (msg.type !== 'tool-call') return;
  const ctx = msg.args.session_context;
  // 基础字段: { session_id, workdir, workdir_is_local, workdir_is_read_only }
  // 通过 Device Link 远程会话在查看端运行插件时还会带 device_id，且 workdir_is_local 为 false
  // 统一只读任务快照（低敏感元信息，不含消息正文、标题正文或标签名）:
  // { goal_active?, workspace_kind?, task_kind?, has_tags?, title_customized?, pinned?, archived?, hidden?, has_worktree? }
  if (ctx?.workdir_is_local && !ctx.workdir_is_read_only && ctx.workdir) {
    // 只有本地且非只读时才能把 workdir 交给 Node 侧修改
    await cindy.node.request({ method: 'project/build', params: { dir: ctx.workdir } });
  }
});
```

规则与红线:

- 注入只发生在**主机侧**:agent 或任何上游自报的 `session_context` 一律被主机
  剥除后重铸——你拿到的字段永远可信,不需要再验;
- `workdir_is_local` 是安全核心:会话跑在 SSH 远程工作区(或主机证明不了是本地)
  时为 `false`,此时 `workdir` 是远端路径,**绝不能**当本机路径读写——同名本机
  目录可能存在,写下去就是事故;
- `workdir_is_read_only` 来自宿主对会话 permission / plan 状态的统一裁决;
  为 `true` 时只允许检查、列举等只读操作,不得初始化、构建或以其它方式修改 workdir;
- 远程 Device Link 会话里,宿主在查看端运行本机插件页面或工具时注入的 `session_context`
  会带远程会话的真实 `session_id` 和 `device_id`,`workdir` 为 `null`、`workdir_is_local` 为 `false`、
  `workdir_is_read_only` 为 `true`;旧宿主会省略可选的 `device_id`,插件需兼容缺省;
- 只读任务快照可选字段由 Desktop 与 Node Host 共用同一份查询铸造，仅暴露形态与状态位：
  - `workspace_kind`: `'project' | 'dialogue'`
  - `task_kind`: `'chat' | 'im' | 'scheduler' | 'companion' | 'orca_lead' | 'orca_worker' | 'plugin_task' | 'learn'`
  - `goal_active`: 仅当当前任务存在活跃 `/goal` 时为 `true`（否则省略）
  - `has_tags` / `title_customized` / `pinned` / `archived` / `hidden` / `has_worktree`: 布尔状态；旧宿主缺省为 `undefined`，插件需兼容缺省回退；
  - 若需自动改名（如 PR/MR 卡片发完自动改名），优先让调用使用 `set_current_session_title({ title, mode: 'auto' })`，由宿主原子守门跳过已打标签、用户已手动改名或非活跃任务；
- 这只是"位置与任务状态只读元信息",不是文件访问权或任务控制权:读写仍走 fs / node / hostTools 各自的守门;
- 未声明本能力的插件,args 里永远没有 `session_context` 字段。
