// Generated from the Cindy v3 author manifest contract. Copy this file into your project.

export type GhostManifest = {
  /** Static task-scoped system instructions, reviewed verbatim at install/update. */
  systemPrompt?: Array<GhostSystemPromptFragment>;
  /** Optional MCP Apps resources and links to existing tools. */
  mcpApps?: GhostMcpApps;
  /** Host-owned mail editor; providers supply mailbox adapters only. */
  mail?: true;
  /** Provider-owned read capability; Cindy owns mail presentation. */
  mailReader?: {
    tool: string;
    hosts: Array<string>;
    markRead?: true;
  };
  /** Optional v3 extension; consumers validate it without changing legacy approval content. */
  recommendations?: Array<GhostRecommendation>;
  schemaVersion: 3;
  /** 唯一标识,同时是安装目录名与 panelKind 后缀。 */
  id: string;
  /** 展示名。 */
  name: string;
  /** 版本字符串(不强制 semver,仅展示用)。 */
  version: string;
  /** 本版本相对上一实际发布包的完整更新说明；旧包可省略。纯文本。 */
  releaseNotes?: string;
  /** Minimum Cindy version, in SemVer format. Required for new v3 packages. */
  minCindyVersion: string;
  /** 作者展示名(仅展示用)。 */
  author?: string;
  /** 宿主语言到包内 locale JSON 的映射。声明时必须提供英文资源作为固定
   * 回退；路径须唯一，且不能与其它 manifest 文件声明冲突。 */
  locales?: GhostManifestLocales;
  /** 意识自我介绍(1–300 字,仅展示用):这段意识是干嘛
   * 的、给谁用。插件详情页展示;与 tools[].description(给 AI 看的
   * 工具说明)职责不同,后者不因本字段缺省而顶上。 */
  description?: string;
  /** 语义召回线索(1–300 字;给模型看,不上界面):什么场景该想起
   * 这段意识——进 agent 会话的意识花名册。与 description 分开是因为读者不同:
   * 描述给人看要简洁,召回线索给模型看要场景枚举、且会反复调优。缺省时
   * 花名册回落用 description。 */
  whenToUse?: string;
  /** 详细介绍(仅展示用):语言到包内 Markdown 文件的映射,必须提供 en。插件详情页
   * 在简短的 description 之下展示;图片只能引用包内文件,不进模型上下文。
   * 解析与读取规则见 readme.ts。 */
  readme?: GhostManifestLocales;
  /** 图标图片(包内相对路径,装入后位于安装目录)。仅允许白名单扩展名
   * (见 ghostIconMimeType);由 main 读盘转 data URL 随清单下发,
   * renderer 直接 <img> 渲染——cindy-ghost:// 协议只挂沙箱分区,主窗口不走它。 */
  icon?: string;
  /** 意识形态,恒 'chip'(2026-07-12 单形态定案)。清单里可省略(同日晚间
   * 定案:单形态后纯冗余),校验归一化补齐——消费方永远拿到 'chip'。 */
  kind?: "chip";
  /** 逻辑入口 JS(安装目录内相对路径,电子脑)。 */
  entry: string;
  /** 电子脑启动模式;缺省 = 'on-demand'(被需要才拉起)。 */
  launch?: "on-demand" | "resident";
  /** Agent 新回合能力；v3 空对象表示仅允许真实用户点击触发。 */
  agent?: GhostAgentNeeds;
  /** 随包本地 Node 工作进程能力。 */
  node?: GhostNodeNeeds;
  /** 设置页「自定义设置区」界面入口(可选;安装目录内相对路径,意识自绘)。
   * 与面板同款沙箱 webview 渲染(零桥、分区断网、CSP 'self'),主题 token
   * 由主机灌入。用户填写的 `network.secrets` 与 `node.secretBindings` 凭证
   * 必须在此页面收单并经 `/secrets` 只写通道立即交给主机保险库，不得写入
   * `/kv`；其它自定义参数持久化走同源 `fetch('/kv')`。 */
  settingsHtml?: string;
  /** Optional mobile page projection; unknown/invalid declarations leave desktop behavior unchanged. */
  mobile?: {
    channels: Array<string>;
    panel?: string;
    mainView?: string;
    settings?: string;
  };
  /** 自定义设置区固定高度(px,可选;160–800)。缺省 = 宿主量 guest 内容
   * 高度自适应(同区间收口);声明本字段 = 固定高度(内容动态增减的设置
   * 页用它避免抖动)。须与 settingsHtml 成对声明。 */
  settingsHeight?: number;
  /** 本插件是否使用宿主默认配置卡；缺省/true 启用，false 隐藏且不读取该插件的卡片配置。 */
  showTaskPreferences?: false | true;
  /** 本插件是一个 IM 入口，使用 IM 共用的项目与模型（需同时声明 agent.tasks 与 agent.targets）。
   * 只影响宿主展示：「IM 机器人」设置页列出它并显示「项目与模型」；不授予任何能力。 */
  imEntrance?: false | true;
  imEntranceMetadata?: {
    name: string;
  };
  /** Optional GitHub.com owner/repository for local plugin updates. */
  githubRelease?: string;
  slots?: never;
  /** card 能力；v3 空对象表示仅渲染、无外链。
   * externalLinks: true 时卡片内可声明 data-ghost-link,点击经宿主直接在系统浏览器打开。 */
  card?: GhostCardNeeds;
  /** 注册给 agent 的工具声明；字段本身就是能力声明。 */
  tools?: Array<GhostToolDecl>;
  agentSettings?: Array<GhostAgentSetting>;
  /** Cindy 代办能力。v2 的旧字段名 model 在兼容校验层收入本字段。 */
  cindy?: GhostCindyNeeds;
  /** 订阅能力与事件范围。
   * hooks 非空时 launch 必须为 'resident'(校验强制)。 */
  subscribe?: GhostSubscribeNeeds;
  /** Autonomous publishing of declared events; they wake automations whose trigger chose this plugin. */
  routineEvents?: GhostRoutineEvents;
  /** Models this plugin may add to the model picker; the list is published at runtime. */
  models?: GhostModelsNeeds;
  /** Task engines this plugin provides (v3 only). Each names a `node.entries` file Cindy starts in
   * raw stdio mode; availability is published at runtime through `PUT /harnesses`. */
  harnesses?: Array<GhostHarnessDecl>;
  /** File types the plugin opens for the user instead of the system default app (v3 only;
   * requires `node`). See `pluginFileOpener.ts`. */
  fileOpener?: GhostFileOpenerDecl;
  /** network 能力与访问范围。
   * 域名白名单 + 凭证声明由插件详情逐项展示,运行期主机代发并守门。 */
  network?: GhostNetworkNeeds;
  /** 显式触发指令(聊天输入框 `/<command>`,与 Skill 共用命令入口;
   * 2026-07-09 定案:由意识作者自定,装入时主机与已装意识查重,
   * 冲突即拒)。须声明 tools——没有工具的指令无事可做。 */
  command?: string;
  keywords?: Array<string>;
  /** 面板声明;没有面板的意识(如纯工具意识)可省略。 */
  panel?: GhostPanelDecl;
  /** 应用级主视图声明；v3 直接声明，v2 与 `main-view` slot 成对。 */
  mainView?: GhostMainViewDecl;
  /** 跟对话的任务页声明；v3 直接声明，v2 与 `task-view` slot 成对。 */
  taskView?: GhostTaskViewDecl;
  /** preview 能力详单；v2 与 'preview' slot 成对。可在右侧栏内置浏览器
   * 打开预览标签页的域名白名单。 */
  preview?: GhostPreviewNeeds;
  /** skill 能力详单；v2 与 'skill' slot 成对。随包捆绑的 Agent Skills 清单。
   * 启用时由 Cindy 私有入口加载到本地 Claude Code、Codex 与 Pi,不写用户共享目录;字段不参与
   * 本地化(必须与 SKILL.md 逐字一致,见 GhostSkillItem)。 */
  skill?: GhostSkillNeeds;
  /** 无配置的 Host 能力在 v3 中只接受字面量 true；不需要时省略。 */
  notify?: true;
  badge?: true;
  confirm?: true;
  form?: true;
  fs?: true;
  /** 持久作品库；卸载不删数据，位置和删除由 Host 设置页管理。 */
  library?: true;
  /** Encrypted opaque exchange with this plugin on same-account desktops. */
  deviceSync?: true;
  sessionContext?: true;
  pick?: true;
  workspace?: true;
  iosSimulator?: true;
  /** Device screens the plugin's Node worker serves for viewing on the owner's
   * phone over remote desktop. Requires `node`; Cindy calls only the fixed
   * `liveScreen.*` worker methods. */
  liveScreen?: true;
  /** 随包渐进披露手册。它不是能力 slot 或授权项；Host 只把索引投影给模型，
   * 正文经 ghost_manual 按需读取。旧客户端忽略这一可选顶层字段。 */
  manual?: GhostManualNeeds;
  /** 使用前置检查；引用必须绑定本清单已声明的凭证、连接或设置项。 */
  setup?: GhostSetupDecl;
  [key: string]: unknown;
};

