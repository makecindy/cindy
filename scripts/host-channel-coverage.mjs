#!/usr/bin/env node
import { checkDeviceInvokeOwnership, deviceInvokeRules } from './host-device-invoke-ownership.mjs';
import fs from 'node:fs';
import { DOC_REL_PATH, DEBT_BASELINE_REL_PATH, reconcileShards, replaceFile } from './host-channel-shards.mjs';
import { checkHostDeviceRegistrations, checkRegisteredOwners } from './host-device-link-coverage.mjs';
import { invokeOwnership, checkInvokeOwnership, deviceRouteFiles } from './host-channel-ownership.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { hasDynamicRegistration, isReceiverWrapper, receiverScope, receiverUse } from './host-channel-receiver.mts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopRoot = path.join(repoRoot, 'apps/desktop');
const mainRoot = path.join(desktopRoot, 'src/main');
const desktopRequire = createRequire(path.join(desktopRoot, 'package.json'));
const ts = desktopRequire('typescript');

export { DOC_REL_PATH, DEBT_BASELINE_REL_PATH };
export const USAGE_REL_PATH = 'docs/host/evidence/channel-usage-mock-tour.json';
export const CLIENT_USAGE_REL_PATH = 'docs/host/evidence/channel-usage-client-login.json';

const CINDY_MAKE_FEATURE_REL_PATH = 'packages/maker-shared/src/cindyMakeFeature.ts';
const CINDY_MAKE_DISABLED = /^export const CINDY_MAKE_ENABLED = false;$/m
  .test(fs.readFileSync(path.join(repoRoot, CINDY_MAKE_FEATURE_REL_PATH), 'utf8'));
const CINDY_MAKE_GATED_INVOKES = [
  'cancel-cindy-make-source', 'cancel-cindy-make-task', 'cindy-make-contribution', 'cindy-make-history',
  'cindy-make-history-action', 'cindy-make-history-build', 'cindy-make-history-cancel-build',
  'cindy-make-personal-remote', 'cindy-make-sync', 'cindy-make-test', 'cindy-versions-action', 'cindy-versions-state',
  'get-cindy-make-settings', 'get-cindy-make-source-status', 'get-cindy-make-state', 'manage-cindy-make-task',
  'open-cindy-make-source-dir', 'open-cindy-make-tools-dir', 'start-cindy-make-task',
];

const DEVICE_LINK_DESKTOP_REASON = '过渡期：设备身份、目录、设置和远控界面随 Desktop；Host 以独立身份在线承担其任务的跨端能力。两端以不同设备 ID 同时在同一账号目录在线时，其他设备可能显示两条记录。最终由单一 Host 代表这台电脑，Desktop 作为控制端';

export const OWNERSHIP_RULES = [
  ...invokeOwnership,
  ...deviceInvokeRules,
  {
    owner: 'B', kind: 'invoke', onlyModule: 'git-review/ipc.ts',
    channel: /^git-review:(preview-local-merge|local-merge)$/,
    reason: '本机桌面任务工作树与本地分支间的快进预览与执行，Host 客户端明确拒绝，设备链路不转发',
  },
  {
    owner: 'B', kind: 'invoke', onlyModule: 'worktree/index.ts',
    channel: /^worktree:repository-trust$/,
    reason: '信任其他系统账号的仓库须由本机窗口里的用户当面确认',
  },
  {
    owner: 'B', reason: '本机供电不足时在桌面窗口提示 Agent 已放慢，并由窗口里的用户恢复原速', kind: 'invoke',
    onlyModule: 'resource-governor/ipc.desktop.ts', channel: /^agent-power-notice:request$/,
  },
  {
    owner: 'B', reason: '可信桌面窗口撤销本机失败的待切换意图，不改生效路由或输入队列',
    kind: 'invoke', onlyModule: 'maker-ipc/register.ts',
    channel: /^maker:withdraw-failed-agent-switch$/,
  },
  {
    owner: 'B', reason: '桌面窗口创建成员前按当前账号请求名称建议，不读取任务正文或写入会话',
    kind: 'invoke', onlyModule: 'maker-ipc/orcaWorkerLabelIpc.desktop.ts',
    channel: /^orca:suggest-worker-labels$/,
  },
  {
    owner: 'W', reason: '可信窗口回执会话模型偏好的准备与保存结果', kind: 'event',
    onlyModule: 'host-platform/session-model-preference.desktop.ts', channel: /^maker:sync-session-model-pref$/,
  },
  {
    owner: 'B', reason: DEVICE_LINK_DESKTOP_REASON, kind: 'invoke', onlyModule: 'device-link/ipc.ts',
    channel: /^plugin-oauth:(assist|device-code|submit-connection|submit-secret|submit-input|open-input-picture|answer-input-picture)$/,
  },
  {
    owner: 'B', reason: DEVICE_LINK_DESKTOP_REASON, kind: 'invoke', onlyModule: 'device-link/directLink.ts',
    channel: /^(agent-net-rtc:host:event|direct-link:host:(event|register))$/,
  },
  {
    owner: 'B', reason: DEVICE_LINK_DESKTOP_REASON, kind: 'invoke', onlyModule: 'device-link/filePeer.ts',
    channel: /^file-peer:host:(register|invoke|read|write|reply|closed)$/,
  },
  {
    owner: 'B', reason: '未打包的 Desktop 注册本机插件开发调试入口', kind: 'invoke',
    onlyModule: 'cindy-brain/index.ts', developmentOnly: true, channel: /^ghosts:dev-runtime$/,
  },
  {
    owner: 'B',
    reason: '桌面内嵌插件逻辑页（ghostPreload）内部探活与消息管道；客户端附着模式拒绝该管道，Host 进程内经 Chromium 沙箱 __cindyPluginRequest(ping/send) 承担',
    kind: 'invoke', onlyModule: 'cindy-brain/index.ts', embeddedPluginPipeOnly: true, channel: /^ghost-pipe:(ping|send)$/,
  },
  { owner: 'W', reason: '当前可信窗口的浏览器标签与桌面窗口目录', channel: /^maker:at-context:list$/ },
  { owner: 'W', reason: '可信窗口按账号和端点读写对话展示缓存', channel: /^maker:chat:display-cache$/ },
  { owner: 'C', sub: 'two-phase', windowHalf: true, reason: '窗口一次领取桌面收到的安装文件路径，检查与安装另走插件通道', channel: /^ghosts:take-pending-install$/ },
  { owner: 'W', reason: '窗口读取本机外观设置，并向本机窗口广播当前外观', channel: /^appearance-settings:get$/ },
  { owner: 'W', reason: '受信任桌面窗口打开本机设置，不经 Host', channel: /^maker:settings:open-local$/ },
  { owner: 'W', kind: 'invoke', reason: '仅桌面本机选择和保存托管引擎目录，连接 Host 时不注册', channel: /^engine-root:(get|choose|reset)$/ },
  { owner: 'W', kind: 'invoke', reason: '仅 Windows 桌面本机选择引擎来源，连接 Host 时不注册', channel: /^engine-root:source$/ },
  { owner: 'W', kind: 'invoke', reason: '仅桌面本机卸载或安装托管 CLI 引擎，连接 Host 时不注册', channel: /^engine-root:managed-cli$/ },
  { owner: 'W', reason: '客户端登记窗口启动服务并跳过本机引擎检查，引擎就绪由 Host 管理', channel: /^check-environment$/ },
  { owner: 'W', reason: '窗口读取 Desktop 存量迁移执行进程的阶段和进度', channel: /^legacy-migration:get-state$/ },
  { owner: 'W', reason: '窗口刷新选中的本机主题，与桌面主题目录监视共用刷新器', channel: /^local-themes:list$/ },
  { owner: 'W', reason: '可信窗口发出就绪信号，由桌面启动编排接收', channel: /^app:ready-for-bot$/ },
  { owner: 'W', reason: '可信窗口按白名单解密本机凭据，不给 Host 第二个读取原始秘密的入口', channel: /^safe-storage-read$/ },
  { owner: 'C', sub: 'two-phase', windowHalf: true, reason: '窗口读取实际执行设置迁移的向导状态，进度由同一服务送回发起窗口', channel: /^setup-migration:state$/ },
  {
    owner: 'C', sub: 'two-phase', windowHalf: true, kind: 'invoke',
    reason: '原窗确认插件安装、接收进度并把迁移交给 Host（setup-migration:host-execute）；技能、插件、SSH、密钥和 Host 读取的设置由 Host 写，本窗只留本机设备设置、界面自有项和旧版 Host 的回退',
    channel: /^setup-migration:apply$/,
  },
  { owner: 'W', reason: '可信主窗在重载前后存取一次导航意图；唯一变更是本窗口的 WeakMap，不触及 Host 和共享存储', channel: /^setup-migration:reload-resume$/ },
  { owner: 'W', reason: '客户端仅在窗口进程记录用户并返回就绪，启动流程无需额外的 Host 握手', channel: /^local-db:ensure-ready$/ },
  {
    owner: 'C', sub: 'device-link',
    reason: '仅配对控制器通过 Device Link 调用，device-link.ts 注册后由 workerCollaborationCore.ts 校验并执行，无普通渲染器调用方',
    channel: /^desktop-cmd:run$/,
  },
  {
    owner: 'C', sub: 'device-link',
    reason: '远端调用由 Host 的 device-link 注册并执行',
    channel: /^maker:(session:handoff|session-in-turn|machine:status|model-catalog:read)$/,
  },
  { owner: 'legacy', reason: '旧版任务转向入口留作兼容，窗口现用 input:steer', channel: /^maker:steer$/ },
  { owner: 'legacy', reason: '预留的 MetaAgent 入口固定返回错误', channel: /^maker:run$/ },
  { owner: 'legacy', reason: '旧的桌面自定义项查询保留兼容', channel: /^maker:list-customizations$/ },
  { owner: 'legacy', reason: '旧的窗口导出入口保留本地保存对话框', channel: /^maker:export-session-html$/ },
  { owner: 'legacy', reason: '旧工作区扫描入口保留在 Desktop', channel: /^workspace:scan-(at-resources|slash-commands)$/ },
  ...(CINDY_MAKE_DISABLED ? [{
    owner: 'legacy', kind: 'invoke',
    reason: `Cindy Make 已下线：${CINDY_MAKE_FEATURE_REL_PATH} 固定 CINDY_MAKE_ENABLED = false，处理器校验发送方后先调 assertCindyMakeEnabled（cindy-make/featureGate.ts）拒绝，不触发任何读写；开关改回 true 时本条自动失效，通道回到待迁`,
    channel: new RegExp(`^app:(${CINDY_MAKE_GATED_INVOKES.join('|')})$`),
  }] : []),
  {
    owner: 'legacy', kind: 'invoke',
    reason: '预载桥无窗口调用：instance-claim 固定以 CLOUD_SETTINGS_ADMISSION_CLOSED 拒绝，instance-capacity 只读云端实例数（cloud-settings-client/onboarding.ts:129-134）；窗口用 instance-access、instance-list 等其余桥',
    channel: /^cloud-settings-client:instance-(claim|capacity)$/,
  },
  {
    owner: 'legacy', kind: 'invoke',
    reason: '预载桥无窗口调用，处理器只调云端接口、不写本机：set-anonymity 发 PATCH 作者设置（plugin-contributions/api.ts:182），delete-my-review 发 DELETE 评价（plugin-market/api.ts:283）',
    channel: /^(plugin-contributions:set-anonymity|plugin-market:delete-my-review)$/,
  },
  {
    owner: 'B', kind: 'invoke',
    reason: '独立窗口的外壳状态：只读本窗口内存中的代次与目标，或标记本窗口渲染、呈现就绪（resource-usage-window/controller.ts），不写数据',
    channel: /^(cloud-login-window:(state|presented)|device-terminal:(state|ready|presented))$/,
  },
  { owner: 'W', kind: 'invoke', reason: '窗口确认存量迁移对话框，只解开本进程等待中的迁移或清空阶段，与 get-state 同属桌面启动状态', channel: /^legacy-migration:confirm$/ },

  { owner: 'W', kind: 'invoke', reason: '外观设置页把主题另存为 ~/.cindy/themes 下的新文件（原子写、不覆盖已有文件）；主题目录只由桌面加载，Host 不读', channel: /^local-themes:write$/ },
  { owner: 'W', kind: 'invoke', reason: '外观设置页移除一套已导入的本机主题包主题，更新安装索引并仅清理无引用的包目录；主题目录只由桌面加载，Host 不读', channel: /^local-themes:remove$/ },
  { owner: 'W', kind: 'invoke', reason: '添加 SSH 主机时按窗口填写的用户、主机名与公钥路径拼出安装命令，不读写本机或 Host 状态；客户端模式也由本机窗口注册', channel: /^maker:remote-ssh:build-install-cmd-inline$/ },
  {
    owner: 'C', sub: 'two-phase', windowHalf: true, kind: 'invoke',
    reason: '窗口在访达／资源管理器打开对话或伙伴工作目录；客户端模式只注册 open，目录的读取、选择与重置已由 Host 合同承担',
    channel: /^(dialogue|buddy)-workspace:open$/,
  },
  {
    owner: 'C', sub: 'window', kind: 'invoke',
    reason: '用户在本窗口拖入或打开的本机文件：只做 stat 判断类型，或按敏感路径黑名单只读预览表格或文档，与 read-file-bytes 同一读取方式',
    channel: /^(local-db:session-share:classify-path|read-(spreadsheet|docx)-preview)$/,
  },
  { owner: 'B', reason: '窗口标注和邮件预览通过可信的桌面图片读取入口取得字节', channel: /^media:read-image-bytes$/ },
  {
    owner: 'B',
    reason: '插件 UI 提示的稍后状态随桌面进程退出清空',
    channel: /^ghosts:defer-ui-prompt$/,
  },
  {
    owner: 'B', kind: 'event',
    reason: '本机连接确认宿主在渲染进程挂载就绪的窗口本地信号，仅解除当前窗口等待中的弹窗投递，不写业务状态',
    channel: /^local-agent:confirmation:ready$/,
  },
  {
    owner: 'B',
    reason: '窗口外壳、窗口布局与多窗口',
    channel: /^(window[-:]|window$|win:|titlebar|fullscreen|toggle-fullscreen|get-fullscreen-state|get-window-maximized-state|find-in-page|page-zoom|theme:|app-menu:|app-locale:|startup-gate|maker:secondary-window:|maker:open-session-in-new-window|maker:session-drag-preview|maker:sidebar-tab-drag-preview|maker:sidebar-tab-window|sidebar-tab-window|maker:rsb-window|rsb-window|resource-usage-window|agent-island|menubar)/,
    module: /^(sidebar-tab-window|sidebarWindowExpansionIpc|right-sidebar-window|resource-usage-window|agent-island|menubar|windowMaximizedStateIpc)\b/,
  },
  {
    owner: 'B',
    reason: '窗口快捷键的本机注册、设置与通知',
    channel: /^app-shortcuts:(set-override|clear-override|reset-all|configure-wayland-global)$/,
  },
  {
    owner: 'B',
    reason: '窗口登录前读取统计同意和协议状态',
    channel: /^analytics:settings-get$/,
  },
  {
    owner: 'A',
    reason: '统计同意与协议交互留在窗口，Host 需承接账号库的撤销和上报基线',
    channel: /^analytics:(settings-set-enabled|settings-reset-enabled|consent-accept|legal-terms-accept)$/,
  },
  {
    owner: 'B',
    reason: '识别本机窗口的设备，登录前后都可读',
    channel: /^get-device-id$/,
  },
  {
    owner: 'C', sub: 'two-phase',
    reason: '远程设置导航的设备请求来自后台，实际跳转在窗口',
    channel: /^maker:settings:navigate$/,
  },
  {
    owner: 'B',
    reason: '原生对话框、剪贴板、系统外壳与通知',
    channel: /^(dialog:|show-open-directory-dialog|clipboard:|shell:|open-with:|notification:|media:copy-(png-)?to-clipboard|media:open-with-default-app|media:save-as|chat-attachment:save-as|login-item:|accessibility-support|worktree:open-multibox-ui$)/,
    module: /^(notificationService|appBadgeService|login-item-ipc|accessibility-support-ipc)\b/,
  },
  {
    owner: 'B',
    reason: '本机屏幕截取、录制、远程桌面与本机隐私权限',
    channel: /^(region-screenshot|recording-preview|recording-audio|remote-desktop|ai-virtual-display:|away-guard|local-network:)/,
    module: /^(region-screenshot|remote-desktop|remote-desktop-viewer|ai-virtual-display|local-network)\b/,
  },
  {
    owner: 'B',
    reason: '图形能力，由窗口替 Agent 执行（平台 RPC）',
    channel: /^(maker:computer|browser-backend|rsb-browser-bridge|rsb-native-popup)/,
    module: /^(rsb-browser-bridge)\b/,
  },
  {
    owner: 'W',
    reason: '窗口持有的新任务偏好，Host 经平台连接按需读取，无连接时用内置默认值',
    channel: /^desktop:cc-prefs-changed$/,
  },
  {
    owner: 'B',
    reason: '本机输入设备与语音',
    channel: /^(voice-input|voice-conversation|xbox-gamepad|worklouder-codex|codex-micro-guard|app-shortcuts:set-recording)/,
    module: /^(voice-input|voice-conversation|xbox-gamepad|worklouder-codex)\b/,
  },
  {
    owner: 'B',
    reason: 'Windows 托盘额度面板：只属于面板窗口自身的事件（就绪、绘制、尺寸与收起），只有发出事件的那个面板窗口能收到',
    channel: /^quota-tray:/,
    module: /^quota-overview\/windowsPanel\b/,
  },
  {
    owner: 'B',
    reason: '桌面安装包自身：更新、版本、日志与诊断',
    channel: /^(update-(?!relaunch:)|get-app-version|get-app-display-version-info|get-os-release|release-notes:|app:get-arm64-translation|app:open-logs-dir|crash-diagnosis|log-upload|performance-trace|renderer:log|dev:|cc:set-debug-net|deep-link:)/,
    module: /^(updateService|crash-diagnosis|log-upload|performance-trace)\b/,
  },
  {
    owner: 'B',
    reason: `${DEVICE_LINK_DESKTOP_REASON}。远控派发的安全边界待专项设计`,
    channel: /^device-link:invoke$/,
  },
  {
    owner: 'A',
    reason: 'Desktop 入口过渡期保留；客户端模式下缺 Host 鉴权转发（委托模式下 Desktop 清空本地 accessToken，请求不带 Authorization，返回 401），待 Host 代发',
    channel: /^device-link:cloud-computer-(entry|list|power|reconnect)$/,
  },
  {
    owner: 'B',
    reason: DEVICE_LINK_DESKTOP_REASON,
    channel: /^device-link:/,
  },
  {
    owner: 'C', sub: 'special',
    reason: '安全边界待专项设计：用户填写的值只交给宿主执行（input-handoff）；方案出来前不动',
    channel: /^input-handoff:/,
  },
  {
    owner: 'C', sub: 'backend',
    reason: '终端 PTY：换窗口时不能断，网页和手机也要用（优先级低，放后面批次）',
    channel: /^terminal:/,
  },
  {
    owner: 'B',
    reason: '文件浏览的远端文件缓存与目录监视：缓存只由桌面写，监视绑定发起窗口，设备分支随 Desktop；客户端模式下照常注册，SSH 请求不受理',
    channel: /^maker:file-browser:(fetch-remote|cache-put|read-cached|start-watch|stop-watch)$/,
  },
  {
    owner: 'C', sub: 'backend',
    reason: '任务范围内的文件操作：换窗口时不能断，网页和手机也要用，路径授权跟着运行时',
    channel: /^(maker:file-browser|maker:chat-file|maker:chat-folder|maker:html-preview|maker:search:|file-browser:remote-op$)/,
  },
  {
    owner: 'C', sub: 'window',
    reason: '在本机打开用户装好的另一个应用：窗口直接处理，客户端模式下照常注册',
    channel: /^companion-import:open-grok-bot$/,
  },
  {
    owner: 'C', sub: 'window',
    reason: '用户在本窗口选择或拖入的本机文件、本机进程监视：窗口直接处理，客户端模式下照常注册',
    channel: /^(fs:|read-file-bytes|read-file-for-attachment|peek-file-header|text-file:|file:thumbnail|process-monitor:(?:subscribe|unsubscribe)$)/,
    module: /^fsBrowse\b/,
  },
  {
    owner: 'C', sub: 'two-phase',
    reason: '弹出系统选择框后写入后台数据：选择在窗口，结果归后台',
    channel: /(^|:)(choose|pick)([A-Z-]|$)/,
  },
  {
    owner: 'C', sub: 'two-phase',
    reason: '在访达／资源管理器或系统浏览器里打开后台持有的内容',
    channel: /(:|-)(open-dir|reveal)$|:open-[a-z-]*-dir(ectory)?$|^billing:open-/,
  },
  {
    owner: 'R',
    reason: '主进程向界面要数据的回执协议：数据在界面本地存储，Host 要用需经窗口往返，先不排期',
    channel: /(^|:)(host-ready|host-reply|host-changed)$|^app-preferences:reply$/,
  },
  {
    owner: 'W',
    reason: '窗口本地设置：窗口直接读写同一份 profile 文件，不经 Host',
    channel: /^sidebar-settings:/,
  },
  {
    owner: 'A',
    reason: '升级与交接（归交接任务：它留在原工作区的升级流程）',
    channel: /^update-relaunch:/,
  },
  {
    owner: 'A',
    reason: 'Agent 浏览器：客户端模式下归 Host 的浏览器运行时（窗口再开一个会争用同一个 Chrome 用户目录）',
    channel: /^maker:browser:/,
  },
  { owner: 'W', reason: '窗口斜杠命令目录与界面动作', channel: /^maker:(list-desktop-commands|execute-desktop-command|desktop-command-triggered)$/ },
  { owner: 'A', reason: '任务、消息与输入队列', channel: /^(local-db:(sessions|messages|history|session-share|session-import|right-sidebar-tabs|recent-workdirs|subagent-runs|conversations|task-tags|project-aliases|ensure-ready|maintenance)|maker:(session|input|send|steer|create-session|close-session|abort-session|fork|rewind|compact|message|get-session|navigate-session|side-chat|goal|turn-change|persist-turn|working-status|any-session|export-session|generate-title|regenerate-title|auto-title|predict-prompt|switch-session-agent|write-plan-file|images|get-context|set-))/ },
  { owner: 'A', reason: '自动化', channel: /^maker:schedule/ },
  { owner: 'A', reason: 'Orca', channel: /^(maker:(orca|worker|team|mark-orca|sync-worker)|local-db:orca)/ },
  { owner: 'A', reason: '伙伴与 IM', channel: /^(maker:(bot|companion|im-)|local-db:bots|binding:|botImConnection|telegramBot|wechatBot|feishuBot|discordBot|dingtalkBot|wecomBot|wecomGroupNotification|desktop:cc-prefs|companion-import)/, module: /^(im|bot-import)\b/ },
  {
    owner: 'C', sub: 'two-phase-connected', channel: /^auth:initialize$/,
    reason: 'Desktop 完成窗口启动并调用 Host 的 /api/auth/refresh，账号权威在 Host；两半已接通，不再执行一次 initialize',
  },
  {
    owner: 'C', sub: 'two-phase-connected', channel: /^auth:(enter|exit)-local$/,
    reason: 'Desktop 原窗换一次性票据后调用 Host 专用回环 /api/auth/{enter,exit}-local，本地模式切换由 Host 执行；两半已接通',
  },
  { owner: 'A', reason: '账号与凭据', channel: /^(auth:|safe-storage|builtin-api-key|plugin-oauth|maker:(api-key|claude-oauth|xai-oauth|auth:|subscription))/ },
  { owner: 'A', reason: '供应商与模型', channel: /^(maker:(provider|model|usage|local-model|llamacpp|sync-provider|auxiliary-model|subagent-model|claude-session-route)|provider-group|provider-share|model-favorites|model-access)/ },
  { owner: 'A', reason: '插件、技能与 MCP', channel: /^(ghosts:|ghost-pipe|forge-oidc|maker:(plugins|plugin-setup|mcp|runtime-plugins|pi-packages)|plugin-market|plugin-publisher|plugin-contributions|skillhub)/ },
  { owner: 'A', reason: '设备互联与远程执行', channel: /^(device-link|direct-link|agent-net-rtc|file-peer|shared-task|self-hosted-relay|local-agent|maker:(remote-resources|shared-task|remote-ssh|provider-share))/ },
  { owner: 'A', reason: 'git 与工作树', channel: /^(git-context|git-review|worktree|remote-precreated-worktree|maker:git-safety)/ },
  { owner: 'A', reason: '记忆、学习与钩子', channel: /^(maker:(memory|maker-memory|hook-control)|learn:)/ },
  { owner: 'A', reason: '附件与媒体库', channel: /^(chat-attachment|cindy-media|image-cache|media:)/ },
  { owner: 'A', reason: '设置与偏好', channel: /^(sidebar-settings|app-shortcuts|appearance-settings|layout:|analytics|database-size-warning|app-preferences|local-themes|profile:|projects-root|maker:[a-z-]*settings)/ },
  { owner: 'A', reason: 'Cindy Make', channel: /^app:(.*cindy-make|cindy-versions)/ },
];

