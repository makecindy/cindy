import { onceWebContentsEvent } from './webContentsEventHubCore.js';
import path from 'node:path';
import { trackNoopenerPopups } from './rsb-browser-bridge/noopener.js';
import { installNativeTrackpad } from './nativeTrackpad';
import { installGhostContextMenu } from './selection-context-menu.js';
import {
  installBrowserGuestNavigationGestures,
  interruptBrowserGuestNavigationGesture,
} from './windowNavigationGestures.js';

import { app, BrowserWindow, session, type Session, type WebContents } from 'electron';
import { CURRENT_APP_ID } from '../shared/brandRegion';
import { RSB_POPUP_SWIPE_ENABLE_CHANNEL } from '../shared/navigationGestures.js';

import {
  BROWSER_PARTITION,
  LOGIN_CAPTCHA_CANCEL_HASH,
  LOGIN_CAPTCHA_PAGE_PATH,
  LOGIN_CAPTCHA_PARTITION,
} from '../shared/webviewPartition';
import { GHOST_PARTITION_PREFIX, ghostInstallApprovalToken, type GhostPanelMediaTarget } from '../shared/ghost';
import { installedGhostStoragePart } from '../shared/pluginIdentity';
import { getActiveAppSession, type AppSessionMode } from './appSessionState.js';
import {
  isCompanionShortcutId,
  matchesElectronInput,
  voiceInputShortcutToAppShortcutCombo,
  type AppShortcutCombo,
  type AppShortcutId,
} from '../shared/appShortcuts';
import { getAppShortcutStore, isAppShortcutRecordingActive } from './app-shortcuts/index.js';
import { voiceInputDataStore } from './voice-input/VoiceInputDataStore.js';
import {
  attachGhostPanelGuestWebContents,
  handleGhostExternalLinkNavigation,
  handleGhostPreviewNavigation,
  noteGhostUserGesture,
  resolveGhostWebviewAttach,
  attachGhostPageModelPicker,
} from './cindy-brain/index.js';
import {
  ghostPanelSlotScopeFromUrl,
  stripGhostPanelSlotTokenFromUrl,
} from '../shared/pluginIdentity.js';
import { classifyGhostPanelNavigation } from './cindy-brain/previewGate.js';
import { ghostMediaHandoverDragScript, ghostMediaHandoverTargetTracker } from './cindy-brain/ghostMediaHandoverTargetTracker.js';
import { registerGhostWebContents } from './cindy-brain/runtime/electronSandboxAdapter.js';
import { REMOTE_PLUGIN_SETTINGS_PARTITION } from '../shared/remotePluginSettings.js';
import { resolveRemoteSettingsAttach } from './cindy-brain/remotePluginSettingsController.js';
import {
  attributeRsbNativePopupSurface,
  createRsbNativePopupSurface,
} from './rsb-browser-bridge/native-popup-surfaces.js';

export function getBrowserCommentPreloadPath(): string {
  return path.join(__dirname, 'browserCommentPreload.js');
}