export type GhostSystemPromptFragment = {
  id: string;
  text: string;
  order: number;
  scope: "selected-task";
  agentKinds?: Array<"cc" | "codex" | "pi">;
};

export type GhostManifestLocales = {
  en: string;
  "zh-CN"?: string;
  "zh-TW"?: string;
  ja?: string;
  ko?: string;
  es?: string;
  fr?: string;
  de?: string;
  "pt-PT"?: string;
  "pt-BR"?: string;
  id?: string;
};

export type GhostAgentNeeds = {
  /** Whole-package install/update approved groups of the same Host tools exposed to Agents. */
  hostTools?: Array<string>;
  background?: false | true;
  errand?: false | true;
  tasks?: false | true;
  /** 查询项目、任务、伙伴并投递消息;必须同时声明 tasks,需独立批准。 */
  targets?: false | true;
  /** Independently approved, scoped Auto delegation to an existing companion. */
  delegation?: false | true;
  /** 后台隐藏任务;必须与 `tasks: true` 同时声明。 */
  hiddenTasks?: false | true;
  schedule?: false | true;
  /** 只读查看项目任务的列表与状态并打开任务;不含任务内容,需独立批准。 */
  observe?: false | true;
  /** 只读查看伙伴(含用户其他电脑上的)名单、实时状态、待处理请求摘要与最新回复,并在主窗口打开;需独立批准。 */
  companions?: false | true;
  /** 读取并修改本机模型收藏、只读最近使用的模型;不依赖 tasks,安装/更新确认中单列。 */
  modelPreferences?: false | true;
  /** Independently approved, content-free change checks between plugins. Never grants tool calls. */
  checks?: false | true;
  /** Source kinds this plugin can check using its own accounts; requires checks. */
  checkSources?: Array<string>;
};

