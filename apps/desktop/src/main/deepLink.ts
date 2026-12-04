import { parseSettingsNavigationUrl, parseSettingsNavigationTarget, type SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { normalizeGiftCardCode } from '../shared/giftCard.js';
/**
 * deepLink — cindy:// (+ 历史 xdt-maker://) custom URL scheme + folder-context-menu handoff
 * ---------------------------------------------------------------------------
 * URL 形态(scheme 单点在 shared/deepLinkSchemes.ts:生成一律主 scheme cindy://,
 * 解析主 + 历史 scheme 都认——存量消息里的 xdt-maker:// 老链接不能死):
 *   cindy://chat-invite/<token>            —— 打开群邀请，自动预览后由用户确认加入;
 *   cindy://public-group/<address>         —— 打开群的公开地址，同样先预览、由用户确认加入;
 *                                             口令残缺时只回报「链接无效」,不带链接内容
 *   cindy://gift/<code>                     —— 礼品卡兑换码:打开计费页的兑换弹窗并预填;
 *                                             兑换码等同于可领取的余额,不进日志
 *   cindy://session/<sessionId>             —— sessionId 直接是 string id
 *   cindy://project/<urlencoded-workingDir> —— workingDir 全路径 URL-encoded
 *   cindy://settings/providers[?connect=<providerId>] —— 打开设置「模型供应商」页,
 *   cindy://settings/builtin-tools —— 打开设置「内置工具」页(Computer Use 开关与系统权限引导;
 *     agent 发现 Computer Use 未开启时把这条链接给用户),
 *   cindy://settings/im-bot[?group=cindy|personal] —— 打开设置「IM 机器人」页并定位分区
 *     (官方飞书机器人给未关联用户的引导卡经 https 中转页唤起这条链接),
 *     可选 connect 直达指定内置渠道或预设的接入流程(白名单校验,见 parseDeepLink)
 *
 * 命令行参数形态 (右键菜单 / 命令行):
 *   --open-folder <absolute-path>   或   --open-folder=<absolute-path>
 *     —— 不走 URL 编解码,argv 透传原始文件系统路径,绕开 % / 空格 / 中文坑。
 *     —— 内部转换为 { type: 'new-session', workingDir } payload,与 deep link
 *        共用 dispatch / pending / IPC 通道,renderer 端 onDeepLinkNavigate 一处分发。
 *
 * 由 bootstrap-electron 在以下入口调:
 *   1. app.on('open-url')           — macOS 已运行 / 冷启动均触发 (deep link)
 *   2. app.on('second-instance')    — Windows 第二实例被系统重定向到此 (deep link 或 --open-folder)
 *   3. 冷启动 process.argv 末尾扫描  — Windows 首次启动 (deep link 或 --open-folder)
 *
 * 跨平台行为:
 *   - macOS LaunchServices: 注册靠 Info.plist 的 CFBundleURLTypes (打包时由
 *     electron-packager 写入,见 forge.config.ts packagerConfig.protocols)
 *   - Windows / Linux: 运行时对每个 scheme(cindy / xdt-maker)各调一次
 *     app.setAsDefaultProtocolClient 写注册表 / .desktop entry
 *
 * Pending 缓存 + pull-on-mount:
 *   - 冷启动期间 mainWindow 还没 ready / renderer 还没挂 listener → 进 pendingDeepLink
 *   - 已登录用户:MainLayout mount 后会通过 IPC 'deep-link:take-pending' 拉一次,
 *     拉到非空 payload 就分发。供应商导入始终先入 pending，事件仅唤醒同一 take 路径。
 *   - 未登录用户:冷启动 + deep link 后 LoginPage 接管,pendingDeepLink 保留;
 *     用户完成 Feishu OAuth → MainLayout 第一次 mount → 同一条 pull 路径消费 payload,
 *     不会因为登录流程跳过而丢失"点击右键打开"这个意图。
 *
 * dev 模式说明:
 *   未打包实例不注册 OS 协议，避免退出后仍将正式链接交给临时 checkout 的 Electron。
 *   macOS 不保存 setAsDefaultProtocolClient 的 Windows-only path / args，冷启动 stock
 *   Electron.app 会丢失项目入口。URL / argv 接收和解析仍可测试；系统唤起用 packaged build。
 */

import { isLocalPluginSnapshotId, isValidPluginResourceId } from '@cindy/plugin-protocol';
import { app, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARE_FILE_EXTS } from '../shared/fileTypes';
import { parseProviderShareInvitationIntent, parseSharedTaskInvitationIntent } from '@cindy/device-link';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { createLogger } from './logger';
import { buildSessionDeepLink } from './sessionDeepLink';
import { cancelPendingWindowHide } from './mainWindowCloseBehavior';
import { isValidGhostId } from '../shared/ghost';
import { registerWindowsDeepLinkName } from './deepLinkWindowsRegistration';
import {
  DEEP_LINK_PRIMARY_SCHEME,
  DEEP_LINK_SCHEMES,
  DEEP_LINK_URL_PREFIX,
  isDeepLinkProviderConnectId,
  matchDeepLinkPrefix,
} from '../shared/deepLinkSchemes';
import { cancelProviderImport, createProviderImportDraftFromRest } from './provider-import/providerImport';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, type DataOwnerBroadcastScope } from './device-link/broadcast-tap';

const log = createLogger('deepLink');