export const SYNC_LOCAL_DOMAINS = new Set(['设置与偏好', '账号与凭据']);

export const GUI_EXPORTS = new Set([
  'dialog', 'shell', 'clipboard', 'Menu', 'MenuItem', 'screen', 'desktopCapturer', 'Notification',
  'globalShortcut', 'systemPreferences', 'nativeTheme', 'Tray', 'TouchBar', 'BrowserView',
  'WebContentsView', 'powerSaveBlocker', 'nativeImage', 'autoUpdater',
]);
export const GUI_SKIP_MODULES = /\/src\/main\/security\//;
export const GUI_MEMBERS = {
  BrowserWindow: new Set(['fromWebContents', 'getFocusedWindow', 'fromId', 'fromBrowserView']),
  app: new Set(['focus', 'dock', 'setBadgeCount', 'relaunch', 'quit', 'exit', 'setLoginItemSettings',
    'getLoginItemSettings', 'show', 'hide', 'setAsDefaultProtocolClient', 'getFileIcon']),
};

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

function rel(file) {
  return path.relative(repoRoot, file).split(path.sep).join('/');
}

function isTestFile(file) {
  return /(^|\/)__tests__\//.test(file) || /\.(test|spec|e2e)\.[cm]?tsx?$/.test(file) || /\.d\.ts$/.test(file);
}

function listMainSources() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
        walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !isTestFile(full)) {
        out.push(full);
      }
    }
  };
  walk(mainRoot);
  return out.sort();
}

function createService(rootNames) {
  const configPath = path.join(desktopRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, desktopRoot);
  const options = { ...parsed.options, noEmit: true };
  const snapshots = new Map();
  const host = {
    getScriptFileNames: () => rootNames,
    getScriptVersion: () => '0',
    getScriptSnapshot: (file) => {
      if (!snapshots.has(file)) {
        snapshots.set(file, fs.existsSync(file) ? ts.ScriptSnapshot.fromString(fs.readFileSync(file, 'utf8')) : undefined);
      }
      return snapshots.get(file);
    },
    getCurrentDirectory: () => desktopRoot,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
  };
  return ts.createLanguageService(host, ts.createDocumentRegistry());
}

const REGISTER_METHODS = new Map([
  ['handle', 'invoke'],
  ['handleOnce', 'invoke'],
  ['on', 'event'],
  ['once', 'event'],
  ['addListener', 'event'],
  ['prependListener', 'event'],
  ['prependOnceListener', 'event'],
]);

export function createWindowApiScanner(checker) {
  const sourcePath = (file) => file.replace(/\\/g, '/');
  const desktopSourcePrefix = sourcePath(path.join(desktopRoot, 'src')) + '/';
  const isDesktopSource = (sf) => sf && !sf.isDeclarationFile && sourcePath(sf.fileName).startsWith(desktopSourcePrefix);
  const electronExport = (node) => {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const decl = symbol?.declarations?.[0];
    return decl && /node_modules\/electron\/electron\.d\.ts$/.test(sourcePath(decl.getSourceFile().fileName)) ? symbol.getName() : null;
  };
  const functionBody = (node) => {
    if (!node) return null;
    if (ts.isFunctionLike(node) && node.body) return node;
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const decl = symbol?.valueDeclaration;
    if (!decl || !isDesktopSource(decl.getSourceFile()) || GUI_SKIP_MODULES.test(sourcePath(decl.getSourceFile().fileName))) return null;
    if (ts.isFunctionLike(decl) && decl.body) return decl;
    const init = (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl)) ? decl.initializer : undefined;
    return init && ts.isFunctionLike(init) && init.body ? init : null;
  };
  const guiMemo = [new Map(), new Map(), new Map()];
  const guiOf = (fn, depth) => {
    const memo = guiMemo[depth];
    if (memo.has(fn)) return memo.get(fn);
    const found = new Set();
    memo.set(fn, found);
    const visitBody = (node) => {
      if (depth > 0 && node !== fn.body && ts.isFunctionLike(node)) return;
      if (ts.isIdentifier(node)) {
        const name = GUI_EXPORTS.has(node.text) ? electronExport(node) : null;
        if (name && GUI_EXPORTS.has(name)) found.add(name);
      } else if (ts.isPropertyAccessExpression(node)) {
        const owner = node.expression;
        if (ts.isIdentifier(owner) && GUI_MEMBERS[owner.text]?.has(node.name.text) && electronExport(owner)) {
          found.add(`${owner.text}.${node.name.text}`);
        }
      } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'BrowserWindow' && electronExport(node.expression)) {
        found.add('new BrowserWindow');
      } else if (ts.isCallExpression(node) && depth < 2) {
        const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        const target = functionBody(callee);
        if (target && target !== fn) for (const name of guiOf(target, depth + 1)) found.add(name);
      }
      ts.forEachChild(node, visitBody);
    };
    for (const parameter of fn.parameters) if (parameter.initializer) visitBody(parameter.initializer);
    visitBody(fn.body);
    return found;
  };
  return { functionBody, guiOf };
}

const ITERATION_METHODS = new Set(['map', 'flatMap', 'forEach', 'filter']);

export function callbackEntryKeys(decl, checker) {
  let parameter;
  let source;
  if (ts.isBindingElement(decl) && ts.isArrayBindingPattern(decl.parent)
    && decl.parent.elements.indexOf(decl) === 0 && ts.isParameter(decl.parent.parent)) {
    parameter = decl.parent.parent;
    source = 'entries';
  } else if (ts.isParameter(decl) && ts.isIdentifier(decl.name)) {
    parameter = decl;
    source = 'keys';
  } else {
    return null;
  }
  const fn = parameter.parent;
  if (!(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.parameters[0] !== parameter) return null;
  const call = fn.parent;
  if (!call || !ts.isCallExpression(call) || call.arguments[0] !== fn || !ts.isPropertyAccessExpression(call.expression)) return null;
  if (!ITERATION_METHODS.has(call.expression.name.text)) return null;
  const iterated = call.expression.expression;
  if (!ts.isCallExpression(iterated) || !ts.isPropertyAccessExpression(iterated.expression)) return null;
  const callee = iterated.expression;
  if (callee.expression.getText() !== 'Object' || callee.name.text !== source || !iterated.arguments[0]) return null;
  const names = checker.getPropertiesOfType(checker.getTypeAtLocation(iterated.arguments[0])).map((p) => p.getName());
  return names.length ? names : null;
}

export function createConstResolver(checker, wrapperArguments = () => null) {
  const literalStrings = (type) => {
    if (type.isStringLiteral()) return [type.value];
    if (type.isUnion() && type.types.every((t) => t.isStringLiteral())) return type.types.map((t) => t.value);
    return null;
  };

  const constValues = (expr, depth = 0) => {
    if (depth > 8 || !expr) return null;
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression?.(expr) || ts.isTypeAssertionExpression(expr)) {
      return constValues(expr.expression, depth + 1);
    }
    const literal = literalStrings(checker.getTypeAtLocation(expr));
    if (literal) return literal;
    if (ts.isTemplateExpression(expr)) {
      let results = [expr.head.text];
      for (const span of expr.templateSpans) {
        const values = constValues(span.expression, depth + 1);
        if (!values) return null;
        results = results.flatMap((prefix) => values.map((value) => `${prefix}${value}${span.literal.text}`));
      }
      return results;
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = constValues(expr.left, depth + 1);
      const right = constValues(expr.right, depth + 1);
      return left && right ? left.flatMap((l) => right.map((r) => `${l}${r}`)) : null;
    }
    if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      let symbol = checker.getSymbolAtLocation(ts.isElementAccessExpression(expr) ? expr.argumentExpression : expr);
      if (ts.isElementAccessExpression(expr)) symbol = undefined;
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      const decl = symbol?.valueDeclaration;
      if (decl && (ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl)) && decl.initializer) {
        return constValues(decl.initializer, depth + 1);
      }
      if (decl && ts.isEnumMember(decl)) {
        const value = checker.getConstantValue(decl);
        return typeof value === 'string' ? [value] : null;
      }
      const keys = decl && callbackEntryKeys(decl, checker);
      if (keys) return keys;
      if (decl && ts.isParameter(decl) && ts.isIdentifier(expr) && depth < 4) {
        const args = wrapperArguments(decl);
        if (!args || !args.length) return null;
        const values = [];
        for (const arg of args) {
          const resolved = constValues(arg, depth + 1);
          if (!resolved) return null;
          values.push(...resolved);
        }
        return values;
      }
    }
    return null;
  };

  return { literalStrings, constValues };
}

