# 浏览器自动化 — 维护者指南

> **这是改动浏览器自动化功能前的唯一必读文档。** 它串起三层代码、记录所有踩过的坑与不变量、说明如何跟随上游更新。
> 以源码实现为准:本文与代码冲突时信代码,但请在同一改动里同步修正本文。

## 1. 这是什么

给 agent(Claude Code / Codex)用的浏览器自动化能力,对外是 `cindy_browser` MCP 工具。核心运行时是**vendored 上游(代号见 `sync.mjs`)的浏览器内核**——不是重写,以便跟随上游更新。产品可见的任何地方都**不出现上游名 / 🦞**(见 §6)。

默认行为:启动**一个专属、持久、headed 的自动化浏览器**(profile 名 "Cindy"),登录态长期保留,与用户日常 Chrome 互不影响。

headed 启动不显示空窗口：macOS 用 `--silent-launch` 并显式选择同一个 Chrome 配置目录，
Windows / Linux 保留 `--no-startup-window`；headless 不加这两种参数。macOS 本身允许无窗口应用继续待命，
但 `--no-startup-window` 与远程调试同时使用会额外注册 `REMOTE_DEBUGGING` 保活，
导致系统正常退出请求已接受、进程却不结束。`--silent-launch` 同样抑制启动窗口，
并保留正常退出；不要把它改回 `--no-startup-window`。只换参数仍不够：有上次打开窗口的记录时，
Chrome 会延迟激活首次通过 CDP 打开的后台标签。必须同时传 `--profile-directory`，值沿用
受管目录 `Local State` 的 `profile.last_used`（缺失或损坏时为 `Default`），避免进入多配置
恢复后的激活路径；宿主只读该选择，不删除登录数据。依据
[Chromium 156 的启动判据](https://github.com/chromium/chromium/blob/156.0.8078.80/chrome/browser/ui/startup/startup_browser_creator.cc)
与[调试保活](https://github.com/chromium/chromium/blob/156.0.8078.80/chrome/browser/devtools/chrome_devtools_manager_delegate.cc)，
配置指定后的行为见 [CreateInitialProfile](https://github.com/chromium/chromium/blob/156.0.8078.80/chrome/browser/chrome_browser_main.cc)。
修改入口为 `sync.mjs` 的 LOCAL_PATCH，参数合同回归在
`src/__tests__/chrome-launch-proxy.test.ts`；实际退出与焦点需用独立空白 profile 验证。

登录持久性还依赖两点：host 的 `buildManagedConfig` 在两种 profile、直连及代理路径都传
`--restore-last-session`，否则 Chrome 正常退出后不会恢复会话 Cookie（仅有固定目录不够）；
退出必须等待子进程的 `exitCode` / `signalCode`，不能把 `ChildProcess.killed`（已发信号）
或 CDP 不可达当成已退出，否则立即跟上的 SIGKILL 会打断登录数据落盘。
Windows 的 SIGTERM 也会强杀进程，因此先通过 CDP `Browser.close` 请求正常关闭，
发现、握手、命令和后续等待共用原有宽限期，只有期限耗尽才 SIGKILL；POSIX 保留 SIGTERM。
退出修正由 `sync.mjs` 的 LOCAL_PATCH 保留，回归见 `src/__tests__/chrome-stop.test.ts`。

托管 Chrome 的启动错误只属于本次浏览器操作，不得进入主进程的未捕获异常路径。
`sync.mjs` 的 LOCAL_PATCH 在首次资料预热与正式启动中共用 `shim/chrome-startup.ts`：
先等待子进程的 `spawn` / `error`，再轮询资料文件或 CDP；启动期间的错误与提前退出立即
结束启动等待。提前退出后最多等 250ms 让 stderr 排空，再判断 singleton 恢复和生成诊断；
管道一直不关闭也不会拖到 CDP / 资料预热时限。诊断沿用脱敏、2000 字符 stderr 上限和
`chromeLaunchHints`，包含 profile / port / bootstrap 阶段，并以 cause 和错误字段保留原始失败。
结束后释放轮询计时器、启动监听与 stderr，进程级 error 接收器保留到 close。
每次 spawn 前重新校验路径；自动探测路径发生 ENOENT 时，在同一次启动中最多重新发现
并尝试另一安装一次。Linux OOM 包装只在确认由包装 shell 以 127 退出、且对本次 executable
重新 stat 明确得到 ENOENT 时使用同一重发现额度；其他非零退出、文件仍存在、权限 / stat
错误不推断为缺失。显式 `executablePath`（包括 profile 覆盖）不得自动换浏览器；
不存在或启动失败时原样报告失败，下一次操作可以重试。发现逻辑本身不缓存候选。

宿主的写入/归属守卫（`assertBeforeStart`）必须穿过真实启动边界，而不只停在外层
`startInRoute`：`runtime.call(request, options)` 用 AsyncLocalStorage 把守卫装进本次调用，
复制登录资料包装器在每个 await（状态、端口探测、快照前后）复核，vendored 启动器在
managed profile 写入（mkdir / decorate）和每次 spawn（bootstrap、正式启动、ENOENT
重发现重试）前调用 `shim/managed-launch-guard.ts` 的 `assertManagedLaunchAllowed()`。
守卫拒绝时 runtime 边界重新抛出宿主原始错误（Dispatcher 会把抛出转成 500），桌面后端
不再发 stop——此时新进程从未启动，stop 可能打到新持有者。普通调用不传守卫，语义不变。
回归在 `src/__tests__/managed-launch-guard.test.ts`、Desktop 的
`browser-backend/__tests__/external-chrome-backend-launch-guard.test.ts` 与 `browser-real-profile/__tests__/launch.test.ts`。

侧边栏和「我的浏览器」不经过
这条托管 Chrome spawn 路径，不改变它们的页面、插件或授权行为。

「使用我的浏览器登录态」目前是**每次冷启动重新复制**，不是首次导入：只在 Agent 浏览器
里新增或续期的 Cookie 会被来源覆盖，站点 Local Storage / IndexedDB 也不跨快照保留。
这与默认专用 profile 的长期保留不同，修复退出及会话恢复不改变这项既有行为。

工具支持 `browser({action:"setBackend", backend:"rsb-webview"|"external"})`,由 MCP 层调用宿主注入的 `setBackend`,复用设置页的 `setActiveBrowserBackendKind`。这是全局持久选择,影响其他任务,可能中断旧浏览器操作;不迁移 Cookie、标签页或元素引用。`status.data.backend` 明确返回实际模式。切换后重新获取状态和标签页,不能把 `start` 当成切换。非 Desktop 宿主可以不提供此能力,工具会明确返回不支持。

用户可在设置 → 自动操作打开「使用我的浏览器登录态」(默认关)。打开后,host 在 `start` 前把系统 Chrome / Edge / Brave **当前 `profile.last_used`** 的 Cookies / Login Data 等 SQLite 库拷进 `browser-runtime/browser/Cindy-real/user-data/Default`(vendored `--user-data-dir` 是 `.../Cindy-real/user-data`),并把 dest `Local State` 的 `last_used` / `last_active_profiles` / `profiles_order` **改写成 Default**(原样拷贝会让 Chrome 打开空的 `Profile N`,窗口看起来已登出)。Chrome 右上角 chip **始终显示 `Cindy`**:磁盘目录必须叫 `Cindy-real`(不能叠到隔离身份 `Cindy` 上),host 通过 `displayName: "Cindy"` 传给 runtime,`launchOpenClawChrome` 用它 decorate,而不是用 map key。再用**同一只浏览器二进制**启动该目录。不 attach 日常 Chrome(Chrome 136+ 会拒绝调试默认 user-data-dir)。关掉开关即删除 `Cindy-real`,`Cindy` 隔离身份不动。Cookies 缺失或复制失败必须 fail-closed,禁止启动一个看起来在浏览、其实全是登出的窗口。Login Data、Login Data For Account、Web Data 是可选的密码/自动填充库,锁定、权限或其它复制失败时跳过并清除目标中的旧副本,不阻止 Cookies 复用。SQLite 备份先取得读事务,可选库不等待锁;不直接复制活跃数据库及 WAL 文件。每次重拍快照会清掉 dest `Default` 里上一份来源留下的站点数据(Local Storage、站点 IndexedDB、Service Worker 等),但**扩展状态归 Agent 浏览器自己**,必须跨快照保留:`Default` 下名字含 `Extension` 的全部条目(`Extensions`、`Local Extension Settings`、`DNR Extension Rules`、`Extension Cookies` 及其 SQLite 边车等,按词匹配而非枚举,避免漏掉新存储)、`Secure Preferences`(扩展登记与 MAC)、`IndexedDB/chrome-extension_*`,以及 dest `Preferences` 的 `extensions` 子树(其余非账号键从来源刷新，账号身份按下文清理);来源的扩展状态永不拷入。快照当凭证:不要写进日志正文、backup、device-link 或 worktree;`status` 暴露 `{ enabled, applied, source, warnings? }`,warnings 仅包含可选库名称与受控原因(locked / permission-denied / copy-failed),不暴露路径或原始错误。启动及隐式启动的工具结果附面向 Agent 的非阻塞诊断，指示继续执行且仅在实际登录需要协助时告知用户；设置页仍显示普通打开成功提示，不展示复制细节。

启动和拷贝元数据只能确认快照准备情况。宿主返回 `applied: false`，即使存在来源或可选库警告。Agent 根据目标网站当前页面判断是否已登录；遇到登录墙时，让用户在当前独立浏览器窗口通过网站官方流程重新登录。

`source` 和 `warnings` 记录已启动浏览器的快照诊断。隐式 open/tabs/snapshot 拉起 Chrome 后即使失败或抛错，只要 status 仍能确认本进程的 live pid，就保留诊断。内部 stop 返回成功或 vendored status 为 running:false 时仍保留诊断：readiness 下降不代表进程退出，证明 gone 是外层 resolveLiveness 的职责。诊断保留到下一次启动准备看不到本进程 live occupancy 为止。快照实现在 `apps/desktop/src/main/mcp-integrations/browser-real-profile/`；chip 名例外见 `sync.mjs` 对 `chrome.ts` 的 LOCAL_PATCH。

复用网站登录态时，必须在 Chrome 启动前离线清理浏览器账号身份：`Local State` 仅保留
来源 `os_crypt` 解密元数据，并新建 Cindy 的 Default profile；`Preferences` 清除
`account_info`、`account_values`、`account_tracker_service_last_update`、`google`、
`gaia_cookie`、`sync`，整个 `signin` 替换为 `allowed:false` 与
`allowed_on_next_startup:false`；`Web Data` 在 staging 备份后删除 `token_service` 中
的浏览器 OAuth 令牌，之后才允许发布。清理失败按可选库失败处理，删除目标旧库及边车，
继续保留网站 Cookies。直连和代理启动均传 `--allow-browser-signin=false`。

不能只加禁用登录开关而保留旧账号和令牌：Chromium 的账号策略可能清除已登录主账号并
撤销复制的令牌；启用 DICE 时，Cookie 与浏览器令牌不一致也可能触发 Google 登出。
两者都可能影响来源浏览器的服务端会话。依据 Chrome 151 的
[账号策略](https://github.com/chromium/chromium/blob/151.0.7922.176/chrome/browser/signin/accounts_policy_manager.cc)、
[主账号清理](https://github.com/chromium/chromium/blob/151.0.7922.176/components/signin/internal/identity_manager/primary_account_manager.cc)、
[账号协调器](https://github.com/chromium/chromium/blob/151.0.7922.176/components/signin/core/browser/account_reconcilor.cc)
与[登录开关](https://github.com/chromium/chromium/blob/151.0.7922.176/chrome/browser/signin/account_consistency_mode_manager.cc)。
该隔离阻断浏览器后台账号协调路径，不能保证站点主动登出或 Google 风控不会使共享 Cookie 失效。
已有运行进程须经过正常停止、重新快照和新代码启动，不能只改运行中的磁盘文件。

## 2. 三层架构 + 文件清单

```
agent 调 browser 工具
  │  Claude Code: 进程内 SDK MCP server 直连
  │  Codex(本地): codex HTTP bridge → 同一个进程内 server   ← 远端 Codex 拿不到, 见 §7
  ▼
[Layer 2] cindy_browser MCP 面   packages/lizi-mcps/src/browser/
  │  createBrowserMcpServer(deps).deps.getRuntime()
  ▼
[Layer 3] desktop host          apps/desktop/src/main/mcp-integrations/browser.ts
  │  ExternalChromeBackend 串行化 start/stop + 每次 launch 的不可变 route config
  ▼
[Layer 1] vendored runtime      packages/browser-control-runtime/
  │  runtime.call(request) → _generated/ 里的 vendored dispatcher
  ▼
playwright-core → 托管 Chrome(Cindy profile, 持久 user-data-dir)
```

| 层 | 路径 | 职责 / 关键文件 |
|---|---|---|
| **L1 vendored runtime** | `packages/browser-control-runtime/` | `src/types.ts`(中性契约 `BrowserControlRuntime` / `BrowserRuntimeConfig` / Request / Result)、`src/runtime.ts`(`createBrowserControlRuntime` 把 vendored dispatcher 包到契约后面)、`src/unavailable.ts`(未配置时的安全 stub)、`src/shim/**`(手写替换上游 plugin-sdk 面,见 `shim-spec.md`)、`_generated/**`(**生成物,禁止手改**) |
| **L2 MCP 面** | `packages/lizi-mcps/src/browser/` | `tools.ts`(唯一一个 `browser` 工具,17 个 action,`rules:['browser-workflow']`)、`server.ts`(`list_tools`/`call_tool` + 把 rules 打进响应)、`tool-registry.ts`、`index.ts`(`createBrowserMcpServer`)、`prompts/rules/browser-workflow.md`(**喂给 agent 的用法规则**)。在 `packages/lizi-mcps/src/providers.ts` 注册成 `cindy_browser` provider |
| **L3 desktop host** | `apps/desktop/src/main/mcp-integrations/` | `browser-runtime-env.ts`(**import 前置副作用**,见坑 #2)、`browser-managed-config.ts`(托管 config)、`browser.ts`(runtime 单例 + `getBrowserMcpDeps`/`getBrowserAvailability`/`openBrowserForLogin`)、`browser-availability.ts`(status → UI 数据)。IPC:`maker-ipc/{channels,register}.ts` 的 `BROWSER_STATUS` + `BROWSER_OPEN_FOR_LOGIN`。UI:`renderer/components/settings/ComputerUseSection.tsx`(设置 →「自动操作」)+ 4 语言 i18n。开关 gate:`maker-host/plugins/plugin-registry.ts`(plugin id `browser`) |

## 3. 配置流(以及那个静默 bug)

host 在 `browser-managed-config.ts` 用 `buildManagedConfig({proxyServer?})` 造出 `{ browser: { enabled, defaultProfile:'Cindy', headless:false, extraArgs?, ssrfPolicy, profiles:{ Cindy:{ driver:'openclaw', color, cdpPort } } } }`,`browser.ts` 在模块求值时将其传给 `createBrowserControlRuntime({ config })`。**`ssrfPolicy` 按 route 分两种**:direct 启动用 `dangerouslyAllowPrivateNetwork:true`——Desktop 浏览器允许访问本机网络可达的所有 HTTP(S) 地址,包括 localhost、RFC1918、cloud metadata、link-local 与代理 fake-IP;这是明确的浏览器产品策略:Agent 的终端和页面内 JS 不受同一 Node guard 控制,不能把浏览器单独拦内网当成完整网络权限边界。proxied 启动改用**唯一**的窄 fake-IP 开关 `allowRfc2544BenchmarkRange` 加 `hostnameAllowlist`:代理路由是「只走这些公网域名、经这个出口」的显式契约,同时放开内网会和调用方刚给的 allowlist 自相矛盾,并让逐请求 DNS 校验变成唯一兜底。`198.18.0.0/15` 是 RFC 2544 基准测试保留段、不存在合法目标服务,所以豁免它只放行 Surge/Clash/sing-box 的 fake-IP DNS,触达不到真实内网。

> ⚠️ **不要恢复 `allowIpv6UniqueLocalRange`。** `fc00::/7` 正是真实内网服务所在,该开关无法把它与 fake IP 区分开;开启后 public-A / private-AAAA 混合记录会先通过 PAC 的 IPv4 `dnsResolve` 检查、再以私有 AAAA 被放行,直接击穿本 route 的「只走公网域名」边界。代价是使用 IPv6 fake-IP 的机器在代理模式下不可用——这类环境请走 direct 模式,安全边界上选 fail-closed。`browser-managed-config.ts` 与 `proxy.ts` 的请求闸门必须转发**同一份**策略,否则两层会对同一 hostname 判定不一致。

上游 SSRF 层已支持这些字段但 config resolver 尚未透传,所以 `sync.mjs` 用 fail-loud `LOCAL_PATCHES` 保留它们。协议校验、浏览器沙箱、网站权限和登录态隔离在两种 route 下都保留。`ExternalChromeBackend` 把 direct/proxied route 当作浏览器进程 launch state:所有外置浏览器调用进入同一串行队列,route 变化时先停旧进程,再用不可变 base config + 新 route 创建 runtime;绝不在无关调用执行中修改共享 config。启动不带 `proxyServer` 是显式 direct,配置不含 proxy flag,生成 launcher 因而保留 `--no-proxy-server`。runtime 内部把 config 存进 in-memory 配置快照;vendored dispatcher 每次请求经
`getRuntimeConfigSourceSnapshot() ?? getRuntimeConfig()` 再取 `.browser` 拿到它。

> ⚠️ **不变量(踩过的最大的坑):** `src/shim/runtime-config-snapshot.ts` 的 `getRuntimeConfigSourceSnapshot()` **必须返回 `OpenClawConfig | null`**(默认 `return null`)。它一旦返回 `{config, source}` 这种 wrapper,上面的 `?? getRuntimeConfig()` 永远短路、`.browser` 取到 `undefined`,**host 注入的整份 config 被静默丢弃、runtime 跑纯 vendored 默认值**(于是 profile 显示成上游默认名、颜色/目录全不对)。由 `src/__tests__/runtime-config-application.test.ts` 守护——别删那条测试。

## 4. 踩坑清单(症状 → 根因 → 铁律)

| # | 症状 | 根因 | 铁律 |
|---|---|---|---|
| 1 | config 不生效 / profile 显示上游默认名 | 见 §3,`getRuntimeConfigSourceSnapshot` 返回了 wrapper | 该 shim 必须返回 `OpenClawConfig \| null` |
| 2 | 数据目录落到 `~/.xdt-maker` 而非 Electron `userData` | Vite 把 `@cindy/browser-control-runtime` `require()` 进 main 入口 chunk 顶部,`CONFIG_DIR` 在 `index.ts` 设置 `XDT_BROWSER_RUNTIME_DIR` **之前**就求值成 `~/.xdt-maker`。从包入口 barrel 引入刷新函数还会提前求值 `paths.ts`,`DEFAULT_INBOUND_MEDIA_DIR` 冻在旧根,随后 `saveMediaBuffer` 写到刷新后的目录、上传校验按旧 inbound root 拒绝 | `index.ts` 在最后一次 `app.setPath('userData')` 之后 pin env,并从 **`@cindy/browser-control-runtime/config-dir`** 调用 `refreshBrowserRuntimeConfigDir()`(不要从包入口 barrel 引入,那会把 generated `paths.ts` 拉进入口 chunk)。单测 `browserRuntimeDirStartup.test.ts` 锁顺序与 import 路径。`browser.ts` 顶部 `import './browser-runtime-env.js'` 仍是 vitest/非打包路径的兜底,别重排 |
| 3 | `profile must define cdpPort or cdpUrl` | vendored 只给"名叫上游默认名"的 profile 自动分配 CDP 端口;自定义名的托管 profile 不会 | 自定义托管 profile 必须显式给 `cdpPort`(现用 18800,vendored 端口段起点) |
| 4 | 明明给了中性/白色,Chrome 工具栏却是浑浊蓝绿 | Chrome 把 profile `color` 当 **Material-You 种子色**生成色板,不是字面色;中性/近黑种子被它和成灰蓝 | 用**高饱和**色做种子(现 `#00D9C5` TapTap teal);想要纯灰度做不到(灰度开关在不可改的 vendored decorate 里) |
| 5 | 「打开 Agent 专用浏览器」没有窗口或每次开两个标签页 | headed Chrome 为避免 AI 自动读取抢焦点,以静默无窗口方式启动(平台参数见 §1);冷启动 `GET /tabs` 在 CDP 未就绪时也会返回 empty | `openBrowserForLogin` 先等 `running:true`:已有 tab 就 `focus`,没有 tab 才 `open about:blank` 且设 `background:false`,随后 `focus`。`running:false` 时绝不 `open`,避免冷启动竞态 |
| 6 | profile 没有自定义头像 | Chrome 只认内置头像 / Google 账号头像,不能塞本地图 | 已知限制,接受;别为它改 vendored decorate |
| 7 | 改了 `browser-workflow.md` 但 agent 还按旧文案 | 这份 md 经 `?raw` 静态打进**进程内** MCP server;且 agent 只在调 `list_tools` 时读 rules | 改完要 **(a) 重启桌面端**(main/package 改动不热更)+ **(b) 开新 agent 会话**(老会话 context 里是旧 rules) |
| 8 | 远端 Codex 会话里浏览器不可用 | lizi MCP 桥接只对**本地** Codex 生效(见 §7) | 不是 bug;所有 `lizi_*` 工具对远端 Codex 都一样 |
| 9 | 代理切换后仍走旧出口 / 并发 start-stop 互相踩配置 | route 被当成普通请求参数、或运行中改共享 config | route 是进程 launch state;所有 external call 串行;不同/未知 route 必须 stop→recreate→start,失败后不得继续服务旧 route |
| 10 | 认证代理凭据出现在进程参数、日志、结果或数据库 | 曾接受带 userinfo 的 proxy URL | **不支持认证代理**:`parseBrowserProxyServer` 见到 userinfo 直接抛错,凭据因此根本进不来。tool input 跨持久化/UI 边界前仍走同一 parser 验证,不能解析(含带凭据)的整值替换为 `[REDACTED]`。想恢复支持前先读 §4.1 的那条不变量 |
| 11 | 开了「使用我的浏览器登录态」但窗口仍是登出 | 快照把 `last_used` 的 cookie 放进 dest `Default`,却原样拷了 `Local State`;Chrome 按 `last_used` 打开空的 `Profile N` | 写入 dest `Local State` 时必须把 `last_used` / `last_active_profiles` / `profiles_order` 改成 `Default`,`info_cache` 只留 Default(新建 Cindy 元数据，禁止携带源账号身份),并删掉 dest 里其它 `Profile N` |
| 12 | Chrome 右上角 chip 显示 `Cindy-real` / 源 profile 名 | 磁盘 key 必须是 `Cindy-real`;vendored decorate 默认用 `profile.name`(map key)。host 只改 Local State 不够,下次 launch 会盖回去 | `profiles[Cindy-real].displayName = "Cindy"`;`launchOpenClawChrome` 用 `displayName ?? name` decorate。快照写入时也把 `info_cache.Default.name` 写成 `Cindy` |
| 13 | 已有完全磁盘访问仍弹「需要完全磁盘访问权限」 | 第一次 enable 在 macOS 无条件跑 `guideFullDiskAccessAfterReadDenied` | 同意拷贝之后先 `probeSourceRead`(只 open 源 Local State / Cookies,不拷贝、不回路径);`readable: true` 就跳过。真正快照 `REAL_PROFILE_READ_DENIED` 仍弹。不自动打开系统设置 |
| 14 | macOS 上用户在别的 App 点链接，打开的是 Agent 浏览器而不是自己的浏览器 | Agent 浏览器优先选用系统默认浏览器的同一个 App，只换 `--user-data-dir`；LaunchServices 按 bundle id 投递打开链接事件，会落到任意一个同 App 实例 | host 的 `ExternalLinkHandoff`（`browser-backend/external-link-handoff.ts`，仅 macOS）在浏览器级 `Fetch.enable` 只暂停 Document 请求：新标签无 opener、创建时即带 http(s) URL、首个请求无 Referer，且当时没有 Agent `open` 在途（含 1 秒余量），即判为外部链接——先 `open -n -a <App> --args <url>`（新进程经 Chrome 单例转交给用户的默认 profile 实例，未运行则启动它），成功后 `failRequest` + `closeTarget`，请求从未发出，一次性登录链接不会被用掉；转交失败则放行。⌘ 点击靠 Referer、网页弹窗靠 opener 排除。新增建标签的 action 必须同样计入 `trackTabOpen`，否则 Agent 标签会被当成外部链接转走 |
| 15 | `navigate` 永远不返回,20 秒导航超时不起作用(Tailscale 文档、react.dev 上点过一次站内链接后必现) | 页面里跨站 iframe 中的 worker(如 reCAPTCHA)随 iframe 销毁后,`playwright-core` < 1.63 仍把它的会话留在网络管理器里;导航守卫每次 `page.route` / `page.unroute` 都会给这个已不存在的会话发 `Network.setCacheDisabled`,浏览器回的错误不带会话编号,Playwright 对不上挂起的命令,等待永不结束 | `playwright-core` 保持 ≥ 1.63.0(三处 `package.json` 同步)。**不要**给 `route` / `unroute` 加超时绕过:卸载等待被放弃后,Playwright 分发层仍认为拦截在位,下一次 `route` 不再真正装上,导航守卫会隔一次失效一次。回归:`node --import tsx scripts/eval-browser-tasks.mjs --check` |
| 16 | `read` 一次读两个页面永远不返回(先做过一次浏览器操作后,读 `tailscale.com/kb/1241/tailscale-up` 与它 308 跳转到的 `/docs/reference/tailscale-cli/up`,4/4 必现),DOM 读取的 20 秒时限也不起作用 | 每次按 targetId 找页面(`getPageForTargetId`)都会对**所有**标签页调 `pageTargetId`,即 `newCDPSession` → `Target.attachToTarget`;Chrome 对正在跳转的那个标签页不回这条命令,Playwright 也不设期限,于是任何标签页的查找都挂住。`readBrowserDom` 的计时器原先在查找之后才启动,所以没有兜底 | `sync.mjs` 的 LOCAL_PATCH 给 `pageTargetId` 加 3 秒期限:超时按「查不到」处理(所有调用方本来就接住失败,继续查其它标签页或按 `/json/list` 的网址匹配),晚到的会话随即 detach;`readBrowserDom` 的总时限从查找页面之前开始计时。不要把这个期限挪到 `route` / `unroute`(见 #15)。回归:`src/__tests__/page-target-lookup.test.ts`、`interaction-proxy-policy.test.ts` 的 `bounds a stalled page lookup`;本机夹具复现不出,真实复现见 [BrowserMCP 对比实测](../../../docs/benchmarks/browsermcp-2026-11-14/README.md) |

### 4.1 per-start 代理不变量

- `proxyServer` 只允许 `action=start`;MCP 与 neutral runtime 边界都会拒绝其它 action。
- 支持 Chromium URI 形式的 `http`、`https`、`socks`/`socks5`、`socks4`;禁止 proxy list、`DIRECT` fallback、路径、query、fragment 与命令行注入字符。SOCKS 认证不受 Chromium 支持,带凭据直接拒绝。
- direct→direct、proxy A→proxy A 幂等;direct↔proxy、proxy A→proxy B 必须停旧进程后重建。无法证明已运行进程 route 时按 unknown 处理并安全重启。
- proxied 启动**只下发 `--proxy-pac-url`**,代理地址写在 PAC 的 `PROXY`/`SOCKS5` 指令里;PAC 对非 allowlist host 返回 `PROXY 0.0.0.0:0`,没有 `DIRECT` 回退,代理不可达时 Chrome 请求失败,不得回退直连。新 route 启动或认证协调器失败时立即 stop,并保持 route unknown/stopped。
- status/start 只暴露 `{proxy:{mode,server?}}`;server 无 userinfo/query。任何异常文本进入日志或 tool result 前再走中央 redaction。
- **认证代理不支持,且这是实测后的有意决定。** 两条路都走不通(Chrome 151 实测):
  1. **host 侧 CDP 协调器**:Chrome 对同一 target 只把 `Fetch.authRequired` 投给**一个**
     client;vendored 会话用 `connectOverCDP` 连接并在导航守卫里 `page.route("**")`,
     必然赢得拦截权,协调器永远收不到挑战(双 client 实测:事件只投给后连接的那个)。
  2. **Playwright `context.setHTTPCredentials`**:能应答代理挑战,但它是 **context 级、
     不区分挑战来源**——页面从**自身 origin** 返回 `WWW-Authenticate: Basic` 时 origin 会
     拿到同一份凭据(实测 origin 收到 `PROXYUSER:PROXYSECRET`)。allowlist 内页面内容不可信,
     等于把用户的代理凭据交给被访问站点。加 `httpCredentials.origin` 也救不了:该限制对代理
     挑战同样生效——scope 到代理等于没 scope,scope 到别处则代理 407 无人应答(实测 0 认证)。
  因此 `parseBrowserProxyServer` **在解析边界直接拒绝带 userinfo 的 URL**:宁可响亮报错,
  也不要启动一个"看起来配了认证代理、实际认证根本不工作"的浏览器。要恢复支持必须先找到
  **只对代理挑战生效**的凭据通道(例如让 runtime 自己 launch 浏览器而非 `connectOverCDP`,
  用 launch 期的 `proxy:{username,password}`),并重新做 origin 泄漏验证。
- 调用方的原生 Agent transcript 是 host 边界之前的上游记录:Claude/Codex 可能在 Cindy 收到 MCP 请求前已持久化模型生成的原始 tool input。由于本接口现在直接拒绝带 userinfo 的 URL,正常路径下不存在可被上游 transcript 保留的代理凭据;但调用方若**尝试**传入凭据,那次尝试仍可能留在其自身 transcript 里。
- 自动附加的新 page 只有在 `Fetch.enable(handleAuthRequests:true)` 成功后才恢复执行;后续 page / iframe 安装认证处理器失败时关闭整个受管浏览器,不得继续报告一条可用的认证代理路由。**worker 例外**(`service_worker` / `shared_worker` / `worker` / `worklet`,启动时已存在的与 auto-attach 新建的同样适用):Chromium 不保证 worker 暴露 Fetch / Target 域,单个 worker 准备失败只用 `Target.closeTarget` 关闭该 worker(同一 targetId 的并发关闭共享一次执行,结束后淘汰记录),它不会在未受门控的状态下运行;关闭失败时先重查 `Target.getTargets`,目标已不存在(`No target with given id`)视为幂等成功,仅目标仍存活才回落为整机 fail-closed(先标 blocked 再 `Browser.close`)。
- 后续 target 的认证安装失败要先把 host route 标成 blocked,再尝试 `Browser.close`;即使 CDP 关闭命令失败,普通调用与 `start` 仍须拒绝,直到 `stop` 被验证成功。
- 认证协调器初始化期间的异步 target 失败不得被最终成功赋值覆盖;认证 CDP WebSocket 意外断开也必须立即把 route 标成 blocked。只有显式 dispose/stop 的主动断开可以忽略。
- 认证启动返回前必须用 CDP 命令响应作为消息屏障,等待屏障前收到的 auto-attach 认证任务全部完成;屏障内失败时 `start` 必须失败,不能先报告代理可用再异步改成 unknown。
- app 退出先关闭 `ExternalChromeBackend` 的新调用准入,再通过同一串行队列排空已准入调用并停止浏览器;退出清理开始后到达的 `start` 不得在 stop 后重新拉起 Chrome。
- backend 切换/退出时只有验证 stop 成功后才能清 route、释放认证协调器并把 runtime 标成未使用;stop 失败或抛错必须保留清理所有权并进入 blocked 状态。
- 已验证停止的 proxied runtime 不能留给 `open` 等普通动作隐式重启;清理 route 时同步换回 immutable direct runtime。路由幂等 key 必须用无碰撞 tuple 编码,不能用未转义分隔符拼接。
- 关闭未知继承进程前不能只信任固定 loopback CDP 端口;必须通过 CDP `SystemInfo.getInfo` 同时核对受管 profile 的 `--user-data-dir` 与 `--remote-debugging-port`,身份不符或无法建立时拒绝关闭和重启。
- **CDP 守卫身份必须跟本次 launch**:`ExternalChromeBackend` 不得把 `cdpHttpUrl` / `managedUserDataDir` 钉死成 `18800` + `browser/Cindy`。「使用我的浏览器登录态」走 `Cindy-real`,18800 被占时还会迁到 18801+。Fetch 门、liveness、adopted-close 与 fail-closed 杀进程必须在 **start 当下** 读取当前 profile 与 `cdpPort`(与 `applyManagedConfig` / `pickManagedCdpPort` 同一份);对不上就 fail closed,不要贴到残留 Chrome。
- 继承的 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` 清理仍由 vendored launcher 保持;CDP loopback 控制连接不经页面代理。
- **`running` 是 `cdpReady`,不是进程存活。** vendored status 的 `running` 字段等于 CDP
  readiness(`routes/basic.ts`),忙碌但活着的 Chrome 会报 `running:false`。因此
  **`'stopped'` 永远不等于「没有进程」**。所有会拆路由、归因隐式启动、或收养陌生进程的判断
  必须走 `external-chrome-backend.ts` 的 `resolveLiveness()`,它只返回三态:
  `running` / `gone`(经非破坏性探针独立验证缺席)/ `unproven`。**`unproven` 一律 fail
  closed**——保留路由并 block,直到一次已验证的 stop;对 direct 路由同样适用(清掉一条还活着的
  direct 路由,会让下一次 start 把我们自己的浏览器当陌生进程关掉,毁掉用户标签页)。
  passive 路径(`status`)只能用非破坏性探针,绝不能发 `Browser.close`。
- 因 `unproven` 设的 block 是**暂时的**,浏览器恢复应答后必须清除(否则除 status/stop 外
  永久不可用);而认证失败、stop 无法验证、restart 失败设的 block **不是**暂时的——那表示
  路由本身不可信,只有已验证的 stop 能解除。用 `routeBlockedByUnprovenLiveness` 区分,别把
  两者混成一个布尔。
- 代理启动必须带 `--webrtc-ip-handling-policy=disable_non_proxied_udp`:WebRTC 走 UDP,
  既不经 PAC 也不进 CDP `Fetch`,页面可以在「已代理」状态下用 `RTCPeerConnection` 暴露本机真实
  IP(Chrome 151 实测:不带该 flag 会吐出 LAN IP host candidate,带上则无 candidate)。
  注意**没有 `--force-` 前缀**——`--force-webrtc-ip-handling-policy` 会被静默忽略。
- 代理不改变导航 SSRF 判定;fake-IP 两个既有窄豁免之外的 private/metadata/link-local 阻断不得放宽。
- `navigate` 与 `click`/`type`/`press`/`select`/`fill`/`evaluate`/`hover`/`drag`/`scrollIntoView`/`wait` 等交互触发的主框架、子框架和延迟导航必须使用同一份 profile proxy mode + SSRF policy;不能只保护显式导航入口——凡可能触发脚本导航的交互（含 `setInputFiles` 直接上传后的 input/change 事件与 `resize` 视口变化，及交互期间经 window.open / target=_blank 打开的新 tab）都要走同一导航守卫。
- **启动瞬间的下限由 PAC 兜底**:CDP 守卫要等 DevTools 端点起来才能 attach,持久 profile 恢复标签页/拉起 service worker 可能在这个窗口内出网。因此 proxied 启动同时下发 `--proxy-pac-url`(data: URL,base64),PAC 把 allowlist 内的 host 指向代理、其余一律返回不可达指令(**没有 DIRECT 回退**,否则会绕过代理直出);host 模式串必须 JSON 编码后再进 PAC 源码,不能字符串拼接。**不要再叠加 `--proxy-server`**:Chromium 从命令行只取一种代理模式,优先级固定为 `--no-proxy-server` > `--proxy-pac-url` > `--proxy-auto-detect` > `--proxy-server`(`ChromeCommandLinePrefStore::ApplyProxyMode`,Chrome 152 实测同 PAC 生效、fixed 代理不收任何 CONNECT),叠上去只是一条会误导读者的死配置;上游 `browser-proxy-mode.ts` 把 `--proxy-pac-url` 本身就当显式代理路由,导航守卫的 proxied 判定不依赖 `--proxy-server`。PAC 是下限不是上限,attach 之后仍由下面的 CDP 守卫逐请求执行 HTTPS + allowlist。
- **请求级的终局判据是宿主的 lifetime CDP 守卫**(`apps/desktop/.../proxy-auth.ts`):proxied 启动一律安装,对**每个具备网络能力的** target(page / iframe / service_worker / shared_worker / worker / worklet,含启动时已存在的与 auto-attach 新建的)开 `Fetch`——拦截是 target/session 级的,漏装的 worker 会绕过闸门直出;非网络 target 只 resume 不开闸,并对每条 paused 请求执行 fail-closed 判据——仅 HTTPS 且 hostname 命中本次启动 allowlist 才 `continueRequest`,否则 `failRequest(BlockedByClient)`;无 allowlist 的 proxied 启动一律全拦。判据实现在 `proxy.ts` 的 `isBrowserProxyRequestUrlAllowedAsync`,与导航守卫共用同一套 normalize / 通配语义,两层必须同判。上面的交互级守卫是纵深防御(给调用方同步失败与 quarantine 语义),**不得**因为有请求级守卫就删掉,反之亦然。
  - **allowlist 只是名字,必须再验 DNS 应答**:命中 allowlist 不等于目标是公网。`isBrowserProxyRequestUrlAllowedAsync` 先跑同步的名字判据(HTTPS + allowlist + 字面私网/内网名),再对通过者跑 `resolvePinnedHostnameWithPolicy`,拦掉「名字公网、解析结果指向内网」这一类(`127.0.0.1.nip.io`、rebinding 应答);解析不出来也一律 fail closed。调用这个解析时**不要**把本次 allowlist 当 `hostnameAllowlist` 传进去——那个字段是精确主机豁免,会跳过这里唯一要做的私网应答检查。判定按 hostname 缓存 30s(无缓存则每条 paused 请求都要查一次 DNS;无上限则 rebinding 应答会被永久钉住),TTL 到期必须重查。
  - 残留信任:以上验的是**本机**的解析结果。explicit proxy 自己还会再解析一次,所以带 split-horizon DNS 的代理仍可把 allowlist 内的公网名映射到只有它够得到的地址。这是把出网委托给运营者选定代理的固有代价——也正是导航守卫在 proxied 模式下坚持要求显式 allowlist、而不肯只靠解析结果的原因。
  - 已知边界:CDP `Fetch` **不拦截 WebSocket 握手**,故 WS 出网不由请求级守卫判定,而是由启动 PAC 兜底——Chrome 把 `ws:`/`wss:` 原样交给 PAC(已对 Chrome 151 实测),因此 PAC 必须显式放行 `wss://`(否则 allowlist 内站点的实时功能全断,且没有任何后续层能救回),并继续拦掉明文 `ws://`。改动 PAC 的 scheme 判据时**必须同时想清楚 WS**:这是唯一在管它的地方。
  - **PAC 必须自己验 DNS 应答**:pre-attach 窗口和 WSS 都看不见 CDP 闸门,所以 PAC 在 hostname 命中 allowlist 之后还要 `dnsResolve` + `isInNet`(Netscape PAC / Chromium 实现,IPv4-only;解析失败 fail closed)。私网/特殊用途 IPv4 与 IPv6 loopback/link-local 字面量一律不可达指令;198.18.0.0/15 豁免以对齐 `allowRfc2544BenchmarkRange`。残留信任与 CDP 层相同:验的是本机解析,explicit proxy 自己还会再解析一次。
- Settings 的“打开 Agent 专用浏览器”必须先读 `status`:已运行时只聚焦现有标签页,不能用无 `proxyServer` 的 `start` 把调用方选择的代理路由误切成直连;仅在确认 stopped 后才启动直连浏览器。**例外是 `proxy.mode === 'unknown'`**(Cindy 重启后继承了上次启动的 Chrome):此时没有任何已知路由可保护,而 backend 的 unknown-route 闸门会拒掉 `tabs`/`focus`,跳过 `start` 只会让这个按钮"成功返回但什么都没发生"。`start` 是唯一能收养/替换该进程并重装请求守卫的路径,这种情况必须执行。判据只认 `unknown`——`direct` 与 `proxied` 都是已知路由,照旧不得被直连 `start` 顶掉。

## 5. UI 开关模型(设置 →「自动操作」)

设置里的「浏览器自动化目标」三选一(专用浏览器 / 侧边栏 / 我的浏览器)写 `browser-backend-settings.json` 的 `kind`,是全局默认目标;「我的浏览器」依赖声明 `browserExtension.pageControl` 的插件(见 §9「用户浏览器执行端」)。

浏览器是个 builtin plugin(id `browser`),走 `plugin-registry.ts` 的三层判定:essential → 项目级 override → 内置默认。**内置默认是开**,所以浏览器在所有项目里默认可用;设置里的开关写的是"当前项目的 override"。无项目上下文时开关变灰(`workingDir` 来自最近本地会话的内存单例,见 `renderer/state/lastWorkingDir.ts`)。

> ⚠️ **已知限制 — 项目级开关只对 Claude Code 生效,本地 Codex 不生效:** Claude Code 每个会话用真实 `workingDir` 重新求一次 `provider.isEnabled(ctx)`,所以"在 A 项目关掉浏览器"对它有效。本地 Codex 不行——`codexEnvironment.ts` 在**首次 codex spawn** 时就用 `workingDir: ''` 的全局空 ctx 求值一次 `provider.isEnabled(ctx)`(见 `doStart` 里 `serverFactories` 那段),空 `workingDir` 命中不到任何项目级 override、回落到"内置默认开"那一档,并且**冻结**、之后不再 per-session 重判。`ctx.getSessionContext` 虽然在 tool-call 时能拿到真实 `workingDir`,但 gate 不消费它。所以本地 Codex 永远把浏览器当"开",项目级关闭被无视。**TODO:** 在 codex tool-call 时按真实 `workingDir` 重新 gate(而非进程级一次性求值),才能让本地 Codex 也尊重项目级开关。修这块属于敏感的 codex bridge,改前先确认。

## 6. 产品中性(硬约束)

"OpenClaw" / 🦞 **不得出现在任何产品可见处**:Chrome profile UI、日志、报错文案、喂 agent 的 rules、Settings、i18n。
- `browser-managed-config.ts` 里 `MANAGED_DRIVER = 'openclaw'` 是 vendored 要求的**内部 enum 值**,从不进入用户可见面,保留即可。
- 上游名**只允许**出现在:`_generated/**`、`upstream/**` 元数据、`scripts/browser-runtime/sync.mjs`、以及 shim 内部实现细节。改动后用 `grep -ri "openclaw\|🦞" <产品可见路径>` 自查。

## 7. agent 暴露面(Claude / Codex)

- **Claude Code**:`cindy_browser` provider 经 `toClaudeSdkConfig` 直接以进程内 SDK McpServer 暴露。
- **本地 Codex**:`apps/desktop/src/main/mcp-integrations/codexEnvironment.ts` 把所有 lizi provider(含 browser)架到一个 HTTP bridge,`-c mcp_servers.cindy_browser.url=...` 注入。调同一个进程内 server / 同一个 runtime / **同一份持久 profile**——Claude 登录过的站,Codex 也是登录态。⚠️ 但 provider 的 `isEnabled` gate 在首次 spawn 时用空 `workingDir` 一次性求值并冻结,所以**项目级浏览器开关对本地 Codex 不生效**(见 §5 的已知限制)。
- **远端 Codex**:`packages/maker-core/src/agents/codex/index.ts` 明确不支持 lizi MCP 桥接,远端只用 codex 自带 + 远端用户配置的 MCP。浏览器(及所有 `lizi_*`)拿不到。

## 8. 跟随上游更新

```bash
pnpm sync:browser-runtime                 # = node scripts/browser-runtime/sync.mjs
pnpm --filter @cindy/browser-control-runtime build   # tsc --noEmit, 暴露 shim 缺口
pnpm --filter @cindy/browser-control-runtime test    # 契约 + SSRF guard
```

- 版本锁:`upstream/browser-runtime.lock.json`(pinned commit + fs-safe 版本 + content hash)。
- `_generated/**` 整体重生成,**永不手改**;要改行为改 `src/shim/*` 或 `sync.mjs`(vendor 集合 / import 重写 / `LOCAL_PATCHES`)。chip `displayName` 就是这种 LOCAL_PATCH,下次 sync 会按 `sync.mjs` 重新打上。
- shim 导出契约在 `upstream/shim-spec.md`;sync 后若多出新的 `openclaw/plugin-sdk/*` import,补对应 shim。
- 安全:SSRF / 路径包含的**决策逻辑是 vendored 的**,`src/shim/ssrf-runtime.ts` 只重写了组合这些原语的 fetch 外壳;`ssrf-guard.test.ts` 断言拦截 cloud-metadata / 私网 IP 的"牙齿"还在,削弱会挂 CI。
- 同步后回归一遍 §4 的坑(尤其 #1 配置应用、#3 cdpPort),再跑 `runtime-config-application.test.ts` + @cindy/mcps browser 测试 + desktop `browserAvailability` 测试。

## 9. 提效能力(network / extract / recipe / sitemap)

在"自启动 Chrome + CDP"之上加的一层"高效原语 + 站点知识",目标是把盲探的 token/步数打下来。生成层行为通过 `sync.mjs` 的 LOCAL_PATCH 保留，禁止手改 `_generated/`。

- **标签页别名**：`act` 路由在选择目标页后，经 `shim/browser-action-targets.ts` 将顶层及嵌套动作的同一别名换成真实 ID；不同目标仍拒绝。不能拿 label 与真实 ID 直接比较，否则工具推荐的 label 会在 click/wait 时误报不一致。
- **本机大文件**：Playwright `connectOverCDP` 只有在既有 runtime state 证明该端点属于本进程启动且未退出的 Chrome、连接端点仍匹配同一 loopback 地址时才传 `isLocal:true`。复用 Playwright 本地路径上传，避免错误触发远程传输的 50 MB 限制；远程、attach-only 和仅 loopback 但没有托管进程证据的连接不启用。路径校验及交互导航守卫不变。连接判定见 `shim/cdp-locality.ts`。
- **`afterSnapshot`（L2 MCP）**：`act`（不含 close）/ `open` / `navigate` / `upload` 可选择一次返回动作与后置快照，默认 compact、正文 4000 字符，支持 selector/frame 局部读取（自动用 role refs）。真实 Google Play 验证发现底层 role snapshot 忽略 maxChars，因此 L2 额外限制正文并移除截断部分的 refs，返回 truncated 提示；refs 等元数据不计入正文预算。不带参数的旧调用保持原行为；后置读失败保留动作成功，模型只能补读、不能重放写操作。沿用登录墙提示和代输入后的读取限制，不增加重试、缓存或持久状态。后置快照不保证 SPA 已加载完，缺少验收内容仍须等待后补读。
- **历史复现对照**：`node --import tsx scripts/browser-history-replay.mjs --mode=baseline|optimized --out=<报告路径>`。使用隔离真实 Chrome 和本地重建页面，覆盖 Google Play/AWS 历史请求形状、64 MB/2 GB 文件选择回读及问卷步骤。baseline 需在修改前执行，optimized 在修改后执行；只切换 mode 不代表切换产品版本。比较结果字符数、模型侧工具调用次数和操作结果，不把它说成真实商店重发布、模型 token/缓存率或线上耗时对比。
- **实际页面对照**：`scripts/browser-live-history-compare.mjs` 按 `--source-root` 加载指定 checkout 的真实 MCP/runtime，用 attach-only 连接已授权的 Cindy 专用浏览器，不启停 Chrome 或复制登录态。页面计划中的 role/name/href/selector 必须来自当次侦察；每步校验 URL 与实际业务信息，加载未完成的等待和补读计入指标。登录、重置起始页面、独立 alias 探测不计入流程；原始步骤与结果落到显式 `--out` 路径。只用于已授权的只读导航，不把线上提交、上传或发布塞进比较计划。

- **`requests` / `responseBody`(L1 runtime)**:接的是 vendored **已存在但原先没接线**的两条路由(`GET /requests`、`POST /response/body`,见 `_generated/.../pw-tools-core.activity.ts` / `pw-tools-core.responses.ts`)。runtime 复用 per-page 自动捕获缓冲(上限 500、page 关闭自动清),`runtime.ts` 的 `planDispatch` 加两个 case 即可,无新监听、无泄漏。语义:很多页面背后是 JSON API,读接口比扒 DOM 又稳又省。`responseBody` 在 chrome-mcp 接管态返 501,但默认 managed profile 不触发。
- **`extract`(L2 MCP,`extract.ts`)**:字段契约和纯函数 `buildExtractFnSource(spec)` 由 runtime 的 `dom-read.ts` 共享，选择器一律经 `JSON.stringify` 注入。直接 extract 和快照后的固定登录墙检测携带内部 `domRead` 结构；CDP 路径在隔离世界执行固定读取，避免网页改写 DOM 方法产生副作用，省去通用交互的 250 ms 延迟。仍检查 evaluate 开关、读取前后导航策略和页面 URL，不授予跨域访问。任意调用方 `fn` 不参与此路径；普通 evaluate、点击和含 guard 的配方保持原守卫。旧 runtime、嵌入式和 chrome-mcp 后端继续执行同时传入的 `fn`，没有新增模型可用的只读标志或工具 action。非法选择器仍返回 `{ok:false, error, hint}`，MCP 预检含 `@` 的误用并提示正确格式，不加 `@attr` 语法糖。隔离世界、登录 iframe 和守卫的真实 Chrome 回归：`node --import tsx scripts/browser-dom-read-live-check.mjs`，另加 `--evaluate-disabled` 验证关闭执行时仍拒绝读取。
- **`recipe` / `siteguide`(L2 MCP)**:`recipe-loader.ts`(`parseRecipes`/`parseSiteGuides` 纯函数 + `loadRecipes`/`loadSiteGuides` 用 `import.meta.glob('./recipes/*/{recipe,siteguide}.json',{query:'?raw',eager:true})` 打包)+ `recipe-runner.ts`(`runRecipe(recipe,inputs,{call})` 纯执行器,注入 `call` 可单测)。数据在 `packages/lizi-mcps/src/browser/recipes/<site>/`。**交互步(click/type/select)直接用稳定 CSS `selector`**——vendored `act` 对 `SELECTOR_ALLOWED_KINDS`(click/type/select/hover/wait)支持 selector 直传,**无需 snapshot→ref**,所以配方不写死 ref、跨会话不腐烂(`fill` 是 ref-only,配方用 `type` 输入文本)。registry 懒加载(首次 recipe/siteguide 调用才解析,坏配方不拖垮整个工具)。`siteguide` **按需 action 拉取**,不进常驻 rules,保持缓存前缀小。**命名 `siteguide` 而非 `sitemap`**:避免和网站自己的 `/sitemap.xml` 撞概念(实测中模型会把 `sitemap` 误解成去抓 sitemap.xml)。
- **配方分层 + 自我成长(L1 内置 + L2 用户,rule 20)**:配方/指南是"可成长"的——内置 L1(随 app 版本发布)+ 用户本地 L2(`userData/browser-recipes/<site>/`)按 **recipe id / siteguide site 整条覆盖**合并,provenance 三态 `builtin`/`user`/`overridden`(`recipe-loader.ts` 的纯函数 `mergeRecipes`/`mergeSiteGuides`)。**恢复默认 = 删 L2 该站文件**(回落 L1,不写快照)。
  - **解耦**:`@cindy/mcps` 不碰 fs/electron;host 经 `BrowserMcpDeps.getUserRecipes?`(读)/`saveUserRecipe?`(写)注入。host 侧在 `apps/desktop/src/main/browser-recipes/{loader,writer}.ts`(蓝本 `local-themes/{loader,writer}`),loader 扫盘 + 调 @cindy/mcps `parseRecipes` + 算 `version` 内容指纹。
  - **缓存失效靠 version**:`tools.ts` 的 registry 按 L2 `version`(内容指纹)缓存;`saveRecipe` 写盘后内容变 → version 变 → 下次任意会话重新 merge(跨 per-session server 实例也一致)。
  - **`saveRecipe` action**:agent/用户把配方写进 L2(先 `RecipeSchema` 代码校验 draft,坏的 teach-via-error)。配套 **`recipe-author.md`**(按需 rule)教 agent 用我们 schema 写配方(recon→选策略→发现接口→鉴权→snapshot 验选择器→跑一遍验证→saveRecipe)。
  - **`evaluate` 配方步(取数策略)**:`RecipeStepSchema` 的 `evaluate` 跑一段页面内函数表达式源码(可 async,Playwright 路径会 await,见 `pw-tools-core.interactions.ts` 的 `result.then` 分支),映射到 `act:evaluate`、返回值在 `result.data.result`。这是 agent 本就能用 `act:evaluate` 直接做的事,配方只是能表达它了——**无新增能力面/风险**。两类取数:**public** = `navigate` 到接口 URL + `extract {body}`(公开 GET,如 HN/SO/devto/arxiv/wikipedia);**cookie/反爬** = `navigate` 到主域 + `evaluate` 内同源 `fetch(path,{credentials:'include'})`(带登录 cookie、不被反爬挡,如 Reddit)。
  - **license/原创 + 交叉验证**:配方与 author 指引均**原创**(我们 schema)。端点/参数/选择器/登录策略这类**不可版权化的站点客观事实**,以 `@jackwener/opencli`(npm,Apache-2.0,本机 `~/.opencli` → 全局包 `dist/`)的 adapter 为事实参照做**交叉验证**(它的 `Strategy` PUBLIC/COOKIE/HEADER/INTERCEPT/UI 与 YAML pipeline 给出了各站的权威端点),但**绝不转录它的代码/数据结构**,只把核对过的事实用我们 schema 重写。产品可见面不出现上游/OpenCLI 名。
  - **配方现状(~54 站,三类)**:**① 公开 API/feed**(navigate+extract,无登录,live-verify 21/22 PASS):hn/npm/pypi/mdn/crates/wikipedia/arxiv/stackoverflow/hf/coingecko/devto/pubmed/lobsters/v2ex/steam/yahoo-finance/bbc/producthunt/bluesky/36kr/sinafinance + 交互 demo(books/scrapethissite)。**② cookie/内部 API**(navigate 主域 + `evaluate` 同源 fetch、交叉验证 opencli 端点、**无法 headless 验证、需登录态**):reddit/bilibili/weibo/zhihu/xueqiu/zsxq/jike/tieba/linux-do/weread/douyin/smzdm/sinablog/twitter(x.com)/instagram/medium/substack/reuters/youtube/pixiv/barchart/imdb/jd/coupang/ctrip/xiaoyuzhou/**linkedin(Voyager,csrf 取自 JSESSIONID,仅职位搜索、封号风险)**。**③ 纯 DOM 扒取**(无内部 API,`evaluate` 轮询/滚动后扒渲染 DOM,选择器易随改版烂、需登录态、无法 headless 验证):**douban / xiaohongshu(API 要 x-s 签名,绕开走 DOM)/ facebook**。fix 范例:**lobsters** 用 feed 端点(opencli 证明无 search.json);**reddit** navigate 主域 + `evaluate` cookie fetch。第 ③ 类是最脆的一档——能登录态访问时优先让 agent 现场 snapshot+extract,配方失效会快速失败并回退。
  - **已 SKIP(浏览器原语真表达不了,故意不收)**:spotify(OAuth bearer token,要建开发者 app + 回调)、grok(AI 对话 UI、无读接口)、**apple-podcasts(iTunes Search API 带 `content-disposition: attachment` 强制下载 + 无 CORS + 根域跨域重定向,server-side fetch 才行)**。教训:有些公开 API 在浏览器里取不到(下载头 / CORS / 跨域重定向)——opencli 靠 Node fetch(`browser:false`)绕过,我们是 browser-only;若未来要覆盖这类,需加一个 host 侧 server-fetch step(目前不做)。**「纯 DOM 站(douban/facebook 等)做不做配方」是质量取舍,不是能力边界**:浏览器永远能访问它们(渲染后读 DOM),配方只是把高频流程固化的加速器。
  - **live 集成检查**:`scripts/browser-live-verify.mjs` 跑交互配方 + network + 公开波(headless)+ reddit(期望 REVIEW)。登录波只能 app 内登录后人测。
- **rules**:`browser-workflow.md` 的「Token 效率」给出选路阶梯(配方 → 接口 → extract → snapshot → screenshot)+ action 速查表新增这些 action。固定文本、不随站点增减,经 `list_tools` 下发、不进 system 段(规则 11),缓存安全。
- **评测**:`scripts/browser-capability-benchmark.mjs`(`pnpm benchmark:browser`)像 `smoke.mjs` 一样**独立 headless** 驱动 runtime,在 demo 站量化 snapshot vs extract 的 payload 字符数(≈token)下降。完整 agent 会话 cache-hit-rate 改前/改后对比仍是 app 内手测(规则 10)。
- **live 集成检查**:`scripts/browser-live-verify.mjs`(`node --import tsx`)实跑交互配方(scrapethissite type+submit+extract)+ network(requests→responseBody)。`loadRecipes()` 的 `import.meta.glob` 只在 vite 下有效,脚本里用 `fs` 读配方喂纯函数 `parseRecipes` 绕开。
- ⚠️ **`responseBody` 是"等待下一个匹配响应"语义**(`pw-tools-core.responses.ts`:`page.on("response")` + 20s 超时),**不读历史**。顺序工具调用的 agent 很难"先 arm 再触发",所以读 GET JSON 接口的可靠姿势是**直接 navigate 到该 URL + extract/evaluate 读 body**;`requests` 才是读已发生请求清单的那个(buffered)。rules 已据此修正(实测踩过:navigate 后再 responseBody 会"not found")。

> 加新 action 改了 `browser` 工具 schema → 会话启动一次性注册(`maker-core/.../claude-code/index.ts:713`),一次性失效缓存前缀、稳态不降;按规则 10 实测。新增 action 要两端同步:runtime `types.ts` 的 `BrowserControlAction` ⇄ `tools.ts` 的 `ACTIONS`(exhaustive switch 会强制对齐)。

### 固定 DOM 读取的生命周期边界（2026-10-27）

- 生成提取函数时，在 JSON 引号转义之外，对 `<`、`>` 和 U+2028/U+2029 做 JavaScript 字面量转义；参数还原为原值，避免脚本分隔符混入生成源码。保持 `Runtime.evaluate` 的浏览器原生执行超时及宿主总时限。
- 无 guard 的配方 extract 与直接 extract 使用相同结构化读取。含 guard 的配方合并身份校验与提取后，必须删除 `domRead` 元数据，保持普通 evaluate 路径，避免 runtime 忽略合并函数而绕过 guard。
- 读取沿用已有弹窗中断信号，并给 CDP 命令设置总时限。弹窗期间 Chrome 可能暂停 detach：及时返回 `blockedByDialog`，原 scoped session 的 finally 在 Chrome 恢复后完成释放，不新增连接缓存或重试。
- 读取前后的主 frame `loaderId` 必须一致，防止同网址刷新后返回旧文档的结果；页面 URL 与导航策略检查仍保留。同网址内的动态内容没有通用“已加载”判据，调用方仍需等待真实业务文字或元素。
- `scripts/browser-dom-read-live-check.mjs` 包含真实弹窗、同网址刷新、慢加载与连续 500 次读取检查。资源样本在垃圾回收后读取页面 JS heap、命名隔离世界数量和 CDP session 释放情况；不等同于长时间整进程内存保证。

### 配方按使用维护与等待条件（2026-10-23）

- `recipe` 支持 `site + recipeDraft` 内存试跑；`saveRecipe` 通常接受同一 MCP 会话已通过验证的相同内容与 profile。声明 read 且仅含 navigate、无 fn 的 wait、extract、requests、responseBody 的新流程可用 `deferValidation:true` 保存 candidate（不能覆盖已有 id）。下一次真实执行且 guard/expect 全部通过后仅返回 verified、保留会话内凭证；沿用显式 saveRecipe 启用，不重复试跑。候选执行成功或失败都不回写旧定义，避免覆盖其它任务的新修订；失败只暂停本任务，下个任务仍须验证。不新增锁或版本更新协议。交互、任意脚本和 adapter 须当次真实操作验证，不能只信 access 标签。保存、发现、执行旧 candidate 共用 `deferredRecipeIssue` 判据；不承诺远端 GET 没有业务副作用，现有逐次审批仍适用。状态写入失败保留本次执行成功，不能重放。active 不证明未测参数组合。正常检查不请求模型，不定时后台刷新；失败交给当前任务模型观察、同 id 一轮修订，失败回普通操作。修复预算为会话内状态，MCP 会话重建后重新计数；已启用或旧配方沿用原有持久暂停，跨重启保留。
- 新保存配方的交互/读取步骤须有完整 URL 和可选唯一可见 CSS 元素/文本 `guard`；末步 `expect` 检查数量、必需顶层字段与业务值。extract 将 guard 与读取合成同一次 evaluate；写动作前独立 guard，不能把它当事务或幂等保证。工具不重放步骤，后置失败须先核对写入是否已成功。
- 本地每站 `recipes/<id 的 SHA-256>.json` 支持多个流程，原子替换复用 Desktop 工具；loader 兼容 `recipe.json`、新文件优先。旧配方保留执行兼容，实际失败后暂停；新建/修订必须经过新验证。失败不把候选覆盖到正式配方。跨任务并发修改同一配方仍是最后写入优先，不新增锁/版本管理系统。
- `wait.fn` 补丁在 `sync.mjs`：host 只编译函数，页面执行；传真实 function 给 `waitForFunction`，避免函数源码被当 truthy、重复 eval 被 Trusted Types 拦截。timeout 放第三参数。异步 predicate 明确拒绝，避免 Promise 假成功；evaluate 仍支持 async。
- 验证入口：`recipe-runner.test.ts`、`browserMcpServer.test.ts`、Desktop browser-recipes tests、`interaction-proxy-policy.test.ts`；真实只读对照 `scripts/browser-live-recipe-compare.mjs` 的 `guarded` 模式与 `--maintenance-checks=true`。宿主运行版不会因源码修改自动更新。

### 经验缓存与按需学习（2026-10-27）

- Desktop `resolveProfile` 先把省略值解析为实际 `Cindy` / `Cindy-real` 或嵌入端唯一 `rsb`；发现、试跑、保存、执行与补读检查共用该值，不能把空字符串当实际身份。显式 profile 和解析后的默认 profile 等价，旧配方不新增隐式身份限定。
- `getBackendScope` 只读复用 controller 的既有 transition Promise 与 router 的当前后端引用，不新增计数器、锁或队列。`setKind`、reset、恢复、dispose 和登录复用 setter 共用 `runLifecycle`，按 controller → profile 的顺序复用既有队列；每次受理和 resolve/reject 后更换 Promise 引用，结算时保留整条后续队列，不让同名 profile 关闭/重开或排队期间生成的证据复活。普通页面调用不走生命周期入口。scope 变化使会话原文、发现缓存、未完成观察与试跑凭证失效；异步预检后和结果返回时再次核对。动作已成功时保留成功，身份变化后的失败不误标配方过时，不重放。
- `open/navigate` 随结果返回最多三条站点配方候选，可用 `intent` 进行本地词匹配；匹配仅建议，不执行。域名按边界匹配，profile 不匹配或 suspended 不建议；同任务同站点/意图/目录版本不重复提示。目录内容变化后重新发现。`siteguide(site,intent)` 支持主动窄查询，旧完整目录接口保留。
- `list_tools` 仅加载通用工作流，`recipeHelp` 才提供完整编写手册。当前 Agent 结合已完成步骤整理，不另起后台模型、不扫描完整聊天。重复形状观察仅留动作枚举和站点，第二次才提示考虑学习；这不是业务成功证明，不能自动猜参数或自动执行配方。
- 流程由成功导航开始，按 tab/profile 分开，第一次成功 extract/evaluate 结束；错误、敏感页、配方执行和后端切换清除未完成观察。只作为廉价学习线索，不完整覆盖含多次读取或跨站导航的业务流程。持久结构观察与现有配方共用站点目录，具体边界见 credentials-and-local-storage.md。
- 大结果超过 16 Ki 字符时给确定性结构样例，完整 JSON 保留当前会话最近四份（单份最多 200 万字符），通过 `readResult` 分段读；超上限沿用明确截断。摘要不授权猜测省略的事实或 ref。原文引用沿用来源页的代输入保护，过期必须只读补取，不能重放写操作。输出重复、空字段、HTML 只给 advisory。
- 内置配方仍走现有随应用分发的 L1 目录，个人 L2 覆盖保留；不自动上传个人经验。`itch-search` 是公开网页人工验证后加入的通用例子。
- 实现：L2 `experience.ts` / `result-cache.ts` / `tools.ts`，Desktop `browser-recipes/experience.ts`；回归使用真实 MCP 入口与既有 writer 测试。模型用量须与工具文本计量分开，不能把执行器没有新增模型调用说成整个任务零 token。

### 用户浏览器执行端（2026-10-27）

- 第三个 `BackendKind` `user-browser`:`apps/desktop/src/main/mcp-integrations/browser-backend/user-browser-backend.ts` 把 `BrowserControlRequest` 翻译成随包浏览器扩展的页面作业,经 `cindy-brain/browserExtensionSlot.ts` 持有的桥接(`main/browser-extension/bridge.ts`,从 Cindy Chrome 插件的接线进程原样迁入,线协议 `cindy-browser-extension/3` 不变,已装扩展无需更新)投递到用户正在使用的 Chrome / Edge。
- 设置 →「自动操作」三选一:专用浏览器(默认)/ 侧边栏 / 我的浏览器;选哪一个是**默认**目标,Agent 的 `setBackend` 仍是同一个全局持久选择。没有声明 `browserExtension.pageControl` 的插件时该目标 `status.ready === false`,健康面板报 `extension-disconnected`,不提供恢复按钮。
- 能力边界由扩展版本决定(`USER_BROWSER_PARITY_VERSION`,当前 0.4.43):
  - 0.4.43 起与专用浏览器对齐:截图(只限可视区域)、evaluate、requests、上传(超过约 30 MB 由 0.4.61 起分块,最大 1 GB)、对话框、console、focus、关闭、坐标与拖拽可用;PDF、整页/元素/后台标签页截图和站点配方的协议会话需要 Chrome 调试接口(`chrome.debugger`),而 Chrome 不允许把它声明为可选权限(`chrome.permissions.request` 直接拒绝,2026-11-01 实测),发布版扩展没有它,能力表如实报 `pdf: false`、`rawProtocol: false`。不要恢复「首次用到时弹授权页」的流程。
  - 更旧的扩展只有基础能力(tabs / open / navigate / snapshot / extract / act),由 `deps.backendCapabilities()`(`userBrowserCapabilities`)让 MCP 层在派发前拒绝其余动作,错误文案要求模型告知用户而不是自行切换。没有任何连接时按完整能力报,具体断开由后端按作业报告。
  - extract 与登录墙检测走 PR #7432 的声明式 `domRead`,不需要任意脚本。
- 寻址:新版扩展(≥ 0.4.43)按 tabId 寻址,后端维护 targetId ↔ {连接, 浏览器启动标识, tabId, url};targetId 带启动标识,浏览器重启后旧句柄不再解析。旧版扩展仍按精确 URL 寻址:作业前用 `tabs` 核对,URL 变化报 `PAGE_CHANGED` 并刷新记录,不猜新页。
- 没有站点名单(2026-10-30 取消,取代 2026-10-28 的名单口径):读与交互对本机、私网和公网网站一视同仁。线上 `policy` 字段只为旧端兼容、恒为「全部允许」,`setPolicy` 应答但不生效;宿主不缓存也不等待插件策略,配对缓存只存已配对的浏览器。作业在桥接处只校验动作与无凭证 http(s) 地址。`cindy_browser` 的免审批前提由 `setBackend user-browser` 与 `upload` 的逐次任务审批(询问档问用户、自动档审核、完全访问放行)和任务权限档位承担,不再有站点层兜底。
- 回归:`browser-extension/__tests__/bridge.test.ts`(协议)、`cindy-brain/__tests__/browserExtensionSlot.test.ts`(槽)、`browser-backend/__tests__/user-browser-backend.test.ts`(翻译)、`lizi-mcps` 的 capability gating 用例;真实 Chrome 验收用 Google Play 发包案例与插件翻译。

## 10. 相关文档

- `README.md` — runtime 包速览 + 安全说明(本目录上一级)。
- `shim-spec.md` — 每个 shim 必须提供的具名导出。
- `STATUS.md` — 交付现状。
- `BUILD-PLAN.md` — 历史设计笔记(vendoring 引擎的最初规划,仅供溯源)。
