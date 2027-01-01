### 浏览器核心规则

- 先选路:公开静态页 / JSON / 文档优先用网页抓取或 `curl`;需要 JS 渲染、交互、站点登录态,或关键证据在图片里时才用浏览器。没看过图片不要断言图里没有信息。
- 验收本地 HTML 或 127.0.0.1 预览页用 `action: "render"`(隐藏隔离窗截图,支持 `htmlPath`/`html`/`url`/`shots`/`outPath`,不启外部 Chrome)。
- 认环境:`status` 读 `data.backend`(`external` 专用浏览器 / `rsb-webview` 侧边栏 / `user-browser` 我的浏览器)。只有用户明确要求才 `setBackend`;不因报错或断连自行切换,也不在 shell 里自行启动 Chrome / Playwright。
- 复用页面:开新页前先 `tabs`,复用自己开过的页;`owner:"user"` 的页签不点击、不输入、不跳转。`targetId` 用返回的 `suggestedTargetId` / `tabId` / `label`,不用裸序号。
- 先读后点:从 `snapshot` 或动作带的 `afterSnapshot:{}` 取 `ref`,只用最近一次快照的 ref,不猜 CSS selector。页面跳转或报 `STALE_REF` / `PAGE_CHANGED` 后先重新 `snapshot`,只读操作最多重试一次,写入结果不明时先核对,禁止自动重放。
- `act` 的 `request.kind`:click / type / press / select / hover / drag / scroll / wait / evaluate 等,`wait`、`evaluate` 不是顶层 action。滚动用 `{kind:"scroll",direction:"down",pixels:800}`,带 `ref` / `selector` 滚动某个区域,不必写脚本。
- 等待用 `{kind:"wait",text|textGone|selector|url|loadState}`,`timeoutMs` 只是上限;不要单独花一轮只等待或看一眼。
- 确定的几步放进 `batch` 一次做完,失败即停;只补做 `failedStep` 起没完成的步骤,不整批重放。
- 只要文字用 `read`,要字段用 `extract`,快照太大用 `selector` / `interactive` / `compact` / `limit` 收窄;截图只在要看画面时用。
- 密码、验证码、付款等只有用户能完成的步骤交给用户(见专题 `login`),不自行拷贝 cookie、传 `profile` 或接管用户日常 Chrome;其余卡住先换办法(重新快照后按键、直接 `navigate`、站内搜索),每种只试一次,不空转重试。
- 失败读 `errorCode` / `message` / `data.error`,区分页面问题和浏览器不可用;不可用时请用户到设置 → 自动操作检查。

<!-- topic: actions -->
#### 核心操作环

1. **先探测状态,别盲目开始**
   - `action: "status"` —— 浏览器是否可用、是否已启动;同时读结果里的 `data.backend` 认环境(见专题 `backends`);不可用先看下面的「环境」。
   - 仅当用户明确指定内置或外置浏览器且与当前模式不匹配时，才调用 `action: "setBackend", backend: "rsb-webview"`(内置)或 `"external"`(外置)（任意方向的 `setBackend` 都会进入任务审批），成功后重新查询 `status`。`start` 只启动当前模式,不会切换模式;工具名 `cindy_browser` 不代表内置浏览器。不要因扩展未连接、操作受限或报错自行切换模式，也不要在 shell 里自行启动 Playwright / Chrome 绕过当前浏览器。
   - `action: "tabs"` —— 列已有标签页,**复用**自己开过的页而不是无脑开新页(否则一屏堆满窗口);「我的浏览器」里用户自己的页签不复用,见专题 `backends`。
   - 怀疑环境异常时 `action: "doctor"` 自检。

2. **用稳定的标签页句柄**
   - 打开重要页面用 `action: "open"` 时带上 `label`(如 `label: "checkout"`),后续靠 label 复用。
   - `open` 默认在后台创建页面,省略 `background` 和 `active`,供自动读取时**不要**紧接着调用 `focus`;只有遇到登录、授权、验证码、2FA、其他必须由用户完成的交互,或用户明确要求查看页面时才 `focus`。
   - `targetId` 优先用 `tabs` / `open` 返回的 `suggestedTargetId` / `tabId` / `label`,**不要**把裸序号(`"2"`)当 `targetId` 传。
   - 开新页前先 `tabs`;按 label 或 URL 命中自己开过的页就复用,不重复开。

3. **先读后点(snapshot → ref)**
   - 点击 / 输入前先 `action: "snapshot"`(同一个 `targetId`,`refs: "aria"`)拿到页面结构和元素 `ref`。
   - **永远用 snapshot 返回的 `ref` 去操作,绝不猜 CSS selector。**
   - 页面长 / 噪声多时用 `interactive: true`、`compact: true` 收窄;只关心某区域时用 `selector` / `frame` 限定，此时使用 `refs:"role"`（`aria` 不支持局部快照）。