export function applyBrowserSessionUserAgent(
  browserSession: Pick<Session, 'setUserAgent'>,
  userAgent = app.userAgentFallback,
): void {
  const normalizedUserAgent = userAgent
    .split(/\s+/)
    .filter((token) => !/^(?:Cindy|Electron)\//i.test(token))
    .join(' ')
    .trim();
  if (normalizedUserAgent) browserSession.setUserAgent(normalizedUserAgent);
}

function installBrowserPopupSwipePreload(browserSession: Session): void {
  const id = 'rsb-popup-swipe';
  if (browserSession.getPreloadScripts().some((script) => script.id === id)) return;
  browserSession.registerPreloadScript({
    id,
    type: 'frame',
    filePath: path.join(__dirname, 'browserPopupSwipePreload.js'),
  });
}

export function applyWebviewHardening(
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
  options?: { commentPreloadPath?: string },
): void {
  delete params.disablewebsecurity;
  delete params.webpreferences;
  params.allowpopups = 'true';
  params.partition = BROWSER_PARTITION;
  webPreferences.partition = BROWSER_PARTITION;

  webPreferences.sandbox = true;
  webPreferences.devTools = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  webPreferences.plugins = false;
  webPreferences.disableDialogs = false;
  webPreferences.disablePopups = false;
  if (options?.commentPreloadPath) {
    webPreferences.preload = options.commentPreloadPath;
  } else {
    delete webPreferences.preload;
  }
}

export function applyGhostWebviewHardening(
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
): void {
  delete params.disablewebsecurity;
  delete params.webpreferences;
  delete params.allowpopups;

  webPreferences.sandbox = true;
  webPreferences.devTools = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  webPreferences.plugins = false;
  delete webPreferences.preload;
}

type GhostWebviewAttachResolver = typeof resolveGhostWebviewAttach;

export function extractGhostPanelSlotAttachMeta(params: Record<string, string>): {
  scope: string | undefined;
  slotToken: string | undefined;
} {
  if (typeof params.src !== 'string') {
    return { scope: undefined, slotToken: undefined };
  }
  const { cleanUrl, token } = stripGhostPanelSlotTokenFromUrl(params.src);
  if (cleanUrl !== params.src) {
    params.src = cleanUrl;
  }
  return {
    scope: ghostPanelSlotScopeFromUrl(params.src),
    slotToken: token,
  };
}

export function authorizeGhostWebviewAttach(
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
  resolver: GhostWebviewAttachResolver = resolveGhostWebviewAttach,
): { id: string; instanceId: string; owner: { mode: AppSessionMode; dataOwnerId: string }; isCurrent(): boolean } | null {
  let resolved: ReturnType<GhostWebviewAttachResolver> = null;
  try {
    resolved = resolver(params.partition, params.src);
  } catch {
  }
  if (!resolved) return null;

  const partitionClaim = params.partition;
  const entryUrl = params.src;
  const generation = getActiveAppSession().generation;
  const instanceId = installedGhostStoragePart(resolved.ghost);
  const approval = ghostInstallApprovalToken(resolved.ghost.approval);
  const directory = resolved.ghost.dir;
  const version = resolved.ghost.manifest.version;
  const owner = resolved.owner;

  params.partition = resolved.partition;
  webPreferences.partition = resolved.partition;
  applyGhostWebviewHardening(webPreferences, params);
  webPreferences.preload = path.join(__dirname, 'ghostPagePreload.js');
  return {
    id: resolved.ghost.manifest.id,
    instanceId,
    owner: resolved.owner,
    isCurrent: () => {
      const active = getActiveAppSession();
      if (active.generation !== generation || active.mode !== owner.mode || active.dataOwnerId !== owner.dataOwnerId) return false;
      try {
        const current = resolver(partitionClaim, entryUrl);
        return current !== null && current.owner.mode === owner.mode && current.owner.dataOwnerId === owner.dataOwnerId
          && installedGhostStoragePart(current.ghost) === instanceId && current.ghost.dir === directory
          && current.ghost.manifest.version === version && ghostInstallApprovalToken(current.ghost.approval) === approval;
      } catch {
        return false;
      }
    },
  };
}

export function applyLoginCaptchaWebviewHardening(
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
): void {
  delete params.disablewebsecurity;
  delete params.webpreferences;
  delete params.allowpopups;

  webPreferences.sandbox = true;
  webPreferences.devTools = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  webPreferences.plugins = false;
  delete webPreferences.preload;
}

const hardenedLoginCaptchaSessions = new WeakSet<object>();

export function hardenLoginCaptchaSession(
  captchaSession: Pick<
    Session,
    'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'on'
  >,
): void {
  if (hardenedLoginCaptchaSessions.has(captchaSession)) return;
  captchaSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  captchaSession.setPermissionCheckHandler(() => false);
  captchaSession.on('will-download', (event) => {
    event.preventDefault();
  });
  hardenedLoginCaptchaSessions.add(captchaSession);
}

export type LoginCaptchaOriginResolver = () => readonly string[];

let loginCaptchaOriginResolver: LoginCaptchaOriginResolver | null = null;

export function setLoginCaptchaOriginResolver(
  resolver: LoginCaptchaOriginResolver | null,
): void {
  loginCaptchaOriginResolver = resolver;
}

export function isAllowedLoginCaptchaUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || !loginCaptchaOriginResolver) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    return false;
  }
  if (parsed.pathname !== LOGIN_CAPTCHA_PAGE_PATH) return false;
  let origins: readonly string[];
  try {
    origins = loginCaptchaOriginResolver();
  } catch {
    return false;
  }
  return origins.includes(parsed.origin);
}