export type GhostNodeNeeds = {
  entry: string;
  protocol: "json-rpc-stdio" | "mcp-stdio";
  lifecycle?: "on-demand" | "resident";
  idleTimeoutSeconds?: number;
  /** 额外工作进程入口(2026-07-23,能力 5 窄版):仍只能是包内申报过的 JS 文件,
   * node-request 带 entry 字段指名调用;每个入口一个独立进程,协议/生命周期/
   * 空闲策略与主入口共用同一份声明。不是任意命令执行——包外文件、未申报
   * 入口一律拒。 */
  entries?: Array<string>;
  /** 宿主代启子进程开关(2026-07-23,缺口 1):worker 可经引导层窄接口
   * (spawnEntry)请求宿主再启动一个**已申报入口**(entry / entries 之内)的
   * 原样 stdio 子进程,并把子进程 stdio 字节中继回 worker。给 Maker Runtime
   * 这类"自己 spawn process.execPath"的库改道用——正式包关 RunAsNode,
   * 那条路生出来的不是 Node。默认关;开了会在插件详情中单列一行。
   * 权限本质不变:仍只能跑包内申报过的 JS,node 槽本就是用户级执行权。 */
  childSpawn?: false | true;
  /** 显式全量继承宿主环境；默认仅保留基础环境，安装与扩权更新时披露。 */
  inheritEnv?: false | true;
  /** 由主机 safeStorage 持久化、按声明的方法临时注入 Worker 的凭证。
   * 这是 Node 高风险能力的一部分，插件详情会逐条披露。 */
  secretBindings?: Array<GhostNodeSecretBinding>;
};

export type GhostNodeSecretBinding = {
  /** 引用本插件 network.secrets 中的 OAuth key；仅注入短期 access token。 */
  oauthSecret?: string;
  /** 凭证键(插件内唯一):小写字母开头,允许小写/数字/下划线,1–32。 */
  key: string;
  /** 给用户看的名称(插件详情与设置状态使用)。 */
  label: string;
  /** 允许注入的 JSON-RPC 方法白名单(1–16 条)。 */
  methods: Array<string>;
  /** 可选目标入口；缺省只绑定 node.entry 主入口。 */
  entry?: string;
  /** 可选输入提示。 */
  hint?: string;
  /** 可选凭证申请页(仅 https；设置页外链须逐字命中)。 */
  url?: string;
};

export type GhostCardNeeds = {
  externalLinks?: false | true;
};

export type GhostToolDecl = {
  /** 工具名:小写字母开头,允许小写/数字/下划线/连字符,≤64。 */
  name: string;
  /** 给模型看的工具说明。 */
  description: string;
  /** JSON Schema(object)形态的参数声明;可省略(无参工具)。 */
  parameters?: {
    [key: string]: unknown;
  };
  /** Opt in to named exposure in the host's ordinary local task tool snapshot. */
  exposure?: "startup";
  /** Host approval policy. `auto` requires explicit installation consent. */
  approval?: "auto" | "each-call";
};