function delegatedTable(sf) {
  const table = sf.statements.filter(ts.isVariableStatement)
    .flatMap(stmt => [...stmt.declarationList.declarations]).find(d => d.name.getText() === 'PROXIED_CHANNELS');
  if (!table?.initializer) throw new Error('Desktop PROXIED_CHANNELS table not found');
  return table.initializer;
}

const IPC_PROXY_INPUTS = new Map([
  ['host-ipc-proxy.ts:registerHostIpcProxies', 'entries'],
  ['host-delegation.ts:installUnsupportedMakerFallbacks', 'channels'],
  ['host-delegation.ts:claimProxiedChannels', 'observe'],
  ['host-delegation.ts:claimProxiedEventChannels', 'observe'],
  ['host-delegation.ts:registerHostDelegatedIpc', 'delegated'],
  ['ipcChannelUsage.ts:registeredIpcChannels', 'observe'],
  ['ipcChannelUsage.ts:guardIpcRegistration', 'observe'],
  ['ipcChannelUsage.ts:tapIpcChannelUsage', 'observe'],
]);

export function scanIpcRegistrations(program, service, sourcePaths) {
  const sources = sourcePaths.map(file => program.getSourceFile(file)?.fileName ?? file)
    .map(file => file.replaceAll('\\', '/'));
  const checker = program.getTypeChecker();
  const sourceFiles = new Set(sources);
  const isMainSource = file => sourceFiles.has(file.replaceAll('\\', '/'));
  const unresolved = [];
  const registrations = [];

  const position = (node) => {
    const sf = node.getSourceFile();
    return { file: rel(sf.fileName), line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1 };
  };

  const { literalStrings, constValues } = createConstResolver(checker, (parameter) => wrapperArguments(parameter));

  const electronFile = program.getSourceFiles().find(sf =>
    /(?:^|\/)electron\/electron\.d\.ts$/.test(sf.fileName.replaceAll('\\', '/'))
    && fs.realpathSync(sf.fileName) === fs.realpathSync(createRequire(path.join(desktopRoot, 'package.json')).resolve('electron/electron.d.ts')));
  const registryFile = program.getSourceFile(path.join(mainRoot, 'maker-ipc/ipcHandlerRegistry.ts'));
  const ownedBy = (declaration, source, names) => declaration && source && declaration.getSourceFile() === source
    && names.includes(declaration.parent.name?.text);
  const staticString = node => {
    if (ts.isStringLiteralLike(node)) return node.text;
    const values = literalStrings(checker.getTypeAtLocation(node));
    return values?.length === 1 ? values[0] : undefined;
  };
  const propertyName = node => ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text
    : ts.isComputedPropertyName(node) ? staticString(node.expression) : undefined;
  const memberName = node => ts.isPropertyAccessExpression(node) ? node.name.text
    : ts.isElementAccessExpression(node) ? staticString(node.argumentExpression) : undefined;
  const member = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
  const unwrapTransparent = expression => {
    let node = expression;
    while (isReceiverWrapper(node)) node = node.expression;
    return node;
  };
  const localDeclaration = expression => {
    const node = unwrapTransparent(expression);
    if (!member(node)) return checker.getSymbolAtLocation(node)?.valueDeclaration;
    const name = memberName(node);
    return name === undefined ? undefined : checker.getTypeAtLocation(node.expression).getProperty(name)?.valueDeclaration;
  };
  const isElectronNamespaceImport = decl => {
    if (!decl || !ts.isNamespaceImport(decl)) return false;
    const symbol = checker.getSymbolAtLocation(decl.name);
    return Boolean(symbol && symbol.flags & ts.SymbolFlags.Alias && checker.getAliasedSymbol(symbol).declarations
      ?.some(target => target.getSourceFile() === electronFile));
  };
  const namespaceAlias = decl => decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)
    && !decl.type && decl.initializer && ts.isIdentifier(decl.initializer)
    && (decl.parent.flags & ts.NodeFlags.Const) && ts.isVariableStatement(decl.parent.parent)
    && !decl.parent.parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
  const namespaceDeclaration = node => {
    const parent = node.parent;
    const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent) : checker.getSymbolAtLocation(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };
  const namespaceSource = (decl, seen = new Set()) => {
    if (!decl || seen.has(decl)) return false;
    if (isElectronNamespaceImport(decl)) return true;
    if (!namespaceAlias(decl)) return false;
    seen.add(decl);
    return namespaceSource(namespaceDeclaration(decl.initializer), seen);
  };
  const namespaceFiles = new Set();
  function checkNamespaceUse(node) {
    if (!ts.isIdentifier(node) || !namespaceFiles.has(node.getSourceFile())) return;
    const decl = namespaceDeclaration(node);
    if (!namespaceSource(decl) || decl.name === node) return;
    const parent = node.parent;
    if (member(parent) && parent.expression === node && memberName(parent) !== undefined) return;
    if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
      if (namespaceAlias(parent)) return;
      if (ts.isObjectBindingPattern(parent.name) && parent.name.elements.every(element =>
        !element.dotDotDotToken && ts.isIdentifier(element.name) && propertyName(element.propertyName ?? element.name) !== undefined)) return;
    }
    unsupported(node);
  }
  const sourceScope = (node, seen = new Set()) => {
    const value = unwrapTransparent(node);
    if (ts.isConditionalExpression(value)) {
      return receiverScope(value, branch => sourceScope(branch, new Set(seen))
        ?? (knownRegistrarType(checker.getTypeAtLocation(branch)) ? 'global' : undefined));
    }
    const decl = localDeclaration(node);
    if (!decl || seen.has(decl)) return;
    if (ownedBy(decl, electronFile, ['WebContents', 'WebFrameMain', 'ServiceWorkerMain']) && decl.name?.text === 'ipc') return 'window';
    if (injectedScopes.has(decl)) return injectedScopes.get(decl);
    seen.add(decl);
    if (ts.isShorthandPropertyAssignment(decl)) {
      const source = checker.getShorthandAssignmentValueSymbol(decl)?.valueDeclaration;
      return injectedScopes.get(source) ?? (source?.initializer && sourceScope(source.initializer, seen));
    }
    return decl.initializer && sourceScope(decl.initializer, seen);
  };
  const windowReceiver = node => sourceScope(node) === 'window';
  const proxyInputs = new Map();
  const injectedScopes = new Map();
  const injected = new Set();
  const registrar = (expression, method) => receiverScope(expression, receiver => {
    const type = checker.getTypeAtLocation(receiver);
    const decls = type.getProperty(method)?.declarations ?? [];
    if (decls.length && type.symbol?.declarations?.some(decl => decl.getSourceFile() === electronFile && decl.name?.text === 'IpcMainServiceWorker')) return 'window';
    if (decls.length) {
      const scope = sourceScope(receiver);
      if (scope) return scope;
      if (carriesRegistrar(type) || decls.some(decl => injected.has(decl))) return 'global';
    }
    for (const decl of decls) {
      if (ownedBy(decl, electronFile, ['IpcMainServiceWorker'])) return 'window';
      if (ownedBy(decl, electronFile, ['IpcMain'])) return windowReceiver(receiver) ? 'window' : 'global';
      if (ownedBy(decl, registryFile, ['IpcHandlerRegistry'])) return 'global';
    }
    return undefined;
  });
  const receiverTypes = new Map();
  function carriesRegistrar(type) {
    if (!receiverTypes.has(type)) {
      receiverTypes.set(type, [...REGISTER_METHODS.keys()].some(key =>
        type.getProperty(key)?.declarations?.some(decl => ownedBy(decl, electronFile, ['IpcMain', 'IpcMainServiceWorker'])
          || ownedBy(decl, registryFile, ['IpcHandlerRegistry']))));
    }
    return receiverTypes.get(type);
  }
  const receiverNames = new Map();
  for (const file of sources) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const potentialReceivers = new Set(['ipc', 'ipcMain']);
    const receiverAliases = [];
    const collect = node => {
      if (isElectronNamespaceImport(node)) namespaceFiles.add(sf);
      if (ts.isFunctionDeclaration(node) && node.name) {
        const id = `${rel(sf.fileName).slice(MAIN_PREFIX.length)}:${node.name.text}`;
        if (IPC_PROXY_INPUTS.has(id)) proxyInputs.set(node, IPC_PROXY_INPUTS.get(id));
      }
      if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer && ts.isIdentifier(node.name)) {
        const value = unwrapTransparent(node.initializer);
        if (ts.isIdentifier(value) || member(value)) receiverAliases.push([node.name.text, ts.isIdentifier(value) ? value.text : memberName(value)]);
      }
      if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'ipcMain') potentialReceivers.add(node.name.text);
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)
        && propertyName(node.propertyName ?? node.name) === 'ipcMain') potentialReceivers.add(node.name.text);
      if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isPropertySignature(node)) && node.type
        && ts.isIdentifier(node.name) && /IpcMain|IpcHandlerRegistry/.test(node.type.getText())) potentialReceivers.add(node.name.text);
      if (member(node) && REGISTER_METHODS.has(memberName(node))) {
        const receiver = node.expression;
        if (ts.isIdentifier(receiver)) potentialReceivers.add(receiver.text);
        else if (member(receiver)) potentialReceivers.add(memberName(receiver));
      }
      ts.forEachChild(node, collect);
    };
    collect(sf);
    let size;
    do {
      size = potentialReceivers.size;
      for (const [name, source] of receiverAliases) if (potentialReceivers.has(source)) potentialReceivers.add(name);
    } while (potentialReceivers.size !== size);
    receiverNames.set(sf, potentialReceivers);
  }
  let flowVersion = 0;
  const knownRegistrarType = type => carriesRegistrar(type) || [...REGISTER_METHODS.keys()].some(key =>
    type.getProperty(key)?.declarations?.some(decl => injected.has(decl)));
  function traceInjection(target, destination, source) {
    if (!target) return false;
    const type = checker.getNonNullableType(target);
    const members = [...REGISTER_METHODS.keys()].flatMap(key => type.getProperty(key)?.declarations ?? []);
    if (!carriesRegistrar(type) && (!members.length || members.some(decl => !isMainSource(decl.getSourceFile().fileName)))) return false;
    const scope = windowReceiver(source) ? 'window' : 'global';
    if (destination && injectedScopes.get(destination) !== scope && injectedScopes.get(destination) !== 'global') {
      injectedScopes.set(destination, scope);
      flowVersion++;
    }
    if (!carriesRegistrar(type) && !ts.isConditionalExpression(unwrapTransparent(receiverUse(source)))
      && knownRegistrarType(checker.getTypeAtLocation(source))) {
      for (const decl of members) {
        if (!injected.has(decl)) { injected.add(decl); flowVersion++; }
      }
    }
    return true;
  }
  const containerUses = new Map();
  function traceContainer(decl, field, source, seen = new Set()) {
    if (seen.has(decl)) return false;
    const visited = new Set([...seen, decl]);
    if (!decl || !ts.isIdentifier(decl.name)) return false;
    if (!containerUses.has(decl)) {
      const sf = decl.getSourceFile();
      const refs = service.getReferencesAtPosition(sf.fileName, decl.name.getStart()) ?? [];
      containerUses.set(decl, refs.filter(ref => isMainSource(ref.fileName))
        .map(ref => findNode(program.getSourceFile(ref.fileName), ref.textSpan.start)).filter(use => use && use !== decl.name));
    }
    return containerUses.get(decl).every(use => {
      const parent = use.parent;
      if (member(parent) && parent.expression === use && memberName(parent)) return true;
      if (!ts.isCallExpression(parent)) return false;
      const target = checker.getResolvedSignature(parent)?.declaration;
      const parameter = target?.parameters[parent.arguments.indexOf(use)];
      if (!parameter || !target.body) return false;
      if (proxyInputs.has(target) && field === 'ipcMain' && parameter === target.parameters[0]) return true;
      const type = checker.getTypeAtLocation(parameter);
      if (isOpenObjectType(type)) return false;
      const prop = type.getProperty(field);
      if (prop && !traceInjection(checker.getTypeOfSymbolAtLocation(prop, parameter), prop.valueDeclaration, source)) return false;
      return traceContainer(parameter, field, source, visited);
    });
  }
  function checkReceiverFlow(node) {
    if (!ts.isExpression(node) || !(ts.isIdentifier(node) || member(node))) return;
    if (!receiverNames.get(node.getSourceFile()).has(ts.isIdentifier(node) ? node.text : memberName(node))) return;
    const value = receiverUse(node);
    const parent = value.parent;
    if (member(parent) && parent.expression === value) return;
    if (!(ts.isAsExpression(parent) || ts.isCallExpression(parent) || ts.isVariableDeclaration(parent)
      || ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)
      || ts.isReturnStatement(parent) || ts.isBinaryExpression(parent) || ts.isSpreadAssignment(parent) || ts.isArrayLiteralExpression(parent)
      || ts.isTypeAssertionExpression(parent))) return;
    if (parent.name === value && !ts.isShorthandPropertyAssignment(parent)) return;
    const type = checker.getTypeAtLocation(node);
    if (!knownRegistrarType(type) && !sourceScope(node)) return;
    if (ts.isCallExpression(parent)) {
      if (member(parent.expression) && memberName(parent.expression) === 'bind') return;
      const index = parent.arguments.indexOf(value);
      const decl = checker.getResolvedSignature(parent)?.declaration;
      const parameter = decl?.parameters[index];
      if (proxyInputs.has(decl) && index === 0) return;
      if (parameter && decl.body && traceInjection(checker.getTypeAtLocation(parameter), parameter, node)) {
        receiverNames.get(decl.getSourceFile())?.add(parameter.name.getText());
        return;
      }
    } else if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      const target = checker.getTypeAtLocation(parent.name);
      if (carriesRegistrar(target)) return;
      if ((parent.parent.flags & ts.NodeFlags.Const) && ts.isConditionalExpression(unwrapTransparent(value))
        && traceInjection(target, parent, node)) {
        receiverNames.get(parent.getSourceFile()).add(parent.name.text);
        return;
      }
    } else if (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) {
      const call = parent.parent.parent;
      if (ts.isCallExpression(call) && proxyInputs.has(checker.getResolvedSignature(call)?.declaration) && parent.name.getText() === 'ipcMain') return;
      const contextual = checker.getContextualType(parent.parent);
      const target = contextual?.getProperty(parent.name.getText());
      if (ts.isConditionalExpression(unwrapTransparent(value)) && ts.isCallExpression(call)) {
        const fn = checker.getResolvedSignature(call)?.declaration;
        const param = fn?.parameters[call.arguments.indexOf(parent.parent)];
        if (!fn?.body || !param || !receiverNames.has(fn.getSourceFile())) return unsupported(node);
        if (ts.isObjectBindingPattern(param.name)) {
          const field = propertyName(parent.name);
          const bindings = param.name.elements.filter(element => propertyName(element.propertyName ?? element.name) === field);
          if (field === undefined || !bindings.length || param.name.elements.some(element =>
            element.dotDotDotToken || propertyName(element.propertyName ?? element.name) === undefined)) return unsupported(node);
          for (const binding of bindings) {
            if (!ts.isIdentifier(binding.name) || !traceInjection(checker.getTypeAtLocation(binding.name), binding, node)) return unsupported(node);
            receiverNames.get(fn.getSourceFile()).add(binding.name.text);
          }
          return;
        }
      }
      const holder = parent.parent.parent;
      if (ts.isVariableDeclaration(holder) && !traceContainer(holder, parent.name.getText(), node)) return unsupported(node);
      if (target && traceInjection(checker.getTypeOfSymbolAtLocation(target, node), target.valueDeclaration, node)) return;
      if (!contextual && ts.isVariableDeclaration(holder)) return;
    } else if (ts.isAsExpression(parent)) {
      if (carriesRegistrar(checker.getTypeAtLocation(parent))) return;
      const fn = ts.findAncestor(parent, ts.isFunctionDeclaration);
      if (proxyInputs.get(fn) === 'delegated' && member(node) && memberName(node) === 'ipcMain'
        && localDeclaration(node.expression) === fn.parameters[0]) return;
    }
    unsupported(node);
  }
  const unsupported = node => unresolved.push({ ...position(node), expression: node.getText().slice(0, 110) });
  const unwrapExpr = (expr) => {
    let current = expr;
    while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
      || ts.isSatisfiesExpression?.(current) || ts.isTypeAssertionExpression(current))) {
      current = current.expression;
    }
    return current;
  };

  const isOpenObjectType = (type) => Boolean(
    (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter | ts.TypeFlags.Never))
    || type.getStringIndexType()
    || ((type.isUnion() || type.isIntersection()) && type.types.some((member) => isOpenObjectType(member))),
  );

  const closedObjectPropertyNames = (type) => {
    if (isOpenObjectType(type)) return null;
    if (type.isUnion()) {
      const names = new Set();
      for (const member of type.types) {
        const memberNames = closedObjectPropertyNames(member);
        if (memberNames === null) return null;
        for (const name of memberNames) names.add(name);
      }
      return [...names];
    }
    return checker.getPropertiesOfType(type).map((p) => p.getName());
  };

  const objectLiteralKeys = (obj) => {
    const keys = [];
    let complete = true;
    for (const property of obj.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spreadType = checker.getTypeAtLocation(property.expression);
        const spreadNames = closedObjectPropertyNames(spreadType);
        if (spreadNames === null) complete = false;
        else if (spreadNames.length) keys.push(...spreadNames);
        continue;
      }
      const name = property.name;
      if (!name) { complete = false; continue; }
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) keys.push(name.text);
      else if (ts.isComputedPropertyName(name)) {
        const values = constValues(name.expression);
        if (values) keys.push(...values);
        else complete = false;
      } else complete = false;
    }
    return complete && keys.length ? keys : null;
  };

  const entriesKeys = (identifier) => {
    const symbol = checker.getSymbolAtLocation(identifier);
    const decl = symbol?.valueDeclaration;
    if (!decl || !ts.isBindingElement(decl) && !ts.isVariableDeclaration(decl)) return null;
    let node = decl;
    while (node && !ts.isVariableDeclarationList(node)) node = node.parent;
    const loop = node?.parent;
    if (!loop || !ts.isForOfStatement(loop)) return null;
    const source = loop.expression;
    if (!ts.isCallExpression(source) || !ts.isPropertyAccessExpression(source.expression)) return null;
    const callee = source.expression;
    if (callee.expression.getText() !== 'Object' || !['entries', 'keys'].includes(callee.name.text)) return null;
    const target = source.arguments[0];
    if (!target) return null;
    const targetType = checker.getTypeAtLocation(target);
    const names = closedObjectPropertyNames(targetType);
    return names?.length ? names : declaredObjectKeys(target);
  };

  const declaredObjectKeys = (target) => {
    if (!ts.isIdentifier(target)) return null;
    const decl = checker.getSymbolAtLocation(target)?.valueDeclaration;
    const init = decl && ts.isVariableDeclaration(decl) ? unwrapExpr(decl.initializer) : undefined;
    if (!init) return null;
    if (ts.isObjectLiteralExpression(init)) return objectLiteralKeys(init);
    if (!ts.isCallExpression(init)) return null;
    let callee = checker.getSymbolAtLocation(init.expression);
    if (callee && callee.flags & ts.SymbolFlags.Alias) callee = checker.getAliasedSymbol(callee);
    const fn = callee?.valueDeclaration;
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) return null;
    const keys = [];
    let complete = true;
    const visit = (node) => {
      if (ts.isFunctionLike(node) && node !== fn) return;
      if (ts.isReturnStatement(node) && node.expression) {
        const returned = unwrapExpr(node.expression);
        if (returned && ts.isObjectLiteralExpression(returned)) {
          const found = objectLiteralKeys(returned);
          if (found) keys.push(...found);
          else complete = false;
        } else {
          complete = false;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return complete && keys.length ? keys : null;
  };


  const wrapperArguments = (parameter) => {
    const fn = parameter.parent;
    const index = fn.parameters.indexOf(parameter);
    let nameNode;
    if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) nameNode = fn.name;
    else if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
      let child = fn;
      let holder = fn.parent;
      while (holder) {
        if (ts.isParenthesizedExpression(holder)) { child = holder; holder = holder.parent; continue; }
        if (ts.isBinaryExpression(holder)
          && (holder.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
            || holder.operatorToken.kind === ts.SyntaxKind.BarBarToken)
          && holder.right === child) {
          child = holder;
          holder = holder.parent;
          continue;
        }
        break;
      }
      if (holder && (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder))) nameNode = holder.name;
    }
    if (!nameNode) return null;
    const sf = nameNode.getSourceFile();
    const refs = service.getReferencesAtPosition(sf.fileName, nameNode.getStart()) ?? [];
    const args = [];
    for (const ref of refs) {
      const refFile = program.getSourceFile(ref.fileName);
      if (!refFile || isTestFile(ref.fileName)) continue;
      const node = findNode(refFile, ref.textSpan.start);
      let callee = node;
      if (callee?.parent && ts.isPropertyAccessExpression(callee.parent) && callee.parent.name === callee) callee = callee.parent;
      const call = callee?.parent;
      if (call && ts.isCallExpression(call) && call.expression === callee && call.arguments[index]) {
        args.push(call.arguments[index]);
      }
    }
    return args;
  };

  const objectPropertyValues = (arg, propName, depth = 0) => {
    if (depth > 4 || !arg) return null;
    const unwrapped = unwrapExpr(arg);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      let resolved = undefined;
      for (const prop of unwrapped.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const fromSpread = objectPropertyValues(prop.expression, propName, depth + 1);
          if (fromSpread === null) resolved = null;
          else if (fromSpread !== undefined) resolved = fromSpread;
        } else if (ts.isPropertyAssignment(prop)) {
          if (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) {
            if (prop.name.text === propName) resolved = constValues(prop.initializer) ?? null;
          } else if (ts.isComputedPropertyName(prop.name)) {
            const keys = constValues(prop.name.expression);
            if (!keys) resolved = null;
            else if (keys.includes(propName)) resolved = constValues(prop.initializer) ?? null;
          } else {
            resolved = null;
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text === propName) resolved = constValues(prop.name) ?? null;
        } else {
          resolved = null;
        }
      }
      return resolved;
    }
    const type = checker.getTypeAtLocation(unwrapped);
    const propSym = checker.getPropertyOfType(type, propName);
    if (!propSym) {
      const partialUnion = type.isUnion() && type.types.some((member) => Boolean(checker.getPropertyOfType(member, propName)));
      return isOpenObjectType(type) || partialUnion ? null : undefined;
    }
    const literal = literalStrings(checker.getTypeOfSymbolAtLocation(propSym, unwrapped));
    if (literal) return literal;
    const decl = propSym.valueDeclaration;
    if (decl && ts.isPropertyAssignment(decl)) return constValues(decl.initializer) ?? null;
    return null;
  };

  const parameterOf = (expr) => {
    if (!ts.isIdentifier(expr)) return undefined;
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    return decl && ts.isParameter(decl) ? decl : undefined;
  };

  const defaultReceiver = parameter => {
    if (!parameter.initializer) return null;
    const source = unwrapTransparent(parameter.initializer);
    const declaration = localDeclaration(source);
    if (member(source) && ownedBy(declaration, electronFile, ['WebContents', 'WebFrameMain', 'ServiceWorkerMain'])
      && declaration.name?.text === 'ipc') return source;
    return carriesRegistrar(checker.getTypeAtLocation(source)) && !windowReceiver(source) ? source : null;
  };

  const receiverAtCall = (receiver, parameter, argument) => {
    const receiverParameter = receiver && parameterOf(unwrapTransparent(receiver));
    if (!receiverParameter || receiverParameter.parent !== parameter.parent || !ts.isCallExpression(argument.parent)) return receiver;
    const index = receiverParameter.parent.parameters.indexOf(receiverParameter);
    if (argument.parent.arguments.slice(0, index + 1).some(ts.isSpreadElement)) return null;
    const source = argument.parent.arguments[index];
    if (!source) return defaultReceiver(receiverParameter);
    const type = checker.getTypeAtLocation(source);
    const absent = ts.TypeFlags.Undefined | ts.TypeFlags.Void;
    if (type.flags & absent) return defaultReceiver(receiverParameter);
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || type.isUnion() && type.types.some(part => part.flags & absent)) return null;
    return source;
  };

  const resolveChannel = (expr, depth = 0, receiver) => {
    const parameter = parameterOf(expr);
    if (parameter && !literalStrings(checker.getTypeAtLocation(expr)) && depth < 3) {
      const args = wrapperArguments(parameter);
      if (args && args.length) return args.flatMap((arg) => resolveChannel(arg, depth + 1, receiverAtCall(receiver, parameter, arg)));
    }
    if (ts.isPropertyAccessExpression(expr) && depth < 3 && !literalStrings(checker.getTypeAtLocation(expr))) {
      const baseParam = parameterOf(expr.expression);
      if (baseParam) {
        const args = wrapperArguments(baseParam);
        if (args && args.length) {
          const propName = expr.name.text;
          const paramProp = checker.getPropertyOfType(checker.getTypeAtLocation(expr.expression), propName);
          const isOptional = Boolean(paramProp && (paramProp.flags & ts.SymbolFlags.Optional));
          const resolved = [];
          let sawUnresolved = false;
          for (const arg of args) {
            const values = objectPropertyValues(arg, propName);
            if (values === undefined) {
              if (isOptional) continue;
              sawUnresolved = true;
              break;
            }
            if (values && values.length) resolved.push({ values, site: arg, receiver: receiverAtCall(receiver, baseParam, arg) });
            else { sawUnresolved = true; break; }
          }
          if (resolved.length && !sawUnresolved) return resolved;
        }
      }
    }
    const direct = constValues(expr);
    if (direct) return [{ values: direct, site: expr, receiver }];
    if (ts.isIdentifier(expr)) {
      const keys = entriesKeys(expr);
      if (keys) return [{ values: keys, site: expr, receiver }];
    }
    return [{ values: null, site: expr, receiver }];
  };

  const isForwardingAdapter = (expr) => {
    const parameter = parameterOf(expr);
    const fn = parameter?.parent;
    return Boolean(fn && ts.isMethodDeclaration(fn) && ts.isObjectLiteralExpression(fn.parent)
      && ts.isIdentifier(fn.name) && REGISTER_METHODS.has(fn.name.text));
  };
  const adapters = [];

  const { functionBody, guiOf } = createWindowApiScanner(checker);
  const syncMemo = new Map();
  const assignsReturnValue = (fn) => {
    if (syncMemo.has(fn)) return syncMemo.get(fn);
    let found = false;
    const visit = (node) => {
      if (found) return;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'returnValue') found = true;
      else ts.forEachChild(node, visit);
    };
    visit(fn.body);
    syncMemo.set(fn, found);
    return found;
  };
  const handlerSync = (site) => {
    const call = site.parent;
    if (!call || !ts.isCallExpression(call)) return false;
    return call.arguments.some((arg) => {
      if (arg === site) return false;
      const fn = functionBody(arg);
      return Boolean(fn && assignsReturnValue(fn));
    });
  };
  const handlerGui = (site) => {
    const call = site.parent;
    if (!call || !ts.isCallExpression(call)) return [];
    const found = new Set();
    for (const arg of call.arguments) {
      if (arg === site) continue;
      const fn = functionBody(arg);
      if (fn) for (const name of guiOf(fn, 0)) found.add(name);
    }
    return [...found].sort();
  };

  function registeredInUnpackagedApp(call) {
    for (let node = call; node.parent && !ts.isFunctionLike(node.parent); node = node.parent) {
      const guard = node.parent;
      if (!ts.isIfStatement(guard) || guard.thenStatement !== node) continue;
      const condition = guard.expression;
      if (!ts.isPrefixUnaryExpression(condition) || condition.operator !== ts.SyntaxKind.ExclamationToken) continue;
      const flag = condition.operand;
      if (!ts.isPropertyAccessExpression(flag) || flag.name.text !== 'isPackaged') continue;
      const decl = checker.getSymbolAtLocation(flag.expression)?.declarations?.[0];
      if (decl && ts.isImportSpecifier(decl) && (decl.propertyName ?? decl.name).text === 'app'
        && decl.parent.parent.parent.moduleSpecifier.text === 'electron') return true;
    }
    return false;
  }

  function hasEmbeddedPluginPipeGuard(handlerArg) {
    const fn = functionBody(handlerArg);
    if (!fn || !ts.isBlock(fn.body) || fn.body.statements.length === 0) return false;
    const first = fn.body.statements[0];
    if (!ts.isExpressionStatement(first) || !ts.isCallExpression(first.expression)) return false;
    const guardCall = first.expression;
    if (guardCall.arguments.length !== 1 || !ts.isIdentifier(guardCall.expression)) return false;
    const guardDecl = checker.getSymbolAtLocation(guardCall.expression)?.declarations?.[0];
    if (!guardDecl || !ts.isImportSpecifier(guardDecl)
      || (guardDecl.propertyName ?? guardDecl.name).text !== 'assertEmbeddedPluginPipeOwner'
      || !/^\.\/pluginPipeOwnershipCore(?:\.js)?$/.test(guardDecl.parent.parent.parent.moduleSpecifier.text)) return false;
    const arg = guardCall.arguments[0];
    if (!ts.isCallExpression(arg) || arg.arguments.length !== 0 || !ts.isIdentifier(arg.expression)) return false;
    const modeDecl = checker.getSymbolAtLocation(arg.expression)?.declarations?.[0];
    return Boolean(modeDecl && ts.isImportSpecifier(modeDecl)
      && (modeDecl.propertyName ?? modeDecl.name).text === 'isHostClientMode'
      && /^\.\.\/host-client-mode(?:\.js)?$/.test(modeDecl.parent.parent.parent.moduleSpecifier.text));
  }

  function hasReassignment(rootNode, paramSymbol) {
    let reassigned = false;
    const visit = (node) => {
      if (reassigned) return;
      if (ts.isBinaryExpression(node)
        && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
        && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        && ts.isIdentifier(node.left)
        && checker.getSymbolAtLocation(node.left) === paramSymbol) {
        reassigned = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(rootNode);
    return reassigned;
  }

  function isDirectCallToSymbol(expr, sym) {
    const unwrapped = unwrapExpr(expr);
    return Boolean(unwrapped && ts.isCallExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)
      && checker.getSymbolAtLocation(unwrapped.expression) === sym);
  }

  function isUnconditionalCommandExpr(expr, commandSymbol) {
    const unwrapped = unwrapExpr(expr);
    if (!unwrapped) return false;
    if (isDirectCallToSymbol(unwrapped, commandSymbol)) return true;
    if (!ts.isCallExpression(unwrapped) || !ts.isIdentifier(unwrapped.expression) || unwrapped.arguments.length < 2) {
      return false;
    }
    const runnerDecl = checker.getSymbolAtLocation(unwrapped.expression)?.declarations?.[0];
    if (!runnerDecl || !ts.isImportSpecifier(runnerDecl)
      || (runnerDecl.propertyName ?? runnerDecl.name).text !== 'runPluginInteraction'
      || !/^\.\/pluginInteractionCommandsCore(?:\.js)?$/.test(runnerDecl.parent.parent.parent.moduleSpecifier.text)) {
      return false;
    }
    const thunk = functionBody(unwrapped.arguments[1]);
    if (!thunk) return false;
    return isUnconditionalCommandBody(thunk.body, commandSymbol);
  }

  function isUnconditionalCommandBody(body, commandSymbol) {
    if (!ts.isBlock(body)) return isUnconditionalCommandExpr(body, commandSymbol);
    if (body.statements.length === 0) return false;
    const returns = [];
    const collectReturns = (node) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node)) returns.push(node);
      ts.forEachChild(node, collectReturns);
    };
    collectReturns(body);
    const last = body.statements[body.statements.length - 1];
    if (returns.length !== 1 || returns[0] !== last || !last.expression) return false;
    return isUnconditionalCommandExpr(last.expression, commandSymbol);
  }

  function pluginCommandInvokesCallback(calleeIdent) {
    const decl = checker.getSymbolAtLocation(calleeIdent)?.valueDeclaration;
    if (!decl || !ts.isFunctionDeclaration(decl) || !decl.body || decl.parameters.length < 2) return false;
    if (decl.getSourceFile() !== calleeIdent.getSourceFile()) return false;
    const commandParam = decl.parameters[1];
    if (!ts.isIdentifier(commandParam.name)) return false;
    const commandSymbol = checker.getSymbolAtLocation(commandParam.name);
    if (!commandSymbol || hasReassignment(decl.body, commandSymbol)) return false;
    const returns = [];
    const collectReturns = (node) => {
      if (ts.isFunctionLike(node) && node !== decl) return;
      if (ts.isReturnStatement(node)) returns.push(node);
      ts.forEachChild(node, collectReturns);
    };
    collectReturns(decl.body);
    const last = decl.body.statements[decl.body.statements.length - 1];
    if (returns.length !== 1 || returns[0] !== last || !last.expression) return false;
    const returnedFn = functionBody(last.expression);
    if (!returnedFn) return false;
    return isUnconditionalCommandBody(returnedFn.body, commandSymbol);
  }

  function forwardsEmbeddedPluginPipeHandler(call, channel) {
    const keyParam = parameterOf(call.arguments[0]);
    const wrapperFn = keyParam?.parent;
    if (!wrapperFn || !ts.isArrowFunction(wrapperFn) || ts.isBlock(wrapperFn.body)
      || wrapperFn.parameters[0] !== keyParam || wrapperFn.parameters.length < 2) {
      return false;
    }
    const listenerParam = wrapperFn.parameters[1];
    if (!ts.isIdentifier(listenerParam.name)) return false;
    const listenerSymbol = checker.getSymbolAtLocation(listenerParam.name);
    if (!listenerSymbol) return false;
    const handlerExpr = unwrapExpr(call.arguments[1]);
    if (!ts.isCallExpression(handlerExpr) || !ts.isIdentifier(handlerExpr.expression)
      || handlerExpr.expression.text !== 'pluginCommand' || handlerExpr.arguments.length < 2) {
      return false;
    }
    if (!pluginCommandInvokesCallback(handlerExpr.expression)) return false;
    const innerFn = functionBody(handlerExpr.arguments[1]);
    if (!innerFn) return false;
    let bodyExpr = innerFn.body;
    if (ts.isBlock(bodyExpr)) {
      if (bodyExpr.statements.length !== 1 || !ts.isReturnStatement(bodyExpr.statements[0]) || !bodyExpr.statements[0].expression) {
        return false;
      }
      bodyExpr = bodyExpr.statements[0].expression;
    }
    const forwarded = unwrapExpr(bodyExpr);
    if (!ts.isCallExpression(forwarded) || !ts.isIdentifier(forwarded.expression)
      || checker.getSymbolAtLocation(forwarded.expression) !== listenerSymbol) {
      return false;
    }
    if (hasReassignment(wrapperFn.body, listenerSymbol)) return false;
    const prop = wrapperFn.parent;
    if (!prop || !ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return false;
    const handleMethodName = prop.name.text;
    const obj = prop.parent;
    if (!obj || !ts.isObjectLiteralExpression(obj) || !obj.parent || !ts.isCallExpression(obj.parent)
      || obj.parent.arguments[0] !== obj) return false;
    const registerParam = parameterOf(obj.parent.expression);
    if (!registerParam) return false;
    const callbacks = wrapperArguments(registerParam);
    if (!callbacks || callbacks.length === 0) return false;
    let matched = 0;
    for (const cbArg of callbacks) {
      const cb = functionBody(cbArg);
      if (!cb || cb.parameters.length < 1 || !ts.isIdentifier(cb.parameters[0].name)) return false;
      const regParam = cb.parameters[0].name;
      const sf = regParam.getSourceFile();
      const refs = service.getReferencesAtPosition(sf.fileName, regParam.getStart()) ?? [];
      for (const ref of refs) {
        if (ref.fileName === sf.fileName && ref.textSpan.start === regParam.getStart()) continue;
        const refFile = program.getSourceFile(ref.fileName);
        if (!refFile || isTestFile(ref.fileName)) continue;
        const node = findNode(refFile, ref.textSpan.start);
        const access = node?.parent;
        const invoke = access?.parent;
        if (!access || !ts.isPropertyAccessExpression(access) || access.expression !== node
          || access.name.text !== handleMethodName || !invoke || !ts.isCallExpression(invoke)
          || invoke.expression !== access || invoke.arguments.length < 2) {
          return false;
        }
        const channels = constValues(invoke.arguments[0]);
        if (!channels) return false;
        if (!channels.includes(channel)) continue;
        if (!hasEmbeddedPluginPipeGuard(invoke.arguments[1])) return false;
        matched += 1;
      }
    }
    return matched > 0;
  }

  function guardedForEmbeddedPluginPipe(call, site, channel) {
    if (site.parent === call && call.arguments.length >= 2 && hasEmbeddedPluginPipeGuard(call.arguments[1])) {
      return true;
    }
    return forwardsEmbeddedPluginPipeHandler(call, channel);
  }

  function register(call, method, scope, bound = false, receiver) {
    const kind = REGISTER_METHODS.get(method);
    if (call.arguments.length < 2) return unsupported(call);
    const registeredAt = position(call);
    const enclosing = enclosingFunctionName(call);
    for (const { values, site, receiver: resolvedReceiver } of resolveChannel(call.arguments[0], 0, receiver)) {
      const at = position(site);
      if (!values) {
        const parameter = parameterOf(site);
        const assignment = parameter && unwrapAssignment(parameter.parent);
        const forwardsOriginal = bound && assignment && member(assignment.left)
          && memberName(assignment.left) === method && registrar(assignment.left.expression, method) === scope
          && parameter.parent.parameters[0] === parameter;
        if (isForwardingAdapter(site) || forwardsOriginal) {
          adapters.push({ ...registeredAt, expression: site.getText() });
        } else unsupported(site);
        continue;
      }
      const atWindow = resolvedReceiver === null ? false
        : resolvedReceiver && resolvedReceiver !== receiver ? Boolean(windowReceiver(resolvedReceiver)) : scope === 'window';
      const gui = handlerGui(site);
      const sync = kind === 'event' && handlerSync(site);
      for (const channel of values) registrations.push({
        gui, sync, channel, kind, ...at, enclosing, perWebContents: atWindow,
        ...(channel === 'ghosts:dev-runtime' && registeredInUnpackagedApp(call) && { developmentOnly: true }),
        ...((channel === 'ghost-pipe:ping' || channel === 'ghost-pipe:send') && guardedForEmbeddedPluginPipe(call, site, channel) && { embeddedPluginPipeOnly: true }),
        registeredAt: at.file === registeredAt.file && at.line === registeredAt.line ? undefined : `${registeredAt.file}:${registeredAt.line}`,
      });
    }
  }

  function unwrapAssignment(fn) {
    let value = fn;
    while (ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent)) value = value.parent;
    const parent = value.parent;
    return ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && parent.right === value ? parent : undefined;
  }

  function followMethod(value, method, scope, bound = false, receiver = value.expression) {
    const parent = value.parent;
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent)) return followMethod(parent, method, scope, bound, receiver);
    if (ts.isCallExpression(parent) && parent.expression === value) return register(parent, method, scope, bound, receiver);
    if (member(parent) && memberName(parent) === 'bind' && ts.isCallExpression(parent.parent)
      && parent.parent.arguments.length === 1 && parent.parent.expression === parent) {
      return followMethod(parent.parent, method, scope, true, receiver);
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === value && ts.isIdentifier(parent.name)
      && (parent.parent.flags & ts.NodeFlags.Const)) {
      const sf = parent.getSourceFile();
      const offset = parent.name.getStart();
      for (const ref of service.getReferencesAtPosition(sf.fileName, offset) ?? []) {
        if (ref.fileName === sf.fileName && ref.textSpan.start === offset) continue;
        const use = findNode(program.getSourceFile(ref.fileName), ref.textSpan.start);
        if (use && ts.isCallExpression(use.parent) && use.parent.expression === use) register(use.parent, method, scope, bound, receiver);
        else unsupported(use ?? value);
      }
      return;
    }
    if (ts.isTypeQueryNode(parent) || ts.isTypeOfExpression(parent)) return;
    if (ts.isBinaryExpression(parent) && parent.left === value && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isFunctionLike(unwrapExpr(parent.right))) return;
    unsupported(value);
  }

  let previous;
  do {
    previous = flowVersion;
    unresolved.length = 0;
    for (const file of sources) {
      const collect = node => {
        if (ts.isTypeNode(node)) return;
        checkNamespaceUse(node);
        checkReceiverFlow(node);
        ts.forEachChild(node, collect);
      };
      collect(program.getSourceFile(file));
    }
  } while (previous !== flowVersion);
  for (const file of sources) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    const visit = node => {
      if (ts.isTypeNode(node)) return;
      if (member(node)) {
        const method = memberName(node);
        if (REGISTER_METHODS.has(method)) {
          const scope = registrar(node.expression, method);
          if (scope) followMethod(node, method, scope);
        } else if (!method && ts.isElementAccessExpression(node) && hasDynamicRegistration(node.expression,
          node.argumentExpression, checker, REGISTER_METHODS, registrar)) unsupported(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  function scanProxyInputs() {
    const stable = new Map();
    const inputUses = new Map();
    function stableInput(decl) {
      if (stable.has(decl)) return stable.get(decl);
      const sf = decl.getSourceFile();
      const refs = service.getReferencesAtPosition(sf.fileName, decl.name.getStart()) ?? [];
      const safe = refs.every(ref => {
        if (!isMainSource(ref.fileName)) return true;
        const use = findNode(program.getSourceFile(ref.fileName), ref.textSpan.start);
        if (!use || use === decl.name || ts.isImportSpecifier(use.parent) || ts.isExportSpecifier(use.parent)) return true;
        let expr = use;
        while (member(expr.parent) && expr.parent.expression === expr) expr = expr.parent;
        const parent = expr.parent;
        if (ts.isCallExpression(parent)) return proxyInputs.has(checker.getResolvedSignature(parent)?.declaration)
          && parent.arguments.includes(expr);
        return ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)
          || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) || ts.isArrayLiteralExpression(parent)
          || ts.isVariableDeclaration(parent) && parent.initializer === expr && Boolean(parent.parent.flags & ts.NodeFlags.Const);
      });
      stable.set(decl, safe);
      return safe;
    }

    function constant(expr, seen = new Set()) {
      if (!expr) return;
      expr = unwrapExpr(expr);
      if (!ts.isIdentifier(expr)) return expr;
      let sym = checker.getSymbolAtLocation(expr);
      if (ts.isShorthandPropertyAssignment(expr.parent)) sym = checker.getShorthandAssignmentValueSymbol(expr.parent);
      if (sym?.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      const decl = sym?.valueDeclaration;
      if (!decl || seen.has(decl) || !ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const)) return;
      if (rel(decl.getSourceFile().fileName) === 'packages/maker-shared/src/hostIpcRegistry.ts' && decl.name.text === 'HOST_IPC_ENTRIES') return decl;
      const init = decl.initializer && unwrapExpr(decl.initializer);
      if (init && (ts.isArrayLiteralExpression(init) || ts.isObjectLiteralExpression(init))) {
        if (!inputUses.has(decl)) inputUses.set(decl, new Set());
        const parent = expr.parent;
        const spread = ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent);
        const call = spread && ts.findAncestor(parent, ts.isCallExpression);
        if (!ts.isVariableDeclaration(parent) && (!spread || call && proxyInputs.has(checker.getResolvedSignature(call)?.declaration))) {
          inputUses.get(decl).add(expr);
        }
      } else if (!stableInput(decl)) return;
      return constant(decl.initializer, new Set([...seen, decl]));
    }

    function field(expr, name, depth = 0) {
      const obj = constant(expr);
      if (depth > 16 || !obj || !ts.isObjectLiteralExpression(obj)) return null;
      for (const prop of [...obj.properties].reverse()) {
        if (ts.isSpreadAssignment(prop)) {
          const value = field(prop.expression, name, depth + 1);
          if (value !== undefined) return value;
        } else if (!prop.name || ts.isComputedPropertyName(prop.name)) return null;
        else if (prop.name.text === name) return prop.initializer ?? (ts.isShorthandPropertyAssignment(prop) ? prop.name : null);
      }
    }

    function record(kind, channel, site) {
      registrations.push({ kind, channel, ...position(site), proxyInput: true, enclosing: enclosingFunctionName(site), gui: [], sync: false, perWebContents: false });
    }

    function registry(site) {
      for (const sf of program.getSourceFiles().filter(sf => rel(sf.fileName).startsWith(HOST_IPC_ENTRIES_PREFIX))) {
        const part = collectContractChannels(sf, 'channel', constValues);
        unresolved.push(...part.unresolved);
        for (const key of part.values) {
          const colon = key.indexOf(':');
          record(key.slice(0, colon), key.slice(colon + 1), site);
        }
      }
    }

    function entries(expr, mode, depth = 0) {
      const array = constant(expr);
      if (mode === 'entries' && array && ts.isVariableDeclaration(array)) return registry(expr);
      if (depth > 16 || !array || !ts.isArrayLiteralExpression(array)) return unsupported(expr);
      for (const item of array.elements) {
        if (ts.isSpreadElement(item)) { entries(item.expression, mode, depth + 1); continue; }
        const ch = mode === 'entries' ? field(item, 'channel') : item;
        const tag = mode === 'entries' ? field(item, 'ipcKind') : undefined;
        const name = constant(ch);
        const kind = tag === undefined ? 'invoke' : constant(tag)?.text;
        if (!name || !ts.isStringLiteralLike(name) || !['invoke', 'event'].includes(kind)) unsupported(item);
        else record(kind, name.text, item);
      }
    }

    for (const [decl, mode] of proxyInputs) {
      if (mode === 'observe') continue;
      for (const ref of service.getReferencesAtPosition(decl.getSourceFile().fileName, decl.name.getStart()) ?? []) {
        if (!isMainSource(ref.fileName)) continue;
        const node = findNode(program.getSourceFile(ref.fileName), ref.textSpan.start);
        if (node === decl.name || ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent)) continue;
        const callee = member(node.parent) && node.parent.name === node ? node.parent : node;
        const call = callee.parent;
        if (!ts.isCallExpression(call) || call.expression !== callee) { unsupported(node); continue; }
        if (mode === 'delegated') {
          const part = collectContractChannels(delegatedTable(decl.getSourceFile()), 'channel', constValues);
          unresolved.push(...part.unresolved);
          for (const key of part.values) record('invoke', key.slice('invoke:'.length), call);
          continue;
        }
        const value = field(call.arguments[0], mode);
        if (value === null) unsupported(call);
        else if (value) entries(value, mode);
        else if (mode === 'entries') registry(call);
      }
    }
    for (const [decl, recognized] of inputUses) {
      const sf = decl.getSourceFile();
      for (const ref of service.getReferencesAtPosition(sf.fileName, decl.name.getStart()) ?? []) {
        if (!isMainSource(ref.fileName)) continue;
        const use = findNode(program.getSourceFile(ref.fileName), ref.textSpan.start);
        if (use === decl.name || recognized.has(use)) continue;
        if (use && ts.isImportSpecifier(use.parent)) continue;
        unsupported(use ?? decl.name);
      }
    }
  }
  scanProxyInputs();
  return { registrations, unresolved, adapters, constValues };
}