export function installLoginCaptchaGuestHandlers(guestContents: WebContents): void {
  guestContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const guardTopLevelNavigation = (event: Electron.Event, url: string) => {
    if (isAllowedLoginCaptchaUrl(url)) return;
    event.preventDefault();
  };
  guestContents.on('will-navigate', guardTopLevelNavigation);
  guestContents.on('will-redirect', guardTopLevelNavigation);
  guestContents.on('before-input-event', (event, input) => {
    if (!isGuestShortcutKeyDownType(input.type) || input.key !== 'Escape') return;
    event.preventDefault();
    void guestContents
      .executeJavaScript(`location.hash = ${JSON.stringify(LOGIN_CAPTCHA_CANCEL_HASH)}`, true)
      .catch(() => undefined);
  });
}

export const RSB_BROWSER_POPUP_CHANNEL = 'rsb:browser-popup';
export const RSB_BROWSER_FOCUS_URL_BAR_CHANNEL = 'rsb:browser-focus-url-bar';
export const RSB_BROWSER_COMMAND_CHANNEL = 'rsb:browser-command';

export type RsbBrowserCommand =
  | 'go-back'
  | 'go-forward'
  | 'reload'
  | 'close-tab'
  | 'right-tab-prev'
  | 'right-tab-next'
  | 'app-shortcut';

export type RsbGuestShortcutAction =
  | { kind: 'focus-url-bar' }
  | { kind: 'command'; command: Exclude<RsbBrowserCommand, 'app-shortcut'> }
  | { kind: 'app-shortcut'; shortcutId: AppShortcutId };

interface GuestKeyInput {
  isAutoRepeat?: boolean;
  isComposing?: boolean;
  code?: string;
  key?: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}

const GUEST_KEY_ALIASES_BY_CODE: Partial<Record<string, readonly string[]>> = {
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  PageUp: ['PageUp'],
  PageDown: ['PageDown'],
  Tab: ['Tab'],
  Slash: ['/', '?'],
  Backquote: ['`', '~'],
  ArrowUp: ['ArrowUp'],
  ArrowDown: ['ArrowDown'],
};

const GUEST_FORWARDED_APP_SHORTCUTS: ReadonlyArray<AppShortcutId> = [
  'browser-toggle-comment',
  'command-palette',
  'command-palette-commands',
  'toggle-sidebar',
  'toggle-right-sidebar',
  'open-terminal',
  'archive-or-complete-task',
  'focus-composer',
  'shortcut-cheatsheet',
  'session-prev',
  'session-next',
];

const GUEST_SHORTCUT_ACTIONS: ReadonlyArray<{
  id: AppShortcutId;
  action: RsbGuestShortcutAction;
}> = [
  { id: 'close-tab-or-window', action: { kind: 'command', command: 'close-tab' } },
  { id: 'right-tab-prev', action: { kind: 'command', command: 'right-tab-prev' } },
  { id: 'right-tab-next', action: { kind: 'command', command: 'right-tab-next' } },
  { id: 'browser-focus-url', action: { kind: 'focus-url-bar' } },
  { id: 'browser-back', action: { kind: 'command', command: 'go-back' } },
  { id: 'browser-forward', action: { kind: 'command', command: 'go-forward' } },
  { id: 'browser-reload', action: { kind: 'command', command: 'reload' } },
  ...GUEST_FORWARDED_APP_SHORTCUTS.map((id) => ({
    id,
    action: { kind: 'app-shortcut' as const, shortcutId: id },
  })),
];

