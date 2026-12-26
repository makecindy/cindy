import { t } from '../i18n.desktop.js';
import { app, ipcMain, screen, type BrowserWindow } from 'electron';
import { readAtomicFileSync, atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import path from 'node:path';
import {
  MINI_EVENT,
  MINI_THEME_TOKENS,
  type MiniTheme,
  MINI_LAYOUT,
  MINI_SWITCH,
  layoutCatMini,
  type MiniFlight,
  type MiniFlightPoint,
  type MiniDeliverRequest,
  type MiniDeliverResult,
  type MiniHomeReply,
  type MiniSidebarRow,
  type MiniView,
} from '../../shared/catMini';
import {
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
} from '../appSessionState';
import { openMainWindowSession } from '../deepLink';
import {
  isLocalPrivacyScreenActive,
  onLocalPrivacyScreenChange,
} from '../remote-desktop/privacyScreenPresence';
import {
  isTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer';
import { ResourceUsageWindowController } from '../resource-usage-window/controller';
import { createResourceUsageWindow } from '../resource-usage-window/window';
import { miniTaskActions } from './tasks';
import { deliverCatMessage, readCatOwner } from './delivery';
import { delegatedHostAuth } from '../delegatedHostAuth';
import { isHostClientMode } from '../host-client-mode';
import { throwIpcError } from '../utils/ipcValidate';
import { createIpcError, isIpcError } from '../../shared/ipc-errors';

type Point = { x: number; y: number };
type Preference = { enabled: boolean; position?: Point };
const key = () => path.join(app.getPath('userData'), 'desktop-cat.json');
function readPreference(): Preference {
  try {
    const value = JSON.parse(readAtomicFileSync(key()) ?? '{}');
    const p = value.position;
    return {
      enabled: value.enabled === true,
      position: Number.isInteger(p?.x) && Number.isInteger(p?.y) ? p : undefined,
    };
  } catch {
    return { enabled: false };
  }
}
export function installCatMini(owner: () => BrowserWindow | null) {
  let pref: Preference | undefined;
  let win: BrowserWindow | null = null;
  let anchor: Point | undefined;
  let drag: { cursor: Point; origin: Point } | undefined;
  let petX = MINI_LAYOUT.width / 2;
  let dark = false;
  let theme: MiniTheme = {};
  let catKey: string | null = null;
  let listening: string | null = null;
  let flight: MiniFlight | null = null;
  let flightSeq = 0;
  let outboundFrom: MiniFlightPoint | null = null;
  let opening = false;
  let lifecycle = 0;
  let ignoringMouse = false;
  let hitRects: Electron.Rectangle[] = [];
  const removeListeners: Array<() => void> = [];
  function on(channel: string, listener: Parameters<typeof ipcMain.on>[1]) {
    ipcMain.on(channel, listener);
    removeListeners.push(() => ipcMain.removeListener(channel, listener));
  }
  let homeTimer: ReturnType<typeof setTimeout> | undefined;
  function relayListening(id: string | null) {
    listening = id;
    const main = owner();
    if (main && isTrustedAppRendererWindow(main)) main.webContents.send('cat-mini:listening', id);
  }
  function tellOwnerVisible(visible: boolean) {
    const main = owner();
    if (main && !main.isDestroyed() && isTrustedAppRendererWindow(main))
      main.webContents.send('cat-mini:visible', visible);
  }
  let sending: symbol | null = null;
  let sidebar: MiniSidebarRow[] = [];
  let composerClient: Point | null = null;
  let lastListenKey = '';
  const settings = () => (pref ??= readPreference());
  function save(next: Preference) {
    atomicWriteFileSync(key(), JSON.stringify(next));
    pref = next;
  }
  function area() {
    return (anchor ? screen.getDisplayNearestPoint(anchor) : screen.getPrimaryDisplay()).workArea;
  }
  function computeListenOffset(): { dx: number; dy: number } | null {
    if (!composerClient || !win || win.isDestroyed() || isLocalPrivacyScreenActive()) return null;
    const main = owner();
    if (!main || main.isDestroyed() || !main.isVisible() || main.isMinimized()) return null;
    const content = main.getContentBounds();
    const zoom = main.webContents.getZoomFactor() || 1;
    const srcX = content.x + composerClient.x * zoom;
    const srcY = content.y + composerClient.y * zoom;
    const b = win.getBounds();
    const dx = Math.round(srcX - (b.x + petX));
    const dy = Math.round(srcY - (b.y + MINI_LAYOUT.petY));
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
    return { dx, dy };
  }
  function pushListenOffset(force = false) {
    if (!win || win.isDestroyed() || !isTrustedAppRendererWindow(win)) return;
    const offset = computeListenOffset();
    const nextKey = offset ? `${offset.dx},${offset.dy}` : '';
    if (!force && nextKey === lastListenKey) return;
    lastListenKey = nextKey;
    win.webContents.send('cat-mini:listen-offset', offset);
  }
  function restingCenter(): MiniFlightPoint {
    const l = layoutCatMini(anchor, area());
    return {
      x: l.bounds.x + l.petX,
      y: l.bounds.y + MINI_LAYOUT.petY,
      size: MINI_LAYOUT.petSize,
    };
  }
  function position() {
    if (!win || win.isDestroyed()) return;
    const l = layoutCatMini(anchor, area());
    anchor = l.anchor;
    win.setBounds(l.bounds);
    if (l.petX !== petX) {
      petX = l.petX;
      publish();
    }
    pushListenOffset();
  }
  function placeCenter(x: number, y: number) {
    if (!win || win.isDestroyed()) return;
    const { width, height } = win.getBounds();
    win.setBounds({
      x: Math.round(x - petX),
      y: Math.round(y - MINI_LAYOUT.petY),
      width,
      height,
    });
  }
  function currentCenter(): MiniFlightPoint {
    const b = win && !win.isDestroyed() ? win.getBounds() : undefined;
    return b
      ? { x: b.x + petX, y: b.y + MINI_LAYOUT.petY, size: MINI_LAYOUT.petSize }
      : restingCenter();
  }
  let homeSeq = 0;
  const homeWaiters = new Map<number, (reply: MiniHomeReply | null) => void>();
  function requestHome(): Promise<{ point: MiniFlightPoint | null }> {
    const main = owner();
    if (!main || main.isDestroyed() || !isTrustedAppRendererWindow(main))
      return Promise.resolve({ point: null });
    const seq = ++homeSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(null), 300);
      function finish(reply: MiniHomeReply | null) {
        clearTimeout(timer);
        homeWaiters.delete(seq);
        const shown = !main!.isDestroyed() && main!.isVisible() && !main!.isMinimized();
        const rect = reply?.rect;
        if (
          !shown ||
          !rect ||
          ![rect.x, rect.y, rect.size].every(Number.isFinite) ||
          rect.size <= 0
        )
          return resolve({ point: null });
        const content = main!.getContentBounds();
        const zoom = main!.webContents.getZoomFactor() || 1;
        const point = {
          x: content.x + rect.x * zoom,
          y: content.y + rect.y * zoom,
          size: Math.min(200, rect.size * zoom),
        };
        const display = screen.getDisplayNearestPoint({
          x: Math.round(point.x),
          y: Math.round(point.y),
        });
        const b = display.bounds;
        const onScreen =
          point.x >= b.x && point.x <= b.x + b.width && point.y >= b.y && point.y <= b.y + b.height;
        resolve({ point: onScreen ? point : null });
      }
      homeWaiters.set(seq, finish);
      main.webContents.send('cat-mini:home-request', seq);
    });
  }
  on('cat-mini:home-reply', (event, seq: unknown, reply: unknown) => {
    if (event.sender !== owner()?.webContents || !isTrustedAppRendererEvent(event)) return;
    const waiter = typeof seq === 'number' ? homeWaiters.get(seq) : undefined;
    if (!waiter) return;
    const r = reply as MiniHomeReply | null;
    waiter(
      r && typeof r === 'object'
        ? {
            key: typeof r.key === 'string' ? r.key.slice(0, 600) : null,
            rect:
              r.rect && typeof r.rect === 'object'
                ? { x: Number(r.rect.x), y: Number(r.rect.y), size: Number(r.rect.size) }
                : null,
          }
        : null,
    );
  });
  let deliverSeq = 0;
  const deliverWaiters = new Map<number, (result: MiniDeliverResult) => void>();
  function deliverViaOwner(request: MiniDeliverRequest): Promise<void> {
    const main = owner();
    if (!main || main.isDestroyed() || !isTrustedAppRendererWindow(main))
      throwIpcError('PRECONDITION_FAILED', t('desktopCat.openFirst'));
    const seq = ++deliverSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        deliverWaiters.delete(seq);
        reject(createIpcError('DEVICE_LINK_TIMEOUT', t('sharedTask.requestTimedOut')));
      }, 30_000);
      deliverWaiters.set(seq, (result) => {
        clearTimeout(timer);
        deliverWaiters.delete(seq);
        if (result.ok) resolve();
        else reject(createIpcError('DELIVERY_FAILED', result.error));
      });
      main.webContents.send('cat-mini:deliver', seq, request);
    });
  }
  on('cat-mini:deliver-reply', (event, seq: unknown, result: unknown) => {
    if (event.sender !== owner()?.webContents || !isTrustedAppRendererEvent(event)) return;
    const waiter = typeof seq === 'number' ? deliverWaiters.get(seq) : undefined;
    if (!waiter) return;
    const r = result as { ok?: unknown; error?: unknown } | null;
    waiter(
      r?.ok === true
        ? { ok: true }
        : {
            ok: false,
            error:
              typeof r?.error === 'string' && r.error
                ? r.error.slice(0, 120)
                : t('issueTracker.comments.composer.errorSendFailed'),
          },
    );
  });
  function startFlight(next: Omit<MiniFlight, 'id'>) {
    flight = { ...next, id: ++flightSeq };
    if (win && !win.isDestroyed() && isTrustedAppRendererWindow(win))
      win.webContents.send('cat-mini:flight', flight);
    return flight;
  }
  function finishHome() {
    clearTimeout(homeTimer);
    homeTimer = undefined;
    flight = null;
    tellOwnerVisible(false);
    homeTimer = setTimeout(() => {
      homeTimer = undefined;
      if (!settings().enabled) controller.destroyWindow();
      else if (win && !win.isDestroyed()) {
        tellOwnerVisible(true);
        startFlight({ direction: 'out', from: currentCenter(), to: restingCenter() });
      }
    }, 140);
  }
  const controller = new ResourceUsageWindowController({
    isOpenSender: (sender) => sender === owner()?.webContents,
    createWindow: () => {
      drag = undefined;
      anchor = settings().position;
      const current = createResourceUsageWindow(undefined, {
        title: t('desktopCat.title'),
        preload: 'catMiniPreload.js',
        query: 'catMini',
        hash: '/cat-mini',
        width: MINI_LAYOUT.width,
        height: MINI_LAYOUT.height,
        minWidth: 1,
        minHeight: 1,
        transparent: true,
        frameless: true,
        fixedZoom: true,
        register: () => {},
      });
      win = current;
      ignoringMouse = false;
      hitRects = [];
      if (process.platform === 'darwin') current.setWindowButtonVisibility(false);
      const l = layoutCatMini(anchor, area());
      petX = l.petX;
      flight = {
        id: ++flightSeq,
        direction: 'out',
        from: outboundFrom,
        to: { x: l.bounds.x + l.petX, y: l.bounds.y + MINI_LAYOUT.petY, size: MINI_LAYOUT.petSize },
      };
      outboundFrom = null;
      current.setSkipTaskbar(true);
      current.setAlwaysOnTop(true, 'floating');
      current.setResizable(false);
      current.setHasShadow(false);
      current.on('blur', () => {
        if (!current.webContents.isDestroyed()) current.webContents.send('cat-mini:blur');
      });
      let lastCursor = '';
      let cursorTimer: ReturnType<typeof setInterval> | undefined;
      const updateCursor = () => {
        if (current.isDestroyed() || !current.isVisible() || current.isMinimized() || flight)
          return;
        if (composerClient) pushListenOffset();
        if (drag) return;
        const pt = screen.getCursorScreenPoint();
        const b = current.getBounds();
        if (process.platform === 'darwin' && hitRects.length) {
          const inside = hitRects.some(
            (r) =>
              pt.x >= b.x + r.x &&
              pt.x < b.x + r.x + r.width &&
              pt.y >= b.y + r.y &&
              pt.y < b.y + r.y + r.height,
          );
          if (ignoringMouse === inside) {
            ignoringMouse = !inside;
            current.setIgnoreMouseEvents(ignoringMouse, { forward: true });
          }
        }
        const dx = pt.x - (b.x + petX);
        const dy = pt.y - (b.y + MINI_LAYOUT.petY);
        const next = dx + ',' + dy;
        if (next === lastCursor) return;
        lastCursor = next;
        if (isTrustedAppRendererWindow(current))
          current.webContents.send('cat-mini:cursor', dx, dy);
      };
      const startSampling = () => {
        if (!cursorTimer) cursorTimer = setInterval(updateCursor, 33);
      };
      const stopSampling = () => {
        clearInterval(cursorTimer);
        cursorTimer = undefined;
      };
      current.on('show', startSampling);
      current.on('restore', startSampling);
      current.on('hide', stopSampling);
      current.on('minimize', stopSampling);
      const onDisplaysChanged = () => {
        if (!current.isDestroyed() && !flight && !drag) position();
      };
      screen.on('display-metrics-changed', onDisplaysChanged);
      screen.on('display-removed', onDisplaysChanged);
      current.once('closed', () => {
        stopSampling();
        screen.removeListener('display-metrics-changed', onDisplaysChanged);
        screen.removeListener('display-removed', onDisplaysChanged);
      });
      current.once('closed', () => {
        if (win === current) {
          if (listening) relayListening(null);
          win = null;
          sidebar = [];
          composerClient = null;
          lastListenKey = '';
          flight = null;
          clearTimeout(homeTimer);
          tellOwnerVisible(false);
          drag = undefined;
        }
      });
      return current;
    },
    requirePresentationReady: true,
    prewarmWork: false,
    activityChannel: null,
    resolveNativeTitle: () => t('desktopCat.title'),
    onBeforeShow: () => {
      position();
      if (flight?.direction === 'out' && flight.from) placeCenter(flight.from.x, flight.from.y);
    },
    showWindow: (current) => {
      current.showInactive();
      tellOwnerVisible(true);
    },
    onCloseRequested: () => {
      change(false);
    },
  });
  async function restore(animate = false) {
    const main = owner();
    if (!main || main.isDestroyed() || !settings().enabled || win || opening) return;
    opening = true;
    const ticket = lifecycle;
    try {
      const home = animate ? await requestHome() : { point: null };
      if (lifecycle !== ticket || main !== owner()) return;
      outboundFrom = home.point;
    } finally {
      opening = false;
    }
    if (!settings().enabled || win) return;
    const current = owner();
    if (current && !current.isDestroyed()) controller.open(current.webContents);
  }
  async function returnHome() {
    if (!win || win.isDestroyed()) return;
    const ticket = ++flightSeq;
    const home = await requestHome();
    if (!win || win.isDestroyed() || settings().enabled || flightSeq !== ticket) return;
    startFlight({ direction: 'home', from: currentCenter(), to: home.point });
    clearTimeout(homeTimer);
    homeTimer = setTimeout(finishHome, 2600);
  }
  function change(enabled: boolean) {
    save({ ...settings(), enabled });
    if (enabled) {
      if (win && !win.isDestroyed()) {
        clearTimeout(homeTimer);
        homeTimer = undefined;
        tellOwnerVisible(true);
        startFlight({ direction: 'out', from: currentCenter(), to: restingCenter() });
      } else void restore(true);
    } else void returnHome();
    return enabled;
  }
  function view(): MiniView {
    const session = readCatOwner();
    const available =
      Boolean(session.dataOwnerId) &&
      !isAppSessionBoundaryPending() &&
      !isLocalPrivacyScreenActive();
    return {
      owner: session.generation,
      petX,
      dark,
      theme,
      catKey: available ? catKey : null,
      listenOffset: available ? computeListenOffset() : null,
      available,
      tasks: available ? sidebar : [],
    };
  }
  function publish() {
    if (win && isTrustedAppRendererWindow(win)) win.webContents.send('cat-mini:view', view());
  }
  on(
    'cat-mini:sidebar',
    (
      event,
      stamp,
      rows: unknown,
      darkMode: unknown,
      rawComposerPoint: unknown,
      colors: MiniTheme | undefined,
      homeKey: unknown,
    ) => {
      if (
        event.sender !== owner()?.webContents ||
        !isTrustedAppRendererEvent(event) ||
        isAppSessionBoundaryPending()
      )
        return;
      const session = readCatOwner();
      if (
        !session.dataOwnerId ||
        stamp?.generation !== session.generation ||
        stamp.dataOwnerId !== session.dataOwnerId ||
        !Array.isArray(rows)
      )
        return;
      const next: MiniSidebarRow[] = [];
      for (const row of rows) {
        if (
          !row ||
          typeof row.id !== 'string' ||
          row.id.length > 256 ||
          typeof row.sessionId !== 'string' ||
          row.sessionId !== JSON.stringify([row.deviceId ?? null, row.id]) ||
          (row.deviceId !== undefined && typeof row.deviceId !== 'string') ||
          typeof row.title !== 'string' ||
          typeof row.compactDetail !== 'string' ||
          !['idle', 'running', 'error', 'completed', 'needs-interaction'].includes(row.phase) ||
          typeof row.cat !== 'string' ||
          typeof row.rowStatus !== 'string'
        )
          return;
        next.push({
          sessionId: row.sessionId,
          id: row.id,
          deviceId: row.deviceId,
          local: row.local === true && !row.deviceId,
          title: row.title.slice(0, 512),
          preview: typeof row.preview === 'string' ? row.preview.slice(0, 1600) : undefined,
          compactDetail: row.compactDetail.slice(0, 1600),
          phase: row.phase,
          cat: row.cat,
          rowStatus: row.rowStatus,
          current: row.current === true,
          companion: typeof row.companion === 'string' ? row.companion.slice(0, 128) : undefined,
          unread: row.unread === true,
          lastActivityAt: Number(row.lastActivityAt) || 0,
        });
      }
      const pt = rawComposerPoint as { x?: unknown; y?: unknown } | null | undefined;
      if (
        pt &&
        typeof pt === 'object' &&
        Number.isFinite(pt.x) &&
        Number.isFinite(pt.y) &&
        Math.abs(Number(pt.x)) <= 20000 &&
        Math.abs(Number(pt.y)) <= 20000
      ) {
        composerClient = { x: Number(pt.x), y: Number(pt.y) };
      } else {
        composerClient = null;
      }
      theme = {};
      for (const token of MINI_THEME_TOKENS) {
        const value = colors?.[token];
        if (typeof value === 'string' && value.length <= 512) theme[token] = value;
      }
      catKey =
        typeof homeKey === 'string' &&
        next.some((row) => row.sessionId === homeKey && row.companion)
          ? homeKey
          : null;
      dark = darkMode === true;
      sidebar = next;
      publish();
      pushListenOffset();
    },
  );
  const stopPrivacy = onLocalPrivacyScreenChange((active) => {
    if (active && listening) relayListening(null);
    publish();
  });
  ipcMain.handle(MINI_SWITCH, (event, action) => {
    if (event.sender !== owner()?.webContents || !isTrustedAppRendererEvent(event))
      throwIpcError('PERMISSION_DENIED', t('deviceLinkSendScope.invalid'));
    return typeof action === 'boolean' && action !== settings().enabled
      ? change(action)
      : settings().enabled;
  });
  on('cat-mini:drag', (event, phase, x, y) => {
    if (!win || event.sender !== win.webContents || !isTrustedAppRendererEvent(event)) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || flight) return;
    const cursor = { x, y };
    if (phase === 'start') {
      drag = { cursor, origin: anchor ?? win.getBounds() };
      return;
    }
    if (!drag || (phase !== 'move' && phase !== 'end')) return;
    anchor = {
      x: drag.origin.x + cursor.x - drag.cursor.x,
      y: drag.origin.y + cursor.y - drag.cursor.y,
    };
    position();
    if (phase === 'end') {
      drag = undefined;
      save({ ...settings(), position: anchor });
    }
  });
  on('cat-mini:fly', (event, id, x, y) => {
    if (!win || event.sender !== win.webContents || !isTrustedAppRendererEvent(event)) return;
    if (flight?.id !== id || !Number.isFinite(x) || !Number.isFinite(y)) return;
    placeCenter(x, y);
  });
  ipcMain.handle(MINI_EVENT, async (event, action, a, b, c) => {
    if (!win || event.sender !== win.webContents || !isTrustedAppRendererEvent(event))
      throwIpcError('PERMISSION_DENIED', t('deviceLinkSendScope.invalid'));
    if (action === 'focus') {
      win.focus();
      return;
    }
    if (action === 'ready') {
      controller.markRendererReady(event.sender);
      controller.markPresentationReady(event.sender);
      return;
    }
    if (action === 'pending-flight') return flight;
    if (action === 'landed') {
      if (!flight || flight.id !== a) return;
      if (flight.direction === 'home') finishHome();
      else {
        flight = null;
        position();
      }
      return;
    }
    if (action === 'shape' && Array.isArray(a) && a.length > 0 && a.length <= 8) {
      if (
        a.every(
          (rect) =>
            rect &&
            ['x', 'y', 'width', 'height'].every(
              (key) => Number.isInteger(rect[key]) && rect[key] >= 0 && rect[key] <= 512,
            ),
        )
      ) {
        hitRects = a;
        if (process.platform === 'win32' || process.platform === 'linux') win.setShape(a);
        else if (ignoringMouse) {
          ignoringMouse = false;
          win.setIgnoreMouseEvents(false);
        }
      }
      return;
    }
    if (action === 'shape') return;
    if (action === 'disable') {
      change(false);
      return;
    }
    const snapshot = view();
    if (action === 'view') return snapshot;
    if (
      isLocalPrivacyScreenActive() ||
      isAppSessionBoundaryPending() ||
      !readCatOwner().dataOwnerId ||
      snapshot.owner !== a
    )
      throwIpcError('PERMISSION_DENIED', t('deviceLinkSendScope.invalid'));
    const row = snapshot.tasks.find((item) => item.sessionId === b);
    if (action === 'listening' && (b === null || row?.companion)) {
      relayListening(row?.id ?? null);
      return;
    }
    if (action === 'open' && row) {
      openMainWindowSession(row.id, { focus: true, deviceId: row.deviceId });
      return;
    }
    if (sending) throwIpcError('PRECONDITION_FAILED', t('desktopCat.busy'));
    const text =
      action === 'send' && typeof c === 'string'
        ? c.trim()
        : action === 'voice'
          ? t('desktopCat.voice')
          : '';
    const voice =
      action === 'voice' &&
      c instanceof ArrayBuffer &&
      c.byteLength > 44 &&
      c.byteLength <= 24_000_044
        ? new Uint8Array(c)
        : undefined;
    if ((action !== 'send' && action !== 'voice') || !row?.companion)
      throwIpcError('INVALID_PARAMS', t('desktopCat.pick'));
    if (
      !text ||
      (action === 'send' && (c as string).length > 16000) ||
      (action === 'voice' && !voice)
    )
      throwIpcError('INVALID_PARAMS', action === 'voice' ? t('desktopCat.micFailed') : t('desktopCat.invalid'));
    const ticket = Symbol();
    sending = ticket;
    try {
      return await deliverCatMessage(row, text, voice, snapshot.owner, miniTaskActions(), () => {
        const current = view();
        return sending === ticket && current.available && current.owner === snapshot.owner &&
          current.tasks.some((task) => task.sessionId === row.sessionId && task.companion && task.local === row.local);
      }, deliverViaOwner);
    } catch (error) {
      if (isIpcError(error)) throw error;
      throwIpcError('INTERNAL', t('issueTracker.comments.composer.errorSendFailed'));
    } finally {
      if (sending === ticket) sending = null;
    }
  });
  function destroy() {
    sending = null;
    lifecycle++;
    clearTimeout(homeTimer);
    for (const finish of homeWaiters.values()) finish(null);
    for (const finish of deliverWaiters.values())
      finish({ ok: false, error: t('deviceLinkSendScope.invalid') });
    sidebar = [];
    composerClient = null;
    lastListenKey = '';
    controller.destroyWindow();
  }
  const stop = onAppSessionInvalidated(destroy);
  let previous = isHostClientMode() ? readCatOwner() : null;
  const stopHost = delegatedHostAuth.subscribe(() => {
    if (!previous) return;
    const next = readCatOwner();
    if (previous.generation === next.generation && previous.dataOwnerId === next.dataOwnerId) return;
    previous = next;
    destroy();
    if (next.dataOwnerId) void restore();
  });
  return {
    restore: () => void restore(false),
    destroy,
    dispose: () => {
      stop();
      stopPrivacy();
      stopHost();
      clearTimeout(homeTimer);
      destroy();
      for (const remove of removeListeners) remove();
      ipcMain.removeHandler(MINI_SWITCH);
      ipcMain.removeHandler(MINI_EVENT);
      controller.dispose();
    },
  };
}