export type GhostAgentSetting = {
  key: string;
  scope: "device" | "account";
  readTool: string;
  updateTool?: string;
};

export type GhostCindyNeeds = {
  /** 图像类:generate=出图,edit=改图(改图仅限本意识名下媒体)。 */
  image?: Array<string>;
  /** 视频类:generate=文生视频,edit=参考图生视频(源图仅限本意识名下媒体,1–2 张首/尾帧)。 */
  video?: Array<string>;
  /** 媒体类:deposit=寄存自己手里的媒体字节入总仓(换指纹,兼授权 release_media)。 */
  media?: Array<string>;
  /** 文本类:oneshot=快问快答(轻量任务模型链直答一次,无 agent 无工具)。 */
  text?: Array<string>;
  /** 向量类:text=文本转向量(只生成不存储,向量原样递回意识自己保管)。 */
  embed?: Array<string>;
  models?: Array<string>;
  /** 搜索类:web=Cindy 托管的公网搜索(主机固定路由,插件不经手网关凭证)。 */
  search?: Array<string>;
  /** 快问快答偏好模型(目录模型 id,如 "codex/gpt-5.5";须与 text 含 "oneshot"
   * 成对)。主机能从当前供应商目录解析到(且用户未停用)就用它,解析不到按
   * 未声明处理;用户在详情页的钉档永远优先于本声明。
   * 未实现本字段的兼容宿主保留声明但不使用它；插件仍需处理旧宿主差异。 */
  oneshotModel?: string;
  [key: string]: unknown;
};

export type GhostSubscribeNeeds = {
  topics?: Array<string>;
  hooks?: Array<string>;
  /** 纯优化插件默认生效:hooks 只声明优化节点、失败即原样放行的插件,安装确认通过后对本机所有任务
   * 生效,不需要逐任务选择;任务里显式选择时以任务为准。旧 Host 保留该字段但不启用。 */
  defaultOn?: true;
  resultFilter?: GhostSubscribeResultFilter;
  [key: string]: unknown;
};

export type GhostSubscribeResultFilter = {
  minChars?: number;
  maxChars?: number;
};

export type GhostRoutineEvents = {
  events: Array<{
    type: string;
    name: string;
    fields: Array<string>;
  }>;
};

export type GhostModelsNeeds = {
  types: Array<string>;
};

export type GhostHarnessDecl = {
  id: string;
  name: string;
  description?: string;
  /** Only `acp` runs today; any other well-formed value is kept but inactive. */
  protocol: string;
  /** Exactly one of `node.entries` (never the main `node.entry`). */
  entry: string;
  locales?: {
    [key: string]: GhostHarnessText;
  };
  /** Optional static declaration that this harness pairs with Cindy's own model providers via
   * host model routing (`CINDY_HOST_MODEL_PROXY_*`) rather than managing its own sign-in. */
  hostModelRouting?: GhostHarnessHostModelRouting;
  standaloneProvider?: false | true;
  byokModelRelay?: {
    protocol: "anthropic-messages";
  };
  [key: string]: unknown;
};

export type GhostHarnessText = {
  name?: string;
  description?: string;
};

export type GhostHarnessHostModelRouting = {
  /** Wire protocols the harness accepts on CINDY_HOST_MODEL_PROXY_URL. */
  protocols: Array<"openai-responses" | "openai-chat" | "anthropic-messages" | "google-generative-ai">;
  /** Optional provider family allowlist (e.g. `['xai']`). Absent = any Cindy provider whose model
   * speaks one of `protocols`. */
  providers?: Array<string>;
};

export type GhostFileOpenerDecl = {
  extensions: Array<string>;
  [key: string]: unknown;
};

export type GhostNetworkNeeds = {
  /** 静态域名白名单(装入时钉死;运行期主机逐请求校验)。常规必填 1–8 条;
   * 声明了 connections(动态连接地址)时可缺省/空数组——静态域名与动态
   * 连接至少有其一(校验保证),归一化后恒为数组(可能为空)。 */
  hosts?: Array<string>;
  /** 凭证声明(0–4 条;用户填值,主机加密保管并按 inject 声明注入)。 */
  secrets?: Array<GhostSecretDecl>;
  /** 多连接声明(0–2 条;地址+凭证成对多条,用户在设置页添加,见 GhostConnectionDecl)。 */
  connections?: Array<GhostConnectionDecl>;
};