export function resolveGuestShortcutAction(
  input: GuestKeyInput,
  bindings: ReadonlyMap<AppShortcutId, readonly AppShortcutCombo[]>,
): RsbGuestShortcutAction | null {
  for (const entry of GUEST_SHORTCUT_ACTIONS) {
    if (entry.id === 'browser-toggle-comment' && (input.isAutoRepeat || input.isComposing)) continue;
    if (bindings.get(entry.id)?.some((c) => matchesGuestShortcutInput(input, c))) {
      return entry.action;
    }
  }
  if (!input.isAutoRepeat && !input.isComposing) {
    for (const [id, combos] of bindings) {
      if (isCompanionShortcutId(id) && combos.some(combo => matchesGuestShortcutInput(input, combo))) {
        return { kind: 'app-shortcut', shortcutId: id };
      }
    }
  }
  return null;
}

export function isGuestShortcutKeyDownType(type: unknown): boolean {
  return type === 'keyDown' || type === 'rawKeyDown';
}

function matchesGuestShortcutInput(input: GuestKeyInput, combo: AppShortcutCombo): boolean {
  if (
    matchesElectronInput(
      {
        code: input.code ?? '',
        meta: input.meta,
        control: input.control,
        alt: input.alt,
        shift: input.shift,
      },
      combo,
    )
  ) {
    return true;
  }
  const aliases = GUEST_KEY_ALIASES_BY_CODE[combo.code];
  if (!aliases?.includes(input.key ?? '')) return false;
  return (
    input.meta === combo.meta &&
    input.control === combo.ctrl &&
    input.alt === combo.alt &&
    input.shift === combo.shift
  );
}

export const DEFERRED_POPUP_ROUTE_TIMEOUT_MS = 10_000;

export interface RsbBrowserPopupPayload {
  url: string;
  disposition: string;
  openerTabId?: string;
  openerSessionId?: string;
  nativePopupSurfaceId?: string;
}

export type RsbPopupOpenerResolver = (
  webContentsId: number,
) => { tabId: string; sessionId: string } | null;

let popupOpenerResolver: RsbPopupOpenerResolver | null = null;

export function setRsbPopupOpenerResolver(resolver: RsbPopupOpenerResolver | null): void {
  popupOpenerResolver = resolver;
}

interface ResolvedPopupOpener {
  openerTabId: string;
  openerSessionId: string;
}

function resolvePopupOpener(webContentsId: number): ResolvedPopupOpener | null {
  if (!popupOpenerResolver) return null;
  try {
    const record = popupOpenerResolver(webContentsId);
    if (!record) return null;
    return { openerTabId: record.tabId, openerSessionId: record.sessionId };
  } catch {
    return null;
  }
}

export const POPUP_OPENER_WAIT_TIMEOUT_MS = 1_000;
export const POPUP_OPENER_EVENT_WAIT_TIMEOUT_MS = 5_000;
const POPUP_OPENER_WAIT_INTERVAL_MS = 25;

export type RsbPopupOpenerReportSubscriber = (
  listener: (webContentsId: number) => void,
) => () => void;

let popupOpenerReportSubscriber: RsbPopupOpenerReportSubscriber | null = null;

