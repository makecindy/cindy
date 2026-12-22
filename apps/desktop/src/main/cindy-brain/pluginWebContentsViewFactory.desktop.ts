import { WebContentsView, type BrowserWindow, type WebContents, type WebFrameMain } from 'electron';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { trackIsolatedRenderer } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { createSecureWebPreferences } from '../security/secureWebPreferences.js';
import { onWebContentsEvent } from '../webContentsEventHubCore.js';
import { attachGhostPanelGuestWebContents, resolveGhostWebviewAttach } from './index.js';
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
  acquireSlot?(instanceId: string, ownerId: number, scope: string, signal: AbortSignal): Promise<SlotLease | null>;
};

const unavailable = () => new Error('PLUGIN_SURFACE_UNAVAILABLE');
const log = createLogger('plugin-web-contents-view');

type Policy = NonNullable<ReturnType<typeof resolvePluginSurfacePolicy>>;

function leaseScope(request: PluginSurfaceRequest, policy: Policy): string | undefined {
  switch (policy.surfaceKind) {
    case 'settingsLocal':
    case 'settingsRemote':
      return;
    case 'taskView':
      if (request.surfaceKind !== 'taskView' || !request.sessionId || request.sessionId.length > 507 ||
        new URL(policy.src).searchParams.get('session') !== request.sessionId) throw unavailable();
      return `task:${request.sessionId}`;
    case 'mainView':
      if (policy.multiple) return;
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

  function finish() {
    record.finish();
    const previousLease = lease.current;
    lease.current = null;
    if (previousLease) releaseSlot(previousLease);
  }

  function detach() {
    if (!view || !attached) return;
    attached = false;
    if (!window.isDestroyed()) window.contentView.removeChildView(view);
  }

  function closeContents() {
    if (attaching) return;
    if (!guest) {
      if (!constructing) finish();
      return;
    }
    const contents = guest;
    const currentPolicy = policy;
    if (currentPolicy?.surfaceKind === 'settingsRemote') {
      clean(() => currentPolicy.closeAttachedGuest(contents));
    }
    clean(() => {
      if (!contents.isDestroyed() && contents.isFocused() && !window.isDestroyed() &&
        window.isFocused() && !host.isDestroyed() && window.webContents === host) host.focus();
    });
    clean(detach);
    if (contents.isDestroyed()) {
      finish();
    } else {
      clean(() => contents.close({ waitForBeforeUnload: false }));
    }
  }

  function close() {
    if (!record.beginClose()) return;
    cancellation.abort();
    canceled.resolve(null);
    for (const unsubscribe of subscriptions.splice(0)) clean(unsubscribe);
    closeContents();
  }

  try {
    assertCurrent();
    signal.addEventListener('abort', close, { once: true });
    subscriptions.push(() => signal.removeEventListener('abort', close));
    window.once('closed', close);
    subscriptions.push(() => window.removeListener('closed', close));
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
    if (scope !== undefined) {
      if (!instanceId || !request.acquireSlot || !record.reserveSlot(instanceId, scope)) throw unavailable();
      await Promise.race([
        request.acquireSlot(instanceId, host.id, scope, cancellation.signal).then(result => {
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
          ...(typeof preload === 'string' ? { preload } : {}),
        }),
      });
      guest = view.webContents;
    } finally {
      constructing = false;
    }
    const contents = guest;
    trackIsolatedRenderer(contents, 'Plugin page');
    contents.once('destroyed', () => {
      close();
      finish();
    });
    if (cancellation.signal.aborted) {
      closeContents();
      throw unavailable();
    }
    assertCurrent();
    subscriptions.push(onWebContentsEvent(contents, 'render-process-gone', close));
    view.setVisible(false);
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
    contents.on('will-navigate', guardNavigation);
    contents.on('will-redirect', guardNavigation);

    assertCurrent();
    if (policy.surfaceKind === 'settingsRemote') {
      if (!policy.attach(contents, close)) throw unavailable();
    } else if (lease.current && !attachGhostPanelGuestWebContents(policy.instanceId, host.id, contents, { token: lease.current.token, scope })) {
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
    await Promise.race([contents.loadURL(policy.src), canceled.promise]);
    assertCurrent();
    if (!record.markReady()) throw unavailable();
    return { view, isCurrent, close };
  } catch (error) {
    close();
    if (!guest) finish();
    throw error;
  }
}