export type GhostSecretDecl = {
  /** 凭证键(意识内唯一):小写字母开头,允许小写/数字/下划线,1–32。 */
  key: string;
  /** 给用户看的名称(插件详情展示)。 */
  label: string;
  /** 凭证值来源;缺省 'user'(校验归一化:'user' 不落清单)。 */
  source?: "user" | "login-email" | "oauth" | "login-feishu-token" | "oidc-token" | "gh-cli";
  /** 可选提示(如"在 example.com/settings 生成")。 */
  hint?: string;
  /** 可选:该凭证的控制台/申请页地址(仅 https)。settingsHtml 里可用
   * `<a href>` 逐字引用本地址——主机外链闸(GhostExternalLinkGate)只放行
   * 身份卡声明过的地址,点击转系统浏览器打开;也供确认框等宿主 UI 引用。 */
  url?: string;
  /** 注入位置声明(必填:没有注入位置的凭证无处可用)。
   * 同一凭证要进多个请求头时写成 1–4 项的数组,每项按自己的 hosts 注入,请求头名不得重复;oidc-token / gh-cli 只能写单个对象。旧版 Cindy 不认数组写法。 */
  inject: GhostSecretInjectDecl | Array<GhostSecretInjectDecl>;
  /** 可选:key 换令牌二段式声明(见 GhostSecretExchangeDecl;与 oauth 互斥)。 */
  exchange?: GhostSecretExchangeDecl;
  /** Optional settings-only credential check; never returns the credential. */
  check?: GhostSecretCheckDecl;
  /** source: 'oauth' 时必填的授权详单(见 GhostSecretOauthDecl);其它来源禁止声明。 */
  oauth?: GhostSecretOauthDecl;
  input?: "ghost";
};

export type GhostSecretInjectDecl = {
  /** 注入范围(manifest.network.hosts 的子集,逐字匹配声明条目);
   * 缺省 = 详单里的全部域名。 */
  hosts?: Array<string>;
  /** 注入的请求头名(如 Authorization / X-Subscription-Token)。 */
  header: string;
  /** 头值模板:恰含一个 `{value}` 占位,其余为静态文本(如 `Bearer {value}`)。 */
  format: string;
};

export type GhostSecretExchangeDecl = {
  /** 交换端点(仅 https、默认端口;域名必须命中 network.hosts 白名单)。 */
  url: string;
  /** POST 请求体模板:恰含一个 `{value}` 占位(原始凭证落点)。注入时按
   * contentType 转义:json → JSON 字符串转义;form → percent 编码。 */
  bodyFormat: string;
  /** 请求体类型;缺省 'application/json'。 */
  contentType?: "application/json" | "application/x-www-form-urlencoded";
  /** 令牌在响应 JSON 里的点分路径(如 "session" / "data.token";值须是非空字符串)。 */
  tokenPath: string;
  /** 令牌缓存时长(秒,60–2592000);缺省 3600。 */
  ttlSeconds?: number;
};

export type GhostSecretCheckDecl = {
  url: string;
  bodyFormat: string;
  validPath: string;
  validValue: string | false | true;
  expiresAtPath?: string;
  expiresAtFormat?: "iso" | "unix-ms" | "unix-seconds";
};

