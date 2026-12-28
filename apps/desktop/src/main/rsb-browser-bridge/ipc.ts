import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import {
  app,
  clipboard,
  ipcMain,
  webContents as electronWebContents,
  type WebContents,
} from 'electron';

import {
  RSB_BROWSER_BRIDGE_RETENTION_CHANNEL,
  RSB_BROWSER_BRIDGE_CAPTURE_SCREENSHOT_CHANNEL,
  RSB_BROWSER_BRIDGE_CAPTURE_SCREENSHOT_DATA_CHANNEL,
  RSB_BROWSER_BRIDGE_FORCE_KILL_CHANNEL,
  RSB_BROWSER_BRIDGE_PIN_CHANNEL,
  RSB_BROWSER_BRIDGE_RELEASE_CHANNEL,
  RSB_BROWSER_BRIDGE_REPORT_CHANNEL,
  RSB_FILE_PREVIEW_OPENER_CHANNEL,
  RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL,
  RSB_BROWSER_BRIDGE_SET_FOREGROUND_CHANNEL,
  RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL,
  RSB_BROWSER_BRIDGE_UNPIN_CHANNEL,
  type RsbBrowserBridgeReportPayload,
  type RsbBrowserBridgeResourceEvent,
} from '../../shared/rsbBrowserBridge.js';
import {
  requireNonNegativeInt,
  requireObject,
  requireString,
  throwIpcError,
} from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import type { TabRegistry } from './registry.js';
import {
  BrowserGuestResourceWatchdog,
  ForegroundTabTracker,
  pickResourceEventTarget,
  type GuestWebContentsLike,
} from './resource-watchdog.js';
import { runWebContentsOpWithGuard } from './webContentsGuard.js';

export const RSB_CAPTURE_PAGE_TIMEOUT_MS = 15_000;

interface IpcLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface RegisterRsbBrowserBridgeOptions {
  registry: TabRegistry;
  getHostWebContents: () => WebContents | null;
  getNativePopupOwnerWebContents?: (webContentsId: number) => WebContents | null;
  captureTimeoutMs?: number;
  logger: IpcLogger;
}

let registered = false;
let activeWatchdog: BrowserGuestResourceWatchdog | null = null;

