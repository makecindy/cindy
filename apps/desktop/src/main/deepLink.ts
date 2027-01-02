import { parseSettingsNavigationUrl, parseSettingsNavigationTarget, type SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { normalizeGiftCardCode } from '../shared/giftCard.js';

import { isLocalPluginSnapshotId, isValidPluginResourceId } from '@cindy/plugin-protocol';
import { app, BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARE_FILE_EXTS } from '../shared/fileTypes';
import { parseProviderShareInvitationIntent, parseSharedTaskInvitationIntent } from '@cindy/device-link';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';
import { getDataOwnerLifetime } from './appSessionState';
import { createLogger } from './logger';
import { parseGroupThreadLink } from '../shared/groupThreadLink';
import { buildSessionDeepLink, buildSessionMessageDeepLink, parseSessionDeepLinkValue } from './sessionDeepLink';
import { cancelPendingWindowHide } from './mainWindowCloseBehavior';
import { restoreOpenFolderArgument } from './openFolderArgument';
import { isValidGhostId } from '../shared/ghost';
import { buildAskDeepLink, parseAskDeepLinkQuery, type DeepLinkAskPayload } from '../shared/askDeepLink';
import { registerWindowsDeepLinkName } from './deepLinkWindowsRegistration';
import {
  DEEP_LINK_PRIMARY_SCHEME,
  DEEP_LINK_SCHEMES,
  DEEP_LINK_URL_PREFIX,
  isDeepLinkImBotApp,
  isDeepLinkProviderConnectId,
  matchDeepLinkPrefix,
  matchLaunchDeepLinkPrefix,
  type DeepLinkImBotApp,
} from '../shared/deepLinkSchemes';
import { cancelProviderImport, createProviderImportDraftFromRest } from './provider-import/providerImport';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, type DataOwnerBroadcastScope } from './device-link/broadcast-tap';
import type { DataOwnerPushStamp } from '../shared/dataOwnerPush';

const log = createLogger('deepLink');

export const DEEP_LINK_PROTOCOL = DEEP_LINK_PRIMARY_SCHEME;
const URL_PREFIX = DEEP_LINK_URL_PREFIX;

export const OPEN_FOLDER_FLAG = '--open-folder';
export const OPEN_SHARE_FILE_FLAG = '--open-share-file';

export type DeepLinkPayload =
  | { type: 'chat-invite'; token: string }
  | { type: 'chat-invite-malformed' }
  | { type: 'public-group'; address: string }
  | { type: 'shared-task-join'; invitation: string; server: string; link?: string }
  | { type: 'provider-share-join'; link: string }
  | { type: 'device-share-join'; link: string }
  | { type: 'plugin'; pluginId: string }
  | { type: 'local-plugin-share'; snapshotId: string }
  | { type: 'session'; id: string; deviceId?: string; messageClientId?: string; islandEntryId?: string }
  | { type: 'chat-message'; groupId: string; messageId: string; threadRootId?: string; conversationKind?: 'direct' }
  | { type: 'project'; workingDir: string }
  | { type: 'new-session'; workingDir: string }
  | { type: 'share-import'; filePath: string }
  | { type: 'provider-import'; importId: string }
  | {
      type: 'settings';
      tab: 'voice-input' | 'providers' | 'billing' | 'remote-control' | 'builtin-tools' | 'im-bot' | 'model-groups';
      connect?: string;
      focusDeviceId?: string;
      intent?: 'topup';
      imGroup?: 'cindy' | 'personal';
      imApp?: DeepLinkImBotApp;
    }
  | { type: 'installed-plugin'; ghostId?: string }
  | DeepLinkAskPayload
  | { type: 'gift-card'; code: string }
  | { type: 'focus' }
  | { type: 'settings-navigation'; target: SettingsNavigationTarget; orgImConnect?: 'wecom' | 'dingtalk'; ownerStamp?: DataOwnerPushStamp }
  | { type: 'plugin-engine-settings'; engineKey: string }
  | { type: 'device-management' };