export type GhostSecretOauthDecl = {
  /** 授权页地址(https;域名必须命中 network.hosts 白名单——确认框上的域名集合 = 全部出网面)。 */
  authorizeUrl: string;
  /** code / refresh token 交换端点(https;域名必须命中 hosts——clientSecret 只流向用户同意过的域名)。 */
  tokenUrl: string;
  /** 可选:设备码授权端点(RFC 8628 Device Authorization Grant,https;域名必须命中
   * hosts)。声明后主机改走「设备码登录」:申请 user_code 与确认页、拉起确认页,
   * 再轮询 tokenUrl(grant_type=urn:ietf:params:oauth:grant-type:device_code),
   * 无需 loopback 回调与重定向 URL 登记。authorizeUrl 仍必填:不认识本字段的旧
   * 主机忽略它并退回授权码流程。与 tokenBroker / brokerBounce 互斥。 */
  deviceAuthorizationUrl?: string;
  /** 可选:作者内置的 OAuth 客户端 ID(2026-07-13 定案,开箱即用前置)。
   * 声明后用户零配置即可点"连接账号";用户在设置页自填的
   * client 凭证**覆盖**内置值(清除自填 = 回落内置)。桌面应用的 client
   * 凭证按 Google 官方口径本非机密(installed-app),写进包里不引入新泄露面;
   * 授权仍需用户在浏览器里亲自同意,凭证本身访问不了任何数据。 */
  clientId?: string;
  /** 可选:broker 模式下允许意识在单次连接时选择的备用客户端 ID。 */
  clientIdAlternatives?: Array<string>;
  /** 可选:内置 client 的 secret(与 clientId 成对;纯 PKCE 服务商可省略)。 */
  clientSecret?: string;
  /** 申请的 scope 列表(0–256 条,确认框逐条展示;缺省 = 不带 scope 参数)。 */
  scopes?: Array<string>;
  /** 可选:authorize URL 里 scope 参数的拼接分隔符。OAuth 标准是空格(缺省),
   * Slack 这类逗号分隔的服务商声明 ","(目前只认这一个值)。 */
  scopeDelimiter?: ",";
  scopeParam?: "scope" | "user_scope";
  /** PKCE(S256)开关,缺省 true;个别不支持的老服务商可显式声明 false。 */
  pkce?: false | true;
  /** 服务商特有的授权页附加参数(如 Google 的 access_type=offline +
   * prompt=consent、Atlassian 的 audience=api.atlassian.com);协议保留参数
   * (GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS)不许声明。 */
  extraAuthorizeParams?: {
    [key: string]: string;
  };
  /** 可选:授权成功后拉一次身份端点给账号打展示标签(设置页"已连接为 xxx");
   * url 仅 https 且域名须命中 hosts;labelPath 为响应 JSON 的点分路径
   * (与 exchange.tokenPath 同规则)。拉取失败不阻断授权(标签降级为空)。
   *
   * displayTemplate(可选,2026-07-15 增补):人类可读的展示名
   * 模板,`{点分路径}` 占位符从同一份身份响应取值(如 Slack auth.test 的
   * `"{team} · {user}"`)。与 labelPath 分工:labelPath 指向**稳定且唯一**的
   * 身份键(user_id / 邮箱),是重复授权时同身份合并的判定键;displayTemplate
   * 只管展示(设置页 / 账号工具看到的名字),任一占位符取不到值时整体降级
   * 为空(回落显示 labelPath 标签)。不声明 = 展示名就用 labelPath 的值
   * (邮箱这类本身可读的服务商不需要它)。 */
  identity?: {
    url: string;
    labelPath: string;
    displayTemplate?: string;
    avatarPath?: string;
  };
  /** 可选:loopback 回调固定端口(1024–65535)。Atlassian 这类服务商要求回调
   * URI 与应用注册值精确匹配(含端口),声明后主机授权引擎钉死
   * `http://127.0.0.1:<port>/callback`(端口被占用时结构化报错引导重试);
   * 缺省 = 随机端口(Google 等允许任意 loopback 端口的服务商)。 */
  redirectPort?: number;
  /** 可选:服务端 token broker 的 provider slug(2026-07-14 增补)。
   * 声明后 code 换 token 与 refresh 不直连 tokenUrl,改经主机
   * 调服务端的授权 broker(带登录 JWT;client secret 在服务端,不随包
   * 分发)。与 clientSecret 互斥。静态官方前缀照旧放行；其余资格由可信组织市场
   * 来源、批准包字节与当前组织事实共同判定。校验层保持纯函数不感知装入语境，
   * 门控在装入闸与连接闸。 */
  tokenBroker?: string;
  /** 可选:broker 弹跳回调(双地址模型,2026-07-15 增补)。
   * Slack 这类服务商后台只收 https redirect,不收 http loopback——声明后
   * 报给服务商的 redirect_uri 变成「授权 broker 服务的 https 弹跳路由」
   * (主机运行时用 broker 基地址 + `path` 拼出,清单不落域名字面量),浏览器
   * 授权后落弹跳路由,由其 302 回本机 `http://127.0.0.1:<redirectPort><callbackPath>`。
   * 约束:必须与 tokenBroker、redirectPort 同时声明(弹跳路由的 302 目标
   * 端口与路径在 broker 服务端写死,三者是一套约定);两个路径都必须是
   * `/` 开头的站内绝对路径。 */
  brokerBounce?: {
    path: string;
    callbackPath: string;
  };
};