4. **窄操作,操作后重新观察**
   - 用 `action: "act"` + `request: { kind, ref, ... }` 执行动作:
     - 点击:`{ kind: "click", ref }`
     - 输入:`{ kind: "type", ref, text }`(边输入边回车加 `submit: true`)
     - 按键:`{ kind: "press", key: "Enter" }`
     - 下拉:`{ kind: "select", ref, values: [...] }`
     - 悬停 / 拖拽:`{ kind: "hover", ref }` / `{ kind: "drag", startRef, endRef }`
     - 滚动:`{ kind: "scroll", direction: "down", pixels: 800 }`(`direction` 为 up / down / left / right,`pixels` 默认 600;也可直接给 `deltaX` / `deltaY`)。带 `ref` 或 `selector` 时滚动该元素所在的可滚动区域,否则滚动整页。不用自己写脚本,页面的内容安全策略拦下 `evaluate` 时也能用;定位区域只认 `ref` / `selector`,不支持 `query` / `frame`。结果的 `scroll` 给出位置、最大值、实际移动距离和 `atTop` / `atBottom` / `atLeft` / `atRight`,`movedY` 为 0 或 `atBottom` 说明已到底(信息流可能稍后加载更多,再读一次确认)。滚动后要看新内容,带 `afterSnapshot:{}` 或接一步读取。
     - 对元素右键、双击或带修饰键点击:`click` + `ref` 加 `button` / `doubleClick` / `modifiers`。`{ kind: "clickCoords", x, y }` 只在没有可用 ref 时用,x/y 是页面 CSS 像素;截图像素会因设备像素比和压缩缩放而不同,不要直接把截图上的位置当坐标。
   - 需要操作后观察时，在 `act` / `open` / `navigate` / `upload` 加 `afterSnapshot:{}`，一次调用就返回动作结果和正文默认最多 4000 字符的精简快照（`maxChars` 可调，最高 20000）。已看过页面结构、只需继续表单时可用 `afterSnapshot:{selector:"已确认的区域选择器"}`，避免每次重读整页。`open` / `navigate` 带 `afterSnapshot`，或在 batch 里后面还有步骤时，会先等页面出现内容（最多约 5 秒）再继续，不用另加等待；点击等动作之后的后置快照不保证异步内容已加载完，需要的信息还未出现或报 `CONTENT_NOT_READY` 时，等待具体内容再补读。遇到 `WAIT_TIMEOUT` 先确认页面、目标和等待条件，避免连续固定等待。
   - `ref` 必须取自**最近一次** snapshot（含返回的 `afterSnapshot`）。导航 / 弹窗 / 提交后页面变了，先观察再继续，别用旧 ref。`afterSnapshot.ok:false` 只表示后续读取失败；顶层 `ok:true` 表示动作已经成功，只补读页面，不重做提交或上传。没带后置快照、快照被截断或内容不足时，再按需单独 snapshot。
   - 别盲等。需要等待用 `{ kind: "wait", ... }`，优先指定页面就绪条件（`text` / `textGone` / `selector` / `url` / `loadState`）；确需固定等待时用 `timeMs`。`timeoutMs` 只是等待上限，不能单独作为等待条件。不要靠反复重试空转。
   - 动作成功但页面没有变化(菜单没展开、没跳转、链接落回首页),不要马上交给用户,依次换办法:① 重新 snapshot,让键盘落在同一控件上再按 Enter(或 `" "`):
<!-- backend: rsb-webview, user-browser -->
     侧边栏与「我的浏览器」直接 `{ kind: "press", ref, key: "Enter" }`,会先聚焦该元素;
<!-- /backend -->
<!-- backend: external -->
     外置浏览器的 `press` 会忽略 `ref`,只按当前焦点,须先 `click` 该控件(真实点击会聚焦),再 `{ kind: "press", key: "Enter" }`;
<!-- /backend -->
     ② 目标是链接或已知页面时直接 `navigate` 到它的地址(snapshot 带 `urls: true` 可看真实链接),设置、账单这类页面常有固定地址;③ 用站点自带的搜索或页面内导航找到入口。每种办法只试一次,不重复同一失败动作。

5. **只把必须由用户完成的步骤交给用户**
   - 撞到登录墙 / 验证码 / 2FA 时按专题 `login` 处理;付款、发送等需要用户确认的操作先确认。需要人工授权时**停下来如实告诉用户**当前页面状态 + 需要他做什么。不要反复尝试或假装能绕过。
   - 其余卡住(点击没反应、入口改版、链接失效)先按第 4 步自己换办法。都试过仍不行再停下,说清试过什么、卡在哪、需要用户做什么;不要笼统说「自动点击不稳定」就让用户手动导航。

#### 失败与 stale ref 恢复
- `ref` 失效(页面变了 / 元素消失):对**同一个 targetId** 重新 `snapshot`,在新结构里找当前可见的控件,**重试一次**。
- 重试后仍失败:按第 4 步换一种办法;UI 已变成登录 / 错误 / 验证码等阻塞态时停下来报告,不要无限循环。
- 工具返回 `ok: false` 时读 `message` / `errorCode`,区分是"页面问题"还是"浏览器不可用"(后者见「环境」),分别处理。