export function setRsbPopupOpenerReportSubscriber(
  subscriber: RsbPopupOpenerReportSubscriber | null,
): void {
  popupOpenerReportSubscriber = subscriber;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function waitForPopupOpener(webContentsId: number): Promise<ResolvedPopupOpener | null> {
  const subscribe = popupOpenerReportSubscriber;
  if (!subscribe) {
    const deadline = Date.now() + POPUP_OPENER_WAIT_TIMEOUT_MS;
    for (;;) {
      const opener = resolvePopupOpener(webContentsId);
      if (opener) return opener;
      if (Date.now() >= deadline) return null;
      await delay(POPUP_OPENER_WAIT_INTERVAL_MS);
    }
  }
  return new Promise((resolve) => {
    let settled = false;
    let unsub: (() => void) | null = null;
    const timer = setTimeout(() => {
      finish(resolvePopupOpener(webContentsId));
    }, POPUP_OPENER_EVENT_WAIT_TIMEOUT_MS);
    timer.unref?.();
    const finish = (value: ResolvedPopupOpener | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub?.();
      resolve(value);
    };
    try {
      unsub = subscribe((reportedId) => {
        if (reportedId !== webContentsId) return;
        finish(resolvePopupOpener(webContentsId));
      });
    } catch {
      unsub = null;
    }
    const now = resolvePopupOpener(webContentsId);
    if (now) finish(now);
  });
}

function routeBrowserPopup(
  hostContents: WebContents,
  openerWebContentsId: number | undefined,
  payload: RsbBrowserPopupPayload,
): void {
  const finish = (opener: ResolvedPopupOpener | null) => {
    if (payload.nativePopupSurfaceId && opener) {
      attributeRsbNativePopupSurface(payload.nativePopupSurfaceId, {
        tabId: opener.openerTabId,
      });
    }
    sendBrowserPopup(hostContents, { ...payload, ...(opener ?? {}) });
  };
  if (openerWebContentsId === undefined || !popupOpenerResolver) {
    finish(null);
    return;
  }
  const opener = resolvePopupOpener(openerWebContentsId);
  if (opener) {
    finish(opener);
    return;
  }
  void waitForPopupOpener(openerWebContentsId).then((late) => {
    finish(late);
  });
}

export const BLANK_POPUP_WINDOW_WEB_PREFERENCES = Object.freeze({
  sandbox: true,
  devTools: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  contextIsolation: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  plugins: false,
  disableDialogs: false,
  navigateOnDragDrop: false,
  partition: BROWSER_PARTITION,
  webviewTag: false,
} as const);

function isInitialBlankPopupUrl(url: string): boolean {
  return url === 'about:blank' || url === 'about:blank#blocked';
}

function isRoutablePopupUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

let popupHostResolver: ((capturedHost: WebContents) => WebContents | null) | null = null;

export function setRsbPopupHostResolver(
  resolver: ((capturedHost: WebContents) => WebContents | null) | null,
): void {
  popupHostResolver = resolver;
}

function sendBrowserPopup(
  hostContents: WebContents,
  payload: RsbBrowserPopupPayload,
): void {
  let current: WebContents | null = null;
  if (popupHostResolver) {
    try {
      current = popupHostResolver(hostContents);
    } catch {
      current = null;
    }
  }
  const target = current && !current.isDestroyed() ? current : hostContents;
  if (target.isDestroyed()) return;
  target.send(RSB_BROWSER_POPUP_CHANNEL, payload);
}

export function installDeferredPopupRouter(
  hostContents: WebContents,
  popupWindow: BrowserWindow,
  disposition: string,
  openerWebContentsId?: number,
): void {
  let routed = false;

  const openerAttrPromise: Promise<ResolvedPopupOpener | null> | null =
    openerWebContentsId !== undefined && popupOpenerResolver !== null
      ? waitForPopupOpener(openerWebContentsId)
      : null;

  const closeTimer = setTimeout(() => {
    if (routed || popupWindow.isDestroyed()) return;
    popupWindow.close();
  }, DEFERRED_POPUP_ROUTE_TIMEOUT_MS);
  closeTimer.unref?.();

  const cleanup = () => clearTimeout(closeTimer);
  popupWindow.once('closed', cleanup);

  const route = (url: string) => {
    if (routed || !isRoutablePopupUrl(url)) return;
    routed = true;
    cleanup();
    if (!popupWindow.isDestroyed()) {
      popupWindow.close();
    }
    if (openerAttrPromise !== null) {
      void openerAttrPromise.then((opener) => {
        sendBrowserPopup(hostContents, { url, disposition, ...(opener ?? {}) });
      });
    } else {
      sendBrowserPopup(hostContents, { url, disposition });
    }
  };

  const childContents = popupWindow.webContents;
  childContents.on('will-navigate', (_event, url) => route(url));
  childContents.on('did-navigate', (_event, url) => route(url));
  childContents.on('did-redirect-navigation', (_event, url) => route(url));
  childContents.setWindowOpenHandler((details) => {
    if (isRoutablePopupUrl(details.url)) {
      route(details.url);
    }
    return { action: 'deny' };
  });
}

type CanToggleBrowserComment = (host: WebContents, guest: WebContents) => boolean;

export function installBrowserGuestHandlers(
  hostContents: WebContents,
  guestContents: WebContents,
  canToggleComment?: CanToggleBrowserComment,
): void {
  installNativeTrackpad(hostContents, guestContents);
  const ownerWindow =
    typeof BrowserWindow?.fromWebContents === 'function'
      ? BrowserWindow.fromWebContents(hostContents)
      : null;
  installBrowserGuestNavigationGestures(guestContents, ownerWindow);
  const isNoopenerPopup = trackNoopenerPopups(guestContents);
  guestContents.setWindowOpenHandler((details) => {
    const routable = isRoutablePopupUrl(details.url);
    if (!routable && !isInitialBlankPopupUrl(details.url)) return { action: 'deny' };
    if (isNoopenerPopup(details)) {
      if (routable) {
        routeBrowserPopup(hostContents, guestContents.id, {
          url: details.url,
          disposition: details.disposition,
        });
      }
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        show: false,
        autoHideMenuBar: true,
        webPreferences: { ...BLANK_POPUP_WINDOW_WEB_PREFERENCES },
      },
      createWindow: (options) => {
        const popupContents = (
          options as typeof options & { webContents?: WebContents }
        ).webContents;
        if (!popupContents) {
          if (isRoutablePopupUrl(details.url)) {
            routeBrowserPopup(hostContents, guestContents.id, {
              url: details.url,
              disposition: details.disposition,
            });
          }
          return guestContents;
        }
        const surfaceId = createRsbNativePopupSurface(hostContents, popupContents);
        if (!surfaceId) {
          popupContents.close();
          return popupContents;
        }
        installBrowserGuestHandlers(hostContents, popupContents);
        popupContents.on('dom-ready', () => {
          if (!popupContents.isDestroyed()) popupContents.send(RSB_POPUP_SWIPE_ENABLE_CHANNEL);
        });
        routeBrowserPopup(hostContents, guestContents.id, {
          url: details.url,
          disposition: details.disposition,
          nativePopupSurfaceId: surfaceId,
        });
        return popupContents;
      },
    };
  });

  guestContents.on('before-input-event', (event, input) => {
    if (!isGuestShortcutKeyDownType(input.type) || isAppShortcutRecordingActive()) return;
    const voiceShortcut = voiceInputDataStore.getLoadedShortcut();
    const voiceCombo = voiceShortcut && voiceInputShortcutToAppShortcutCombo(voiceShortcut);
    const bindings = getAppShortcutStore().getEffectiveMap(voiceCombo ? [voiceCombo] : []);
    const action = resolveGuestShortcutAction(input, bindings);
    if (!action) return;
    const toggleComment = action.kind === 'app-shortcut' && action.shortcutId === 'browser-toggle-comment';
    if (toggleComment && (hostContents.isDestroyed() || !canToggleComment?.(hostContents, guestContents))) return;
    event.preventDefault();
    interruptBrowserGuestNavigationGesture(guestContents);
    let target: WebContents | null = null;
    try {
      target = toggleComment ? hostContents : popupHostResolver?.(hostContents) ?? null;
    } catch {
      target = null;
    }
    target = target && !target.isDestroyed() ? target : hostContents;
    if (target.isDestroyed()) return;
    if (action.kind === 'focus-url-bar') {
      target.send(RSB_BROWSER_FOCUS_URL_BAR_CHANNEL, null);
    } else if (action.kind === 'app-shortcut') {
      target.send(RSB_BROWSER_COMMAND_CHANNEL, { command: 'app-shortcut', shortcutId: action.shortcutId });
    } else {
      target.send(RSB_BROWSER_COMMAND_CHANNEL, { command: action.command });
    }
  });
}

