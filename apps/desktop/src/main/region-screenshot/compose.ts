import { ipcMain, type IpcMainInvokeEvent, type NativeImage } from 'electron';
import { randomUUID } from 'node:crypto';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState';
import { getDbClient } from '../localDb/client/current';

import { ingestChatImageBuffer } from '../cindy-media/chatAttachments';
import { focusMainWindow, getDeepLinkMainWindow, sendMainWindowMessage } from '../deepLink';
import { createLogger } from '../logger';
import {
  parseRegionScreenshotComposeTarget,
  REGION_SCREENSHOT_COMPOSE_CHANNEL,
  type RegionScreenshotAiAction,
  type RegionScreenshotComposeRequest,
  type RegionScreenshotComposeTarget,
} from '../../shared/regionScreenshot';

const log = createLogger('region-screenshot:compose');

let pending: RegionScreenshotComposeRequest | null = null;
let pendingExpiresAt = 0;
let pendingOwnerScope: string | null = null;
let requestGeneration = 0;
let cancelDeferredWake: (() => void) | null = null;
const REQUEST_TTL_MS = 30_000;

function clearDeferredWake(): void {
  const cancel = cancelDeferredWake;
  cancelDeferredWake = null;
  cancel?.();
}

function clearPendingState(): void {
  pending = null;
  pendingExpiresAt = 0;
  pendingOwnerScope = null;
}

function clearStalePending(generation: number): void {
  if (generation === requestGeneration) clearPendingState();
}

function hasDeliverablePending(generation: number): boolean {
  return (
    pending !== null
    && generation === requestGeneration
    && Date.now() < pendingExpiresAt
    && !isAppSessionBoundaryPending()
    && pendingOwnerScope === activeOwnerScopeKey()
  );
}

function scheduleDeferredWake(generation: number): void {
  clearDeferredWake();
  const win = getDeepLinkMainWindow();
  const contents = win && !win.isDestroyed() ? win.webContents : null;
  if (
    !win
    || !contents
    || contents.isDestroyed?.()
    || typeof contents.on !== 'function'
    || typeof contents.removeListener !== 'function'
  ) {
    return;
  }
  const remainingMs = pendingExpiresAt - Date.now();
  if (remainingMs <= 0) {
    clearStalePending(generation);
    return;
  }

  let disposed = false;
  let ttlTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (cancelDeferredWake === dispose) cancelDeferredWake = null;
    if (ttlTimer) {
      clearTimeout(ttlTimer);
      ttlTimer = null;
    }
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    contents.removeListener('did-finish-load', onDidFinishLoad);
    contents.removeListener('did-stop-loading', onLoadSettled);
    contents.removeListener('destroyed', dispose);
    if (typeof win.removeListener === 'function') {
      win.removeListener('closed', dispose);
    }
  };

  const onLoadSettled = (): boolean => {
    if (disposed) return true;
    if (!hasDeliverablePending(generation)) {
      if (
        Date.now() >= pendingExpiresAt
        || isAppSessionBoundaryPending()
        || pendingOwnerScope !== activeOwnerScopeKey()
      ) {
        clearStalePending(generation);
      }
      dispose();
      return true;
    }
    if (getDeepLinkMainWindow() !== win || win.isDestroyed() || contents.isDestroyed?.()) {
      dispose();
      return true;
    }
    if (sendMainWindowMessage(REGION_SCREENSHOT_COMPOSE_CHANNEL.WAKE, null)) {
      dispose();
      return true;
    }
    return false;
  };

  const onDidFinishLoad = (): void => {
    if (onLoadSettled() || disposed || settleTimer) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      onLoadSettled();
    }, 0);
    settleTimer.unref?.();
  };

  ttlTimer = setTimeout(() => {
    if (Date.now() >= pendingExpiresAt) clearStalePending(generation);
    dispose();
  }, remainingMs);
  ttlTimer.unref?.();

  cancelDeferredWake = dispose;
  contents.on('did-finish-load', onDidFinishLoad);
  contents.on('did-stop-loading', onLoadSettled);
  contents.on('destroyed', dispose);
  if (typeof win.on === 'function') {
    win.on('closed', dispose);
  }
}

function wakeMainWindowWhenReady(generation: number): void {
  clearDeferredWake();
  if (sendMainWindowMessage(REGION_SCREENSHOT_COMPOSE_CHANNEL.WAKE, null)) return;
  scheduleDeferredWake(generation);
}

export function focusMainWindowForScreenshotHandoff(ownerScope = activeOwnerScopeKey()): void {
  if (isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) return;
  focusMainWindow();
}

export async function handOffScreenshotToTask(
  image: NativeImage,
  action: RegionScreenshotAiAction,
  ownerScope = activeOwnerScopeKey(),
  translationLanguage?: import('../../shared/screenshotTranslation').ScreenshotTranslationLanguage,
  target?: RegionScreenshotComposeTarget | null,
): Promise<void> {
  if (isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) return;
  const ownerStamp = getActiveDataOwnerPushStamp();
  const db = getDbClient().drizzle;
  const generation = ++requestGeneration;
  const expiresAt = Date.now() + REQUEST_TTL_MS;
  clearPendingState();
  clearDeferredWake();
  const png = image.toPNG();
  const { url, filename } = await ingestChatImageBuffer({ buffer: png, mimeType: 'image/png' }, db);
  if (generation !== requestGeneration || Date.now() >= expiresAt
    || isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) return;
  const size = image.getSize();
  pending = {
    id: randomUUID(),
    ownerStamp,
    action,
    ...(action === 'translate' && translationLanguage ? { translationLanguage } : {}),
    ...(target ? { target } : {}),
    url,
    filename,
    bytes: png.byteLength,
    width: size.width,
    height: size.height,
  };
  pendingExpiresAt = expiresAt;
  pendingOwnerScope = ownerScope;
  log.info('screenshot handed to task', { action });
  focusMainWindow();
  wakeMainWindowWhenReady(generation);
}

function isMainWindowEvent(event: IpcMainInvokeEvent): boolean {
  const main = getDeepLinkMainWindow();
  return (
    !!main &&
    !main.isDestroyed() &&
    event.sender === main.webContents &&
    !!event.senderFrame &&
    event.senderFrame === event.sender.mainFrame
  );
}

export function registerScreenshotComposeIpc(
  start: (target: RegionScreenshotComposeTarget) => boolean,
): void {
  ipcMain.handle(REGION_SCREENSHOT_COMPOSE_CHANNEL.START, (event, raw: unknown) => {
    if (!isMainWindowEvent(event)) return false;
    const target = parseRegionScreenshotComposeTarget(raw);
    return target ? start(target) : false;
  });
  ipcMain.handle(REGION_SCREENSHOT_COMPOSE_CHANNEL.TAKE, (event) => {
    if (!isMainWindowEvent(event)) return null;
    const request = Date.now() < pendingExpiresAt && !isAppSessionBoundaryPending()
      && pendingOwnerScope === activeOwnerScopeKey() ? pending : null;
    clearPendingState();
    clearDeferredWake();
    return request;
  });
}