export type GhostConnectionDecl = {
  /** 连接声明键(意识内唯一,与 secrets[].key 共用命名空间不得撞名):小写字母开头,1–32。 */
  key: string;
  /** 给人看的连接类型名(如「GitLab 实例」;确认框与设置页展示)。 */
  label: string;
  /** 连接来源;缺省 'user'(归一化省略);'glab-cli' 在插件未添加同域名连接时回退读取本机 glab 登录。 */
  source?: "user" | "glab-cli";
  /** 可选提示(≤200 字,设置页展示,如"填实例域名与 Personal Access Token")。 */
  hint?: string;
  /** 凭证注入形态(header + format,校验同 GhostSecretInjectDecl;**禁止**
   * 声明 hosts——注入范围恒等于各连接自身地址,不接受作者收窄/扩张)。 */
  inject: {
    header: string;
    format: string;
  };
  /** 每种连接可添加的地址数上限(1–8 整数;缺省 8)。 */
  maxConnections?: number;
};

export type GhostPanelDecl = {
  /** 面板标准头(PanelChrome)标题;缺省用意识 name。 */
  title?: string;
  /** 显示形态:left / right 停靠,或 'tab' 右侧栏页签;缺省 = right(2026-07-12 定案)。 */
  position?: "left" | "right" | "top" | "bottom" | "tab";
  /** 面板界面入口(安装目录内相对路径,意识自绘,由主机面板容器渲染)。 */
  html: string;
  /** 面板最小宽度(px),布局引擎拖缝时的下限。仅停靠形态有效,'tab' 时禁用。 */
  minWidth?: number;
  /** 装入布局时的初始宽度占比(与 layoutTree 的 fraction 同语义)。仅停靠形态有效,'tab' 时禁用。 */
  defaultFraction?: number;
};

export type GhostMainViewDecl = {
  /** 侧边栏与主视图标题；缺省回退插件 name。 */
  title?: string;
  /** 侧边栏使用的 Cindy 系统线性图标；缺省为 puzzle。 */
  icon?: "puzzle" | "globe" | "code" | "folder" | "database" | "chart-column" | "image" | "message-circle" | "calendar-days";
  /** Optional navigation symbol. Readers that do not know the name use icon. */
  preferredIcon?: string;
  navIcon?: string;
  /** 主视图界面入口（安装目录内安全相对路径）。 */
  html: string;
  /** 左侧导航入口点击后的默认打开方式;缺省 page。 */
  open?: "page" | "sidebar" | "window";
  /** open:'sidebar' 时的默认边;其它 open 值下声明拒装。 */
  side?: "left" | "right" | "top" | "bottom";
  /** 允许同一视图同时开在多处;缺省单实例。只接受字面量 true。 */
  multiple?: true;
};

export type GhostTaskViewDecl = {
  /** 页签标题；缺省回退插件 name。 */
  title?: string;
  /** 任务页入口（安装目录内安全相对路径）。 */
  html: string;
  /** 任务在本账号的另一台电脑上时也显示这个任务页（只接受字面量 true，且需同时声明
   * `liveScreen`）。页面此时多一个查询参数 `device`（那台电脑的设备 ID），逻辑页经
   * `cindy.liveScreenView()` 查看并操作那台电脑上同一插件的设备画面。 */
  remote?: true;
};

export type GhostPreviewNeeds = {
  hosts: Array<string>;
};

export type GhostSkillNeeds = {
  items: Array<GhostSkillItem>;
};

export type GhostSkillItem = {
  /** 包内技能目录(安全相对路径,目录内必须有 SKILL.md)。 */
  dir: string;
  /** 技能名。必须与 SKILL.md frontmatter 的 name 逐字一致(打包与装入双侧
   * 强制)——详情里用户看到的,必须就是 Agent 实际读到的。 */
  name: string;
  /** 技能说明。必须与 SKILL.md frontmatter 的 description 逐字一致(同上)。 */
  description: string;
};

export type GhostManualNeeds = {
  items: Array<GhostManualItem>;
};

export type GhostManualItem = {
  /** 包内手册目录(安全相对路径，目录内必须有 MANUAL.md)。 */
  dir: string;
  /** 逻辑名称；沿用 skill name 的小写连字符规则。 */
  name: string;
  /** ghost_info / ghost_manual 根索引展示的手册说明。 */
  description: string;
};

export type GhostSetupDecl = {
  requires: Array<GhostSetupGroup>;
};

export type GhostSetupGroup = {
  anyOf: Array<`secret:${string}` | `connection:${string}` | {
    kv: string;
    label: string;
  }>;
};

export type GhostMcpApps = {
  ui?: GhostUiNeeds;
  host?: GhostHostUi;
  [key: string]: unknown;
};

export type GhostUiNeeds = {
  resources: Array<GhostUiResource>;
  tools: {
    [key: string]: GhostUiTool;
  };
};

