import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import {
  app,
  clipboard,
  ipcMain,
  webContents as electronWebContents,
  type WebContents,
} from 'electron';

import {
  RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL,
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

  const {
    registry,
    getHostWebContents,
    getNativePopupOwnerWebContents,
    logger,
  } = opts;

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
    else registry.report(record);
    return { ok: true };
  };
  ipcMain.handle(RSB_BROWSER_BRIDGE_REPORT_CHANNEL, (event, payload) => reportGuest(event.sender, payload, false));
  ipcMain.handle(RSB_FILE_PREVIEW_OPENER_CHANNEL, (event, payload) => reportGuest(event.sender, payload, true));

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
    registry.release(tabId, expected);
    return { ok: true };
  });

  const lastFeedbackOwner = new Map<string, WebContents>();

  ipcMain.handle(RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL, (event, payload: unknown) => {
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
    const senderId = event.sender?.id;
    const controlledTabIds =
      typeof senderId === 'number'
        ? result.controlledTabIds.filter((tabId) => {
            const target =
              registry.getWebContentsByTabId(tabId) ?? registry.getPreviewGuest?.(tabId);
            const owner = target ? resolveOwner(target) : null;
            if (!owner || owner.isDestroyed() || owner.id !== senderId) return false;
            lastFeedbackOwner.set(tabId, owner);
            return true;
          })
        : [];
    return {
      ok: true,
      dropped: result.dropped,
      kept: result.kept,
      pinnedTabIds: result.pinnedTabIds,
      controlledTabIds,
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

  const watchdog = new BrowserGuestResourceWatchdog({
    listTabs: () => registry.listResourceTargets(),
    isPinned: (tabId) => registry.isPinned(tabId),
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
    notifyEvict: (tabId) => sendResourceEvent({ tabId, kind: 'evict-request' }),
    notifyKillNotice: (tabId) => sendResourceEvent({ tabId, kind: 'kill-notice', cause: 'memory' }),
    notifyCpuAlert: (tabId, cpuPercent) =>
      sendResourceEvent({ tabId, kind: 'cpu-alert', cpuPercent }),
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

  const unsubscribeFeedback =
    typeof registry.onAutomationFeedback === 'function'
      ? registry.onAutomationFeedback((event) => {
          const target =
            registry.getWebContentsByTabId(event.tabId) ?? registry.getPreviewGuest?.(event.tabId);
          const resolvedOwner = target ? resolveOwner(target) : null;
          const previousOwner = lastFeedbackOwner.get(event.tabId) ?? null;
          const wc =
            resolvedOwner && !resolvedOwner.isDestroyed()
              ? resolvedOwner
              : previousOwner;
          if (
            previousOwner
            && resolvedOwner
            && previousOwner.id !== resolvedOwner.id
            && !previousOwner.isDestroyed()
          ) {
            previousOwner.send(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
              kind: 'control-state',
              tabId: event.tabId,
              active: false,
            });
          }
          if (resolvedOwner && !resolvedOwner.isDestroyed()) {
            lastFeedbackOwner.set(event.tabId, resolvedOwner);
          }
          if (event.kind === 'control-state' && !event.active) {
            lastFeedbackOwner.delete(event.tabId);
          }
          if (!wc || wc.isDestroyed()) {
            lastFeedbackOwner.delete(event.tabId);
            return;
          }
          wc.send(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, event);
        })
      : () => undefined;

  const unsubscribeReport =
    typeof registry.onReport === 'function'
      ? registry.onReport((record) => {
          const target = registry.getWebContentsByTabId(record.tabId);
          const owner = target ? resolveOwner(target) : null;
          const previousOwner = lastFeedbackOwner.get(record.tabId) ?? null;
          if (
            previousOwner
            && (!owner || previousOwner.id !== owner.id)
            && !previousOwner.isDestroyed()
          ) {
            previousOwner.send(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
              kind: 'control-state',
              tabId: record.tabId,
              active: false,
            });
            lastFeedbackOwner.delete(record.tabId);
          }
          if (!registry.isAutomationControlled?.(record.tabId)) return;
          if (!owner || owner.isDestroyed()) return;
          lastFeedbackOwner.set(record.tabId, owner);
          owner.send(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
            kind: 'control-state',
            tabId: record.tabId,
            active: true,
          });
        })
      : () => undefined;

  logger.info('RSB browser bridge IPC handlers registered');

  return () => {
    unsubscribe();
    unsubscribeFeedback();
    unsubscribeReport();
    lastFeedbackOwner.clear();
    watchdog.stop();
  };
}

export function _resetRsbBrowserBridgeIpcForTests(): void {
  registered = false;
  activeWatchdog?.stop();
  activeWatchdog = null;
}
