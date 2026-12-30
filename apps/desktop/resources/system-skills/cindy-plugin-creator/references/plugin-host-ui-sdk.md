## 插件界面扩展：SDK 与宿主能力

页面在 `connect()` 前注册 `onhostcontextchanged`，通过 `app.getHostContext()` 读取 `cindy`：

本机执行电脑上的插件对话卡片和具名页面都可以读取以下可选字段，无需声明能力。

- `cindy.region` 是宿主的公开发行地区，值为 `cn` 或 `global`。内部 `dev` 构建对插件返回 `cn`。界面语言可以和发行地区不同。
- `cindy.window` 包含两个布尔值。`visible` 表示承载页面的窗口已显示且未最小化；`focused` 表示该窗口当前获得焦点。切换到其他应用时窗口可以仍然可见。页面初始化时会取得当时的窗口状态；初始化完成后，用 `onhostcontextchanged` 接收后续变化。本机桌面在同一个窗口隐藏后可能短暂保留已显示的页面，回来时继续使用原页面。收到 `visible:false` 时立即停止页面轮询、工具调用、资源读取和持续动画；收到 `visible:true` 后再按需要恢复。隐藏期间继续要求宿主执行操作的页面可能被关闭，并在再次打开时重新初始化。

保留名额和时间有限，超出预算、窗口关闭、切换任务或页面、授权变化等情况仍会释放页面。普通对话卡片最多保留 30 秒，具名页面最多 60 秒，每个窗口和整个桌面均最多保留两个不可见页面，超出时优先释放最久未交互的页面。滚出视口仍按短暂保留处理。页面应当随编辑及时保存需要恢复的状态，不能依赖收到最后一次隐藏通知或一定会复用同一页面；初始化时仍须能自正常保存的状态恢复。

这些字段只供读取。远程电脑、手机和自定义 MCP 页面均不提供，旧版 Cindy 也可能缺少这些字段。如果页面必须依赖地区或窗口状态，请核实哪个正式发行版本首次提供所需字段，再把该版本号填入 `ghost.json` 的 `minCindyVersion`。

旧客户端仍可能允许手动安装或更新插件，页面应在使用前检查所需字段。缺少必需字段时，页面可以提示「需要升级 Cindy」；如果页面有通用界面，地区缺失时就使用页面自己的通用文案。下面的 `cnCopy` 和 `defaultCopy` 都由页面定义。窗口状态缺失时，示例按可见、未聚焦处理。

```ts
import type { PluginHostContext } from '@cindy/ext-apps';
const cindy = (app.getHostContext() as PluginHostContext | undefined)?.cindy;
const copy = cindy?.region === 'cn' ? cnCopy : defaultCopy;
const visible = cindy?.window?.visible ?? true;
const focused = cindy?.window?.focused ?? false;
```

具名页面还可以读取与其入口和已声明能力有关的字段。

- `source:{instanceId,viewId,sessionId}`：Host 绑定的来源，全局页面的 sessionId 为 null。
- `input`：开页输入，不需要 context 权限。由 `message.selection` 打开时包含点击动作时保留的 AI 正文文字快照 `selection`；未点击时不自动共享选区。
- `capabilities`：已安装版本声明且宿主支持的能力，用于探测支持情况。
- `context`、`selection`：仅声明 context 的任务页面提供。正文页面可含 message/tool 投影；task 为开页时的标题、目录、模型快照。
- `draft:{revision,selection}`：仅获准 draft 后提供；订阅只发版本与选区，不反复复制整份文档。
  `selection` 为当前草稿选区的 `{from,to,text}`，无选区时为 null。

草稿读取和修改均由原任务编辑器处理，独立窗口中的页面也订阅同一份草稿。
完整任务副窗使用自身编辑器的草稿，分离侧栏和弹出页签使用主窗编辑器的草稿。
读取或修改前先保存编辑器待处理的输入；旧 revision 的替换会被拒绝。
只有打开的获准任务页面订阅草稿，页面关闭即释放，连续变更合并为最新快照。
需要正文时调用 `cindy.ui.draft({mode:"read",revision?,offset?})`，返回 `{revision,chunk,nextOffset}`。
`chunk` 是编辑器文档 JSON 的一段（最多 128000 个字符），不是普通草稿字符串；从 offset 0 开始，
将返回的 nextOffset 和 revision 用于后续读取，直到 nextOffset 为 null，再拼接各 chunk 并 JSON.parse。
完整文档不截断；读取期间版本变化会拒绝旧 revision，应重新从 0 读取。仅实际读取时序列化，关闭页面释放缓存。