interface GhostGuestNavigationHandlers {
  gesture?: typeof noteGhostUserGesture;
  preview: (
    ghostId: string,
    url: string,
    hostContents: WebContents,
    guestContents: WebContents,
    isOwnerActive: () => boolean,
    instanceId?: string,
  ) => void;
  external: typeof handleGhostExternalLinkNavigation;
}

interface GhostGuestOwnerIdentity {
  mode: AppSessionMode;
  dataOwnerId: string;
}

function isGhostGuestOwnerActive(owner: GhostGuestOwnerIdentity): boolean {
  const activeOwner = getActiveAppSession();
  return activeOwner.mode === owner.mode && activeOwner.dataOwnerId === owner.dataOwnerId;
}

export function installGhostGuestNavigationHandlers(
  hostContents: WebContents,
  guestContents: WebContents,
  ghostId: string,
  isOwnerActive: () => boolean,
  handlers: GhostGuestNavigationHandlers = {
    preview: handleGhostPreviewNavigation,
    external: handleGhostExternalLinkNavigation,
  },
  instanceId?: string,
  isAttachCurrent?: () => boolean,
): void {
  const isCurrent = () => isOwnerActive() && (!isAttachCurrent || isAttachCurrent());
  if (instanceId && isAttachCurrent) {
    installGhostMediaHandoverSource(hostContents, guestContents, { ghostId, instanceId }, isCurrent);
    installGhostContextMenu(hostContents, guestContents, ghostId, isCurrent);
  }
  guestContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const noteGesture = () => {
    if (!isCurrent()) return;
    (handlers.gesture ?? noteGhostUserGesture)(instanceId ?? ghostId);
  };
  guestContents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown') noteGesture();
  });
  guestContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown') noteGesture();
  });
  guestContents.on('will-navigate', (event, url) => {
    if (!isCurrent()) {
      event.preventDefault();
      return;
    }
    const nav = classifyGhostPanelNavigation(url, ghostId);
    if (nav === 'allow') return;
    event.preventDefault();
    if (nav === 'preview') {
      handlers.preview(ghostId, url, hostContents, guestContents, isCurrent, instanceId);
    } else if (nav === 'external') {
      handlers.external(ghostId, url, hostContents, guestContents, isCurrent, instanceId);
    }
  });
}