/** 主 scheme(生成 / OS 注册首选)。历史消费点保留此导出名。 */
export const DEEP_LINK_PROTOCOL = DEEP_LINK_PRIMARY_SCHEME;
/** 生成侧前缀(cindy://)。解析侧不要用它做 startsWith——走 matchDeepLinkPrefix。 */
const URL_PREFIX = DEEP_LINK_URL_PREFIX;

/** Windows 右键菜单 / 命令行入口的 flag。值是绝对路径,argv 透传不编解码。 */
export const OPEN_FOLDER_FLAG = '--open-folder';
export const OPEN_SHARE_FILE_FLAG = '--open-share-file';

export type DeepLinkPayload =
  | { type: 'chat-invite'; token: string }
  /** 点开的群邀请链接口令残缺或被改动：不带任何链接内容，只让 Renderer 明确告知。 */
  | { type: 'chat-invite-malformed' }
  /** 群自己的公开地址（`<shareBaseUrl>/g/<address>` 的拉起形式），与群邀请共用同一确认弹窗。 */
  | { type: 'public-group'; address: string }
  | { type: 'shared-task-join'; invitation: string; server: string; link?: string }
  /** 供应商分享链接：原样交给 Renderer 的申请弹窗，由主进程命令再解析与核对区域。 */
  | { type: 'provider-share-join'; link: string }
  | { type: 'plugin'; pluginId: string }
  | { type: 'local-plugin-share'; snapshotId: string }
  /**
   * islandEntryId 只由主进程的灵动岛点击写入(URL 解析从不产生它),标识这一次点击,
   * 供 renderer 在导航落地后申请处置被点的那张卡。
   */
  | { type: 'session'; id: string; deviceId?: string; messageClientId?: string; islandEntryId?: string; openDeliveryReceipt?: true }
  | { type: 'chat-message'; groupId: string; messageId: string; threadRootId?: string; conversationKind?: 'direct' }
  | { type: 'project'; workingDir: string }
  /**
   * 由 --open-folder argv 触发的 "新建对话 + 预填工作目录"。
   * 与 'project' 区别:'project' 是聚焦已有 project 节点;'new-session' 直接落
   * NewMakerDraftRoute,workingDir 不依赖 project 树是否存在该目录。
   */
  | { type: 'new-session'; workingDir: string }
  | { type: 'share-import'; filePath: string }
  /** 外部 URL 内的凭证已在 Main 转成短期草稿；跨进程只传随机 id。 */
  | { type: 'provider-import'; importId: string }
  /**
   * 设置页导航。两个来源:
   *   1. 主进程内部发起(全局浮层等独立窗口把用户带回主窗口的准确设置页);
   *   2. cindy://settings/providers[?connect=<providerId>] 深链(外部工具一键拉起
   *      供应商接入流程)。URL 域只开放 tab=providers;connect 是可选的内置
   *      provider / preset id,经白名单校验后透传给 renderer 已有的消费逻辑。
   */
  | {
      type: 'settings';
      tab: 'voice-input' | 'providers' | 'billing' | 'remote-control' | 'builtin-tools' | 'im-bot' | 'model-groups';
      connect?: string;
      focusDeviceId?: string;
      intent?: 'topup';
      /** 仅 im-bot:定位到「官方」(cindy) 或「个人」(personal) 分区。 */
      imGroup?: 'cindy' | 'personal';
    }
  /**
   * cindy://plugins[/<ghostId>] —— 打开已安装插件列表,带 id 时直达该插件详情页
   * (随包浏览器扩展等外部表面把用户带回对应插件的启用 / 连接设置)。id 须过
   * ghost id 白名单,不合法整条拒绝。
   */
  | { type: 'installed-plugin'; ghostId?: string }
  /** 礼品卡兑换码(已归一为 16 位规范形式)。 */
  | { type: 'gift-card'; code: string }
  /**
   * 纯"把窗口拉回前台"意图,不携带导航语义 (典型来源:OAuth 授权成功页的
   * "打开 xdt-maker" 按钮 / 自动唤起)。main 进程内消化,不发给 renderer、
   * 不进 pending 缓存 (冷启动时 app 启动本身就会前台,缓存无意义)。
   */
  | { type: 'focus' }
  /** Device-bound settings navigation from chat or an authenticated controller. */
  | { type: 'settings-navigation'; target: SettingsNavigationTarget }
  /**
   * 「设置 → 模型供应商」里某个插件引擎的页面。只由 main 在插件页面的请求通过校验后发出
   * (cindy-brain 的 /harnesses/open-settings)，没有对应的 cindy:// 链接，外部无法构造。
   */
  | { type: 'plugin-engine-settings'; engineKey: string };

/**
 * 解析 cindy:// / xdt-maker:// URL 为 typed payload(两种 scheme 都认,
 * 按实际命中的前缀长度切片)。
 * 非本协议、格式残缺或 id/workingDir 为空 → null(让调用方静默丢弃)。
 *
 * 不用 `new URL()` 是因为 WHATWG URL 对 non-special scheme 的 host/pathname
 * 切分行为在不同 Node 版本上有差异(`cindy://session/abc` 的 host 可能
 * 为空、pathname 可能含 `//session/abc`)。手解最稳。
 */
