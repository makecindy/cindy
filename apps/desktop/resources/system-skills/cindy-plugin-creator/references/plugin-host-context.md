## 4.1 宿主公开上下文(request,无需额外能力声明)

电子脑需要按宿主构建身份或当前语言选择公开配置/界面文案时,走只读 request。公开字段为
`region: 'cn' | 'global'`、兼容字段 `locale: 'zh-CN' | 'en' | 'ja' | 'ko'`、新版宿主的可选 `uiLocale`，
以及组织身份下的可选 `organization: { id }`，不含邮箱、姓名、组织名称、路径、设备信息或凭证:

```js
const r = await cindy.request({ kind: 'app-context' });
// → { ok:true, context:{ region:'global', locale:'en', uiLocale:'fr' } }
// 组织身份下 → context 另带 organization:{ id:'<组织 ID>' }
```

`settingsHtml` / panel 没有 preload 桥,读取同一份上下文走同源只读端点:

```js
const r = await (await fetch('/app-context')).json();
const region = r.context.region;
const locale = r.context.uiLocale ?? r.context.locale;
```

region 只适合选择**已在 manifest 声明过**的公开配置。例如 broker OAuth
可在 `clientIdAlternatives` 列出备用 ID,再由 settingsHtml 把选中的
`clientId` 放进 `/oauth/<key>/connect` body;主机会做清单白名单复验。
不要用 region 推断用户位置、语言或数据归属。

### 当前组织标识（`organization.id`，未验证）

用户以组织身份登录时，上下文带 `organization: { id }`：`id` 是 Cindy 组织的不透明标识，
只有这一个字段，不含组织名称、slug、成员或邮箱。个人身份、未登录、本地模式、账号切换
尚未落定时没有该字段；旧宿主也不返回它。插件一律按“字段可能不存在”处理：

```js
const r = await (await fetch('/app-context')).json();
const organizationId = r.context.organization?.id ?? null;
if (!organizationId) {
  // 不展示组织相关入口，保留个人使用路径
}
```

- **未验证**：该值与 `login-email` 同级，来自本机登录态，没有签名。只能用来**查找公开信息或
  选择入口**（例如向自己的服务查询“这个组织是否提供了共享应用”）。服务端不得凭它授予权限、
  返回组织私有数据或代替登录；真正的准入必须由后续的用户授权把关（例如第三方 OAuth 登录）。
- 需要服务端可验签的组织成员身份时，使用组织范围插件的 `source: "oidc-token"`
  （见 plugin-network.md），不要在公开插件里用本字段冒充。公共插件的 `oidc-token`
  只给出插件专属的固定 ID，不含组织信息，同样不能用来证明组织归属。
- 只发给 manifest `network.hosts` 已声明、且确实需要它的自有服务；不要写入日志、卡片或发给
  无关的第三方。
- 同一份插件安装始终属于同一个登录身份，切换身份后宿主会换成另一套插件数据，所以运行中
  读到的组织不会变成别的组织；不需要监听变更，按需重新读取即可。

`uiLocale ?? locale` 是插件语言的唯一事实来源。设置页、panel 和电子脑都只使用它；
不要读取 `navigator.language`。宿主切换语言时，运行中的电子脑会收到
`{ type:'host-context-changed', ok:true, context:{ region, locale, uiLocale } }`（组织身份下同样带 `organization`），可用
`BroadcastChannel` 通知同插件的设置页/panel 重新读取 `/app-context` 并换文案。
未运行的插件会在下次启动或页面重新装载时直接读到新语言。
`uiLocale` 支持 `zh-CN / zh-TW / en / ja / ko / es / fr / de / pt-PT / pt-BR`。
文言界面 `zh-Hant-x-lzh` / `zh-Hans-x-lzh` 分别映射为 `zh-TW` / `zh-CN`，以匹配插件的现代中文资源。
宿主读取 manifest 的 `locales` 资源时使用同一映射，包括安装预览和已批准的清单；插件未提供对应中文资源时仍回退英文。
旧字段 `locale` 保留四语契约：这四种以外的语言会在插件边界固定映射为 `en`，保证存量插件无需改代码、
重新安装或重新授权。旧宿主不返回 `uiLocale`，新插件使用上述空值回退即可兼容。
插件自身不支持所选语言时必须选英文资源；宿主支持十语不代表第三方插件已经提供十语译文。

### Self-update

A locally installed plugin that declares `githubRelease` and `"selfUpdate": true` can ask Cindy to update it, for example after finishing its own work. The declaration is listed with the other permissions. `plugin.selfUpdate` stays `false` until the user has seen and confirmed it on that computer; approvals made from another device, and packages approved by an older Cindy that did not show it, do not count. The next update the user starts in the plugin settings asks for it, and everything else keeps working meanwhile. Cindy uses the same release check, asset digest and installation steps as the update button in the plugin settings.

```js
const { features } = await cindy.host.capabilities();
if (features['plugin.selfUpdate']) {
  const result = await cindy.request({ kind: 'self-update' });
}
```

| Result | Meaning |
|---|---|
| `{ ok: true, status: 'current', version }` | The installed version is already the newest stable release. |
| `{ ok: true, status: 'updating', version }` | The package is downloaded and verified. Cindy now stops the plugin, installs `version` and starts it again. Save state before calling. |
| `CONSENT_REQUIRED` | The new version asks for more permissions. Nothing was installed. The user confirms it in the plugin settings. |
| `PLUGIN_BUSY` | One of the plugin's tools is still being called. Try again after it returns. |
| `UPDATE_IN_PROGRESS`, `RATE_LIMITED` | An update is running, or the last check was less than a minute ago. |
| `RELEASE_UNAVAILABLE`, `UPDATE_FAILED` | No usable release, no access to it, or the installation failed. The installed version keeps working. |
| `PERMISSION_DENIED`, `UNSUPPORTED_CAPABILITY` | The plugin is not eligible, or this host cannot do it. |