export function collectInventory() {
  const sources = listMainSources();
  const service = createService(sources);
  const program = service.getProgram();
  const checker = program.getTypeChecker();
  const { registrations, unresolved, adapters, constValues } = scanIpcRegistrations(program, service, sources);
  const bootstrap = program.getSourceFile(path.join(mainRoot, 'bootstrap-electron.ts'));
  const clientRegistrars = [...clientModeRegistrars(bootstrap)].sort();
  const embeddedRegistrars = [...embeddedOnlyRegistrars(bootstrap, new Set(clientRegistrars))].sort();
  return {
    registrations, unresolved, adapters,
    contract: readContract(program, checker, constValues),
    clientRegistrars,
    embeddedRegistrars,
  };
}

function findNode(sf, pos) {
  let found;
  const visit = (node) => {
    if (pos >= node.getStart(sf) && pos < node.getEnd()) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sf);
  return found;
}

function enclosingFunctionName(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
      return cur.parent.name.text;
    }
  }
  return undefined;
}

export function collectContractChannels(sf, property, constValues, { within, callee, defaultKind = 'invoke' } = {}) {
  const values = [];
  const unresolved = [];
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === property
      && (!callee || ts.isCallExpression(node.parent.parent) && node.parent.parent.expression.getText() === callee)) {
      const resolved = isContractPassThrough(node.initializer) ? [] : constValues(node.initializer);
      const ipcKind = node.parent.properties.find((sibling) => ts.isPropertyAssignment(sibling)
        && ts.isIdentifier(sibling.name) && sibling.name.text === 'ipcKind');
      const kinds = ipcKind ? constValues(ipcKind.initializer) : [defaultKind];
      if (resolved && kinds?.length === 1 && ['invoke', 'event', 'sync'].includes(kinds[0])) {
        values.push(...resolved.filter(Boolean).map((channel) => `${kinds[0]}:${channel}`));
      }
      else unresolved.push({
        file: rel(sf.fileName),
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        expression: (resolved && ipcKind ? ipcKind.initializer : node.initializer).getText(sf).slice(0, 80),
      });
    }
    ts.forEachChild(node, visit);
  };
  if (within) {
    const visitFn = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === within) visit(node);
      else ts.forEachChild(node, visitFn);
    };
    visitFn(sf);
  } else {
    visit(sf);
  }
  return { values, unresolved };
}