export function parseDeepLink(url: string): DeepLinkPayload | null {
  if (typeof url !== 'string') return null;
  if (/^cindy:\/\/settings-link(?:[/?#]|$)/.test(url)) {
    const target = parseSettingsNavigationUrl(url);
    return target ? { type: 'settings-navigation', target } : null;
  }
  const v2 = parseAgentNetSharingInvitation(url, 'shared-task');
  if (v2) return { type: 'shared-task-join', invitation: v2.receipt.invitation, server: v2.server,
    link: buildAgentNetSharingInvitation(v2.receipt, v2.server) };
  if (parseAgentNetSharingInvitation(url, 'provider-share')) return { type: 'provider-share-join', link: url };
  const invitation = parseSharedTaskInvitationIntent(url);
  if (invitation) return { type: 'shared-task-join', ...invitation };
  if (parseProviderShareInvitationIntent(url)) return { type: 'provider-share-join', link: url };
  if (/^(?:cindy|xdt-maker):\/\/plugin-share(?:[/?#]|$)/i.test(url)) {
    const match = /^(?:cindy|xdt-maker):\/\/plugin-share\/([A-Za-z0-9_-]{32})$/.exec(url);
    return match && isLocalPluginSnapshotId(match[1]) ? { type: 'local-plugin-share', snapshotId: match[1] } : null;
  }
  if (/^(?:cindy|xdt-maker):\/\/plugin(?:[/?#]|$)/i.test(url)) {
    const match = /^(?:cindy|xdt-maker):\/\/plugin\/(c[a-z0-9]{24})$/.exec(url);
    return match && isValidPluginResourceId(match[1]) ? { type: 'plugin', pluginId: match[1] } : null;
  }
  const prefix = matchDeepLinkPrefix(url);
  if (prefix === null) return null;
  const rest = url.slice(prefix.length);
  if (rest.startsWith('chat-invite/')) {
    const token = rest.slice('chat-invite/'.length);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? { type: 'chat-invite', token } : { type: 'chat-invite-malformed' };
  }
  if (rest.startsWith('public-group/')) {
    const address = rest.slice('public-group/'.length);
    return /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(address) ? { type: 'public-group', address } : { type: 'chat-invite-malformed' };
  }
  if (rest.startsWith('gift/')) {
    let raw = rest.slice('gift/'.length).replace(/[/?#].*$/, '');
    try {
      raw = decodeURIComponent(raw);
    } catch {
      return null;
    }
    const code = normalizeGiftCardCode(raw);
    return code ? { type: 'gift-card', code } : null;
  }
  // provider/import 是双段精确路径，必须在通用 type/value 解析前消费。
  if (rest.startsWith('provider/')) {
    const importId = createProviderImportDraftFromRest(rest);
    return importId ? { type: 'provider-import', importId } : null;
  }
  if (/^plugins(?:[/?#]|$)/.test(rest)) {
    const rawId = rest.slice('plugins'.length).replace(/^\//, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (!rawId) return { type: 'installed-plugin' };
    let ghostId: string;
    try {
      ghostId = decodeURIComponent(rawId);
    } catch {
      return null;
    }
    return isValidGhostId(ghostId) ? { type: 'installed-plugin', ghostId } : null;
  }
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return null;
  const type = rest.slice(0, slashIdx);
  const rawValue = rest.slice(slashIdx + 1);
  // 去尾部 ? / # / 多余 /（Windows argv 上的链接有时会被附加引号外的杂字符）
  const cleanedValue = rawValue.replace(/[/?#].*$/, '').replace(/\/+$/, '');
  if (!cleanedValue) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(cleanedValue);
  } catch {
    return null;
  }
  if (!decoded) return null;
  if (type === 'devices') {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(rawValue)) return null;
    return { type: 'settings', tab: 'remote-control', focusDeviceId: rawValue };
  }
  if (type === 'session') {
    const messageClientId = parseSessionQueryParam(rawValue, 'message');
    const deviceId = parseSessionQueryParam(rawValue, 'device');
    const openDeliveryReceipt = parseSessionQueryParam(rawValue, 'receipt') === '1';
    return {
      type: 'session', id: decoded,
      ...(messageClientId ? { messageClientId } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(openDeliveryReceipt ? { openDeliveryReceipt: true as const } : {}),
    };
  }
  if (type === 'project') {
    return { type: 'project', workingDir: decoded };
  }
  if (type === 'focus') {
    // value 只作来源标记 (如 google-auth),解析后不参与行为分发。
    return { type: 'focus' };
  }
  if (type === 'settings') {
    // URL 域只开放精确的 providers 路径(尾随 `/` 可忽略);不能沿用上方对其它
    // payload 的“首段即值”语义,否则 settings/providers/anything 也会被接收。
    const rawSettingsPath = rawValue.replace(/[?#].*$/, '').replace(/\/+$/, '');
    // builtin-tools 只接受裸路径:Computer Use 的开启与系统权限都在那一页完成,没有参数。
    if (rawSettingsPath === 'builtin-tools' && decoded === 'builtin-tools') {
      return { type: 'settings', tab: 'builtin-tools' };
    }
    // im-bot:官方 IM 机器人(如飞书)给未关联用户的引导卡直接打开这一页;group 只接受
    // cindy / personal,其它值整条拒绝。
    if (rawSettingsPath === 'im-bot' && decoded === 'im-bot') {
      const group = parseSessionQueryParam(rawValue, 'group');
      if (group === null) return { type: 'settings', tab: 'im-bot' };
      return group === 'cindy' || group === 'personal' ? { type: 'settings', tab: 'im-bot', imGroup: group } : null;
    }
    if (rawSettingsPath !== 'providers' || decoded !== 'providers') return null;
    // connect 是可选 provider / preset id;深链是不可信输入,值必须过共享白名单,
    // 不合法就整条拒绝,避免 main/preload 规则漂移。
    const connect = parseSettingsConnectParam(rawValue);
    if (connect === INVALID_CONNECT) return null;
    return connect
      ? { type: 'settings', tab: 'providers', connect }
      : { type: 'settings', tab: 'providers' };
  }
  return null;
}

/** 区分"没带 connect"(null)与"带了但非法"(INVALID_CONNECT → 整条深链拒绝)。 */
const INVALID_CONNECT = Symbol('invalid-connect');

function parseSettingsConnectParam(rawValue: string): string | null | typeof INVALID_CONNECT {
  const hashIdx = rawValue.indexOf('#');
  const noHash = hashIdx >= 0 ? rawValue.slice(0, hashIdx) : rawValue;
  const queryIdx = noHash.indexOf('?');
  if (queryIdx < 0) return null;
  const query = noHash.slice(queryIdx + 1);
  for (const pair of query.split('&')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0 || pair.slice(0, eqIdx) !== 'connect') continue;
    const rawParam = pair.slice(eqIdx + 1);
    if (!rawParam) return INVALID_CONNECT;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawParam);
    } catch {
      return INVALID_CONNECT;
    }
    return isDeepLinkProviderConnectId(decoded) ? decoded : INVALID_CONNECT;
  }
  return null;
}

/**
 * 从 session 深链的原始 value 里抽消息锚点或设备归属。
 * 值为空 / 解码失败 → null(锚点非法不拖累 sessionId 本身的解析)。
 */
function parseSessionQueryParam(rawValue: string, key: 'message' | 'device' | 'group' | 'receipt'): string | null {
  const hashIdx = rawValue.indexOf('#');
  const noHash = hashIdx >= 0 ? rawValue.slice(0, hashIdx) : rawValue;
  const queryIdx = noHash.indexOf('?');
  if (queryIdx < 0) return null;
  const query = noHash.slice(queryIdx + 1);
  for (const pair of query.split('&')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0 || pair.slice(0, eqIdx) !== key) continue;
    const rawParam = pair.slice(eqIdx + 1);
    if (!rawParam) return null;
    try {
      const decoded = decodeURIComponent(rawParam);
      return decoded || null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 反向:把 payload 拼成可粘贴的 URL 字符串。renderer 侧的"复制深度链接" handler
 * 通过这两个 helper 保证拼装规则与解析规则单源(虽然 renderer 是单独 import 一份,
 * 但因为是 pure function,直接复制实现成本极低;放这里只是给 main 自身/测试用)。
 *
 * 注意:'new-session' 不提供 builder——它只由 --open-folder argv 产生,不进入
 * "可复制 / 可粘贴"的 URL 域,避免和现有 project deep link 在 URL 域语义混淆。
 */
// The builder lives in sessionDeepLink.ts (no Electron) so the Node Host builds the same links.
export { buildSessionDeepLink };

/** History tools use qualified ids for remote tasks; links always name the owning computer. */
export function buildHistorySessionDeepLink(sessionKey: string, localDeviceId: string): string {
  const separator = sessionKey.indexOf('::');
  const deviceId = separator < 0 ? localDeviceId : sessionKey.slice(0, separator);
  const sessionId = separator < 0 ? sessionKey : sessionKey.slice(separator + 2);
  return buildSessionDeepLink(sessionId, {
    deviceId: deviceId === 'local' ? localDeviceId : deviceId,
  });
}

/** 带消息锚点(`?message=<clientId>`)的会话深链,与 renderer 侧实现等价镜像。 */
export function buildSessionMessageDeepLink(
  sessionId: string,
  messageClientId: string,
  opts?: { deviceId?: string | null },
): string {
  const device = opts?.deviceId ? `&device=${encodeURIComponent(opts.deviceId)}` : '';
  return `${URL_PREFIX}session/${encodeURIComponent(sessionId)}?message=${encodeURIComponent(messageClientId)}${device}`;
}

/**
 * RFC 3986 严格编码(renderer/lib/deepLink.ts 同名 helper 的等价镜像):
 * encodeURIComponent 放行 `!'()*`,而项目深链的文本匹配白名单排除裸 `'()`
 * ——目录名含这些字符时生成的链接会被粘贴 / linkify 拒绝或截断(review P2,
 * 历史上本函数用普通编码产出过含裸括号的链接)。转成 %XX 后解析端零改动。
 */
function strictEncodeURIComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildProjectDeepLink(workingDir: string): string {
  return `${URL_PREFIX}project/${strictEncodeURIComponent(workingDir)}`;
}

/**
 * "唤回前台" deep link。source 是来源标记 (进 URL 便于日志排查),如 'google-auth'。
 * 供 OAuth 授权成功页等浏览器侧场景把用户带回客户端。
 */
export function buildFocusDeepLink(source: string): string {
  return `${URL_PREFIX}focus/${encodeURIComponent(source)}`;
}

// ─── pending buffer:冷启动 / 主窗口未 ready / renderer 未挂 listener 期间暂存 ──
//
// 冷启动 case:
//   1. 用户点 cindy://...(或历史 xdt-maker://...)或右键"通过 Cindy 打开" → OS 启动 app
//      → main 进程跑到 app.on('open-url') 或扫 process.argv
//   2. 此时 mainWindow 还没 create / ready-to-show,即使 send 出去 renderer 端
//      MainLayout 也还没 mount + 挂 listener (要等 OAuth 通过 ProtectedRoute)
//   3. 把 payload 存进 pendingDeepLink;MainLayout mount 后会通过 IPC
//      'deep-link:take-pending' 来拉一次消费
//
// 已运行 case:
//   - mainWindow 已存在 + MainLayout 必然已 mount (用户已登录),dispatchDeepLink
//     直接 webContents.send,不进 pending
let pendingDeepLink: DeepLinkPayload | null = null;
// Internal notification ownership stays in Main; external URLs keep their
// existing ability to survive login without binding to the signed-out owner.
let pendingDeepLinkOwner: DataOwnerBroadcastScope | undefined;
// Invitation targets must survive unrelated navigation and login focus callbacks.
const pendingChatInvitations: Array<Extract<DeepLinkPayload, { type: 'chat-invite' | 'chat-invite-malformed' | 'public-group' }>> = [];
let mainWindowRef: BrowserWindow | null = null;

export function setDeepLinkMainWindow(win: BrowserWindow | null): void {
  mainWindowRef = win;
}

export function getDeepLinkMainWindow(): BrowserWindow | null {
  return mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
}

/**
 * 处理一条入站 URL。会内部解析、根据 mainWindow 状态选择直接发送 or 缓存。
 * 即使解析失败也只 log 不抛,避免污染调用方(open-url / second-instance / argv)。
 */
export function handleIncomingDeepLink(url: string, source: string): void {
  const payload = parseDeepLink(url);
  if (!payload) {
    // 入站 URL 现在可能含 API key；失败路径也不能把原文写进持久日志。
    log.warn('ignoring unparseable deep link', { source });
    return;
  }
  log.info('received deep link', { source, payload: safeDeepLinkLog(payload) });
  dispatchDeepLink(payload);
}

/**
 * 处理一条入站 --open-folder 参数。把绝对路径包成 'new-session' payload 后走
 * 同一份 dispatch / pending 通道,renderer 端用 onDeepLinkNavigate 一处分发。
 *
 * 不在这里做"目录是否存在"校验——renderer 端 NewMakerDraftRoute 自己有 workdir
 * 校验逻辑 + Toast,main 这边做校验只会引入两套规则。空路径直接 drop。
 *
 * 但拦明显非法输入:必须是绝对路径。Explorer 右键 + Finder "打开方式" 触发时
 * OS 保证给绝对路径;只有命令行手工 `xdt-maker --open-folder ../foo` 才可能传
 * 相对路径。相对路径透传到 renderer 后 patchDraft 会按当前 cwd 解析,语义不
 * 确定 (cwd 是 Electron 解释器目录,不是用户预期的目录),直接拒绝更安全。
 */
export function handleIncomingOpenFolder(workingDir: string, source: string): void {
  if (typeof workingDir !== 'string' || workingDir.length === 0) {
    log.warn('ignoring empty --open-folder', { source });
    return;
  }
  // 防御性:argv 中残留的引号 / 尾随空白裁掉。Windows Explorer 在 %1 替换时已经
  // 帮我们处理引号,这里只为命令行手工触发 / 老 NSIS 模板的兜底。
  const cleaned = workingDir.trim().replace(/^"|"$/g, '');
  if (!cleaned) {
    log.warn('ignoring blank --open-folder after trim', { source });
    return;
  }
  if (!path.isAbsolute(cleaned)) {
    log.warn('ignoring non-absolute --open-folder', { source, workingDir: cleaned });
    return;
  }
  const payload: DeepLinkPayload = { type: 'new-session', workingDir: cleaned };
  log.info('received open-folder', { source, workingDir: cleaned });
  dispatchDeepLink(payload);
}

export function handleIncomingShareFile(filePath: string, source: string, owner?: DataOwnerBroadcastScope): void {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    log.warn('ignoring empty --open-share-file', { source });
    return;
  }
  const cleaned = filePath.trim().replace(/^"|"$/g, '');
  if (!cleaned) {
    log.warn('ignoring blank --open-share-file after trim', { source });
    return;
  }
  if (!path.isAbsolute(cleaned)) {
    log.warn('ignoring non-absolute --open-share-file', { source, filePath: cleaned });
    return;
  }
  log.info('received open-share-file', { source, filePath: cleaned });
  dispatchDeepLink({ type: 'share-import', filePath: cleaned }, true, owner);
}

/**
 * 把指定应用窗口拉回前台。Windows 的外部协议唤起需要先激活应用并提升目标窗口
 * z-order；其它平台短暂置顶后 focus，macOS 再使用 app.focus steal 从其它
 * 前台应用手里抢回焦点。
 * 窗口不存在 / 已销毁时返回 false,调用方自行决定是否忽略。
 */
export function focusAppWindow(
  win: BrowserWindow | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!win || win.isDestroyed()) return false;
  cancelPendingWindowHide(win);
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  if (platform === 'win32') {
    // Windows 可以收到 second-instance deep link 但仍把浏览器保留在
    // 前台。app.focus() 先激活应用，moveTop() 再确保用户主动点击的
    // OAuth 返回窗口不被原浏览器遮挡。该函数只用于 focus deep link，
    // 不会把后台 Ghost workspace 请求扩大为强制抢前台。
    app.focus();
    win.moveTop();
    win.focus();
    return true;
  }
  win.setAlwaysOnTop(true);
  try {
    win.focus();
  } finally {
    if (!win.isDestroyed()) win.setAlwaysOnTop(false);
  }
  if (platform === 'darwin') app.focus({ steal: true });
  return true;
}

/**
 * 把主窗口拉回前台。窗口不存在 / 已销毁时返回 false,调用方自行决定是否忽略。
 */
export function focusMainWindow(platform: NodeJS.Platform = process.platform): boolean {
  return focusAppWindow(mainWindowRef, platform);
}

/** 向已就绪的指定窗口发送一条 deep-link:navigate 导航意图（如副窗口内消息锚点或分屏切换）。 */
export function sendWindowDeepLink(
  win: BrowserWindow | null,
  payload: DeepLinkPayload,
): boolean {
  if (
    !win ||
    win.isDestroyed() ||
    !win.webContents ||
    win.webContents.isDestroyed() ||
    win.webContents.isLoading()
  ) {
    return false;
  }
  win.webContents.send('deep-link:navigate', payload);
  return true;
}

/** Queue a validated navigation request; this never changes a setting. */
export function openMainWindowSettingsNavigation(target: SettingsNavigationTarget, owner?: DataOwnerBroadcastScope): void {
  if (!parseSettingsNavigationTarget(target)) throw new Error('Invalid settings target');
  dispatchDeepLink({ type: 'settings-navigation', target }, true, owner);
}

/**
 * 在主窗口打开某个插件引擎的供应商设置页；没有可用的主窗口时返回 false，不排队等下次启动。
 * engineKey 由调用方从引擎注册表取得，这里不接受来自插件或 renderer 的任意字符串。
 */
export function openMainWindowPluginEngineSettings(engineKey: string): boolean {
  const win = mainWindowRef;
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return false;
  dispatchDeepLink({ type: 'plugin-engine-settings', engineKey });
  return true;
}

/**
 * 从独立窗口把用户带回主窗口中的语音相关设置页。
 * tab 是封闭联合类型，避免 IPC 调用方把任意 renderer 路由注入主窗口。
 */
export function openMainWindowVoiceSettings(tab: 'voice-input' | 'providers'): void {
  dispatchDeepLink({ type: 'settings', tab });
}

/** Internal menu-bar entry; reuse the existing main-window navigation queue. */
export function openMainWindowRemoteControlSettings(): void {
  dispatchDeepLink({ type: 'settings', tab: 'remote-control' });
}

/** 主进程内部入口(菜单栏余量面板的路由层级)打开「智能路由」设置页;URL 深链不开放这个 tab。 */
export function openMainWindowSmartRoutingSettings(): void {
  dispatchDeepLink({ type: 'settings', tab: 'model-groups' });
}

/** 主进程内部入口(菜单栏余量面板)打开账单页的充值流程;URL 深链不开放这个 tab。 */
export function openMainWindowBillingTopUp(): void {
  dispatchDeepLink({ type: 'settings', tab: 'billing', intent: 'topup' });
}

/**
 * 主进程内部发起的会话导航。用户点击默认拉回前台；后台插件用
 * if-active，仅在 Cindy 已有聚焦窗口时提升主窗口，不打断其它应用。
 */
export function openMainWindowSession(
  sessionId: string,
  options?: { focus?: boolean | 'if-active'; islandEntryId?: string; deviceId?: string; messageClientId?: string },
): void {
  dispatchDeepLink(
    { type: 'session', id: sessionId,
      ...(options?.islandEntryId ? { islandEntryId: options.islandEntryId } : {}),
      ...(options?.deviceId ? { deviceId: options.deviceId } : {}),
      ...(options?.messageClientId ? { messageClientId: options.messageClientId } : {}),
    },
    options?.focus === 'if-active'
      ? BrowserWindow.getFocusedWindow() !== null
      : options?.focus !== false,
    captureDataOwnerBroadcastScope(),
  );
}

/** An authenticated chat notification opens its exact message through the existing navigation queue. */
export function openMainWindowChatMessage(groupId: string, messageId: string, threadRootId?: string, conversationKind?: 'direct'): void {
  dispatchDeepLink({ type: 'chat-message', groupId, messageId, ...(conversationKind ? { conversationKind } : {}), ...(threadRootId ? { threadRootId } : {}) });
}

/** Sends a typed internal event to the primary renderer without broadcasting to utility windows. */
export function sendMainWindowMessage(channel: string, payload: unknown): boolean {
  const win = mainWindowRef;
  if (
    !win ||
    win.isDestroyed() ||
    !win.webContents ||
    win.webContents.isDestroyed() ||
    win.webContents.isLoading()
  ) {
    return false;
  }
  win.webContents.send(channel, payload);
  return true;
}

function safeDeepLinkLog(payload: DeepLinkPayload) {
  // 口令不进日志。
  return payload.type === 'chat-invite' || payload.type === 'shared-task-join' || payload.type === 'provider-share-join' || payload.type === 'local-plugin-share' || payload.type === 'gift-card' ? { type: payload.type } : payload;
}

function dispatchDeepLink(payload: DeepLinkPayload, shouldFocus = true, owner?: DataOwnerBroadcastScope): void {
  // 纯前台意图:main 进程内消化。冷启动时窗口还没建,app 启动流程本身会前台,直接丢弃。
  if (payload.type === 'focus') {
    if (shouldFocus) focusMainWindow();
    return;
  }
  const win = mainWindowRef;
  const windowReady = win && !win.isDestroyed() && win.webContents && !win.webContents.isLoading();
  if (payload.type === 'chat-invite' || payload.type === 'chat-invite-malformed' || payload.type === 'public-group') {
    if (!pendingChatInvitations.some(invitation => invitation.type === payload.type
      && (payload.type === 'chat-invite-malformed' || (invitation.type === 'chat-invite' && payload.type === 'chat-invite' && invitation.token === payload.token)
        || (invitation.type === 'public-group' && payload.type === 'public-group' && invitation.address === payload.address)))) {
      pendingChatInvitations.push(payload);
    }
    if (shouldFocus) focusMainWindow();
    if (windowReady) win!.webContents.send('deep-link:navigate', payload);
    return;
  }
  // A loaded login/LocalDbGate page has no MainLayout listener yet. These intents stay
  // in the existing pending slot until the authenticated consumer takes them.
  if (!windowReady || payload.type === 'provider-import' || payload.type === 'shared-task-join' || payload.type === 'provider-share-join' || payload.type === 'plugin' || payload.type === 'local-plugin-share' || payload.type === 'gift-card') {
    // 保留"用户最后意图"语义:同一次冷启动如果先后入站多条 (例如 argv 同时含
    // deep link URL 和 --open-folder, 现实场景极罕见但 bootstrap 两条 scan 都
    // 会触发),后到的覆盖前者。但 warn log 留下排查线索,事后能从日志识别这种
    // 情况;若未来收到反馈再改为"先到先得"或"显式拒绝后者"。
    if (pendingDeepLink) {
      if (pendingDeepLink.type === 'provider-import') {
        cancelProviderImport(pendingDeepLink.importId);
      }
      log.warn('overwriting buffered pending payload', {
        previous: safeDeepLinkLog(pendingDeepLink),
        next: safeDeepLinkLog(payload),
      });
    }
    pendingDeepLink = payload;
    pendingDeepLinkOwner = owner;
    log.debug('buffered pending deep link until renderer pull', safeDeepLinkLog(payload));
    // Agent-key first tap may switch in the background. A buffered deep link
    // from that path must not steal the frontmost app.
    if (!windowReady) {
      if (shouldFocus) focusMainWindow();
      return;
    }
  }
  // Retained intents use this event only as a wake-up; MainLayout consumes the pending slot.
  // Other existing navigation events retain their direct-delivery behavior.
  // 同时把窗口拉前台 — open-url / second-instance 本身不会唤起,用户点链接的
  // 意图就是要看到 app。
  if (shouldFocus) focusMainWindow();
  win!.webContents.send('deep-link:navigate', payload);
}

/** Only the main window can own and display retained invitation intents. */
export function takePendingDeepLinkFromRenderer(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
): DeepLinkPayload | null {
  if (!mainWindowRef || mainWindowRef.isDestroyed()
    || event.sender !== mainWindowRef.webContents
    || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
  return takePendingDeepLink();
}

/**
 * 给 IPC handler 用:先取排队的群邀请，再取 pendingDeepLink 并清空。
 * Renderer 在取到群邀请后继续拉取，直至普通导航或空值。供 mount 和导入唤醒事件调用,
 * 重复调用是安全的——第一次拿到 payload,后续调用返回 null,不会双发。
 *
 * 命名上故意用 "take" 而非 "consume" / "get" 表达 pop 语义,避免和老的
 * (已删除) consumePendingDeepLink push 路径搞混。
 */
export function takePendingDeepLink(): DeepLinkPayload | null {
  const invitation = pendingChatInvitations.shift();
  if (invitation) return invitation;
  if (!pendingDeepLink) return null;
  const payload = pendingDeepLink;
  const owner = pendingDeepLinkOwner;
  pendingDeepLink = null;
  pendingDeepLinkOwner = undefined;
  if (owner && !isDataOwnerBroadcastScopeCurrent(owner)) return null;
  log.info('renderer pulled pending deep link', safeDeepLinkLog(payload));
  return payload;
}

/**
 * Windows 第二实例 / 冷启动 argv 解析:从命令行参数末尾找形如 cindy://... /
 * xdt-maker://... 的项(两种 scheme 都认)。
 * Electron 在 Windows 上把协议 URL 作为 argv 最后一项追加;macOS 不走 argv,走
 * app.on('open-url')。Linux 依赖 .desktop 的 Exec 参数传递协议 URL;首版只做
 * 打包 metadata,实际导航行为仍需要 Ubuntu 真机验收。
 */
export function findDeepLinkInArgv(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 0; i--) {
    const arg = argv[i];
    if (typeof arg === 'string' && matchDeepLinkPrefix(arg) !== null) return arg;
  }
  return null;
}

/**
 * Remove all provider-import arguments (even invalid/unselected ones), plus every
 * copy of the consumed URL. The caller retains the selected URL for delivery.
 * This sanitizes JS argv and future copies, not the OS's original command line.
 */
export function redactConsumedDeepLinkInArgv(argv: string[], deepLink?: string): void {
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const arg = argv[i];
    const prefix = typeof arg === 'string' ? matchDeepLinkPrefix(arg) : null;
    if (arg !== deepLink && !(prefix && /^(chat-invite\/|public-group\/|provider\/|provider-share\/|shared-task\/|shared-session\?)/.test(arg.slice(prefix.length)))) continue;
    argv[i] = `${DEEP_LINK_PRIMARY_SCHEME}://consumed`;
  }
}

/**
 * 从 argv 找 --open-folder 参数对应的路径。两种形态都支持:
 *   --open-folder <absolute-path>
 *   --open-folder=<absolute-path>
 *
 * 返回找到的第一个 (从前往后扫,因为新启动的 OS 会把这两个 token 紧挨放在 argv 末尾,
 * 但 dev 模式 / 命令行手工调用时可能会和别的参数混合,语义上"第一个出现"更稳)。
 * 找不到、或 --open-folder 后面没值(末尾被截断)→ null。
 *
 * 不做"路径是否合法 / 是否存在"校验——交给 renderer 端的 workdir 校验路径。
 */
export function findOpenFolderInArgv(argv: readonly string[]): string | null {
  return findAbsolutePathAfterFlag(argv, OPEN_FOLDER_FLAG);
}

function normalizeLocalFileArg(value: string): string | null {
  if (!value || value.startsWith('-')) return null;
  if (value.toLowerCase().startsWith('file://')) {
    try {
      const url = new URL(value);
      if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return null;
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  return value;
}

function hasShareFileExtension(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SHARE_FILE_EXTS.some((ext) => lower.endsWith(ext));
}

export function findOpenShareFileInArgv(argv: readonly string[]): string | null {
  const flagged = findAbsolutePathAfterFlag(argv, OPEN_SHARE_FILE_FLAG);
  if (flagged) return flagged;

  // OS file association launch (e.g. Linux .desktop Exec=... %U): double-clicking
  // a .cshare / .xdtshare passes a positional path or local file:// URI without
  // --open-share-file. Scan from the end, skipping values paired with --open-folder
  // or --open-share-file flags.
  for (let i = argv.length - 1; i >= 1; i--) {
    const prev = argv[i - 1];
    if (prev === OPEN_FOLDER_FLAG || prev === OPEN_SHARE_FILE_FLAG) continue;
    const raw = argv[i];
    if (typeof raw !== 'string') continue;
    const normalized = normalizeLocalFileArg(raw);
    if (!normalized) continue;
    if (hasShareFileExtension(normalized) && isAbsoluteFilesystemPath(normalized)) {
      return normalized;
    }
  }
  return null;
}

function findAbsolutePathAfterFlag(argv: readonly string[], flag: string): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    if (arg === flag) {
      const next = argv[i + 1];
      if (typeof next === 'string' && next.length > 0 && isAbsoluteFilesystemPath(next))
        return next;

      // Electron's Windows second-instance argv can interleave Chromium switches
      // between our custom flag and Explorer's folder path. Recover by taking the
      // first absolute path after the flag instead of returning a Chromium flag.
      for (let j = i + 1; j < argv.length; j++) {
        const candidate = argv[j];
        if (
          typeof candidate === 'string' &&
          candidate.length > 0 &&
          isAbsoluteFilesystemPath(candidate)
        ) {
          return candidate;
        }
      }
      return null;
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      return value.length > 0 && isAbsoluteFilesystemPath(value) ? value : null;
    }
  }
  return null;
}

function isAbsoluteFilesystemPath(value: string): boolean {
  if (isWindowsSlashSwitch(value)) return false;
  if (process.platform !== 'win32') {
    return path.posix.isAbsolute(value) || path.win32.isAbsolute(value);
  }
  // Windows argv may contain Chromium-style switches such as `/prefetch:1`.
  // `path.win32.isAbsolute('/prefetch:1')` treats those as drive-rooted paths,
  // but Explorer hands us full drive/UNC paths for file system open actions.
  return /^[a-zA-Z]:[\\/]/.test(value) || /^[/\\]{2}[^/\\]+[/\\][^/\\]+/.test(value);
}

function isWindowsSlashSwitch(value: string): boolean {
  return /^\/[A-Za-z][A-Za-z0-9_-]*(?::|=)/.test(value);
}

/**
 * 仅为 packaged client 注册主 + 历史 scheme。未打包实例即使没有 process.defaultApp
 * 也不能接管系统关联；退出时 removeAsDefaultProtocolClient 不保证恢复原处理程序。
 * Windows/Linux 运行时写注册表 / .desktop；macOS 还需要打包时声明 CFBundleURLTypes。
 *
 * 由 bootstrap-electron 启动时调用。open-url listener 另行尽早挂载，以接住冷启动事件。
 */
export function registerDeepLinkProtocol(): void {
  // Packaged smoke runs use a disposable profile, but OS protocol ownership is
  // outside that profile and must remain with the installed desktop client.
  if (!app.isPackaged || process.argv.includes('--smoke-test')
    || process.argv.includes('--no-protocol-registration')) return;

  for (const scheme of DEEP_LINK_SCHEMES) {
    const registered = app.setAsDefaultProtocolClient(scheme);
    if (registered) void registerWindowsDeepLinkName(scheme);
  }
}
