## 4.25 插件接管打开的文件类型(fileOpener)

插件能用本机应用打开某类文件(例如用自家办公软件打开 Word、Excel、PPT)时,声明
`fileOpener`。用户可在对话中右键选择指定插件，也可以单独开启自动打开。

```json
"node": { "entry": "node/worker.cjs", "protocol": "json-rpc-stdio" },
"fileOpener": { "extensions": [".docx", ".xlsx", ".pptx"] }
```

- 只用于 `schemaVersion: 3`,必须同时声明 `node`:插件会拿到用户所开文件的完整路径,
  与 `pick` 一样只开放给有本机工作进程的插件。
- `extensions` 列 1–32 个小写扩展名,带点,不重复,如 `.docx`、`.tar.gz`。按文件名结尾匹配,
  不区分大小写。
- 安装确认与插件详情单列一条权限,逐项列出扩展名;更新时新增该能力或新增扩展名算权限
  变多,需要用户确认。首次批准时默认只开启右键菜单，升级前已批准的实例两项沿用原设置。
- 用户可在插件详情「配置」中分别控制右键菜单和自动打开。手动指定时只请求选中的插件，失败时提示用户，不另选应用。
- 从预览、文件浏览器等位置打开本机文件时，按安装列表顺序只尝试首个已启用、获批且开启自动打开的匹配插件。拒绝、超时或不可用时交给系统。
- 对话中右键选「用默认应用打开」、修饰键点击或中键点击始终交给系统。远端文件、缓存附件、媒体库文件、目录和安装包不交给插件。

### 收到打开请求

用户打开命中的文件时,逻辑页(`main.js`)收到事件;没在运行的插件会先被唤醒:

```js
cindy.onHostMessage(async (msg) => {
  if (msg.type !== 'event' || msg.name !== 'open-file') return;
  // msg.requestId、msg.deadline(ms epoch)、msg.data.path(本机绝对路径)
  const r = await cindy.node.request({ method: 'open', params: { path: msg.data.path } });
  await cindy.send({ type: 'file-open-result', requestId: msg.requestId, ok: Boolean(r.ok && r.result?.opened) });
});
```

- 在 `deadline` 前回执(含唤醒插件的时间,共约 15 秒)。程序已经交给本机应用就可以回
  `ok:true`,不必等窗口画出。
- 不打算处理这个文件(例如本机应用没装)就回 `ok:false`,自动打开时 Cindy 立刻改用系统默认应用，手动指定时提示失败;
  不回执会让用户多等到超时。
- 回执只认收到请求的同一插件,`requestId` 过期或不匹配时被静默丢弃。
- 不要把路径写进日志或发到网络;只用它打开文件。

旧版 Cindy 不认识 `fileOpener`,会原样保留但不交文件给插件;插件的其它功能照常可用。