Failures have the form `{ ok: false, errorCode, version? }`. Pre-releases are skipped. Marketplace and organization installations keep their own update path. If the plugin is still running a few minutes after `updating`, the installation did not complete; it can ask again. Older hosts reject the request, so check the capability first.

### 读取本机与本插件资源用量

电子脑通过同一只读 request 读取资源用量，无需额外能力声明、设置项或权限弹窗：

```js
const usage = await cindy.request({ kind: 'resource-usage' });
```

返回结构为 `GhostResourceUsageResult`，字段如下。内存单位都是字节；某项没有实测读数时
为 `null`，实测为零时保留 `0`，不以估算值补齐。

```ts
interface GhostResourceUsageResult {
  ok: true;
  capturedAt: string; // ISO 8601 采样时间
  machine: {
    memoryTotalBytes: number | null;
    memoryAvailableBytes: number | null;
    cpuBusyPercent: number | null;
    cpuLogicalCores: number | null;
    cpuLoadAverage1m: number | null;
  };
  plugin: {
    memoryBytes: number | null;
    cpuPercent: number | null;
  };
  gpu: { memoryBytes: number | null };
}
```

- `machine` 为执行插件的这台电脑：可用内存包含可回收缓存；CPU 忙碌百分比与一分钟
  平均负载是不同指标。Windows 的 `cpuLoadAverage1m` 为 `null`。
- `plugin` 只合计当前账号、当前安装实例的电子脑和同分区面板页面；同一 OS 进程只计
  一次。CPU 使用 Electron 进程百分比直接加总。进程缺少某指标时，该指标的合计为
  `null`；进程归属无法完整读取或与其他实例共用时，插件合计为 `null`。不返回进程号
  或其他插件、账号、会话的进程详情。
- `gpu.memoryBytes` 是 Cindy 所有页面共用的 GPU **进程工作集内存**，不是显存，也不
  计入 `plugin.memoryBytes`。

宿主在一秒内及采样进行中共用一次底层采样，但各插件的合计分别计算。宿主不主动
轮询；插件按自己的页面可见性和功能生命周期请求，隐藏或卸载后停止不再需要的读取。
采样期间切换账号、撤销插件、更新安装或销毁调用页时，请求会被拒绝，不交付旧读数。

`settingsHtml` / panel 没有 preload 桥，也没有 `/resource-usage` 数据端点。页面需要
读数时，可通过已有 `/wake` 唤醒自己的电子脑，再用同插件分区的 `BroadcastChannel`
与电子脑交换请求和结果。电子脑调用上面的 request；不要在面板直接调用 `cindy.request`。
宿主不识别该 `kind` 时会拒绝请求；插件应明确显示无法读取，并将自己的估算值标为估算。

### 统一宿主能力协商（`cindy.host.capabilities()`，免权限声明）

电子脑应优先通过统一能力协商接口查询当前执行宿主（Desktop 或无头 Node Host）真实支持的交互面、特性开关与**本插件已声明**的 `hostTools` 服务状态，不要靠 `minCindyVersion` 或正则解析工具报错文案猜测：

```js
const caps = typeof cindy.host?.capabilities === 'function'
  ? await cindy.host.capabilities()
  : null;
// caps = {
//   ok: true,
//   protocolVersion: 1,
//   hostVersion: '0.1.xxx',
//   hostKind: 'desktop' | 'headless',
//   surfaces: { card, mcpApps, nativeUi, pick, form, mobileRelay },
//   features: {
//     'task.autoRenameGuard': true,
//     'task.contextSnapshot': true,
//     'scheduler.dedicatedSession': true,
//     'scheduler.modelGroup': true,
//     'scheduler.prTrigger': true,
//     'models.remoteRoutes': true,
//     'tasks.hiddenTasks': true,
//     'tasks.pluginDefaultModel': true,
//     'card.liveSlots': true,
//     'card.taskArchive': true,
//     'card.copyLink': true,
//     'plugin.selfUpdate': false,
//     'card.taskPr': true,
//   },
//   hostTools: [{ group: 'scheduler', server: 'cindy_scheduler', available: true, tools: [...] }],
// }
```

- **免声明、零用户数据**：不要求声明 `agent.hostTools: ["discovery"]`；`hostTools` 仅列出**本插件 manifest 已声明**的分组，不暴露用户是否启用了其他未声明的宿主服务。
- **按特性分别判断**：无头 Node Host 即使接入了调度器，`features['scheduler.prTrigger']` 仍为 `false`；不要根据调度服务可用或其他调度特性为 `true` 推断它支持 PR/MR 事件触发。
- **桌面任务列表评审链接**：`features['card.taskPr'] === true` 表示执行宿主是支持
  [卡片评审声明](plugin-chat-cards.md)的 Desktop 且本插件声明了 `card.externalLinks: true`。
  声明 `sessionContext: true` 后，可用 `msg.args.session_context` 中的 `session_id` 非空、
  `task_kind === 'chat'`、无 `device_id`、`hidden === false` 和 `archived === false` 限定本机普通任务。
  能力标记不反映用户在不同列表里选择的 PR 显示开关，也不保证当前卡片已显示。
  旧宿主、查询失败、上下文不全或必须确保编号可见时，在标题中保留编号。
- **旧宿主兼容**：旧宿主没有 `cindy.host.capabilities` 或不识别 `{ type: 'host-request', kind: 'capabilities' }` 时返回错误／缺失；插件应先检查 `typeof cindy.host?.capabilities === 'function'` 并在失败时走既有兼容降级。
