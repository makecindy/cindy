## 4.15 面板预览(preview 能力)

部署预览、本地 dev server、控制台面板这类"给用户看个网页"的需求,声明
`preview.hosts` 白名单(见 §2),运行期请主机在右侧栏内置浏览器开标签:

```js
const opened = await cindy.preview({
  url: 'https://demo.example.dev/build/123',
  sessionId: ctx?.session_id,           // 可选:落到哪个会话的右侧栏;缺省当前会话
  reuseExisting: true,                 // 可选:聚焦本插件已经打开的同 URL 页签
  pauseWhenHidden: true                // 可选:页签切到后台后暂停页面,省电省 CPU
});
if (!opened.ok) console.warn(opened.errorCode, opened.message);
```

规则与红线:

- URL 必须命中装入时钉死的 `preview.hosts` 白名单:只收 https(http 仅限
  localhost / 127.0.0.1 本地开发),不收 URL 内嵌凭证;范围外回 URL_NOT_ALLOWED,
  **改白名单只能发新版本；市场安装会自动更新，本地包需重新导入新版**;
- 同一插件两次打开最小间隔 5 秒(RATE_LIMITED)——预览是"结果亮相",不是刷屏
  通道;
- `reuseExisting: true` 只在同一账号、目标任务和插件安装实例内匹配当前完整 URL，
  含查询参数和片段。匹配时聚焦现有页签，保留页面状态。未匹配、页签已关闭、
  已导航到其他地址，或此字段省略或为 `false` 时，打开新页签。旧宿主继续按新页签处理。
- `pauseWhenHidden: true` 适合游戏试玩、动画演示这类切走后不必继续跑的页面。页签离开
  画面约 10 秒后,动画停止、定时器降到约每秒一次;切回来或 Agent 操作该页签时立即恢复,
  页面状态保留。省略或为 `false` 时页面照常在后台运行。**导出、录制、上传、长任务等需要
  在后台跑完的页面不要声明**。只对声明时的来源(协议 + 域名 + 端口)生效,页签导航到别的
  网站后不再暂停。每次打开都按本次的值更新,已有页签也一样。旧宿主忽略此字段。
- 每次打开,宿主都会弹带你身份头的提示("xxx 打开了一个预览页面"),用户永远
  知道页面是谁开的;
- 标签开在用户自己的右侧栏浏览器里,关不关、看不看由用户决定。

### 用户在另一台电脑上使用时

任务由另一台电脑远程发起时,新版宿主会把预览开在用户正在用的那台电脑上,本机地址
(`localhost` / `127.0.0.1`)由宿主转发,支持实时刷新。插件不用判断本地还是远程,但页面
如果用到不止一个本机地址,要一并声明:

```js
await cindy.preview({
  url: 'http://localhost:8792/studio',
  sessionId: ctx.session_id,
  linkedOrigins: ['http://127.0.0.1:8793'] // 页面里还会用到的本机源,最多 3 个,须命中 preview.hosts
});
```

- 经转发打开时,每个本机源在用户那台电脑上都换成另一个地址。宿主给每个请求加
  `X-Cindy-Linked-Origins` 头,值是 JSON `{"<本机源>": "<用户那边的源>"}`。你的服务要用
  换过的源生成 iframe 地址、CSP、`frame-ancestors` 和 `postMessage` 目标;没有这个头就用
  原地址。使用前核对值的形状为 `http://cindy-<16 位十六进制>.localhost:<端口>`。
- `Host`、`Origin` 和 `Referer` 已由宿主换回本机源,原有的来源检查不用改。
- 只用相对地址、只有一个源的页面不需要做任何事。

卡片按钮的 `card-action` 事件带 `mobilePageId` 时,点击来自手机或另一台电脑。两种设备要看
不同页面时同时给出:

```js
const opened = await cindy.preview({
  mobilePageId,
  url: phonePageUrl,                                  // 手机和旧版宿主打开它
  computer: { url, sessionId, slot, linkedOrigins }   // 新版电脑打开它,字段同本机打开
});
```

- `opened.openedOn === 'computer'` 表示已交给电脑打开 `computer`;没有该字段表示打开的是 `url`。
- 页面只适合电脑时可以省略 `url`:手机或旧版电脑回 `HOST_NOT_READY`,旧版宿主回
  `INVALID_REQUEST`,请在卡片上说明要在电脑上看。
- 旧版宿主忽略 `linkedOrigins` 与 `computer`。