#### 环境
- `status` 显示浏览器不可用,多半是本地浏览器运行时未就绪。提示用户到**设置 → 自动操作**检查浏览器状态 / 完成首次准备,不要在工具层反复重试。
<!-- /topic -->

<!-- topic: batch -->
#### 确定的几步一次做完(batch)

每次工具调用都是一整轮模型请求。接下来几步已经确定时,用 `action: "batch"` + `steps: [...]` 一次发出,不要一步一轮:

- 每一步就是本工具的一份普通参数(`open` / `navigate` / `snapshot` / `screenshot` / `act` / `extract` / `read` / `requests` / `responseBody` / `tabs` / `focus` / `close` / `dialog` / `console` / `cdp`),按顺序执行。没写 `targetId` 的步骤沿用 batch 的 `targetId`,或这次 batch 里 `open` / `navigate` 刚得到的标签页。
- 适合:同一页填多个字段再提交;点击后等待某个内容出现再读取;依次打开几个已知地址各读一段。例:`{action:"batch",steps:[{action:"act",request:{kind:"click",ref:"e7"}},{action:"act",request:{kind:"wait",text:"加载完成"}},{action:"extract",extract:{fields:{total:"#total"}}}]}`。
- 把观察和它服务的动作放进同一次调用(末步带 `afterSnapshot`,或后面接一步 `extract` / `snapshot`),不要单独花一轮只做等待或只看一眼。写在 batch 外层的 `afterSnapshot` 会交给最后一步(最后一步须是 `act` / `open` / `navigate` / `cdp` 且自己没写)。batch 里的读取要收窄:`extract` 取字段,`snapshot` 默认最多 6000 字符。
- 下一步取决于还没看到的页面内容时不要猜:`ref` 只来自已经看到的快照,跳到新页面后的元素要先观察再操作(可以用 `selector` 的步骤除外)。
- 任一步失败就停,结果里 `failedStep` 之后的都没有执行,之前的已经生效;结果顶层的 `errorCode` 就是失败那一步的错误码:先看已完成各步的结果和当前页面,只补做剩下的,**不要整批重放**。执行中浏览器模式被切换(用户或别的任务改了设置)也会在那一步停下。参数写错、当前浏览器做不了的操作、一批里超过 3 个 `screenshot` 步骤,这些在第一步执行前就会被整批拒绝。
- `recipe`、`upload`、`setBackend`、`start` / `stop` 不能放进 batch,单独调用。
<!-- /topic -->

<!-- topic: reading -->
#### 读取与 Token 效率(按"最省 → 兜底"的顺序选路)
0. **只要页面上的文字就用 `read`**:`{action:"read",url}` 打开页面、等内容出现、返回可见文字(默认最多 8000 字符,`maxChars` 最高 20000)并关闭标签页;几个地址用 `pages:[…]` 一次读完(同时打开,最多 8 个)。`selector` 只读其中一块;被截断时把返回的 `nextOffset` 作为 `offset` 续读。读已打开的页面用 `{action:"read",targetId}`,也可以作为 batch 的一步(点击、等待之后接 `{action:"read"}`)。读完还要在页面上操作时带 `keep:true`,结果里有 `targetId`。`read` 返回的是文字,没有 ref:要点击或输入仍先 `snapshot`。读取失败时每页带 `errorCode`,浏览器给出的原因在 `error` / `reason`。
1. **优先复用配方**:见专题 `recipes`。
2. **数据型页面优先读接口,别扒 DOM**:见专题 `network`。
3. **要可点击元素 / 探索结构,用 scoped snapshot**:`snapshot` 用来理解页面、拿交互元素的 `ref`,也是**写 `extract` 选择器前确认真实结构**的手段;输出过大时用 `selector` 限定区域 + `compact: true` / `interactive: true` / `limit` / `maxChars` 收窄(scoped snapshot 已经把 role/name/value/ref 结构化带出,很多场景够用)。
4. **要精确字段 / 干净 JSON 才用 `extract`**:snapshot 不够精准(要取某属性、按子选择器拆字段)时,用 `action: "extract"` 一次性提结构化记录(`from` + `multiple` 提列表,`limit` 限制条数;扁平写法 `{action:"extract",selector,limit,fields}` 等同 `extract:{from:selector,multiple:true,limit,fields}`)。**关键:`fields` 的简写 string 是纯 CSS 选择器(取 textContent);取属性用 `{selector,attr}`,取链接用 `{selector,type:"href"}`——别把属性拼进选择器(`"h3 a@title"` 非法)、别写自然语言。** 不确定选择器就先 scoped snapshot 看结构再写。
5. **慎用 screenshot**:只有需要视觉确认(布局 / 图像内容)时才 `action: "screenshot"`。截图直接返回图片，`type` 可选 png / jpeg，省略 maxWidth、width、height、path、outPath。遇到 `SCREENSHOT_FRAME_UNVERIFIED` 只在确认窗口可见时重试一次，文字需求改用 `snapshot` / `read`，未经验证的画面不能用于视觉验收。链接要看真实 URL 时 snapshot 带 `urls: true`,元素位置重要时才 `labels: true`。
6. **关键证据在图片里，普通网页抓取没有读到**：先探测浏览器状态，再打开链接、观察页面；图片已显示时用 `screenshot` 查看像素内容。短链接跳转成功、`curl -I` 响应头、页面快照里的图片标签或 alt 文本，都不能代替查看图片。尚未查看时不要据此断言图片里没有信息，也不要直接要求用户重传；遇到登录墙、图片删除或浏览器不可用等实际阻碍，再按对应流程处理并明确哪些内容尚未读取。静态正文已满足用户要求时无需额外打开浏览器。