export function parseDeepLink(url: string): DeepLinkPayload | null {
  if (typeof url !== 'string') return null;
  if (url.startsWith('cindy://group-thread/')) return parseGroupThreadLink(url);
  if (/^cindy:\/\/settings-link(?:[/?#]|$)/.test(url)) {
    const target = parseSettingsNavigationUrl(url);
    return target ? { type: 'settings-navigation', target } : null;
  }
  const v2 = parseAgentNetSharingInvitation(url, 'shared-task');
  if (v2) return { type: 'shared-task-join', invitation: v2.receipt.invitation, server: v2.server,
    link: buildAgentNetSharingInvitation(v2.receipt, v2.server) };
  if (parseAgentNetSharingInvitation(url, 'device-share')) return { type: 'device-share-join', link: url };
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
  if (/^ask(?:[/?#]|$)/.test(rest)) {
    const askMatch = /^ask\/?(?:\?([^#]*))?(?:#.*)?$/.exec(rest);
    if (!askMatch || !askMatch[1]) return null;
    return parseAskDeepLinkQuery(askMatch[1]);
  }
  const slashIdx = rest.indexOf('/');
  if (slashIdx <= 0) return null;
  const type = rest.slice(0, slashIdx);
  const rawValue = rest.slice(slashIdx + 1);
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
    return parseSessionDeepLinkValue(decoded, rawValue);
  }
  if (type === 'project') {
    return { type: 'project', workingDir: decoded };
  }
  if (type === 'focus') {
    return { type: 'focus' };
  }
  if (type === 'settings') {
    const rawSettingsPath = rawValue.replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (rawSettingsPath === 'builtin-tools' && decoded === 'builtin-tools') {
      return { type: 'settings', tab: 'builtin-tools' };
    }
    if (rawSettingsPath === 'im-bot' && decoded === 'im-bot') {
      const group = parseStrictSettingsQueryParam(rawValue, 'group', (v): v is 'cindy' | 'personal' => v === 'cindy' || v === 'personal');
      if (group === INVALID_QUERY_PARAM) return null;
      const app = parseStrictSettingsQueryParam(rawValue, 'app', isDeepLinkImBotApp);
      if (app === INVALID_QUERY_PARAM) return null;
      return {
        type: 'settings',
        tab: 'im-bot',
        ...(group !== null ? { imGroup: group } : {}),
        ...(app !== null ? { imApp: app } : {}),
      };
    }
    if (rawSettingsPath !== 'providers' || decoded !== 'providers') return null;
    const connect = parseSettingsConnectParam(rawValue);
    if (connect === INVALID_CONNECT) return null;
    return connect
      ? { type: 'settings', tab: 'providers', connect }
      : { type: 'settings', tab: 'providers' };
  }
  return null;
}

const INVALID_CONNECT = Symbol('invalid-connect');
const INVALID_QUERY_PARAM = Symbol('invalid-query-param');

function parseStrictSettingsQueryParam<T extends string>(
  rawValue: string,
  key: 'group' | 'app',
  validate: (value: string) => value is T,
): T | null | typeof INVALID_QUERY_PARAM {
  const hashIdx = rawValue.indexOf('#');
  const noHash = hashIdx >= 0 ? rawValue.slice(0, hashIdx) : rawValue;
  const queryIdx = noHash.indexOf('?');
  if (queryIdx < 0) return null;
  const query = noHash.slice(queryIdx + 1);
  for (const pair of query.split('&')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0 || pair.slice(0, eqIdx) !== key) continue;
    const rawParam = pair.slice(eqIdx + 1);
    if (!rawParam) return INVALID_QUERY_PARAM;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawParam);
    } catch {
      return INVALID_QUERY_PARAM;
    }
    return validate(decoded) ? decoded : INVALID_QUERY_PARAM;
  }
  return null;
}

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

export { buildAskDeepLink, buildSessionDeepLink, buildSessionMessageDeepLink };

export function buildHistorySessionDeepLink(sessionKey: string, localDeviceId: string): string {
  const separator = sessionKey.indexOf('::');
  const deviceId = separator < 0 ? localDeviceId : sessionKey.slice(0, separator);
  const sessionId = separator < 0 ? sessionKey : sessionKey.slice(separator + 2);
  return buildSessionDeepLink(sessionId, {
    deviceId: deviceId === 'local' ? localDeviceId : deviceId,
  });
}

function strictEncodeURIComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildProjectDeepLink(workingDir: string): string {
  return `${URL_PREFIX}project/${strictEncodeURIComponent(workingDir)}`;
}

export function buildFocusDeepLink(source: string): string {
  return `${URL_PREFIX}focus/${encodeURIComponent(source)}`;
}

let pendingDeepLink: DeepLinkPayload | null = null;
let pendingDeepLinkOwner: DataOwnerBroadcastScope | undefined;
let mainLayoutOwnerLifetime = -1;
const pendingChatInvitations: Array<Extract<DeepLinkPayload, { type: 'chat-invite' | 'chat-invite-malformed' | 'public-group' }>> = [];
let mainWindowRef: BrowserWindow | null = null;

export function setDeepLinkMainWindow(win: BrowserWindow | null): void {
  if (win !== mainWindowRef) mainLayoutOwnerLifetime = -1;
  mainWindowRef = win;
}

export function getDeepLinkMainWindow(): BrowserWindow | null {
  return mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
}

export function handleIncomingDeepLink(url: string, source: string): void {
  const prefix = matchLaunchDeepLinkPrefix(url);
  const normalized = prefix && !url.startsWith(prefix) ? prefix + url.slice(prefix.length) : url;
  const payload: DeepLinkPayload | null = normalized === DEEP_LINK_URL_PREFIX
    ? { type: 'focus' }
    : parseDeepLink(normalized);
  if (!payload) {
    log.warn('ignoring unparseable deep link', { source });
    return;
  }
  log.info('received deep link', { source, payload: safeDeepLinkLog(payload) });
  dispatchDeepLink(payload);
}

export function handleIncomingOpenFolder(workingDir: string, source: string): void {
  if (typeof workingDir !== 'string' || workingDir.length === 0) {
    log.warn('ignoring empty --open-folder', { source });
    return;
  }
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

export interface DockActivationCandidateWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
}

export function resolveDockActivationTarget<TWindow extends DockActivationCandidateWindow>(options: {
  mainWindow: TWindow | null;
  lastFocusedContentWindow: TWindow | null;
  liveWindows: readonly TWindow[];
  isAppContentWindow: (win: TWindow) => boolean;
  isPrewarmedSecondaryWindow: (win: TWindow) => boolean;
}): TWindow | null {
  const isLive = (win: TWindow | null): win is TWindow => Boolean(win && !win.isDestroyed());
  const isVisibleActiveContent = (win: TWindow | null): win is TWindow =>
    isLive(win) &&
    options.isAppContentWindow(win) &&
    !options.isPrewarmedSecondaryWindow(win) &&
    win.isVisible() &&
    !win.isMinimized();

  if (isVisibleActiveContent(options.lastFocusedContentWindow)) {
    return options.lastFocusedContentWindow;
  }

  const mainWindow = isLive(options.mainWindow) ? options.mainWindow : null;
  if (mainWindow && (mainWindow.isVisible() || mainWindow.isMinimized())) {
    return mainWindow;
  }

  const visibleOther = options.liveWindows.find(
    (win) => win !== mainWindow && isVisibleActiveContent(win),
  );
  if (visibleOther) return visibleOther;

  return mainWindow;
}

export function focusAppWindow(
  win: BrowserWindow | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!win || win.isDestroyed()) return false;
  cancelPendingWindowHide(win);
  if (platform === 'win32') {
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    app.focus();
    win.moveTop();
    win.focus();
    return true;
  }
  if (platform === 'darwin') {
    app.focus({ steal: true });
  }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  const wasAlwaysOnTop = win.isAlwaysOnTop?.() === true;
  if (!wasAlwaysOnTop) win.setAlwaysOnTop(true);
  try {
    win.moveTop?.();
    win.focus();
  } finally {
    if (!wasAlwaysOnTop && !win.isDestroyed()) win.setAlwaysOnTop(false);
  }
  return true;
}

export function focusMainWindow(platform: NodeJS.Platform = process.platform): boolean {
  return focusAppWindow(mainWindowRef, platform);
}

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
  if (win === mainWindowRef && payload.type === 'plugin') {
    if (pendingDeepLink && pendingDeepLink.type !== 'plugin') return false;
    dispatchDeepLink(payload, false, captureDataOwnerBroadcastScope());
    return true;
  }
  win.webContents.send('deep-link:navigate', payload);
  return true;
}

export function openMainWindowSettingsNavigation(
  target: SettingsNavigationTarget,
  owner?: DataOwnerBroadcastScope,
  options?: { orgImConnect?: 'wecom' | 'dingtalk' },
): void {
  if (!parseSettingsNavigationTarget(target)) throw new Error('Invalid settings target');
  dispatchDeepLink({
    type: 'settings-navigation',
    target,
    ...(options?.orgImConnect === 'wecom' || options?.orgImConnect === 'dingtalk'
      ? { orgImConnect: options.orgImConnect }
      : {}),
    ...(owner?.ownerStamp ? { ownerStamp: owner.ownerStamp } : {}),
  }, true, owner);
}

export function openMainWindowPluginEngineSettings(engineKey: string): boolean {
  const win = mainWindowRef;
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return false;
  dispatchDeepLink({ type: 'plugin-engine-settings', engineKey });
  return true;
}

export function openMainWindowVoiceSettings(tab: 'voice-input' | 'providers'): void {
  dispatchDeepLink({ type: 'settings', tab });
}

export function openMainWindowDeviceManagement(): void {
  dispatchDeepLink({ type: 'device-management' });
}

export function openMainWindowBillingTopUp(): void {
  dispatchDeepLink({ type: 'settings', tab: 'billing', intent: 'topup' });
}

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

export function openMainWindowChatMessage(groupId: string, messageId: string, threadRootId?: string, conversationKind?: 'direct'): void {
  dispatchDeepLink({ type: 'chat-message', groupId, messageId, ...(conversationKind ? { conversationKind } : {}), ...(threadRootId ? { threadRootId } : {}) }, true, captureDataOwnerBroadcastScope());
}

function isMainFrameLoading(webContents: BrowserWindow['webContents']): boolean {
  return webContents.isLoadingMainFrame?.() ?? webContents.isLoading();
}

export function sendMainWindowMessage(channel: string, payload: unknown): boolean {
  const win = mainWindowRef;
  if (
    !win ||
    win.isDestroyed() ||
    !win.webContents ||
    win.webContents.isDestroyed() ||
    isMainFrameLoading(win.webContents)
  ) {
    return false;
  }
  win.webContents.send(channel, payload);
  return true;
}

function safeDeepLinkLog(payload: DeepLinkPayload) {
  if (payload.type === 'ask') {
    return {
      type: 'ask',
      ...(payload.plugin ? { plugin: payload.plugin } : {}),
      ...(payload.namespace !== undefined ? { namespace: payload.namespace } : {}),
      hasPrompt: Boolean(payload.prompt),
    };
  }
  if (payload.type === 'settings-navigation') {
    return {
      type: 'settings-navigation',
      target: payload.target,
      ...(payload.orgImConnect ? { orgImConnect: payload.orgImConnect } : {}),
    };
  }
  return payload.type === 'chat-invite' || payload.type === 'shared-task-join' || payload.type === 'provider-share-join' || payload.type === 'device-share-join' || payload.type === 'local-plugin-share' || payload.type === 'gift-card' ? { type: payload.type } : payload;
}

function waitsForMainLayout(payload: DeepLinkPayload, owner?: DataOwnerBroadcastScope): boolean {
  if (owner || (payload.type !== 'session' && payload.type !== 'project' && payload.type !== 'settings')) return false;
  return getDataOwnerLifetime() !== mainLayoutOwnerLifetime;
}

function dispatchDeepLink(payload: DeepLinkPayload, shouldFocus = true, owner?: DataOwnerBroadcastScope): void {
  if (owner && !isDataOwnerBroadcastScopeCurrent(owner)) return;
  if (payload.type === 'focus') {
    if (shouldFocus) focusMainWindow();
    return;
  }
  const win = mainWindowRef;
  const windowReady = win && !win.isDestroyed() && win.webContents
    && !isMainFrameLoading(win.webContents)
    && !waitsForMainLayout(payload, owner);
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
  if (!windowReady || payload.type === 'provider-import' || payload.type === 'shared-task-join' || payload.type === 'provider-share-join' || payload.type === 'device-share-join' || payload.type === 'plugin' || payload.type === 'local-plugin-share' || payload.type === 'gift-card' || payload.type === 'ask') {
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
    if (!windowReady) {
      if (shouldFocus) focusMainWindow();
      return;
    }
  }
  if (shouldFocus) focusMainWindow();
  win!.webContents.send('deep-link:navigate', payload);
}

export function takePendingDeepLinkFromRenderer(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
): DeepLinkPayload | null {
  if (!mainWindowRef || mainWindowRef.isDestroyed()
    || event.sender !== mainWindowRef.webContents
    || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
  mainLayoutOwnerLifetime = getDataOwnerLifetime();
  return takePendingDeepLink();
}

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

export function findDeepLinkInArgv(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 0; i--) {
    const arg = argv[i];
    if (typeof arg === 'string' && matchLaunchDeepLinkPrefix(arg) !== null) return arg;
  }
  return null;
}

export function redactConsumedDeepLinkInArgv(argv: string[], deepLink?: string): void {
  for (let i = argv.length - 1; i >= 0; i -= 1) {
    const arg = argv[i];
    const prefix = typeof arg === 'string' ? matchLaunchDeepLinkPrefix(arg) : null;
    if (arg !== deepLink && !(prefix && /^(chat-invite\/|public-group\/|provider\/|provider-share\/|device-share\/|shared-task\/|shared-session\?|ask(?:\/?\?|$))/.test(arg.slice(prefix.length)))) continue;
    argv[i] = `${DEEP_LINK_PRIMARY_SCHEME}://consumed`;
  }
}

export function findOpenFolderInArgv(argv: readonly string[]): string | null {
  return findAbsolutePathAfterFlag(argv, OPEN_FOLDER_FLAG, restoreOpenFolderArgument);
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

function findAbsolutePathAfterFlag(
  argv: readonly string[],
  flag: string,
  normalize: (value: string) => string = (value) => value,
): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    if (arg === flag) {
      const nextRaw = argv[i + 1];
      const next = typeof nextRaw === 'string' ? normalize(nextRaw) : null;
      if (next !== null && next.length > 0 && isAbsoluteFilesystemPath(next)) return next;

      for (let j = i + 1; j < argv.length; j++) {
        const raw = argv[j];
        const candidate = typeof raw === 'string' ? normalize(raw) : null;
        if (candidate !== null && candidate.length > 0 && isAbsoluteFilesystemPath(candidate)) {
          return candidate;
        }
      }
      return null;
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = normalize(arg.slice(flag.length + 1));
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
  if (value.includes('"')) return false;
  return /^[a-zA-Z]:[\\/]/.test(value) || /^[/\\]{2}[^/\\]+[/\\][^/\\]+/.test(value);
}

function isWindowsSlashSwitch(value: string): boolean {
  return /^\/[A-Za-z][A-Za-z0-9_-]*(?::|=)/.test(value);
}

export function mayRegisterWithOs(): boolean {
  return app.isPackaged && !process.argv.includes('--smoke-test')
    && !process.argv.includes('--no-protocol-registration');
}

export function registerDeepLinkProtocol(): void {
  if (!mayRegisterWithOs()) return;

  for (const scheme of DEEP_LINK_SCHEMES) {
    const registered = app.setAsDefaultProtocolClient(scheme);
    if (registered) void registerWindowsDeepLinkName(scheme);
  }
}