export function installGhostMediaHandoverSource(
  hostContents: WebContents,
  guestContents: WebContents,
  target: GhostPanelMediaTarget & { instanceId: string },
  isAttachCurrent: () => boolean,
): void {
  let sourceToken: string | null = null;
  const revoke = () => {
    if (sourceToken) ghostMediaHandoverTargetTracker.revoke(sourceToken);
    sourceToken = null;
  };
  const isCurrent = () => !hostContents.isDestroyed() && !guestContents.isDestroyed() && isAttachCurrent();
  guestContents.on('dom-ready', () => {
    revoke();
    if (!isCurrent()) return;
    const token = ghostMediaHandoverTargetTracker.register({ ...target, isCurrent });
    sourceToken = token;
    void guestContents.executeJavaScript(ghostMediaHandoverDragScript(token)).catch(() => {
      ghostMediaHandoverTargetTracker.revoke(token);
      if (sourceToken === token) sourceToken = null;
    });
  });
  guestContents.on('did-navigate', revoke);
  guestContents.on('render-process-gone', revoke);
  guestContents.once('destroyed', () => {
    revoke();
    offDestroyed();
  });
  const offDestroyed = onceWebContentsEvent(hostContents, 'destroyed', revoke);
}

const browserVideoReferrers = new WeakSet<Session>();

export function installBrowserVideoReferrer(browserSession: Session): void {
  if (browserVideoReferrers.has(browserSession)) return;
  browserSession.webRequest.onBeforeSendHeaders({ urls: ['https://www.youtube.com/embed/*'] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'referer');
    const referrer = key ? headers[key] : undefined;
    if (!referrer || /^https:\/\/www\.youtube\.com(?:\/|$)/i.test(referrer)) {
      if (key) delete headers[key];
      headers.Referer = `https://${CURRENT_APP_ID}/`;
    }
    callback({ requestHeaders: headers });
  });
  browserVideoReferrers.add(browserSession);
}