function isContractPassThrough(expr) {
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'desktopChannel' || !ts.isIdentifier(expr.expression)) return false;
  for (let fn = expr.parent; fn; fn = fn.parent) {
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) continue;
    const parameter = fn.parameters[0];
    if (!parameter || !ts.isIdentifier(parameter.name) || parameter.name.text !== expr.expression.text) return false;
    const call = fn.parent;
    return Boolean(call && ts.isCallExpression(call) && call.arguments[0] === fn
      && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'map'
      && call.expression.expression.getText() === 'HOST_CONTRACT_CHANNELS');
  }
  return false;
}

export function requireResolvedContract(unresolved) {
  if (!unresolved.length) return;
  const sites = unresolved.map((entry) => `${entry.file}:${entry.line} ${entry.expression}`).join('\n  ');
  throw new Error(`host channel contract has ${unresolved.length} channel name(s) the scanner cannot resolve; teach the scanner or write them as literals:\n  ${sites}`);
}

export const HOST_IPC_ENTRIES_PREFIX = 'packages/maker-shared/src/hostIpcEntries/';

export function clientModeRegistrars(sf) {
  const names = new Set();
  let found = false;
  const collectCalls = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) names.add(node.expression.text);
    ts.forEachChild(node, collectCalls);
  };
  const findBranch = (node) => {
    if (ts.isIfStatement(node) && ts.isIdentifier(node.expression) && node.expression.text === 'hostClientMode') {
      found = true;
      collectCalls(node.thenStatement);
      return;
    }
    ts.forEachChild(node, findBranch);
  };
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'registerMakerIpcsAfterSplash' && node.initializer) {
      findBranch(node.initializer);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const installsClient = sf.statements.some(stmt => ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some(decl => {
    const expr = decl.initializer;
    return expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && ts.isIdentifier(expr.left) && expr.left.text === 'hostClientMode'
      && ts.isCallExpression(expr.right) && ts.isIdentifier(expr.right.expression) && expr.right.expression.text === 'installHostClientMode';
  }));
  if (installsClient) {
    const install = sf.statements.find(stmt => ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'installHostClientMode');
    const addDirectCall = expr => {
      if (expr && ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) names.add(expr.expression.text);
    };
    for (const stmt of install?.body?.statements ?? []) {
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) break;
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) addDirectCall(decl.initializer);
      } else if (ts.isExpressionStatement(stmt)) addDirectCall(stmt.expression);
    }
  }
  if (!found) throw new Error('client-mode branch (`if (hostClientMode)`) of registerMakerIpcsAfterSplash not found');
  return names;
}