export function registerRsbBrowserBridgeIpc(opts: RegisterRsbBrowserBridgeOptions): () => void {
  if (registered) {
    return () => undefined;
  }
  registered = true;

  const { registry, getHostWebContents, getNativePopupOwnerWebContents, logger } = opts;

  const resolveOwner = (target: WebContents): WebContents | null => {
    const webviewHost = (
      target as unknown as {
        hostWebContents?: WebContents & { isDestroyed?: () => boolean };
      }
    ).hostWebContents;
    if (
      webviewHost &&
      (typeof webviewHost.isDestroyed !== 'function' || !webviewHost.isDestroyed())
    ) {
      return webviewHost;
    }
    return getNativePopupOwnerWebContents?.(target.id) ?? null;
  };

  const reportGuest = (sender: WebContents, payload: unknown, previewOnly: boolean) => {
    const obj = requireObject(payload, 'report payload');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const tabId = requireString(obj.tabId, 'tabId');
    const webContentsId = requireNonNegativeInt(obj.webContentsId, 'webContentsId');

    const target = electronWebContents.fromId(webContentsId);
    if (!target || target.isDestroyed()) {
      throwIpcError('INVALID_PARAMS', `webContentsId ${webContentsId} does not resolve`);
    }
    if (target.getType() !== 'webview') {
      throwIpcError(
        'INVALID_PARAMS',
        `webContentsId ${webContentsId} is not a <webview> guest (type=${target.getType()})`,
      );
    }
    const host = resolveOwner(target);
    if (!host || host.id !== sender.id) {
      throwIpcError(
        'INVALID_PARAMS',
        `webContentsId ${webContentsId} is not hosted by the sender`,
      );
    }

    const record: RsbBrowserBridgeReportPayload = { sessionId, tabId, webContentsId };
    if (previewOnly) registry.reportPreviewOpener(record, target, obj.visible === true);
    else {
      try { registry.report(record); }
      catch { throwIpcError('INVALID_PARAMS', 'Tab source changed'); }
    }
    return { ok: true };
  };
  ipcMain.handle(RSB_BROWSER_BRIDGE_REPORT_CHANNEL, (event, payload) => reportGuest(event.sender, payload, false));
  ipcMain.handle(RSB_FILE_PREVIEW_OPENER_CHANNEL, (event, payload) => reportGuest(event.sender, payload, true));

  ipcMain.handle(RSB_BROWSER_BRIDGE_RETENTION_CHANNEL, (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload, 'retention payload');
    const tabId = requireString(obj.tabId, 'tabId');
    const sessionId = requireString(obj.sessionId, 'sessionId');
    const webContentsId = requireNonNegativeInt(obj.webContentsId, 'webContentsId');
    if (obj.retained !== undefined && typeof obj.retained !== 'boolean') throwIpcError('INVALID_PARAMS', 'retained must be boolean');
    const target = registry.getWebContentsByTabId(tabId);
    const record = registry.listBySession(sessionId).find((record) => record.tabId === tabId);
    if (!target || !record || record.webContentsId !== webContentsId) throwIpcError('NOT_FOUND', 'Retention target changed; read the current page again');
    if (resolveOwner(target)?.id !== event.sender.id) throwIpcError('PERMISSION_DENIED', 'Page is not hosted by this renderer');
    const generation = registry.retentionGeneration(tabId);
    if (obj.retained !== undefined && obj.generation !== generation) {
      throwIpcError('INVALID_PARAMS', 'Retention target changed; read the current page again');
    }
    try {
      if (obj.retained !== undefined) registry.setRetained(sessionId, tabId, webContentsId, obj.retained as boolean);
    } catch {
      throwIpcError('INVALID_PARAMS', 'Retention unavailable: target changed or five pages already retained');
    }
    return { retained: registry.isRetained(tabId), webContentsId, generation };
  });

  ipcMain.handle(RSB_BROWSER_BRIDGE_RELEASE_CHANNEL, (event, payload: unknown) => {
    const obj = requireObject(payload, 'release payload');
    const tabId = requireString(obj.tabId, 'tabId');
    let expected: number | undefined;
    if (obj.webContentsId !== undefined) {
      if (typeof obj.webContentsId !== 'number' || !Number.isInteger(obj.webContentsId)) {
        throwIpcError('INVALID_PARAMS', 'webContentsId must be an integer when provided');
      }
      expected = obj.webContentsId;
    }

    const target = registry.getWebContentsByTabId(tabId);
    if (target) {
      const owner = resolveOwner(target);
      if (!owner || owner.id !== event.sender.id) {
        throwIpcError('INVALID_PARAMS', `tab ${tabId} is not hosted by the sender`);
      }
    }
    const reasons = ['explicit-close', 'lru', 'watchdog', 'host-transition'] as const;
    const reason = typeof obj.reason === 'string' && reasons.some((item) => item === obj.reason) ? obj.reason : 'explicit-close';
    registry.release(tabId, expected, reason);
    return { ok: true };
  });

  ipcMain.handle(RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL, (_e, payload: unknown) => {
    const obj = requireObject(payload, 'snapshot payload');
    if (!Array.isArray(obj.liveTabIds)) {
      throwIpcError('INVALID_PARAMS', 'liveTabIds must be an array');
    }
    const liveTabIds: string[] = (obj.liveTabIds as unknown[]).map((id, i) => {
      if (typeof id !== 'string' || id === '') {
        throwIpcError('INVALID_PARAMS', `liveTabIds[${i}] must be a non-empty string`);
      }
      return id;
    });
    const result = registry.reconcile(liveTabIds);
    if (result.dropped.length > 0) {
      logger.info('RSB browser registry reconciled — dropped stale entries', {
        dropped: result.dropped,
        kept: result.kept,
      });
    }
    return {
      ok: true,
      dropped: result.dropped,
      kept: result.kept,
      pinnedTabIds: result.pinnedTabIds,
    };
  });

  const capturePageForSender = async (
    event: Electron.IpcMainInvokeEvent,
    payload: unknown,
  ): Promise<Electron.NativeImage> => {
    const obj = requireObject(payload, 'capture-screenshot payload');
    const tabId = requireString(obj.tabId, 'tabId');

    const target =
      registry.getWebContentsByTabId(tabId) ?? registry.getPreviewGuest(tabId);
    if (!target) {
      throwIpcError('NOT_FOUND', `no live webContents for tab ${tabId}`);
    }
    const host = resolveOwner(target);
    if (!host || host.id !== event.sender.id) {
      throwIpcError('INVALID_PARAMS', `tab ${tabId} is not hosted by the sender`);
    }

    let image: Electron.NativeImage;
    try {
      image = await runWebContentsOpWithGuard(
        target,
        () => target.capturePage(),
        {
          label: 'capturePage',
          timeoutMs: opts.captureTimeoutMs ?? RSB_CAPTURE_PAGE_TIMEOUT_MS,
          additionalDestroyedTargets: [event.sender],
        },
      );
    } catch (err) {
      logger.warn('RSB browser screenshot capture failed', { tabId, err });
      const msg =
        err instanceof Error && err.message.includes('timed out')
          ? 'capturePage timed out'
          : 'capturePage failed';
      throwIpcError('INTERNAL', msg);
    }
    if (image.isEmpty()) {
      throwIpcError('INTERNAL', 'captured image is empty');
    }
    return image;
  };

  ipcMain.handle(
    RSB_BROWSER_BRIDGE_CAPTURE_SCREENSHOT_CHANNEL,
    async (event, payload: unknown) => {
      const image = await capturePageForSender(event, payload);
      clipboard.writeImage(image);
      return { ok: true };
    },
  );

  ipcMain.handle(
    RSB_BROWSER_BRIDGE_CAPTURE_SCREENSHOT_DATA_CHANNEL,
    async (event, payload: unknown) => {
      const image = await capturePageForSender(event, payload);
      return { ok: true, data: image.toPNG() };
    },
  );

  const foregroundTracker = new ForegroundTabTracker();
  const foregroundCleanupAttached = new Set<number>();

  ipcMain.handle(RSB_BROWSER_BRIDGE_SET_FOREGROUND_CHANNEL, (event, payload: unknown) => {
    const obj = requireObject(payload, 'set-foreground payload');
    if (obj.tabId !== null && (typeof obj.tabId !== 'string' || obj.tabId === '')) {
      throwIpcError('INVALID_PARAMS', 'tabId must be a non-empty string or null');
    }
    foregroundTracker.set(event.sender.id, obj.tabId as string | null);
    if (!foregroundCleanupAttached.has(event.sender.id)) {
      foregroundCleanupAttached.add(event.sender.id);
      const senderId = event.sender.id;
      onceWebContentsEvent(event.sender, 'destroyed', () => {
        foregroundTracker.drop(senderId);
        foregroundCleanupAttached.delete(senderId);
      });
    }
    return { ok: true };
  });

  ipcMain.handle(RSB_BROWSER_BRIDGE_FORCE_KILL_CHANNEL, (event, payload: unknown) => {
    const obj = requireObject(payload, 'force-kill payload');
    const tabId = requireString(obj.tabId, 'tabId');
    let target = registry.getWebContentsByTabId(tabId);
    if (!target && obj.webContentsId !== undefined) {
      const webContentsId = requireNonNegativeInt(obj.webContentsId, 'webContentsId');
      const fallback = electronWebContents.fromId(webContentsId);
      if (fallback && !fallback.isDestroyed() && fallback.getType() === 'webview') {
        target = fallback;
      }
    }
    if (!target) {
      throwIpcError('NOT_FOUND', `no live webContents for tab ${tabId}`);
    }
    const host = resolveOwner(target);
    if (!host || host.id !== event.sender.id) {
      throwIpcError('INVALID_PARAMS', `tab ${tabId} is not hosted by the sender`);
    }
    logger.info('RSB browser guest force-killed by user', { tabId });
    try {
      target.forcefullyCrashRenderer();
    } catch (err) {
      logger.warn('forcefullyCrashRenderer threw', { tabId, err });
      throwIpcError('INTERNAL', 'forcefullyCrashRenderer failed');
    }
    return { ok: true };
  });

  const sendResourceEvent = (event: RsbBrowserBridgeResourceEvent) => {
    const guest = registry.getWebContentsByTabId(event.tabId) ?? registry.getPreviewGuest(event.tabId);
    const owner = guest ? resolveOwner(guest) : null;
    const wc = pickResourceEventTarget(owner);
    if (!wc) return;
    wc.send(RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL, event);
  };

  const unsubscribeRetention = registry.onRetentionInvalidated?.((record) => {
    sendResourceEvent({ tabId: record.tabId, webContentsId: record.webContentsId, kind: 'retention-revoked' });
  });
  const watchdog = new BrowserGuestResourceWatchdog({
    listTabs: () => registry.listResourceTargets(),
    isPinned: (tabId) => registry.isPinned(tabId),
    isRetained: (tabId) => registry.isRetained(tabId),
    notifyRetentionPressure: (tabId) => {
      const record = registry.listAll().find((item) => item.tabId === tabId);
      if (record) sendResourceEvent({ tabId, kind: 'retention-pressure', webContentsId: record.webContentsId });
    },
    isForeground: (tabId) => {
      const previewVisible = registry.previewVisibility(tabId);
      if (previewVisible !== undefined) return previewVisible;
      const guest = registry.getWebContentsByTabId(tabId);
      const owner = guest ? resolveOwner(guest) : null;
      return owner
        ? foregroundTracker.isForegroundFor(tabId, owner.id)
        : foregroundTracker.isForeground(tabId);
    },
    lookupWebContents: (id) =>
      (electronWebContents.fromId(id) as GuestWebContentsLike | undefined) ?? null,
    getMetrics: () => app.getAppMetrics(),
    notifyEvict: (tabId) => {
      const record = registry.listResourceTargets().find((item) => item.tabId === tabId);
      if (record) sendResourceEvent({ tabId, kind: 'evict-request', webContentsId: record.webContentsId });
    },
    notifyKillNotice: (tabId, cause = 'memory') => {
      const record = registry.listResourceTargets().find((item) => item.tabId === tabId);
      if (record) sendResourceEvent({ tabId, kind: 'kill-notice', cause, webContentsId: record.webContentsId });
    },
    notifyCpuAlert: (tabId, cpuPercent) => {
      const record = registry.listResourceTargets().find((item) => item.tabId === tabId);
      if (record) sendResourceEvent({ tabId, kind: 'cpu-alert', cpuPercent, webContentsId: record.webContentsId });
    },
    logger,
  });
  watchdog.start();
  activeWatchdog = watchdog;

  const unsubscribe = registry.onPinChange((tabId, pinned) => {
    const target = registry.getWebContentsByTabId(tabId) ?? registry.getPreviewGuest(tabId);
    const wc = target ? resolveOwner(target) : null;
    if (!wc || wc.isDestroyed()) return;
    wc.send(pinned ? RSB_BROWSER_BRIDGE_PIN_CHANNEL : RSB_BROWSER_BRIDGE_UNPIN_CHANNEL, {
      tabId,
    });
  });

  logger.info('RSB browser bridge IPC handlers registered');

  return () => {
    unsubscribe();
    unsubscribeRetention?.();
    watchdog.stop();
  };
}

export function _resetRsbBrowserBridgeIpcForTests(): void {
  registered = false;
  activeWatchdog?.stop();
  activeWatchdog = null;
}
