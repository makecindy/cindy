import { WebContentsView, type BrowserWindow, type WebContents, type WebFrameMain } from 'electron';
import { NATIVE_PLUGIN_MODEL_PICKER_ARG } from '../../shared/pluginModelPicker.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { trackIsolatedRenderer } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { createSecureWebPreferences } from '../security/secureWebPreferences.js';
import { onWebContentsEvent } from '../webContentsEventHubCore.js';
import type { GhostPanelNativeReservation } from './ghostPanelSlotCore.js';
import { attachGhostPageModelPicker, attachGhostPanelGuestWebContents, getGhostPanelGuestRegistry, resolveGhostWebviewAttach } from './index.js';
import { resolvePluginSurfacePolicy, type LocalPluginSurfaceKind } from './pluginSurfacePolicy.js';
import { pluginSurfaceRegistry } from './pluginSurfaceRegistry.desktop.js';
import { resolveRemoteSettingsAttach } from './remotePluginSettingsController.js';

interface SlotLease {
  token: string;
  release(): void | Promise<void>;
}

type TrustedPluginSurface =
  | { surfaceKind: Exclude<LocalPluginSurfaceKind, 'taskView'>; instanceId: string }
  | { surfaceKind: 'taskView'; instanceId: string; sessionId: string }
  | { surfaceKind: 'settingsRemote'; partition: string };

type PluginSurfaceRequest = TrustedPluginSurface & {
  window: BrowserWindow;
  host: WebContents;
  frame: WebFrameMain;
  src: string;
  signal: AbortSignal;
  isContextCurrent(): boolean;
  acquireSlot?(instanceId: string, ownerId: number, scope: string, signal: AbortSignal, native: GhostPanelNativeReservation): Promise<SlotLease | null>;
};

const unavailable = () => new Error('PLUGIN_SURFACE_UNAVAILABLE');
const OPEN_TIMEOUT_MS = 15_000;
const CLOSE_RETRY_MS = [100, 500, 1_500] as const;
const log = createLogger('plugin-web-contents-view');
let surfaceGeneration = 0;

type Policy = NonNullable<ReturnType<typeof resolvePluginSurfacePolicy>>;

function leaseScope(request: PluginSurfaceRequest, policy: Policy): string | undefined {
  switch (policy.surfaceKind) {
    case 'settingsLocal':
    case 'settingsRemote':
      return;
    case 'taskView': {
      const sessions = new URL(policy.src).searchParams.getAll('session');
      if (request.surfaceKind !== 'taskView' || !request.sessionId || request.sessionId.length > 507 ||
        sessions.length !== 1 || sessions[0] !== request.sessionId) throw unavailable();
      return `task:${request.sessionId}`;
    }
    case 'mainView':
      return `view:${policy.entryPath.slice(1)}`;
    case 'panel':
      return `view:${policy.entryPath.slice(1)}`;
  }
}