export function embeddedOnlyRegistrars(sf, clientRegistrars = clientModeRegistrars(sf)) {
  const embedded = new Set();
  const reachable = new Set(clientRegistrars);
  const collectCalls = (node, target) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) target.add(node.expression.text);
    ts.forEachChild(node, (child) => collectCalls(child, target));
  };
  const isNegatedHostClientMode = (expr) => ts.isPrefixUnaryExpression(expr)
    && expr.operator === ts.SyntaxKind.ExclamationToken
    && ts.isIdentifier(expr.operand)
    && expr.operand.text === 'hostClientMode';
  const walk = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && node.name.text === 'registerMakerIpcsAfterSplash' && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      && ts.isBlock(node.initializer.body)) {
      let afterClientReturn = false;
      for (const stmt of node.initializer.body.statements) {
        if (!afterClientReturn && ts.isIfStatement(stmt) && ts.isIdentifier(stmt.expression)
          && stmt.expression.text === 'hostClientMode') {
          collectCalls(stmt.thenStatement, reachable);
          if (stmt.elseStatement) collectCalls(stmt.elseStatement, embedded);
          afterClientReturn = true;
          continue;
        }
        collectCalls(stmt, afterClientReturn ? embedded : reachable);
      }
      return;
    }
    if (ts.isIfStatement(node) && isNegatedHostClientMode(node.expression)) {
      collectCalls(node.thenStatement, embedded);
      if (node.elseStatement) walk(node.elseStatement);
      return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) reachable.add(node.expression.text);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  const onlyEmbedded = new Set(['registerMakerIpcsAfterSplash']);
  for (const name of embedded) {
    if (!reachable.has(name)) onlyEmbedded.add(name);
  }
  return onlyEmbedded;
}

export function readContract(program, checker, constValues) {
  const contractFile = program.getSourceFiles().find((sf) => rel(sf.fileName) === 'packages/maker-shared/src/hostChannelContract.ts');
  const delegationFile = program.getSourceFile(path.join(mainRoot, 'host-delegation.ts'));
  const bootstrapFile = program.getSourceFile(path.join(mainRoot, 'bootstrap-electron.ts'));
  if (!contractFile || !delegationFile || !bootstrapFile) throw new Error('host channel contract sources not found');
  const registryFiles = program.getSourceFiles().filter((sf) => rel(sf.fileName).startsWith(HOST_IPC_ENTRIES_PREFIX));
  if (!registryFiles.length) throw new Error(`host IPC registry entries (${HOST_IPC_ENTRIES_PREFIX}) not found`);
  const parts = [
    collectContractChannels(contractFile, 'desktopChannel', constValues),
    collectContractChannels(delegatedTable(delegationFile), 'channel', constValues),
    collectContractChannels(bootstrapFile, 'channel', constValues, { within: 'installHostClientMode', callee: 'registerHostDelegatedSync', defaultKind: 'sync' }),
    ...registryFiles.map((sf) => collectContractChannels(sf, 'channel', constValues)),
  ];
  requireResolvedContract(parts.flatMap((part) => part.unresolved));
  const contract = new Set(parts.flatMap((part) => part.values));
  const mirrorsFile = program.getSourceFile(path.join(mainRoot, HOST_GHOST_MIRRORS_FILE));
  if (!mirrorsFile) throw new Error('host ghost mirror requirements not found');
  const mirrors = hostGhostMirrorChannels(mirrorsFile, checker, contract);
  requireResolvedContract(mirrors.unresolved);
  for (const value of mirrors.values) contract.add(value);
  return contract;
}

export const HOST_GHOST_MIRRORS_FILE = 'host-ghost-mirrors.ts';

export function hostGhostMirrorChannels(sf, checker, contract) {
  const unresolved = [];
  const where = (node) => ({
    file: rel(sf.fileName),
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    expression: node.getText(sf).slice(0, 80),
  });
  const unwrap = (expr) => {
    let current = expr;
    while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression?.(current))) {
      current = current.expression;
    }
    return current;
  };
  const strings = (input, depth = 0) => {
    const expr = unwrap(input);
    if (!expr || depth > 4) return null;
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (ts.isArrayLiteralExpression(expr)) {
      const values = [];
      for (const element of expr.elements) {
        const spread = ts.isSpreadElement(element);
        const resolved = strings(spread ? element.expression : element, depth + 1);
        if (!resolved || (!spread && resolved.length !== 1)) return null;
        values.push(...resolved);
      }
      return values;
    }
    if (ts.isIdentifier(expr)) {
      const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
      return decl && ts.isVariableDeclaration(decl) && decl.initializer ? strings(decl.initializer, depth + 1) : null;
    }
    return null;
  };
  let table;
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'HOST_GHOST_MIRROR_REQUIREMENTS') {
      table = unwrap(node.initializer);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!table || !ts.isObjectLiteralExpression(table)) {
    throw new Error(`${rel(sf.fileName)}: HOST_GHOST_MIRROR_REQUIREMENTS must be an object literal`);
  }
  const routedToHost = (channel) => ['invoke', 'event', 'sync'].some((kind) => contract.has(`${kind}:${channel}`));
  const values = [];
  for (const property of table.properties) {
    const body = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : null;
    const name = ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.name) ? property.name.text : null;
    if (!name || !body || !ts.isObjectLiteralExpression(body)) {
      unresolved.push(where(property));
      continue;
    }
    const required = ['hostReads', 'hostWriters'].map((key) => {
      const field = body.properties.find((candidate) => ts.isPropertyAssignment(candidate)
        && ts.isIdentifier(candidate.name) && candidate.name.text === key);
      const list = field ? strings(field.initializer) : null;
      if (!list) unresolved.push(where(field ?? body));
      return list;
    });
    if (required.some((list) => !list)) continue;
    if (required.flat().every(routedToHost)) values.push(`sync:${name}`);
  }
  return { values, unresolved };
}

const MAIN_PREFIX = 'apps/desktop/src/main/';

export function owningFile(registration) {
  if (registration.file.startsWith(MAIN_PREFIX) || !registration.registeredAt) return registration.file;
  return registration.registeredAt.replace(/:\d+$/, '');
}

const UNLISTED_DOMAIN = '未登记前缀';

function contractKey({ kind = 'invoke', channel, sync }) {
  return `${sync ? 'sync' : kind}:${channel}`;
}

export function classify(registration, contract) {
  if (contract.has(contractKey(registration))) return { category: 'contract' };
  if (!registration.proxyInput && registration.enclosing === 'installHostClientMode') return { category: 'client' };
  if (registration.perWebContents) return { category: 'B', reason: '单个窗口内的插件页面 IPC（webContents.ipc）', basis: 'rule' };
  const module = owningFile(registration).replace(MAIN_PREFIX, '');
  const rule = OWNERSHIP_RULES.find((r) => (!r.kind || r.kind === (registration.sync ? 'sync' : registration.kind ?? 'invoke'))
    && (!r.onlyModule || (!registration.multipleModules && owningFile(registration) === MAIN_PREFIX + r.onlyModule))
    && (!r.developmentOnly || registration.developmentOnly)
    && (!r.embeddedPluginPipeOnly || registration.embeddedPluginPipeOnly)
    && (r.channel?.test(registration.channel) || r.module?.test(module)));
  if (rule?.owner === 'B') return { category: 'B', reason: rule.reason, basis: 'rule' };
  if (registration.sync) {
    if (!rule || rule.owner === 'W' || SYNC_LOCAL_DOMAINS.has(rule.reason)) {
      const reason = rule?.reason === '账号与凭据'
        ? '同步通道·账号提示：只读 profile 里的首帧提示（事件流连上之前就要回答），登录状态仍以 Host 为准'
        : '同步通道·界面设置：窗口本地读同一份 profile 文件';
      return { category: 'S', sub: 'local', reason, basis: 'dependency' };
    }
    return {
      category: 'S', sub: 'mirror', basis: 'dependency',
      reason: `同步通道·${rule.reason}：数据归 Host，需窗口缓存镜像（Host 经事件流推送，窗口同步回答缓存）或改界面为异步，放进对应小批单独设计`,
    };
  }
  if (rule && rule.owner !== 'A') {
    return { category: rule.owner, sub: rule.sub, reason: rule.reason, domain: rule.reason, basis: 'rule', windowHalf: rule.windowHalf };
  }
  const gui = registration.gui ?? [];
  const domain = rule?.reason ?? UNLISTED_DOMAIN;
  if (gui.length) {
    return { category: 'C', sub: 'two-phase', domain, reason: `${domain}，但处理函数用到窗口 API：${gui.join('、')}；窗口做界面动作，数据那一半调 Host`, basis: 'dependency' };
  }
  if (rule) return { category: 'A', reason: domain, domain, basis: 'rule' };
  return { category: 'A', reason: '未登记前缀，处理函数没有用到窗口 API', domain, basis: 'default' };
}

export function moduleGroup(file) {
  const inner = file.replace(MAIN_PREFIX, '');
  const parts = inner.split('/');
  return parts.length > 1 ? parts[0] : inner.replace(/\.tsx?$/, '');
}

const CATEGORIES = ['contract', 'client', 'legacy', 'A', 'B', 'W', 'S', 'R', 'C'];
const SUBS = ['S:local', 'S:mirror', 'C:backend', 'C:two-phase', 'C:two-phase-connected', 'C:device-link', 'C:window', 'C:special'];
export const SUB_LABELS = {
  'S:local': '同步·本地（窗口读 profile：界面设置与首帧提示）',
  'S:mirror': '同步·数据归 Host（需窗口缓存镜像）',
  'C:device-link': 'C-设备互联（两半已接通）',
  'C:backend': 'C-后台',
  'C:two-phase': 'C-两段式（窗口做界面动作，数据调 Host）',
  'C:two-phase-connected': 'C-两段式（两半已接通）',
  'C:window': 'C-窗口本地',
  'C:special': 'C-专项设计（安全边界）',
};
const subKey = (row) => (row.sub ? `${row.category}:${row.sub}` : null);

export function isHostWork(row) {
  return row.category === 'A' || (row.category === 'C' && (row.sub === 'backend' || (row.sub === 'two-phase' && !row.windowHalf)));
}
export const debtKey = (row) => `${row.kind}:${row.channel}`;

export function isDebt(row) {
  return isHostWork(row) || (row.category === 'S' && row.sub === 'mirror');
}