export type GhostUiResource = {
  uri: string;
  file: string;
  assetRoot?: string;
  localOnly?: false | true;
  csp?: {
    connectDomains?: Array<string>;
    resourceDomains?: Array<string>;
    frameDomains?: Array<string>;
    baseUriDomains?: Array<string>;
  };
  /** Local Desktop execution features enabled for this resource. */
  browserFeatures?: Array<"worker" | "wasm">;
  prefersBorder?: false | true;
  /** Only the Host button; does not limit App requestDisplayMode. */
  hostFullscreenButton?: false | true;
  /** Optional inline placeholder in CSS pixels; ignored by older Hosts. */
  initialHeight?: number;
  domain?: string;
  permissions?: {
    camera?: {
      [key: string]: never;
    };
    microphone?: {
      [key: string]: never;
    };
    geolocation?: {
      [key: string]: never;
    };
    clipboardWrite?: {
      [key: string]: never;
    };
  };
};

export type GhostUiTool = {
  resourceUri?: string;
  visibility?: Array<"model" | "app">;
  [key: string]: unknown;
};

export type GhostHostUi = {
  composerPet?: GhostComposerPet;
  views?: Array<GhostHostUiView>;
  contributions?: Array<GhostHostUiContribution>;
  commands?: Array<GhostHostUiCommand>;
  capabilities?: Array<string>;
  settings?: Array<GhostHostUiSetting>;
  appearance?: {
    fields: Array<string>;
    resources?: Array<{
      id: string;
      kind: "image" | "font" | "video";
      path: string;
    }>;
  };
  [key: string]: unknown;
};

export type GhostComposerPet = {
  view: string;
  width: number;
  height: number;
  overhang?: number;
  hitArea?: Array<{
    x: number;
    y: number;
  }>;
  menu?: Array<{
    id: string;
    title: string;
  }>;
};

export type GhostHostUiView = {
  id: string;
  title: string;
  resourceUri: string;
  scope?: "global" | "task";
  /** Only for a task's primary page. Omit to wait for SDK initialization. */
  readyWhen?: "document-load";
  [key: string]: unknown;
};

export type GhostHostUiContribution = {
  id: string;
  title: string;
  position: string;
  kind?: "button" | "select" | "status";
  remoteSessions?: false | true;
  presentation?: "sidebar" | "popover";
  /** Opt-in native presentation for an existing task-scoped composer button. */
  composerAction?: "inline";
  /** Queue successive inline actions, or replace the previous action (default). */
  concurrency?: "queue" | "replace";
  /** Inline actions require an explicit true declaration or published visibility. */
  visible?: false | true;
  /** Composer header action template; actual items come from native state. */
  dynamicItems?: false | true;
  icon?: string;
  iconOnly?: false | true;
  messageAccess?: "read" | "append" | "transform";
  /** Append the plugin name to a sidebar.section title unless explicitly false. */
  showPluginName?: false | true;
  /** Status bar button label in host typography steps. Unknown values use the default. */
  fontSize?: 12 | 13 | 14;
  options?: Array<{
    label: string;
    value: string;
  }>;
  match?: GhostHostUiMatch;
  trigger?: "/" | "@";
  accept?: {
    extensions?: Array<string>;
    mimeTypes?: Array<string>;
  };
  view?: string;
  tool?: string;
  arguments?: {
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type GhostHostUiMatch = {
  roles?: Array<"user" | "assistant">;
  tools?: Array<string>;
  plugins?: Array<string>;
  [key: string]: unknown;
};

export type GhostHostUiCommand = {
  id: string;
  title: string;
  shortcut?: string;
  view?: string;
  tool?: string;
  arguments?: {
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type GhostHostUiSetting = {
  id: string;
  title: string;
  description?: string;
  type: "string" | "number" | "boolean";
  default: string | number | false | true;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: Array<{
    label: string;
    value: string | number | false | true;
  }>;
};

export type GhostRecommendation = {
  id: string;
  label: string;
  prompt: string;
  locales?: {
    "zh-CN"?: {
      label: string;
      prompt: string;
    };
    "zh-TW"?: {
      label: string;
      prompt: string;
    };
    en?: {
      label: string;
      prompt: string;
    };
    ja?: {
      label: string;
      prompt: string;
    };
    ko?: {
      label: string;
      prompt: string;
    };
    es?: {
      label: string;
      prompt: string;
    };
    fr?: {
      label: string;
      prompt: string;
    };
    de?: {
      label: string;
      prompt: string;
    };
    "pt-PT"?: {
      label: string;
      prompt: string;
    };
    "pt-BR"?: {
      label: string;
      prompt: string;
    };
    id?: {
      label: string;
      prompt: string;
    };
  };
};