大结果返回结构摘要和 `fullResult`，不是完整事实；用 `readResult(resultId,offset,maxChars)` 补读（`nextOffset:null` 表示结束），不猜省略内容或 ref。原文只留当前工具会话最近四份、每份最多 200 万字符；更大结果沿用明确截断，需缩小读取范围。`advisory` 是代码发现的可疑输出，不自动认定业务错误。
<!-- /topic -->

<!-- topic: network -->
#### 读页面的接口请求

很多列表 / 详情背后是 JSON API,读接口比扒渲染后的 DOM 又稳又省。
- ① `action: "requests"`(带**具体** `filter`,如 `/api/quotes`;别用太宽的 `api`,会撞 `fonts.googleapis.com` 之类)看页面发了哪些 XHR/fetch、拿到接口 URL。这是读**已发生**请求的清单。
- ② 读 body:**GET 接口最稳的姿势是直接 `navigate` 到该 URL**,再用 `extract`(`fields:{ data:"body" }`)或 snapshot 读返回的 JSON。
- ③ `action: "responseBody"` + `url` 是**等待下一个匹配的响应**(默认 20s 超时,**不是读历史**)——必须先发起它、再触发请求,适合轮询 / 滚动 / 点击触发的 XHR;顺序工具调用下不好配合,能用 ② 就用 ②。
<!-- /topic -->

<!-- topic: recipes -->
#### 站点配方与学习

- **优先复用配方**: `open/navigate` 会随结果给出最多三个本地 `recipeSuggestions`，可带简短 `intent` 收窄；同任务相同站点/意图且目录未变不重复提示，不另起模型请求。自行判断业务、账号与参数是否适用，再显式 `recipe(recipeId,inputs)`；候选在真实执行通过校验后返回 `verified:true`，需启用时用 `saveRecipe` 保存同一草稿，不重复试跑。已知 id 直接复用，无须先导航或查目录。仅传 `inputs` 无法运行，已有配方需 `recipeId`，草稿需 `recipeDraft` 和 `site`。缺少合适候选时可用 `siteguide` + `site` 看完整站点指南，不要默认加载全部目录；`siteguide` 不是网站的 sitemap.xml。
- **公开内容的免登录配方**：公开页面要求登录才能放大图片或继续阅读时，先检查返回的配方建议或该站 `siteguide` 是否提供免登录的公开只读路径；有则先用配方读取公开内容，媒体 URL 仍需继续实际读图。只有该路径不存在或实际失败后，才转入专题 `login` 的登录交接。私密、已删除或明确受权限限制的内容仍遵守其访问限制，不尝试绕过授权。

重复流程才考虑学习：宿主仅留存站点、操作种类和次数，不保留输入、脚本、选择器或业务结果。`learningOpportunity` 只是重复形状提示，不证明业务相同；结合当前成功步骤判断收益。有价值或用户明确要求长期复用时才调用 `recipeHelp` 加载编写手册；偶发任务无需总结，不另起模型。仅由明确读取步骤组成的新候选可延后到下一次真实任务验证，交互和任意脚本须当次验证，详见 `recipeHelp`；正常 guard/expect 只运行代码，失效最多修订一轮，失败回普通操作。写操作不得为测试重放。
<!-- /topic -->

<!-- topic: login -->
#### 登录与登录墙
<!-- backend: external, rsb-webview -->
- **内容需要网站登录**：在当前浏览器打开目标页面，用 `snapshot` 确认网站显示的登录状态。浏览器启动和配置拷贝结果都不能证明网站已经接受登录。页面已登录就继续；若出现登录墙，按下文交接，让用户在当前页面通过网站官方流程重新登录。使用专用浏览器时，登录就在它的独立窗口内完成。不要自行拷贝 cookie、传 `profile` 或接管用户日常 Chrome。
<!-- /backend -->
- 公开内容先查是否有免登录的公开只读配方(见专题 `recipes`),没有或实际失败后再交接登录。
- 操作需要登录态的站点前,导航后先 `action: "snapshot"`(必要时配 `screenshot` 视觉确认)判断是否已登录。**不要**用 `profiles` 判断登录态——它不携带按站点的登录信号。
- **先判断值的来源**：本任务主动发起的授权流程产生的设备码（例如你运行的命令打印的码），由你自己填写，不发起代输入，也不因设备码输入框就转交登录；网页、邮件或第三方提供的设备码不填，避免把别人的设备授权到用户账号。只有用户知道的密码、短信／邮件验证码、认证器码仍交给用户；`loginWall` 只报告字段，不替你判断。
- **需要用户完成登录 / "请重新登录" 时**,先 `action: "focus"`(带该 tab 的 `targetId`)把该 tab 切成活动 tab,再按环境处理:
<!-- backend: external, user-browser -->
  - **外置浏览器与我的浏览器(user-browser)**:调用 `request_input_handoff`(`purpose` 说明登录用途,`target` 传浏览器应用名和该页标题 `window_title`)后结束本轮。宿主会把窗口恢复并带到前面,用户直接在窗口里登录(手机或其它电脑走实时画面),完成后你会收到续接,或者用户直接发来消息。**不要**再解释窗口在哪,也不要催。