export function debtRows(rows) {
  const unique = new Map();
  for (const row of rows.filter(isDebt)) {
    if (!unique.has(debtKey(row))) unique.set(debtKey(row), row);
  }
  return [...unique.values()].sort((a, b) => debtKey(a).localeCompare(debtKey(b)));
}

export function checkDebtBaseline(rows, baseline) {
  if (!baseline) throw new Error(`基线文件 ${DEBT_BASELINE_REL_PATH} 不存在，请从目标分支恢复受控基线后再检查`);
  const allowed = new Set(baseline.channels ?? []);
  const debts = debtRows(rows);
  const newRows = debts.filter((row) => !allowed.has(debtKey(row)));
  const current = new Set(debts.map(debtKey));
  const stale = (baseline.channels ?? []).filter((key) => !current.has(key));
  if (!newRows.length) return { newRows, stale };
  const lines = newRows.map((row) => `${debtKey(row)}（${row.file}:${row.line}）`);
  throw new Error(`发现新的待迁移 Host 通道：\n${lines.join('\n')}\n请按以下方式处理：\n1. 把通道登记进 Host 合同，在 Host 实现（零 Electron 的 *Core.ts 或 packages/*），Desktop 嵌入模式复用同一核心；\n2. 确属窗口能力（窗口、菜单、托盘等），在 OWNERSHIP_RULES 里归 B/W；\n3. 确需例外，手改基线，并在 PR 正文说明理由。`);
}

export function updateDebtBaseline(rows, baseline) {
  if (!baseline) throw new Error(`基线文件 ${DEBT_BASELINE_REL_PATH} 不存在，请先提供基线`);
  const current = new Set(debtRows(rows).map(debtKey));
  return { ...baseline, channels: [...new Set((baseline.channels ?? []).filter((key) => current.has(key)))].sort() };
}

export function isWindowClass(row) {
  return row.category === 'B' || row.category === 'W' || (row.category === 'S' && row.sub === 'local')
    || (row.category === 'C' && (row.sub === 'window' || row.windowHalf === true));
}

const fileOnly = (site) => site.replace(MAIN_PREFIX, '').replace(/:\d+$/, '');

const channelKey = (kind, channel) => `${kind}:${channel}`;

const unservedCount = (entry) => entry.missing + entry.unsupported;

export function usageCounts(usage) {
  const counts = new Map();
  if (!usage) return counts;
  for (const [channel, entry] of Object.entries(usage.channels ?? {})) {
    const count = usage.mode === 'client' ? unservedCount(entry) : entry.count;
    const key = usage.version === 2 ? channel : channelKey(entry.kind, channel);
    if (count > 0) counts.set(key, count);
  }
  return counts;
}

export function rankUsage(rows, usage, filter = isHostWork) {
  const byChannel = new Map(rows.map((row) => [channelKey(row.kind, row.channel), row]));
  return [...usageCounts(usage)]
    .map(([key, count]) => {
      const row = byChannel.get(key);
      const split = key.indexOf(':');
      const kind = key.slice(0, split);
      const channel = key.slice(split + 1);
      return {
        kind, channel, count, category: row?.category ?? 'unregistered', sub: row?.sub,
        group: row?.group ?? '-', reason: row?.reason ?? '不在静态清单里', row,
      };
    })
    .filter((entry) => (entry.row ? filter(entry.row) : filter === isHostWork))
    .map(({ row: _row, ...entry }) => entry)
    .sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel) || a.kind.localeCompare(b.kind));
}

export function clientBehavior(row, clientReport, embeddedReport, clientRegistrars = new Set()) {
  if (row.perWebContents) return 'per-webcontents';
  const has = (report) => {
    const registered = report?.registered;
    if (!registered) return null;
    return (row.kind === 'invoke' ? registered.invoke : registered.event).includes(row.channel);
  };
  const client = has(clientReport);
  if (client) return 'local';
  if (row.enclosing && clientRegistrars.has(row.enclosing)) return 'local-source';
  if (client === null) return 'unknown';
  if (has(embeddedReport) === false) return 'not-registered-either';
  if (row.kind === 'event') return 'dropped';
  return row.channel.startsWith('maker:') ? 'unsupported' : 'no-handler';
}

export const CLIENT_BEHAVIOR_LABELS = {
  local: '窗口本地照常处理',
  'local-source': '窗口本地照常处理（源码判定：客户端分支调用其注册函数；客户端快照早于这次改动，未实测）',
  unsupported: '被拒：UNSUPPORTED_CAPABILITY',
  'no-handler': '被拒：No handler registered',
  dropped: '消息无人监听（被丢弃）',
  'not-registered-either': '两次快照都未注册（按需注册或未走到）',
  'per-webcontents': '注册在插件页面的 webContents.ipc 上，主进程快照不覆盖',
  unknown: '没有客户端模式快照',
};
const REJECTED = new Set(['unsupported', 'no-handler', 'dropped']);

const LOCAL = new Set(['local', 'local-source']);

export function hostFamilies(hostRows, usage) {
  const families = new Map();
  for (const row of hostRows) {
    const domain = row.domain ?? row.reason;
    const family = families.get(domain) ?? { domain, total: 0, used: 0, calls: 0, groups: new Map() };
    family.total += 1;
    if (row.used) {
      family.used += 1;
      family.calls += row.used;
    }
    family.groups.set(row.group, (family.groups.get(row.group) ?? 0) + 1);
    families.set(domain, family);
  }
  return [...families.values()]
    .map((family) => ({
      ...family,
      used: usage ? family.used : null,
      calls: usage ? family.calls : null,
      groups: [...family.groups].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    }))
    .sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0) || b.total - a.total || a.domain.localeCompare(b.domain));
}

export function summarize({ registrations, unresolved, adapters = [], contract, clientRegistrars = [], embeddedRegistrars = [] }, usage, clientUsage = null) {
  const registrars = new Set(clientRegistrars);
  const embeddedOnly = new Set(embeddedRegistrars);
  const channels = new Map();
  for (const registration of registrations) {
    const key = `${registration.kind}:${registration.channel}`;
    const existing = channels.get(key);
    if (existing) {
      const developmentOnly = existing.developmentOnly && registration.developmentOnly;
      const embeddedPluginPipeOnly = existing.embeddedPluginPipeOnly && registration.embeddedPluginPipeOnly;
      if (owningFile(existing) !== owningFile(registration)) existing.multipleModules = true;
      if (existing.perWebContents && !registration.perWebContents) {
        Object.assign(existing, registration, { perWebContents: false, group: moduleGroup(owningFile(registration)) });
      }
      if (!developmentOnly) delete existing.developmentOnly;
      if (!embeddedPluginPipeOnly) delete existing.embeddedPluginPipeOnly;
      existing.sites.push(`${registration.file}:${registration.line}`);
      existing.gui = [...new Set([...existing.gui, ...(registration.gui ?? [])])].sort();
      existing.sync ||= Boolean(registration.sync);
      if (registration.proxyInput) existing.proxyInput = true;
      continue;
    }
    channels.set(key, {
      ...registration,
      gui: registration.gui ?? [],
      group: moduleGroup(owningFile(registration)),
      sites: [`${registration.file}:${registration.line}`],
    });
  }
  for (const row of channels.values()) {
    row.sites = [...new Set(row.sites)];
    Object.assign(row, classify(row, contract));
  }
  const rows = [...channels.values()].sort((a, b) => a.group.localeCompare(b.group) || a.channel.localeCompare(b.channel) || a.kind.localeCompare(b.kind));
  const totals = Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
  const subs = Object.fromEntries(SUBS.map((key) => [key, 0]));
  const basis = {};
  for (const row of rows) {
    totals[row.category] += 1;
    if (subKey(row)) subs[subKey(row)] += 1;
    if (row.basis) basis[`${row.category}:${row.basis}`] = (basis[`${row.category}:${row.basis}`] ?? 0) + 1;
  }
  const registeredContractKeys = new Set(rows.map(contractKey));
  const missingContract = [...contract].filter((key) => !registeredContractKeys.has(key)).sort();
  const groups = new Map();
  for (const row of rows) {
    const group = groups.get(row.group) ?? { group: row.group, total: 0, ...Object.fromEntries(CATEGORIES.map((c) => [c, 0])) };
    group[row.category] += 1;
    group.total += 1;
    groups.set(row.group, group);
  }
  const counts = usageCounts(usage);
  for (const row of rows) {
    row.used = counts.get(channelKey(row.kind, row.channel)) ?? 0;
    if (isWindowClass(row)) {
      row.skippedInClientSource = Boolean(!row.perWebContents && row.enclosing && embeddedOnly.has(row.enclosing) && !registrars.has(row.enclosing));
      row.clientBehavior = clientBehavior(row, clientUsage, usage, registrars);
    }
  }
  let usedTotals = null;
  if (usage) {
    const byChannel = new Map(rows.map((row) => [channelKey(row.kind, row.channel), row]));
    usedTotals = { total: 0, calls: 0, unregistered: 0, ...Object.fromEntries([...CATEGORIES, ...SUBS].map((c) => [c, 0])) };
    for (const [key, count] of counts) {
      const row = byChannel.get(key);
      usedTotals.total += 1;
      usedTotals.calls += count;
      if (!row) { usedTotals.unregistered += 1; continue; }
      usedTotals[row.category] += 1;
      if (subKey(row)) usedTotals[subKey(row)] += 1;
    }
  }
  const hostRows = rows.filter(isHostWork);
  const ranking = usage ? rankUsage(rows, usage) : null;
  const hostWork = {
    total: hostRows.length,
    A: totals.A,
    cBackend: subs['C:backend'],
    cTwoPhase: hostRows.filter((row) => row.sub === 'two-phase').length,
    used: ranking ? ranking.length : null,
    calls: ranking ? ranking.reduce((sum, entry) => sum + entry.count, 0) : null,
    usedA: ranking ? ranking.filter((e) => e.category === 'A' || e.category === 'unregistered').length : null,
  };
  const families = hostFamilies(hostRows, usage);
  const windowRows = rows.filter(isWindowClass);
  const windowStatus = {
    total: windowRows.length,
    registered: windowRows.filter((row) => LOCAL.has(row.clientBehavior)).length,
    fromSource: windowRows.filter((row) => row.clientBehavior === 'local-source').length,
    unregistered: windowRows.filter((row) => REJECTED.has(row.clientBehavior)).length,
    other: windowRows.filter((row) => !LOCAL.has(row.clientBehavior) && !REJECTED.has(row.clientBehavior)).length,
  };
  return {
    rows, totals, subs, basis, usedTotals, ranking, hostWork, windowStatus, families,
    groups: [...groups.values()].sort((a, b) => b.A - a.A || a.group.localeCompare(b.group)),
    unresolved, adapters, missingContract,
  };
}

function code(text) {
  const value = String(text);
  if (!/[\\`|&<>\r\n]/.test(value)) return `\`${value}\``;
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '|': '&#124;',
    '\\': '&#92;', '`': '&#96;', '\r': '&#13;', '\n': '&#10;' };
  return `<code>${value.replace(/[&<>|\\`\r\n]/g, (char) => entities[char])}</code>`;
}
const label = (row) => row.windowHalf ? 'C-两段式（窗口半段）' : (subKey(row) ? SUB_LABELS[subKey(row)] : row.category);
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byChannel = (a, b) => byCodeUnit(a.channel, b.channel) || byCodeUnit(a.kind, b.kind);

function renderRow(row) {
  const category = row.reason ? `${label(row)}（${row.reason}）` : row.category;
  const behavior = isWindowClass(row) ? CLIENT_BEHAVIOR_LABELS[row.clientBehavior] : '—';
  const files = [...new Set(row.sites.map(fileOnly))];
  const more = files.length > 1 ? ` 等 ${files.length} 个文件` : '';
  return `| ${code(row.channel)} | ${row.kind} | ${category} | ${behavior} | ${row.used} | \`${files[0]}\`${more} |`;
}

export function renderMarkdown(summary) {
  const { rows } = summary;
  const lines = [];
  const push = (...items) => lines.push(...items);
  push('# Host 通道覆盖清单（脚本生成）', '');
  push('> 由 `node scripts/host-channel-coverage.mjs` 生成，不要手工修改。本文件只有固定说明和逐通道一行（按通道名排序），');
  push('> 各类计数、巡检调用汇总与排行打印在脚本的标准输出和 `--json` 里，CI 的 `pnpm check:host-channels` 也写进 job summary；');
  push('> 行号只在 `--json` 里。归属规则正本在脚本的 `OWNERSHIP_RULES`。', '');
  push('统计对象是桌面主进程（`apps/desktop/src/main`，不含测试）里所有 `ipcMain.handle/on`');
  push('及其包装函数注册的通道；注册、调用次数和排行均按 `(kind, channel)` 区分。', '');
  push('计数报告 v2 分别保存同名 invoke / event。旧报告按记录的 `kind` 归类；若旧采样已混算，无法事后拆分，需重新采样。', '');

  push('## 分类', '');
  push('| 分类 | 含义 |', '|---|---|');
  push('| contract | 按通道名及调用类型匹配 Host 合同、通用路由或预取登记；客户端窗口转发给 Host，或从 Host 预取后同步回答 |');
  push('| legacy | 旧版桌面兼容或预留入口，保留原处理器，当前客户端界面不依赖它 |');
  push('| client | 客户端模式自己的通道（连接状态、重连） |');
  push('| **A** | 必须由后台处理：读写后台持有的数据或运行状态 |');
  push('| **B** | 由 Desktop 承担：窗口能力及明确保留的过渡期通道 |');
  push('| **W** | 窗口本地职责：本机设置、展示缓存和桌面启动状态 |');
  push('| **S** | 同步通道（给 `event.returnValue` 赋值）：不能转发给 Host |');
  push(`| 　S·本地 | ${SUB_LABELS['S:local']} |`, `| 　S·镜像 | ${SUB_LABELS['S:mirror']} |`);
  push('| **R** | 回执通道：主进程向界面要数据，界面回执；先不排期 |');
  push('| **C** | 跨两边。两段式按接通状态区分；已接通的两段式和设备互联入口不计入 Host 待办 |');
  for (const key of SUBS.filter((key) => key.startsWith('C:'))) push(`| 　${SUB_LABELS[key]} | |`);
  push('');
  push('**真正要 Host 做的 = A + C-后台 + C-两段式中需 Host 处理的通道。** 同步通道（S）与回执通道（R）单列，不在 A 里；C-窗口本地与 C-专项设计不计入。'
    + '**窗口类** = B + W + S·本地 + C-窗口本地 + C-两段式的纯窗口半段，客户端模式下应由窗口本地照常处理。', '');
  push('- S·本地：界面设置与登录首帧提示，由窗口本地读同一份 profile 文件，客户端模式下照常注册（登录状态本身仍以 Host 为准）。S·镜像：数据归 Host（插件状态），'
    + '需要“窗口缓存镜像”（Host 经事件流推送、窗口同步回答缓存）或把界面改成异步，单独设计，放进对应的小批（插件那批），不混进 1a。');
  push('- R：主进程发请求、界面用本地存储里的数据回执。Host 要这些数据得经窗口往返一次，不是普通的“接一个接口”；先标出来，不排期。');
  push('- C-后台：换窗口时不能断、网页和手机也要用，计入要 Host 做的（终端优先级低）。C-两段式：窗口保留处理者做界面动作，数据那一半调 Host，'
    + '仅承担窗口半段的通道不计入 Host 工作，其余计入。C-窗口本地：路径来自用户在本窗口的选择，客户端模式下照常注册，不计入。'
    + 'C-专项设计：安全边界，先读 docs/product-rules/input-handoff.md，方案出来前不动。', '');
  push('合同一侧（`hostChannelContract.ts`、`host-delegation.ts`、客户端模式预取、Host 通用路由的登记表 `hostIpcEntries/`）的通道名全部静态解析：解析不出任何一个时脚本直接失败，不会生成本清单。插件同步镜像按 `host-ghost-mirrors.ts` 的 `HOST_GHOST_MIRROR_REQUIREMENTS` 计入合同：只有它要求的读写通道都已在上述合同里，才算客户端模式由 Host 回答。', '');

  push('## 归属规则', '');
  push('按顺序匹配，先中先得；通道名或注册模块（`apps/desktop/src/main` 下的路径）命中即算。');
  push('1. B 规则直接定类。');
  push(`2. 处理函数给 \`event.returnValue\` 赋值的同步通道判 S：命中 W 规则、领域为${[...SYNC_LOCAL_DOMAINS].join('、')}或未登记前缀的为 S·本地，其余为 S·镜像。`);
  push('3. 限定调用类型的规则只匹配对应类型；legacy、W、R、C 规则直接定类（C 规则带细分）。');
  push('4. A 规则只标领域；处理函数及其调用的两层桌面源码函数（含参数默认值，不含被调函数里的嵌套回调）若用到下面的窗口 API，改判 C-两段式。');
  push('5. 没有命中任何规则：用到窗口 API 判 C-两段式，否则判 A（默认）。', '');
  push('| 归属 | 原因 | 通道名 | 注册模块 |', '|---|---|---|---|');
  for (const rule of OWNERSHIP_RULES) {
    const owner = label({ ...rule, category: rule.owner });
    push(`| ${owner} | ${rule.reason} | ${rule.channel ? code(rule.kind ? `${rule.kind}:${rule.channel.source}` : rule.channel.source) : '—'} | ${rule.onlyModule ? code(rule.onlyModule) : rule.module ? code(rule.module.source) : '—'} |`);
  }
  push('');
  push(`窗口 API：Electron 导出 ${[...GUI_EXPORTS].map(code).join('、')}；`
    + `成员 ${Object.entries(GUI_MEMBERS).flatMap(([owner, members]) => [...members].map((m) => code(`${owner}.${m}`))).join('、')}；`
    + '以及 `new BrowserWindow`。不计入：发送方校验（`src/main/security/`，客户端模式下由 Host 令牌鉴权），'
    + '以及发给某个窗口的推送（`webContents.fromId`、`event.sender`，客户端模式下推送走 Host 事件流）。', '');

  push('## 全部通道', '');
  push(`“调用次数”取自调用计数报告（默认 \`${USAGE_REL_PATH}\`）。“客户端模式下”只填窗口类：对照客户端模式快照（默认 \`${CLIENT_USAGE_REL_PATH}\`，取在登录页，`
    + '登录后才注册的处理者不在其中）与普通模式快照，客户端快照里没有、普通模式快照里有，就是该在窗口本地处理却没有注册的通道；'
    + '快照之后客户端分支（`registerMakerIpcsAfterSplash` 的 `if (hostClientMode)` 分支）新调用的注册函数从源码读出，记为“源码判定”。', '');
  push('| 通道 | 类型 | 归属 | 客户端模式下 | 调用次数 | 注册文件 |', '|---|---|---|---|---:|---|');
  for (const row of [...rows].sort(byChannel)) push(renderRow(row));
  return `${lines.join('\n')}\n`;
}