以下片段展示上下文和能力探测，页面的失败反馈与重试按[首屏超时与重试](plugin-interactive-pages.md#首屏超时与重试)接入。

```js
import { App } from '@modelcontextprotocol/ext-apps';
const app = new App({ name: '工作台', version: '1.0.0' }, {}, { autoResize: true });
app.onhostcontextchanged = () => render(app.getHostContext());
app.onteardown = async () => ({});
await app.connect(undefined, { timeout: 10_000, maxTotalTimeout: 10_000 });
render(app.getHostContext());
if (app.getHostContext()?.cindy?.capabilities?.includes('draft')) {
  await app.callServerTool({ name: 'cindy.ui.draft', arguments: { mode: 'read', offset: 0 } }, {
    timeout: 10_000, maxTotalTimeout: 10_000
  });
}
```

| 能力 | 具名页面可用的工具 |
| --- | --- |
| 视图声明 | `cindy.ui.open({viewId,input?})`，只打开同插件已安装版本声明的视图 |
| `settings[]` 声明 | `cindy.ui.settings({operation:"get"|"update"|"reset",patch?})`，只操作当前实例登记字段 |
| `context` | 向标准 host context 推送获准的任务/正文投影和任务区域选中文字 |
| `draft` | `cindy.ui.draft({mode:"read",revision?,offset?})` 按需完整读取；`{mode:"append"|"replace"|"replace-selection",text,revision?}` 编辑，替换整份草稿或选区须带最新 revision，冲突拒绝，不发送消息 |
| `appearance` | `cindy.ui.appearance({patch?,reset?,ifRevision?})`，沿原外观设置读写 |
| `visibility` | `cindy.ui.visibility({visible?,regions?})`，读取或修改窗口及 workspace/sidebar/header/messages/composer/tools/windowControls 的显隐 |

原工具卡片仍沿用既有交互视图契约。任务页面也可使用标准 `ui/message` 与 `ui/update-model-context`；
全局页面不能自行选任务发送。任务清空/归档、批准或 owner 变化后旧操作失效。
区域显隐是临时的窗口状态，停用、撤权或卸载后释放；权限提示保持可操作。

### 外观资源与正文样式

在 `mcpApps.host` 额外声明需要的字段和包内资源；安装/更新确认展示完整声明，接受该版本即授予这些能力，不另记资源批准：

```json
{
  "capabilities": ["appearance"],
  "appearance": {
    "fields": ["uiFont", "bodyFont", "wallpaper", "theme", "reading", "contentStyle"],
    "resources": [
      { "id": "font", "kind": "font", "path": "assets/font.ttf" },
      { "id": "wallpaper", "kind": "image", "path": "assets/wallpaper.png" }
    ]
  }
}
```

`appearance` 控制外观字段；同时声明 `fields` 时仅开放列出的字段。
资源引用支持 `asset:<id>`、本插件已获准 Library 文件 `library:<relative path>`，以及本插件拥有的 `cindy-media://blobs/...`；
不接受任意磁盘路径或远程 URL。字体支持 TTF/OTF，字体与图片按格式和大小校验，视频壁纸可带静态 fallback。

```js
const reply = await app.callServerTool({ name: 'cindy.ui.appearance', arguments: {} });
const before = JSON.parse(reply.content.find(block => block.type === 'text').text);
await app.callServerTool({ name: 'cindy.ui.appearance', arguments: {
  ifRevision: before.revision,
  patch: {
    bodyFont: { resource: 'asset:font', size: 17 },
    wallpaper: { resource: 'asset:wallpaper', visibility: 0.3, blur: 2 },
    reading: { bodyLineHeight: 1.8, codeLineHeight: 1.5, maxWidth: 800 },
    contentStyle: { messageGap: 12, messagePadding: 8, messageRadius: 16 },
    theme: { light: { userBubble: '#f0f0f0', userText: '#202020' }, dark: { userBubble: '#303030', userText: '#eeeeee' } }
  }
} });
await app.callServerTool({ name: 'cindy.ui.appearance', arguments: { reset: ['bodyFont', 'wallpaper', 'reading', 'contentStyle', 'theme'] } });
```

读取返回原设置及 `{revision,values}`；写入另有 `application.status`：`applied` 为实际消费端确认，
`saved` 为已保存但尚未确认显示，`failed` 为未成功应用。主题分深浅色，正文样式只作用于消息区域；不接受任意 CSS。
沿原设置通知更新，不随消息重复读取；相同字体资源复用已加载字体。资源来源失效后沿原设置流程清理，避免遗留不可用字体或壁纸。

### 原生小控件按需更新

复杂页面内部状态使用 `@modelcontextprotocol/ext-apps` SDK。更新原生按钮、选择框、状态文字时，在 `main.js` 使用：

```js
function publish() {
  return cindy.ui?.updateContribution('progress', () => ({ title: '已就绪', disabled: false, visible: true }));
}
cindy.onHostMessage(message => {
  if (message.type === 'ui-consumers') void publish();
});
await cindy.ping(); // 复用原握手恢复已存在的需求。
await publish();
```

`hasConsumers(id,target?)` 只读本地缓存。`updateContribution(id,build,target?)` 在无人消费时不执行 build、不发通信；
连续更新合并为最后一份完整小状态，返回 `{ok:true,observed:boolean}`。
对 `composerAction:"append-text"` 动态集合，集合需要已启动的插件逻辑发布内容，声明模板本身不会启动插件。若需随时响应消费通知，应审阅常驻运行的成本及授权。在消费通知中取当前任务的 `sessionId` 后发布完整列表。

```js
await cindy.ui.updateContribution('phrases', () => ({
  visible: true, items: [{ id: 'short', title: '简短些', appendText: '简短些' }]
}), { sessionId });
await cindy.ui.updateContribution('phrases', () => ({ visible: true, items: [] }), { sessionId });
```

以上第二次调用清空列表。ID 必须唯一。静态正文和每项正文长度均为 1 至 4096 个 UTF-16 码元。列表最多 512 项，单批正文合计最多 65536 个码元，包含隐藏或禁用项。非法列表报 `MCP_APP_INVALID_CONTROL_STATE`，旧状态保持不变。

字段为 `title/value/disabled/visible/items`，`items` 仅用于显式声明的动态按钮集合。
已授权的消息操作可以向指定的 `{sessionId,clientId}` 发送 [`message` 展示状态](plugin-host-ui.md#手动读取和扩展单条回复)。它只影响目标回复的阅读界面。
省略字段恢复声明默认值，不能改变工具、静态参数、页面或权限。
需求消息含本插件的 `{id,sessionId,clientId?}`。传 `target:{sessionId,clientId?}` 精确更新对象，
省略 target 则更新该入口的本机消费者。远端状态需求另含 `deviceId` 和 `subscriptionId`。
请把对应的 consumer 原样作为 `updateContribution(id, build, consumer)` 的第三个参数，重连后使用新需求。
远端更新必须携带开始取值时的 `subscriptionId`，缺失或已失效时返回 `observed: false`。需求不携带正文，不唤醒休眠插件，也不新增轮询或心跳。
多窗、分屏以最近一条 `ui-consumers` 的 `consumers` 活跃集合为准。按目标更新需要展示状态的窗口和任务，勿用单个聚焦任务覆盖所有消费者。
消息和回合插槽随原消息区域进入、离开视口登记和释放状态需求，窗口隐藏时也释放；更多菜单中的入口仅在菜单打开时登记。
每个窗口最多订阅 512 个不同的原生状态目标（插件、入口、任务、消息的组合），按已挂载且活跃入口的登记顺序截取。
超出上限的入口仍按清单默认值显示、可以点击，但暂不接收实时状态；前面的入口离屏、隐藏或卸载释放需求后，后续入口自动补位。

### 完整示例

[host-ui 示例](examples/interactive-pages/host-ui/) 包含真实清单、后台和官方 SDK 页面，演示原生入口、折叠侧栏、附件交接与重命名、输入补全、统一设置、
AI 回复选区动作、全局/任务视图、命令、草稿和宿主操作。使用示例时按 §2 填写 `minCindyVersion`，
并让用户提供图标或明确同意生成图标，不能生成占位色块。
用包含本章实现的宿主执行 `ghost_forge_pack`；安装另需用户指示。验收应覆盖安装/更新整版确认、无分项记录的已装插件能力可用、旧插件无感兼容、
无候选历史消息不通信，以及关闭/撤权后停止投递。

## 页面加载随包静态文件

在 `mcpApps.ui.resources[]` 声明 `"file":"ui/pages/board.html","assetRoot":"ui"`，页面即可用相对 URL 加载该子目录内的 JS 模块、CSS、字体、图片、JSON 和 WebAssembly 文件（`.wasm`，`application/wasm`）。目录必须是包含入口的包内子目录。入口和声明目录沿用清单路径规则。目录内的资源名也支持中文、带重音的字母和词间空格。请在 URL 中使用打包时的文件名拼写，以便在区分 Unicode 写法的文件系统上读取同一文件。`assetRoot` 目录只放页面运行所需的前端文件，不要放配置、密钥或不打算公开的素材，因为整个目录可能通过代码包发送到插件使用者本人登录的其他设备上，用于显示页面。隐藏文件、链接、ghost.json 和 main.js 不供应。目录内每个文件限 4 MiB。电脑端每次打开页面累计供应上限为 32 MiB（含入口 HTML，重复请求静态文件也计入）。电脑端读取超限返回 HTTP 413。

使用包内文件的单页应用请用 hash 路由（如 `#/settings`），更改入口 URL 的路径或查询参数后，读取包内文件会失败。

依赖包内文件时，把 `minCindyVersion` 设为实际首个支持此能力的发行版本。手动安装仍可能发生在旧客户端上。多文件页面必须把能力检测脚本和升级提示直接写在入口 HTML 内。升级提示默认隐藏，在入口内处理 SDK 缺失与能力检查，再加载外部模块。例如：

```html
<main>正在打开看板…</main>
<p id="upgrade" hidden>请升级 Cindy 后重新打开看板。</p>
<script type="module">
  const main = document.querySelector('main');
  const showUpgrade = () => {
    main.hidden = true;
    document.querySelector('#upgrade').hidden = false;
  };
  const sdk = await import('@modelcontextprotocol/ext-apps').catch(() => null);
  if (!sdk) showUpgrade();
  else {
    try {
      const app = new sdk.App({ name: '看板', version: '1.0.0' }, {});
      await app.connect();
      if (app.getHostCapabilities()?.experimental?.['cindy/package-assets']) {
        const { render } = await import('./board.js');
        render(main);
      } else showUpgrade();
    } catch {
      main.textContent = '看板加载失败，请重新打开。';
    }
  }
</script>
```

工具卡片需要处理初始结果时，在 `app.connect()` 前注册回调。同账号的远程电脑和手机在执行端、查看端都支持且已启用代码包时，可以打开声明了 `assetRoot` 的页面。每份代码包最多 512 个文件，单文件最多 4 MiB，解压后总计最多 8 MiB，压缩后最多 4 MiB。超限、未启用或任一端不支持时，查看端提示去执行电脑打开，卡片仍可展示已有文字摘要。需要兼容旧客户端，继续使用不声明 `assetRoot` 的单文件页面。设置或调整目录沿用页面原有批准，联网域与页面工具仍单独核对。

远程电脑和手机可以读包里的 `.wasm` 文件，但不能执行 WASM 或启动后台线程。请在页面运行时探测能力并降级。大体积音视频建议放到已获批准的 HTTPS CDN，通过 `resourceDomains` 声明来源，并纳入插件批准的 `network.hosts`，避免随代码包分发。

## 仅在执行电脑上打开的页面

页面依赖执行电脑上的服务或 WebSocket 时，在对应的 `mcpApps.ui.resources[]` 条目中设置 `"localOnly": true`。此限制按资源 URI 生效。所有指向该 URI 的卡片、任务主页和具名入口都会遵守它，单文件和带 `assetRoot` 的页面均适用。远程电脑和手机只显示「请在电脑上打开」，宿主不会读取入口 HTML 或签发代码包票据。MCP 的 `platform` 在本机和远程电脑上均为 `desktop`，不能用它区分两者。

添加 `localOnly: true` 会收窄现有页面的使用范围，更新时无需为此重新确认。删除该字段或改为 `false` 会重新开放远程查看，更新时需要用户确认。依赖本机服务的页面应在每个入口使用同一个受限的资源 URI。

旧执行端会忽略 `localOnly`，仍按旧规则打开页面。请将 `minCindyVersion` 设为首个包含此限制且已验证的实际发行版本，使用检查最低版本的分发渠道。手动导入等不强制检查最低版本的路径仍可能装到旧执行端上，请确认执行电脑已升级后再使用。

## 页面内的后台计算与音频处理

执行电脑本机的插件页面可以在对应的 `mcpApps.ui.resources[]` 声明 `"browserFeatures": ["worker", "wasm"]`。按需选择其中一项或两项。只有该页面会开启所选能力，原有联网域和工具授权继续生效。必须依赖这些能力的插件，应按首个包含该功能的实际发行版本填写 `minCindyVersion`。

在 `await app.connect()` 后分别检查所需能力。即使页面能访问 `Worker` 或 `WebAssembly` 对象，宿主策略也可能禁止执行。旧客户端、手机和远程查看端缺少所需能力时，可以显示基础结果；如果这项功能离不开它们，就显示操作提示。例如，下面的计算需要同时使用后台线程和 WASM，`runCalculation()` 是页面自己的计算函数：

```js
const features = app.getHostCapabilities()?.experimental?.['cindy/browser-features'];
if (features?.worker === true && features?.wasm === true) {
  await runCalculation();
} else {
  document.querySelector('main').textContent = '请在运行此插件的电脑上升级 Cindy 后再使用此功能。';
}
```

如果只需要其中一项，只检查对应字段。多文件页面把这段判断放在上一节的入口检测之后。

**后台线程。** 把 Worker 及其依赖打成单个 JavaScript 文件，放入页面声明的 `assetRoot`。例如，用 esbuild 打包含相对导入的入口：

```sh
esbuild src/worker.js --bundle --format=iife --outfile=ui/worker.js
```

在同目录的页面中读取脚本并启动 Worker：

```js
async function compute() {
  const response = await fetch('./worker.js');
  if (!response.ok) throw new Error(`Worker 脚本加载失败（${response.status}）`);
  const input = await fetch('./input.json');
  if (!input.ok) throw new Error(`输入加载失败（${input.status}）`);
  const data = await input.json();
  const url = URL.createObjectURL(await response.blob());
  let worker;
  try {
    worker = new Worker(url);
    return await new Promise((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = reject;
      worker.postMessage(data);
    });
  } finally {
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}
```

宿主只允许用 blob URL 启动 Worker。`new Worker('./x.js')` 和 `new Worker(new URL('./x.js', import.meta.url))` 都不支持。blob Worker 没有包目录作为基准，脚本中的相对 `import` 和 `importScripts('./x.js')` 无法加载包内依赖；Worker 也不能直接 `fetch` 包内文件。它对外发出的请求仍受页面 `connectDomains` 限制。需要画布时在 Worker 内检测 `typeof OffscreenCanvas === 'function'`。

**WebAssembly。** 推荐将 `calc.wasm` 放在页面声明的 `assetRoot` 内。页面确认宿主提供 `wasm` 能力后，按相对路径读取；宿主以 `application/wasm` 供应文件，可以直接流式编译。下面的函数也适用于已获联网授权、但返回其他 Content-Type 的服务：

```js
async function loadWasm(url = './calc.wasm') {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`WASM 加载失败（${response.status}）`);
  if (response.headers.get('Content-Type')?.trim().toLowerCase() === 'application/wasm') {
    return WebAssembly.instantiateStreaming(response);
  }
  return WebAssembly.instantiate(await response.arrayBuffer());
}
```

如需在单个脚本里交付模块，也可以用 esbuild 将字节内联：在源码中从 `./calc.wasm` 默认导入 `bytes`，打包时使用 `--bundle --format=esm --loader:.wasm=binary`，执行 `await WebAssembly.instantiate(bytes)`。这两种写法都需要 WASM 能力，JavaScript 的 `eval` 和 `new Function` 仍被禁止。

AudioWorklet 沿用浏览器已有能力。将处理器模块放在页面声明的 `assetRoot` 内，或从已声明的 `resourceDomains` 加载。blob 地址不受支持。使用时检查 `globalThis.isSecureContext && typeof AudioWorkletNode === 'function' && !!context.audioWorklet`，其中 `context` 是页面创建的 AudioContext 或 OfflineAudioContext。用 `await context.audioWorklet.addModule(url)` 确认模块加载成功后再创建处理节点。