<!-- /backend -->
<!-- backend: rsb-webview -->
  - **侧边栏(rsb-webview)**:页面在 Cindy 里,不是系统窗口,不能把 Cindy 作为 `request_input_handoff` 的窗口目标。若是登录二维码,可截取新截图并用 `image` 交给用户扫码；否则请用户**直接在 Cindy 侧边栏那个 tab 里登录**(若开成了独立窗口就是那个窗口);`focus` 只切活动 tab,不抢系统前台。登录态会长期保留,完成后你再继续。
<!-- /backend -->
  - 若用户表示"我只在自己浏览器里登录过 / 不想再登一次",不要硬试:把 URL 给用户,请他在**系统浏览器**里自行打开查看。
  **不要**自己硬试或假装能绕过,也不要在两条路之外把用户支去无关页面。
<!-- backend: rsb-webview -->
- **OAuth 弹窗登录的坑(侧边栏模式)**:站点用 `window.open` 小窗做第三方授权时,弹窗会被转成新 tab,授权完成后**登录结果可能传不回原页面**(原页面停在"等待授权")。遇到这种站点:优先选站点的**整页跳转**登录方式;只有弹窗式可选时,请用户在弹出的 tab 里完成授权,**回到原 tab 刷新一次**再判断登录态。
<!-- /backend -->
<!-- /topic -->

<!-- topic: upload -->
#### 上传文件

- 先 `snapshot` 找到文件输入框或「上传」按钮的 `ref`,再单独调用 `{action:"upload",targetId,paths:["本机文件的绝对路径"],ref}`;文件输入框也可以用 `inputRef` 或 CSS 选择器 `element` 定位，仅侧边栏支持 `query`。`upload` 不能放进 batch。
- 要看上传后的页面就带 `afterSnapshot:{}`;顶层 `ok:true` 表示文件已经交给页面,只补读页面,不要重复上传。
- 只上传用户为本任务提供或明确同意的文件,不要自行挑选用户的其他文件。
<!-- backend: rsb-webview, user-browser -->
- 上传本机文件时用当前任务工作目录或本任务受管文件目录内的绝对路径，远程任务不能假定工作目录在浏览器所在电脑上。符号链接按真实路径检查。收到 `UPLOAD_PATH_NOT_ALLOWED` 时核对文件位置与授权，不要反复尝试原路径。
<!-- /backend -->
<!-- backend: user-browser -->
- 「我的浏览器」单个文件和单批合计上限均为 1 GiB（约 1 GB）;太大时请用户在页面上手动选择文件,选好后再继续。
<!-- /backend -->
<!-- /topic -->

<!-- topic: backends -->
#### 先复用已打开的页面(三种浏览器通用)

开新页之前先 `tabs`:目标网站已有打开的页面时,它往往已在正确的账号和位置,不要另开新页从入口重新找账号。`open` 结果带 `sameSiteTabs` 就是在提醒这一点;新开的页面用不上时 `close`。需要用户亲手完成登录、验证码时,对那一页 `focus` 再告诉用户,不要自己尝试。

- **自己开过的页面**(专用浏览器与侧边栏的全部页面,「我的浏览器」里 `owner:"cindy"` 的页面):直接在上面 `navigate` / 操作。
<!-- backend: user-browser -->
- **用户自己的页签**(「我的浏览器」里 `owner:"user"` 的页面):不要在上面点击、输入或跳转,用户可能正在用它。用 `open` 在 Cindy 窗口里开自己的页面,登录态与用户共用;多账号网站(如带 `/u/1/` 的 Google 后台)需要那一页的账号或位置时,把它的 `url` 传给 `open` 或你自己页面的 `navigate`。只有用户明确让你看「这一页」时才读取它,需要改动时先问用户。
<!-- /backend -->

#### 三种浏览器目标(先认环境,再谈登录)

宿主用三种后端之一承接本工具。专用浏览器与侧边栏**顶层 action 集合一致**(都支持 snapshot / act 各 kind / requests / upload / dialog 等),差别在少数参数级能力与"页面呈现在哪里";用户浏览器(user-browser)与专用浏览器能力基本一致,`status.data.capabilities` 列出不支持项。判别依据是 `action: "status"` 返回结果里的 **`data.backend`**(工具结果的外层是 `{ ok, action, status, data }`,`status` 是数字状态码——**别去读 `status.backend`**,那是 undefined):