export function renderSummary(summary, { usageSource, clientSource } = {}) {
  const { rows, totals, subs, basis, groups, unresolved, adapters, missingContract, ranking, usedTotals, hostWork, windowStatus, families = [] } = summary;
  const lines = [];
  const push = (...items) => lines.push(...items);
  const used = (key) => (usedTotals ? `（巡检调用 ${usedTotals[key]}）` : '');
  push('## Host 通道覆盖汇总', '');
  push(`**真正要 Host 做的 = A + C-后台 + C-两段式中需 Host 处理的通道 = ${hostWork.A} + ${hostWork.cBackend} + ${hostWork.cTwoPhase} = ${hostWork.total}**`
    + (ranking ? `；巡检实际调用到 **${hostWork.used}** 个（${hostWork.calls} 次，其中 A ${hostWork.usedA}）。` : '。'), '');
  push('| 分类 | 通道数 |', '|---|---:|');
  for (const key of CATEGORIES) {
    push(`| ${key} | ${totals[key]}${used(key)} |`);
    for (const sub of SUBS.filter((s) => s.startsWith(`${key}:`))) push(`| 　${SUB_LABELS[sub]} | ${subs[sub]}${used(sub)} |`);
  }
  push(`| 合计 | ${rows.length} |`, '');
  const behaviors = {};
  for (const row of rows.filter(isWindowClass)) behaviors[row.clientBehavior] = (behaviors[row.clientBehavior] ?? 0) + 1;
  push(`**窗口类**在客户端模式下：已注册 **${windowStatus.registered}**`
    + (windowStatus.fromSource ? `（其中 ${windowStatus.fromSource} 个只有源码判定）` : '')
    + `、未注册 **${windowStatus.unregistered}**、快照无法判断 ${windowStatus.other}。`, '');
  const behaviorLines = Object.entries(CLIENT_BEHAVIOR_LABELS)
    .filter(([key]) => behaviors[key])
    .map(([key, label]) => `- ${label}：${behaviors[key]}`);
  if (behaviorLines.length) push(...behaviorLines, '');
  push(`判定依据：${Object.entries(basis).sort().map(([key, count]) => `${key} ${count}`).join('、')}。`, '');
  push(`来源：${usageSource ?? '没有普通模式快照'}；客户端：${clientSource ?? '没有客户端模式快照'}。`, '');
  if (unresolved.length) {
    push(`未能静态解析通道名的注册点 ${unresolved.length} 处：`, '');
    for (const entry of unresolved) push(`- \`${fileOnly(entry.file)}\` — ${code(entry.expression)}`);
    push('');
  }
  if (adapters.length) push(`转发适配器 ${adapters.length} 处：${[...new Set(adapters.map((entry) => `\`${fileOnly(entry.file)}\``))].join('、')}`, '');
  if (missingContract.length) push(`合同里有、但桌面主进程没有注册的通道 ${missingContract.length} 个：${missingContract.map((channel) => `\`${channel}\``).join('、')}`, '');
  const rejected = rows.filter((row) => isWindowClass(row) && REJECTED.has(row.clientBehavior)).sort(byChannel);
  if (rejected.length) push(`窗口类但客户端模式下未注册（${rejected.length}）：${rejected.map((row) => `${code(row.channel)}（${CLIENT_BEHAVIOR_LABELS[row.clientBehavior]}）`).join('、')}`, '');

  if (families.length) {
    push('### 要 Host 做的：按领域排行', '');
    push('| # | 领域 | 通道数 | 巡检调用到 | 调用次数 | 主要模块 |', '|---:|---|---:|---:|---:|---|');
    families.forEach((family, index) => {
      const top = family.groups.slice(0, 3).map(([group, count]) => `${group} ${count}`).join('、');
      push(`| ${index + 1} | ${family.domain} | ${family.total} | ${family.used ?? '-'} | ${family.calls ?? '-'} | ${top} |`);
    });
    push('');
  }
  if (ranking) {
    push(`### 要 Host 做的：实际调用排行（${hostWork.used} 个通道，${hostWork.calls} 次）`, '');
    push('| # | 通道 | 类型 | 调用次数 | 归属 | 领域／原因 | 模块 |', '|---:|---|---|---:|---|---|---|');
    ranking.forEach((entry, index) => {
      const owner = entry.sub ? SUB_LABELS[`${entry.category}:${entry.sub}`] : entry.category;
      push(`| ${index + 1} | ${code(entry.channel)} | ${entry.kind} | ${entry.count} | ${owner} | ${entry.reason} | ${entry.group} |`);
    });
    push('');
  }
  push('### 按注册模块', '');
  push('| 模块 | 已代理 | legacy | A | B | W | S | R | C | 合计 |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const group of groups) {
    push(`| ${group.group} | ${group.contract + group.client} | ${group.legacy} | ${group.A} | ${group.B} | ${group.W} | ${group.S} | ${group.R} | ${group.C} | ${group.total} |`);
  }
  return `${lines.join('\n')}\n`;
}

function readReport(explicit, fallbackRel) {
  const fallback = path.join(repoRoot, fallbackRel);
  const file = explicit ?? (fs.existsSync(fallback) ? fallback : undefined);
  if (!file) return { report: null, source: undefined };
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rel = path.relative(repoRoot, path.resolve(file)).split(path.sep).join('/');
  return { report, source: `\`${rel}\`（${report.source}；${report.mode} 模式，${report.startedAt.slice(0, 10)}）` };
}

export function checkCoverageInvariants(summary) {
  const issues = [];
  if (summary.unresolved.length > 0) {
    const sites = summary.unresolved.map((e) => `${e.file}:${e.line} ${e.expression}`).join('\n  ');
    issues.push(`unresolved IPC channel registrations (${summary.unresolved.length})，请在调用点传入字面量或可静态展开的常量，保留可追踪的 IPC 来源；新增动态代理须登记 IPC_PROXY_INPUTS 并补充调用方测试：\n  ${sites}`);
  }
  const skippedInSource = (summary.rows ?? [])
    .filter((row) => isWindowClass(row) && row.skippedInClientSource)
    .map((row) => `${row.kind}:${row.channel} (embedded-only registrar: ${row.enclosing})`);
  if (skippedInSource.length > 0) {
    issues.push(`window-class IPC channels skipped on client-mode source path (${skippedInSource.length}): ${skippedInSource.join(', ')}`);
  }
  const rejectedWindow = (summary.rows ?? [])
    .filter((row) => isWindowClass(row) && !row.skippedInClientSource && REJECTED.has(row.clientBehavior))
    .map((row) => `${row.kind}:${row.channel} (${row.clientBehavior})`);
  if (rejectedWindow.length > 0) {
    issues.push(`window-class IPC channels rejected in client mode (${rejectedWindow.length}): ${rejectedWindow.join(', ')}`);
  }
  return issues;
}

function checkDeviceLinkCoverage(rows) {
  const service = createService([path.join(repoRoot, 'apps/host/src/main.ts')]);
  try {
    const program = service.getProgram();
    const { constValues } = createConstResolver(program.getTypeChecker());
    return [...checkRegisteredOwners(rows), ...checkHostDeviceRegistrations(ts,
      file => program.getSourceFile(path.join(repoRoot, file)), constValues)];
  } finally {
    service.dispose();
  }
}

export function handleCoverageFiles(summary, { root = repoRoot, ...options }) {
  if (summary.unresolved.length && !options.checkOnly) throw new Error(checkCoverageInvariants(summary)[0]);
  const rows = new Map(summary.rows.map(row => [debtKey(row), renderRow(row)]));
  if (rows.size !== summary.rows.length) throw new Error('Duplicate channel identity');
  return reconcileShards(root, rows, new Set(debtRows(summary.rows).map(debtKey)), options);
}

function emitInventory(dir, summary, baseline) {
  const destination = fs.realpathSync(dir);
  const inside = path.relative(fs.realpathSync(repoRoot), destination);
  if (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside)) throw new Error('Output must be outside checkout');
  const folder = path.join(destination, 'docs/host');
  fs.mkdirSync(folder, { recursive: true });
  if (fs.realpathSync(folder) !== folder) throw new Error('Invalid artifact directory');
  replaceFile(path.join(destination, DOC_REL_PATH), renderMarkdown(summary));
  replaceFile(path.join(destination, DEBT_BASELINE_REL_PATH), JSON.stringify(baseline, null, 2) + '\n');
}

function verifyInvokeOwnership(rows) {
  const rendererRoot = path.join(desktopRoot, 'src/renderer');
  const rendererFiles = ts.sys.readDirectory(rendererRoot, ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
    ['**/__tests__/**', '**/vendor/**']).filter(file => !isTestFile(file));
  const roots = [...deviceRouteFiles, 'apps/desktop/src/preload/preload.ts', 'apps/desktop/src/preload/sidebarWindowPreload.ts',
    'apps/desktop/src/renderer/vite-env.d.ts',
    'apps/desktop/src/shared/pluginContributions.ts', 'apps/desktop/src/shared/botGroupChat.ts'].map(file => path.join(repoRoot, file));
  const program = ts.createProgram([...roots, ...rendererFiles], {
    noLib: true, noResolve: true, allowJs: true, types: [], target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
  });
  const checker = program.getTypeChecker();
  const { constValues } = createConstResolver(checker);
  const { REMOTE_INVOKE_ALLOWLIST } = desktopRequire('tsx/cjs/api').require('../packages/device-link/src/allowlist.ts', import.meta.url);
  return checkInvokeOwnership(ts, rows, file => program.getSourceFile(path.join(repoRoot, file)),
    rendererFiles.map(file => program.getSourceFile(file)), checker, constValues, REMOTE_INVOKE_ALLOWLIST);
}

export function verifyDeviceInvokes(rows, read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8')) {
  const load = desktopRequire('tsx/cjs/api').require;
  const protocol = load('../packages/device-link/src/index.ts', import.meta.url);
  const sources = new Map();
  function source(file) {
    if (!sources.has(file)) sources.set(file, ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true));
    return sources.get(file);
  }
  return checkDeviceInvokeOwnership(ts, rows, source, protocol, protocol.REMOTE_INVOKE_ALLOWLIST);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const checkOnly = flag('--check');
  if (checkOnly && flag('--seed-debt-baseline')) throw new Error('--check 和 --seed-debt-baseline 不能同时使用');
  if (flag('--seed-debt-baseline')) throw new Error('Cannot reseed sharded inventory');
  const emitDir = option('--emit-dir') ?? process.env.HOST_CHANNEL_EMIT_DIR;
  const retire = args.flatMap((arg, i) => arg === '--retire-registration' ? [args[i + 1]] : []);
  if (retire.length && (checkOnly || flag('--stdout'))) throw new Error('Retirement is a generation option');
  const started = Date.now();
  const inventory = collectInventory();
  const usage = readReport(option('--usage'), USAGE_REL_PATH);
  const clientUsage = readReport(option('--client-usage'), CLIENT_USAGE_REL_PATH);
  const summary = summarize(inventory, usage.report, clientUsage.report);
  const report = renderSummary(summary, { usageSource: usage.source, clientSource: clientUsage.source });
  const jsonPath = option('--json');
  if (jsonPath) fs.writeFileSync(jsonPath, `${JSON.stringify({ ...summary, contract: [...inventory.contract].sort() }, null, 2)}\n`);
  const stdout = flag('--stdout');
  if (stdout) process.stdout.write(renderMarkdown(summary));
  let debtIssue, baseline;
  try {
    const ledgerSummary = option('--usage') || option('--client-usage')
      ? summarize(inventory, readReport(undefined, USAGE_REL_PATH).report, readReport(undefined, CLIENT_USAGE_REL_PATH).report) : summary;
    baseline = handleCoverageFiles(ledgerSummary, { base: option('--base') ?? process.env.HOST_CHANNEL_BASE,
      checkOnly: checkOnly || stdout, retire });
    console.error('[host-channel-coverage] 基线过期条目：0 (stale=0)');
    if (!stdout && !checkOnly) process.stdout.write(report);
  } catch (error) { debtIssue = error; }
  const { totals } = summary;
  console.error(`[host-channel-coverage] ${summary.rows.length} channels: contract=${totals.contract} client=${totals.client} legacy=${totals.legacy} A=${totals.A} B=${totals.B} W=${totals.W} S=${totals.S} R=${totals.R} C=${totals.C} hostWork=${summary.hostWork.total} unresolved=${summary.unresolved.length} (${Date.now() - started}ms)`);
  const issues = checkOnly ? [
    ...checkCoverageInvariants(summary),
    ...checkDeviceLinkCoverage(summary.rows),
    ...verifyInvokeOwnership(summary.rows),
    ...verifyDeviceInvokes(summary.rows),
  ] : [];
  if (stdout && !checkOnly && summary.unresolved.length) issues.push(checkCoverageInvariants(summary)[0]);
  if (debtIssue) issues.push(debtIssue.message);
  if (!issues.length && emitDir) emitInventory(emitDir, summary, baseline);
  const failure = issues.length ? `\n### --check FAILED\n\n- ${issues.join('\n- ')}\n` : '';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}${failure}`);
  if (failure) {
    if (!flag('--stdout')) process.stdout.write(report);
    console.error(`[host-channel-coverage] --check FAILED:\n- ${issues.join('\n- ')}`);
    process.exitCode = 1;
  }
}