export function installWebviewHardener(canToggleComment?: CanToggleBrowserComment): void {
  let browserSession: Session | undefined;
  const getBrowserSession = (): Session => {
    if (!browserSession) {
      browserSession = session.fromPartition(BROWSER_PARTITION);
      applyBrowserSessionUserAgent(browserSession);
    }
    return browserSession;
  };
  app.on('web-contents-created', (_event, contents) => {
    let pendingGhostAttach: ReturnType<typeof authorizeGhostWebviewAttach> = null;
    let pendingGhostScope: string | undefined;
    let pendingGhostSlotToken: string | undefined;
    let pendingCaptchaAttach = false;
    let pendingRemoteSettings: ReturnType<typeof resolveRemoteSettingsAttach> = null;
    contents.on('will-attach-webview', (e, webPreferences, params) => {
      pendingCaptchaAttach = false;
      pendingRemoteSettings = null;
      pendingGhostAttach = null;
      pendingGhostScope = undefined;
      pendingGhostSlotToken = undefined;
      if (typeof params.partition === 'string' && params.partition.startsWith(REMOTE_PLUGIN_SETTINGS_PARTITION)) {
        const view = resolveRemoteSettingsAttach(contents, params.partition, params.src);
        if (!view) { e.preventDefault(); return; }
        params.partition = view.partition;
        webPreferences.partition = view.partition;
        applyGhostWebviewHardening(webPreferences as unknown as Record<string, unknown>, params);
        webPreferences.experimentalFeatures = false;
        webPreferences.navigateOnDragDrop = false;
        delete webPreferences.enableBlinkFeatures;
        pendingRemoteSettings = view;
        return;
      }
      if (typeof params.partition === 'string' && params.partition.startsWith(GHOST_PARTITION_PREFIX)) {
        const extracted = extractGhostPanelSlotAttachMeta(params);
        const authorized = authorizeGhostWebviewAttach(
          webPreferences as unknown as Record<string, unknown>,
          params,
        );
        if (!authorized) {
          e.preventDefault();
          pendingGhostAttach = null;
          pendingGhostScope = undefined;
          pendingGhostSlotToken = undefined;
          return;
        }
        pendingGhostAttach = authorized;
        pendingGhostScope = extracted.scope;
        pendingGhostSlotToken = extracted.slotToken;
        return;
      }
      pendingGhostAttach = null;
      if (params.partition === LOGIN_CAPTCHA_PARTITION) {
        if (!isAllowedLoginCaptchaUrl(params.src)) {
          e.preventDefault();
          return;
        }
        try {
          hardenLoginCaptchaSession(session.fromPartition(LOGIN_CAPTCHA_PARTITION));
        } catch {
          e.preventDefault();
          return;
        }
        applyLoginCaptchaWebviewHardening(
          webPreferences as unknown as Record<string, unknown>,
          params,
        );
        pendingCaptchaAttach = true;
        return;
      }
      const browserSession = getBrowserSession();
      installBrowserVideoReferrer(browserSession);
      installBrowserPopupSwipePreload(browserSession);
      applyWebviewHardening(
        webPreferences as unknown as Record<string, unknown>,
        params,
        { commentPreloadPath: getBrowserCommentPreloadPath() },
      );
    });
    contents.on('did-attach-webview', (_e, guestContents) => {
      if (pendingRemoteSettings) {
        const view = pendingRemoteSettings;
        pendingRemoteSettings = null;
        try { view.current(); view.attach(guestContents); } catch { guestContents.close(); }
        return;
      }
      if (pendingCaptchaAttach) {
        pendingCaptchaAttach = false;
        installLoginCaptchaGuestHandlers(guestContents);
        return;
      }
      if (pendingGhostAttach) {
        const authorized = pendingGhostAttach;
        const ghostScope = pendingGhostScope;
        const ghostSlotToken = pendingGhostSlotToken;
        const ghostId = authorized.id;
        pendingGhostAttach = null;
        pendingGhostScope = undefined;
        pendingGhostSlotToken = undefined;
        registerGhostWebContents(guestContents.id);
        if (ghostSlotToken) {
          attachGhostPanelGuestWebContents(authorized.instanceId, contents.id, guestContents, {
            token: ghostSlotToken,
            scope: ghostScope,
          });
        }
        attachGhostPageModelPicker(contents, guestContents, authorized.instanceId,
          () => authorized.isCurrent());
        installNativeTrackpad(contents, guestContents, () => {
          if (!isGhostGuestOwnerActive(authorized.owner)) return false;
          return authorized.isCurrent();
        });
        installGhostGuestNavigationHandlers(
          contents,
          guestContents,
          ghostId,
          () => isGhostGuestOwnerActive(authorized.owner),
          undefined,
          authorized.instanceId,
          authorized.isCurrent,
        );
        return;
      }
      installBrowserGuestHandlers(contents, guestContents, canToggleComment);
    });
  });
}