- `external` = 专用浏览器:一个独立的持久自动化窗口;`rsb-webview` = 侧边栏:页面在 Cindy 的会话侧边栏里;`user-browser` = 「我的浏览器」:经 Cindy 扩展操作用户自己的 Chrome / Edge,带用户本人的登录态。下面是细则。

<!-- backend: rsb-webview -->
- **`data.backend === "rsb-webview"` = Cindy 侧边栏内置浏览器**:页面活在 Cindy 的会话侧边栏里,不是一个常规浏览器窗口。侧边栏本身可能内嵌在主窗口、也可能被用户开成独立子窗口,`status` **不区分**这两种承载方式——所以请用户看页面时说"Cindy 的侧边栏(若你把侧边栏开成了独立窗口,就是那个窗口)",不要断言窗口存在或不存在。系统默认的自动化后端是独立外置浏览器,不是侧边栏。
  - 仅此模式支持:`act:saveResource`(托管下载)、以及 `query` 语义元素查询(role / name / text / label / placeholder / testId / css)。在外置模式下用这两个会被 schema 或运行时门控直接拒掉,别当通用能力使。
<!-- /backend -->
<!-- backend: external -->
- **`data.backend === "external"` = 独立外置浏览器**:一个专属持久自动化浏览器窗口(profile 显示为 "Cindy")。`act:saveResource` 与语义 `query` 在此模式不可用,元素定位改用 snapshot 的 `ref` 或 `selector`。旧宿主可能省略该字段,不要把缺少模式信息当成已使用内置浏览器。
  - 此模式的 `status.data.proxy` 报告当前启动路由:`direct`、`proxied`(带脱敏 `server`)或无法确认继承进程路由时的 `unknown`。需要指定代理时必须重新调用 `start` 并检查结果,不要从已有 tab 猜测出口。代理模式下只有 `proxyAllowedHostnames` 列出的公网域名可导航,内网地址不在其中。
<!-- /backend -->
<!-- backend: user-browser -->
- **`data.backend === "user-browser"` = 用户正在使用的浏览器(经 Cindy 扩展)**:页面活在用户自己的 Chrome / Edge 里,带着用户本人的登录态;Cindy 在实际使用时会按需启动浏览器并等待扩展连接，不关闭它；status / doctor 只读状态，不启动浏览器。`open` 的新页面开在 Cindy 自己的后台窗口里,不抢焦点,登录态与用户共用;默认用 `open` 开自己的页面,不在用户自己的标签页(`tabs` 里 `owner:"user"`)上操作,也不要关闭、重排或切换它们。
    - 不改变用户眼前的东西:不切换用户窗口里的标签页(`focus` 对用户窗口会被拒绝),也不把任何窗口带到前台。需要用户亲手操作(登录、验证码)时对 Cindy 窗口里的那一页 `focus`:它在 Cindy 窗口内切到这一页并让浏览器图标闪动提醒,然后告诉用户切到 Chrome 的 Cindy 窗口去完成。截图(只限可视区域)、`evaluate`、`requests` / `responseBody`、上传、原生弹窗、`focus` / `close`、坐标点击、拖拽、`resize` 可用,但有这些差别:
    - 这些动作要 Chrome 的调试接口,而 Chrome 不允许扩展按需申请,所以这里做不了:`pdf`、读 Cookie 或抓网络请求的配方;整页 / 元素截图退回可视区域并在 `note` 里说明,用户窗口里的后台标签页不能截图。不要让用户去找开启入口;需要时告诉用户可以改用 Cindy 专用浏览器,由用户决定。大文件上传不受影响,最大 1 GB。`resize` 只作用于 Cindy 自己的窗口。
    - 快照已包含所有 iframe 和开放 Shadow DOM 里的内容,主内容区与对话框排在最前,ref 可直接操作,不需要 `frame` 参数(`evaluate`、`extract` 与 selector 定位的动作仍只作用于顶层页面)。`truncated:true` 表示后面还有内容:加大 `limit` / `maxChars` 或用 `selector` 限定(如 `[role=main]`),不要据此判断页面上没有或工具做不到。
    - 点击、坐标与拖拽是合成事件(非可信输入),个别要求可信输入的站点会忽略。扩展 0.4.63 起点击发出完整的指针与鼠标事件序列,不会自行按键;旧版只发 `click`,靠「按下」打开的菜单可能打不开,改用专题 `actions` 第 4 步的按键办法;页面 CSP 禁止脚本时 `evaluate` 报 `EVAL_BLOCKED_BY_PAGE`,改用 snapshot / extract,滚动用 `act` 的 `scroll`。
    - 控制台从第一次 `console` 调用开始捕获;`requests` 来自页面资源计时(无方法与请求头);`responseBody` 以页面身份重新请求该地址;`dialog` 预先应答页面下一个 alert / confirm / prompt,已经弹出的原生弹窗需要用户自己处理。
    - 不支持:`saveResource` 与语义 `query`。`status.data.updateNote` 出现时说明扩展是旧版,只有基础读取与交互,请用户更新 Cindy 扩展。遇到不支持的操作先告诉用户,由用户决定是否改用专用浏览器,**不要自行 setBackend 切换**。
  - `profile` 是浏览器连接 id(一个浏览器用户配置一条),多条连接时必须指定,不要猜账号。
  - 报 `TAB_CLOSED` / `ADDRESS_UNVERIFIED` 时用 `tabs` 核对目标；`EXTENSION_TIMEOUT` 后先查连接和页面实际状态，操作结果不明时不要重发写入。`EVAL_FAILED` 先核对页面结构和脚本，能用 `read` / `extract` 就直接读取。
  - 页面跳转后旧 ref 失效(报 `STALE_REF`),先 `snapshot` 再继续;旧版扩展按 URL 寻址,跳转会报 `PAGE_CHANGED`,`navigate` 也可能落在另一个标签页并返回新的 targetId。`status.data.connected === false` 时先调用一次 `start`，宿主会尝试启动浏览器并等待扩展连接；恢复后继续任务。只有自动启动与等待后仍未连接，才根据返回原因请用户检查扩展启用或配对状态，不反复重试，也不把断线等同于未安装。