export async function createPluginWebContentsView(request: PluginSurfaceRequest) {
  const { window, host, frame, signal } = request;
  const owner = activeOwnerScopeKey();
  const cancellation = new AbortController();
  const canceled = Promise.withResolvers<null>();
  const subscriptions: Array<() => void> = [];
  let policy: Policy | null = null;
  let guest: WebContents | undefined;
  let view: WebContentsView | undefined;
  const lease = { current: null as SlotLease | null };
  let constructing = false;
  let attaching = false;
  let attached = false;
  let desiredVisible = false;
  let appliedVisible: boolean | undefined;
  let avoidance: symbol | undefined;
  const hiddenListeners = new Set<() => void>();
  let nativeSlot: GhostPanelNativeReservation | null = null;
  let openDeadline: ReturnType<typeof setTimeout> | undefined;
  let closeRetry: ReturnType<typeof setTimeout> | undefined;
  let closeAttempt = 0;
  let cleaning = false;
  let navigationCleanup: (() => void) | undefined;

  const reservation = pluginSurfaceRegistry.reserve(() => {
    if (!isCurrent()) close();
  });
  if (!reservation) throw unavailable();
  const record = reservation;

  function isCurrent(): boolean {
    try {
      return !cancellation.signal.aborted && !signal.aborted &&
        !window.isDestroyed() && !host.isDestroyed() && window.webContents === host &&
        !frame.detached && host.mainFrame === frame &&
        !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner &&
        request.isContextCurrent() && (!policy || policy.isCurrent()) &&
        !cancellation.signal.aborted && !signal.aborted;
    } catch {
      return false;
    }
  }

  function applyVisibility() {
    const next = desiredVisible && avoidance === undefined;
    if (!view || appliedVisible === next) return;
    try {
      view.setVisible(next);
      appliedVisible = next;
    } catch (error) {
      appliedVisible = undefined;
      throw error;
    }
  }

  function setVisible(next: boolean) {
    if (next && !isCurrent()) return;
    const hiding = desiredVisible && !next;
    desiredVisible = next;
    if (hiding) {
      for (const listener of [...hiddenListeners]) listener();
    }
    applyVisibility();
  }

  function isVisible() {
    return desiredVisible && (appliedVisible === true || avoidance !== undefined) &&
      isCurrent() && !window.isMinimized() && window.isVisible();
  }

  function assertCurrent() {
    if (!isCurrent() || guest?.isDestroyed()) throw unavailable();
  }

  function clean(action: () => void) {
    try {
      action();
    } catch {
      log.warn('Plugin surface cleanup step failed');
    }
  }

  function releaseSlot(slot: SlotLease) {
    clean(() => {
      void slot.release()?.catch(() => log.warn('Plugin surface slot release failed'));
    });
  }

  function finishDetach() {
    clearTimeout(closeRetry);
    closeRetry = undefined;
    clean(() => window.removeListener('closed', onWindowClosed));
  }

  function releaseGuest() {
    if (record.state() === 'destroyed') return;
    clean(() => navigationCleanup?.());
    navigationCleanup = undefined;
    record.finish();
    const previousLease = lease.current;
    lease.current = null;
    if (previousLease) releaseSlot(previousLease);
    const previousSlot = nativeSlot;
    nativeSlot = null;
    if (previousSlot) clean(() => previousSlot.release());
  }

  function detach() {
    if (!view || !attached) return;
    if (!window.isDestroyed()) window.contentView.removeChildView(view);
    attached = false;
  }

  function scheduleCloseRetry(retry: () => void, warning: string) {
    const delay = CLOSE_RETRY_MS[closeAttempt++];
    if (delay === undefined) {
      log.warn(warning);
      return;
    }
    closeRetry = setTimeout(retry, delay);
    closeRetry.unref();
  }

  function retryDetach() {
    closeRetry = undefined;
    clean(detach);
    if (attached) scheduleCloseRetry(retryDetach, 'Destroyed plugin view remains attached after detach attempts');
    else finishDetach();
  }

  function onWindowClosed() {
    if (record.state() !== 'destroyed') {
      close();
      return;
    }
    attached = false;
    finishDetach();
  }

  function closeContents() {
    if (attaching || constructing || cleaning) return;
    const contents = guest;
    if (!contents) {
      releaseGuest();
      finishDetach();
      return;
    }
    cleaning = true;
    clearTimeout(closeRetry);
    closeRetry = undefined;
    try {
      const currentPolicy = policy;
      if (currentPolicy?.surfaceKind === 'settingsRemote') {
        clean(() => currentPolicy.closeAttachedGuest(contents));
      }
      clean(() => view?.setVisible(false));
      clean(() => {
        if (!contents.isDestroyed() && contents.isFocused() && !window.isDestroyed() &&
          window.isFocused() && !host.isDestroyed() && window.webContents === host) host.focus();
      });
      clean(detach);
      if (!attached && !contents.isDestroyed()) {
        clean(() => contents.close({ waitForBeforeUnload: false }));
      }
      if (contents.isDestroyed()) {
        releaseGuest();
        closeAttempt = 0;
        if (attached) scheduleCloseRetry(retryDetach, 'Destroyed plugin view remains attached after detach attempts');
        else finishDetach();
        return;
      }
      scheduleCloseRetry(closeContents, 'Plugin surface guest remains alive after close attempts');
    } finally {
      cleaning = false;
    }
  }

  function close() {
    if (record.state() === 'destroyed') return;
    if (record.beginClose()) {
      clearTimeout(openDeadline);
      cancellation.abort();
      canceled.resolve(null);
      for (const unsubscribe of subscriptions.splice(0)) clean(unsubscribe);
    } else if (closeRetry !== undefined && !guest?.isDestroyed() && !window.isDestroyed()) {
      return;
    }
    closeContents();
  }

  try {
    assertCurrent();
    openDeadline = setTimeout(close, OPEN_TIMEOUT_MS);
    openDeadline.unref();
    signal.addEventListener('abort', close, { once: true });
    subscriptions.push(() => signal.removeEventListener('abort', close));
    window.once('closed', onWindowClosed);
    subscriptions.push(onAppSessionInvalidated(close));
    subscriptions.push(onWebContentsEvent(host, 'destroyed', close));
    subscriptions.push(onWebContentsEvent(host, 'render-process-gone', close));
    subscriptions.push(onWebContentsEvent(host, 'did-start-navigation', (details, _url, same, main) => {
      if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? same)) close();
    }));

    policy = resolvePluginSurfacePolicy(request, {
      local: resolveGhostWebviewAttach,
      remote: resolveRemoteSettingsAttach,
    });
    if (!policy) throw unavailable();
    assertCurrent();
    const scope = leaseScope(request, policy);
    const instanceId = policy.surfaceKind === 'settingsRemote' ? undefined : policy.instanceId;
    const multiple = policy.surfaceKind === 'mainView' && policy.multiple === true;
    if (scope !== undefined && instanceId) {
      nativeSlot = getGhostPanelGuestRegistry().reserveNativeSlot(instanceId, scope, multiple);
      if (!nativeSlot) throw unavailable();
    }
    if (scope !== undefined && !multiple) {
      if (!instanceId || !request.acquireSlot || !nativeSlot) throw unavailable();
      await Promise.race([
        request.acquireSlot(instanceId, host.id, scope, cancellation.signal, nativeSlot).then(result => {
          if (!isCurrent()) {
            if (result) releaseSlot(result);
            return null;
          }
          lease.current = result;
          return result;
        }),
        canceled.promise,
      ]);
      if (!lease.current?.token) throw unavailable();
    }

    assertCurrent();
    const preload = policy.surfaceKind === 'settingsRemote' ? undefined : policy.webPreferences.preload;
    constructing = true;
    try {
      view = new WebContentsView({
        webPreferences: createSecureWebPreferences({
          partition: policy.partition,
          webviewTag: false,
          devTools: true,
          ...(typeof preload === 'string' ? { preload, additionalArguments: [NATIVE_PLUGIN_MODEL_PICKER_ARG] } : {}),
        }),
      });
      guest = view.webContents;
    } finally {
      constructing = false;
    }
    const contents = guest;
    trackIsolatedRenderer(contents, 'Plugin page');
    contents.once('destroyed', close);
    if (cancellation.signal.aborted) {
      closeContents();
      throw unavailable();
    }
    assertCurrent();
    subscriptions.push(onWebContentsEvent(contents, 'render-process-gone', close));
    applyVisibility();
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const entry = new URL(policy.src);
    const guardNavigation = (event: Electron.Event & { url?: string }, url: string) => {
      if (!isCurrent()) {
        event.preventDefault();
        close();
        return;
      }
      try {
        const target = new URL(event.url ?? url);
        if (target.protocol === entry.protocol && target.host === entry.host) return;
      } catch {
      }
      event.preventDefault();
    };
    navigationCleanup = () => {
      clean(() => { contents.removeListener('will-navigate', guardNavigation); });
      clean(() => { contents.removeListener('will-redirect', guardNavigation); });
    };
    contents.on('will-navigate', guardNavigation);
    contents.on('will-redirect', guardNavigation);

    assertCurrent();
    if (policy.surfaceKind === 'settingsRemote') {
      if (!policy.attach(contents, close)) throw unavailable();
    } else if (lease.current && attachGhostPanelGuestWebContents(policy.instanceId, host.id, contents, {
      token: lease.current.token, scope, native: nativeSlot ?? undefined,
    }) !== true) {
      throw unavailable();
    }
    assertCurrent();
    attached = true;
    attaching = true;
    try {
      window.contentView.addChildView(view);
    } finally {
      attaching = false;
      if (cancellation.signal.aborted) closeContents();
    }
    assertCurrent();
    if (policy.surfaceKind !== 'settingsRemote') {
      const childView = view;
      attachGhostPageModelPicker(host, contents, policy.instanceId, isCurrent, {
        window, hostFrame: frame, generation: ++surfaceGeneration, signal: cancellation.signal,
        getBounds: () => childView.getBounds(),
        isVisible,
        subscribeHidden: listener => {
          hiddenListeners.add(listener);
          return () => hiddenListeners.delete(listener);
        },
        beginAvoidance: () => {
          if (avoidance || !isVisible() || contents.isDestroyed() || !window.isFocused()) return;
          const wasFocused = contents.isFocused();
          const guestFrame = contents.mainFrame;
          const owner = Symbol();
          avoidance = owner;
          try {
            applyVisibility();
          } catch (error) {
            avoidance = undefined;
            if (isCurrent() && !contents.isDestroyed()) clean(applyVisibility);
            throw error;
          }
          return restoreFocus => {
            if (avoidance !== owner) return;
            avoidance = undefined;
            if (!isCurrent() || !desiredVisible || contents.isDestroyed()) return;
            clean(applyVisibility);
            if (restoreFocus && wasFocused && contents.mainFrame === guestFrame && !guestFrame.detached &&
                isVisible() && window.isFocused()) contents.focus();
          };
        },
      });
    }
    assertCurrent();
    await Promise.race([contents.loadURL(policy.src), canceled.promise]);
    assertCurrent();
    if (!record.markReady()) throw unavailable();
    clearTimeout(openDeadline);
    return { view, isCurrent, setVisible, close };
  } catch (error) {
    if (!cancellation.signal.aborted) close();
    else if (!guest) {
      releaseGuest();
      finishDetach();
    }
    throw error;
  }
}