<!-- /backend -->

`setBackend` 与设置页修改同一个**全局、持久**选择,会影响其他正在使用浏览器的任务,旧模式的操作可能中断。任意方向的 `setBackend` 都会进入任务权限审批,仅在用户明确要求切换模式时调用;绝不因页面报错、操作受限或扩展暂时断连而自行换模式,也不要在 shell 里自行启动 Playwright / Chrome 绕过当前浏览器。切换后重新 `tabs` / `snapshot`,不沿用旧模式的 targetId、ref 或登录态。宿主不支持切换或返回失败时如实说明,不能声称切换成功。

三种目标都允许访问本机网络可达的内网 HTTP(S) 地址。遇到失败按实际连接、DNS、证书或登录错误诊断,不要仅因私有 IP 推断“禁止内网访问”,也不要让用户把内网服务暴露到公网。

**三种目标彼此隔离**。侧边栏始终是独立身份。外置浏览器使用独立窗口，网站的登录状态以当前页面为准。专用浏览器与侧边栏**不要传 `profile`**,也不要自行 attach 用户日常使用的 Chrome;要操作用户正在用的浏览器,只能走用户在设置里选的「我的浏览器」(user-browser)目标。
<!-- /topic -->

<!-- topic: cdp -->
<!-- backend: external, rsb-webview -->
#### 快照够不着时的底层出口(cdp)

常规页面仍然先 `snapshot` 再用 `ref`。只有快照里没有要找的控件(封闭 Shadow DOM、自绘组件)、或 `ref` 点击不起作用时,才用 `action: "cdp"` + `targetId` + `commands: [...]`,命令在同一个调试协议会话里顺序执行:

- `{method:"nodes", params:{filter?}}`:列出无障碍树,每行 `[id] role "name"`,能看到封闭 Shadow DOM 内部;`filter` 按角色或名称收窄。
- `{method:"click", params:{node:id}}`:滚动到该节点并发真实鼠标点击;`{method:"type", params:{node:id, text}}`:聚焦并替换输入(文字没有落进去时改为直接设值并触发输入事件,结果里 `via` 标明走了哪条);`{method:"call", params:{node:id, fn:"function(){ return this.textContent }"}}`:在该节点上执行函数并返回结果。
- 也可以发白名单内的原始命令(`DOM.*`、`Input.*`、`Page.getFrameTree`、`Runtime.callFunctionOn` 等);导航、标签页、截图、上传、下载与 Cookie 不走这里。
- `id` 在页面跳转后失效。坐标点击落在当时可见的东西上:有遮罩或控件被禁用时先处理,不要硬点;每次改动后核实实际结果(可带 `afterSnapshot`,或放进 batch 接一步读取)。
<!-- /backend -->
<!-- backend: user-browser -->
`cdp`(调试协议底层出口)在「我的浏览器」不可用:快照已包含 iframe 与开放 Shadow DOM;仍够不着时告诉用户可以改用 Cindy 专用浏览器,由用户决定。
<!-- /backend -->
<!-- /topic -->

<!-- topic: proxy -->
<!-- backend: rsb-webview, user-browser -->
指定代理或网络出口只有专用浏览器(`external`)支持。任务有这个要求时如实告诉用户,由用户决定是否切换;不要改用直连继续。
<!-- /backend -->
<!-- backend: external -->
#### 指定代理与出口验证

当任务要求浏览器使用指定代理或网络出口时,必须在继续目标操作之前按顺序验证:

> **不支持认证代理。** 带用户名/密码的 `proxyServer` 会被直接拒绝（报 `authenticated proxies are not supported`）。原因:在当前架构下唯一能应答代理挑战的凭据通道会把凭据一并发给返回 `WWW-Authenticate` 的**任意站点**,而 allowlist 内的页面内容本就不可信——那等于把用户的代理凭据交给被访问的站点。需要认证出口时,请在代理侧改用免密方式(如按来源 IP 放行)。

1. 用指定代理启动独立外置浏览器:`{action:"start",proxyServer:"http://代理主机:端口",proxyAllowedHostnames:["出口IP检查页host","目标站host或*.目标域"]}`。代理模式下导航默认全部拒绝(fail-closed),只放行 `proxyAllowedHostnames` 里列出的公网 DNS 名称或 `*.example.com` 模式,且仅允许 HTTPS——所以**启动时就必须把出口检查页与目标站都列入**;该清单随本次启动固定,后续要访问新域名必须用新的 `start` 重启。清单在浏览器整个生命周期内于请求层强制执行(不只在工具发起的导航时检查),因此地址栏手输、定时器跳转、meta refresh、弹窗等任何出网都同样受限——被拦的请求会像网络失败一样在页面上报错。`proxyServer` 与 `proxyAllowedHostnames` 只允许用于 `start`;侧边栏内置浏览器不支持这些参数,遇到明确拒绝时不要继续。
2. 调 `status`,确认 `data.proxy.mode === "proxied"`,并核对 `data.proxy.server` 是预期的代理地址。
3. 仍通过本浏览器导航到可信的出口 IP 检查页,读取页面显示的公网 IP。
4. 将公网 IP 与预期的代理出口 IP 比较。只有一致时才继续。
5. 验证通过后再继续目标网站或后续操作。
6. 任一环失败就 `stop` 并报告;**绝不绕过代理改用直连继续**。
7. 任务完成后,可用不带 `proxyServer` 的 `{action:"start"}` 明确恢复普通直连模式。代理 A 切代理 B、代理切直连都会重启浏览器;重复同一代理则保持当前进程。
<!-- /backend -->
<!-- /topic -->

<!-- topic: reference -->
#### action 速查
| action | 用途 |
|---|---|
| `status` / `doctor` | 可用性 / 自检(读 `data.backend` 判环境,见专题 `backends`) |
| `setBackend` | 按用户要求切换并保存全局浏览器模式(`backend: rsb-webview / external`),随后重新获取状态与标签页 |
| `start` / `stop` | 启停浏览器 |
| `profiles` | 看 profile 列表(**不含**按站点登录态信号) |
| `tabs` / `open` / `focus` / `close` | 标签页:列 / 开(带 label)/ 切 / 关 |
| `navigate` | 当前或指定 tab 导航到 URL |
| `read` | 读页面可见文字:`url` / `pages` 打开、等内容、读完即关;`targetId` 读已打开的页面 |
| `snapshot` | 读页面结构 + 拿 ref(交互前定位元素用) |
| `act` | 执行 click/type/fill/press/select/hover/drag/scroll/wait/evaluate(见 `request.kind`) |
| `extract` | 按字段 schema 从 DOM 提结构化数据(列表/详情,优于全页 snapshot) |
| `requests` / `responseBody` | 看页面已发生的 XHR/fetch 列表(可 `filter`) / 等待并读下一个匹配响应的 body(先发起再触发;读 GET JSON 优先直接 navigate 到该 URL) |
| `recipe` / `siteguide` | 跑某站现成配方(`recipeId`+`inputs`) / 取某站内置指南(`site`,含入口/关键页/可用配方;非 sitemap.xml) |
| `recipeHelp` / `saveRecipe` | 按需加载编写手册 / 保存已验证配方或新的只读候选 |
| `readResult` | 按引用和字符偏移补读当前工具会话保留的大结果原文 |
| `batch` | 一次调用按顺序执行确定的几步(`steps`),失败即停 |
| `cdp` | 快照够不着时的底层出口(`commands`):nodes / click / type / call 与白名单内的原始协议命令;「我的浏览器」不可用 |
| `screenshot` | 仅在需要视觉确认时用 |
| `render` | 在隐藏隔离窗口里离屏渲染本地 HTML（`htmlPath` / `html`）或本机回环预览页（`url`）并返回截图（支持 `viewport` / `colorScheme` / `selector` / `fullPage` / `shots` / `outPath`），不依赖当前浏览器模式、不启动外部 Chrome。HTML 含外部脚本 `<script src>` 时，先通过本机 HTTP 预览提供页面及脚本，再传回环 `url`。 |
| `console` / `pdf` / `upload` / `dialog` | 控制台日志 / 导出 PDF / 上传文件 / 处理原生弹窗 |

> **直接调用 `browser` 工具时,`wait` 不是顶层 action**:`action: "wait"` 会报 `INVALID_ARGS`。等待请用 `act` + `request.kind: "wait"`（优先等 `loadState` / `textGone` 等页面条件；固定时长用 `timeMs`，`timeoutMs` 仅设上限）。同理,`evaluate` / `saveResource` 等原子操作也只能作为 `act` 的子操作(`request.kind`),顶层 action 枚举里没有它们。**此限制仅针对直接调用 `browser` 工具的 `action` 参数;配方 `recipeDraft.steps[].action` 里仅 `wait` / `evaluate` 是配方 DSL(由运行器转换为 `act`,不在此限制内),`saveResource` 在配方中同样不可用(`RecipeStepSchema` 不接受它)。**
<!-- /topic -->
