import { app, BrowserWindow, ipcMain } from 'electron';

import {
  APP_ATTENTION_COUNT_CHANNEL,
  SESSION_ATTENTION_CLEARED_CHANNEL,
  SESSION_ATTENTION_MARKED_CHANNEL,
  SESSION_MANUAL_UNREAD_LIST_CHANNEL,
  type MarkSessionUnreadResult,
  type SessionAttentionClearIntent,
} from '../shared/sessionAttention';
import { createLogger } from './logger';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { isDeviceLinkInvoke } from './device-link/invoke-context.js';
import { setWindowsTaskbarBadge } from './windowsTaskbarBadge';
import { t } from './i18n.desktop';
import { throwIpcError } from './utils/ipcValidate';
import { getActiveAppSession } from './appSessionState';
import { isDataOwnerPushStamp } from '../shared/dataOwnerPush';

const log = createLogger('appBadgeService');
const MAX_SNAPSHOT_SESSION_IDS = 10_000;
const MAX_SESSION_ID_LENGTH = 512;
const MAX_COMPLETION_TOKEN_LENGTH = 128;
const MAX_RETAINED_SESSION_IDS = 100_000;
const attentionSessionIds = new Set<string>();
let projectedAttentionCount: number | null = null;
const projectedSessionIds = new Set<string>();

export {
  SESSION_ATTENTION_CLEARED_CHANNEL,
  SESSION_ATTENTION_MARKED_CHANNEL,
  SESSION_MANUAL_UNREAD_LIST_CHANNEL,
  type MarkSessionUnreadResult,
  type SessionAttentionClearIntent,
};

let getWindow: (() => BrowserWindow | null) | null = null;
let onSessionAttentionMarked: ((sessionId: string) => void) | null = null;
let onSessionManualUnreadMarked:
  ((
    sessionId: string,
    onMarked?: (result: MarkSessionUnreadResult) => void,
  ) => Promise<MarkSessionUnreadResult> | MarkSessionUnreadResult) | null = null;
let onListManualUnread: (() => string[]) | null = null;
type SessionAttentionClearCallbackResult =
  | boolean
  | { cleared: boolean; completionToken?: string }
  | void;

let onSessionAttentionCleared:
  ((
    sessionId: string,
    intent: SessionAttentionClearIntent,
    expectedCompletionToken?: string,
    options?: { fromRemote?: boolean },
  ) => SessionAttentionClearCallbackResult) | null = null;

export interface AppBadgeServiceDeps {
  dismissReadCompletions?: (sessionId: string) => void;
  getWindow: () => BrowserWindow | null;
  onSessionAttentionMarked?: (sessionId: string) => void;
  onSessionManualUnreadMarked?: (
    sessionId: string,
    onMarked?: (result: MarkSessionUnreadResult) => void,
  ) => Promise<MarkSessionUnreadResult> | MarkSessionUnreadResult;
  onListManualUnread?: () => string[];
  onSessionAttentionCleared?: (
    sessionId: string,
    intent: SessionAttentionClearIntent,
    expectedCompletionToken?: string,
    options?: { fromRemote?: boolean },
  ) => SessionAttentionClearCallbackResult;
}

export function initAppBadgeService(deps: AppBadgeServiceDeps): void {
  getWindow = deps.getWindow;
  onSessionAttentionMarked = deps.onSessionAttentionMarked ?? null;
  onSessionManualUnreadMarked = deps.onSessionManualUnreadMarked ?? null;
  onListManualUnread = deps.onListManualUnread ?? null;
  onSessionAttentionCleared = deps.onSessionAttentionCleared ?? null;
  ipcMain.handle(APP_ATTENTION_COUNT_CHANNEL, async (event, snapshot: unknown): Promise<void> => {
    assertTrustedAppRendererEvent(event);
    if (event.sender !== getWindow?.()?.webContents) {
      throwIpcError('PERMISSION_DENIED', 'App attention count must come from the main window');
    }
    if (!isDataOwnerPushStamp(snapshot)) {
      throwIpcError('INVALID_PARAMS', 'App attention snapshot requires an owner stamp');
    }
    const { count, sessionIds, windowsHasNewAttention } = snapshot as typeof snapshot & {
      count?: unknown;
      sessionIds?: unknown;
      windowsHasNewAttention?: unknown;
    };
    if (
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > MAX_SNAPSHOT_SESSION_IDS
    ) {
      throwIpcError('INVALID_PARAMS', 'App attention count exceeds the supported inventory range');
    }
    if (windowsHasNewAttention !== undefined && typeof windowsHasNewAttention !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Windows new attention must be a boolean');
    }
    if (!Array.isArray(sessionIds) || sessionIds.length > MAX_SNAPSHOT_SESSION_IDS) {
      throwIpcError('INVALID_PARAMS', 'App attention snapshot requires session IDs');
    }
    for (const id of sessionIds) {
      if (typeof id !== 'string' || id.length === 0 || id.length > MAX_SESSION_ID_LENGTH) {
        throwIpcError('INVALID_PARAMS', 'App attention snapshot contains an invalid session ID');
      }
    }
    const owner = getActiveAppSession();
    if (
      owner.dataOwnerId !== snapshot.dataOwnerId ||
      owner.generation !== snapshot.ownerGeneration ||
      owner.dataOwnerId === null
    )
      return;
    const uniqueSessionIds = new Set<string>(sessionIds);
    let retainedSize = projectedSessionIds.size;
    for (const id of uniqueSessionIds) {
      if (!projectedSessionIds.has(id)) retainedSize += 1;
    }
    if (retainedSize > MAX_RETAINED_SESSION_IDS) {
      throwIpcError('INVALID_PARAMS', 'App attention snapshot exceeds retained session ID limit');
    }
    const previousCount = getAttentionCount();
    projectedAttentionCount = count;
    for (const sessionId of uniqueSessionIds) projectedSessionIds.add(sessionId);
    const supportsTaskbarFlash = process.platform === 'win32' || process.platform === 'linux';
    const flash = supportsTaskbarFlash && (windowsHasNewAttention ?? count > previousCount);
    if (count !== previousCount || (count > 0 && flash)) {
      applyBadge(count === 0 || flash);
    }
  });
  ipcMain.handle(
    'notification:mark-session-attention',
    async (_event, sessionId: unknown): Promise<void> => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      markSessionNeedsAttention(sessionId);
    },
  );
  ipcMain.handle(
    'notification:mark-session-unread',
    async (event, sessionId: unknown): Promise<MarkSessionUnreadResult> => {
      if (!isDeviceLinkInvoke() && event && typeof event === 'object' && 'sender' in event) {
        assertTrustedAppRendererEvent(event);
      }
      if (
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        sessionId.length > MAX_SESSION_ID_LENGTH
      ) {
        return { marked: false };
      }
      return markSessionManualUnread(sessionId);
    },
  );
  ipcMain.handle(
    SESSION_MANUAL_UNREAD_LIST_CHANNEL,
    async (event): Promise<string[]> => {
      if (event && typeof event === 'object' && 'sender' in event) {
        assertTrustedAppRendererEvent(event);
      }
      if (getActiveAppSession().dataOwnerId === null) return [];
      return onListManualUnread?.() ?? [];
    },
  );
  ipcMain.handle(
    'notification:clear-session-attention',
    async (
      event,
      sessionId: unknown,
      intent: unknown,
      expectedCompletionToken?: unknown,
      options?: unknown,
    ): Promise<void | { cleared: boolean }> => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const token =
        typeof expectedCompletionToken === 'string' &&
        expectedCompletionToken.length > 0 &&
        expectedCompletionToken.length <= MAX_COMPLETION_TOKEN_LENGTH
          ? expectedCompletionToken
          : undefined;
      const fromRemote = isDeviceLinkInvoke();
      const localWindowsInvoke = !fromRemote && process.platform === 'win32';
      if (localWindowsInvoke) assertTrustedAppRendererEvent(event);
      const dismissCompletions =
        localWindowsInvoke &&
        typeof options === 'object' &&
        options !== null &&
        (options as { dismissReadCompletions?: unknown }).dismissReadCompletions === true;
      let clearedToken: string | undefined;
      const confirmed = clearSessionAttention(
        sessionId,
        intent === 'explicit' ? 'explicit' : 'passive',
        token,
        fromRemote ? { fromRemote: true, onCompletionCleared: (value) => { clearedToken = value; } } : undefined,
      );
      if (
        dismissCompletions &&
        confirmed &&
        getActiveAppSession().dataOwnerId !== null &&
        event.sender.isFocused()
      ) {
        deps.dismissReadCompletions?.(sessionId);
      }
      if (fromRemote && token && (options as { reportCleared?: unknown } | null | undefined)?.reportCleared === true) {
        return { cleared: clearedToken === token };
      }
    },
  );
  applyBadge();
}

export function markSessionNeedsAttention(sessionId: string): void {
  if (!sessionId || getActiveAppSession().dataOwnerId === null) return;
  const before = attentionSessionIds.size;
  attentionSessionIds.add(sessionId);
  if (attentionSessionIds.size !== before) {
    if (projectedAttentionCount === null || !projectedSessionIds.has(sessionId)) applyBadge();
    onSessionAttentionMarked?.(sessionId);
  }
}

function applyManualUnreadBadgeAndBroadcast(
  sessionId: string,
  result: MarkSessionUnreadResult,
): void {
  const before = attentionSessionIds.size;
  attentionSessionIds.add(sessionId);
  if (attentionSessionIds.size !== before) {
    if (projectedAttentionCount === null || !projectedSessionIds.has(sessionId)) applyBadge();
  }
  broadcastSessionAttentionMarked(sessionId, result.completionToken);
}

export async function markSessionManualUnread(sessionId: string): Promise<MarkSessionUnreadResult> {
  if (!sessionId || getActiveAppSession().dataOwnerId === null) return { marked: false };
  let notified = false;
  const notifyMarked = (markedResult: MarkSessionUnreadResult) => {
    if (notified || !markedResult.marked) return;
    notified = true;
    applyManualUnreadBadgeAndBroadcast(sessionId, markedResult);
  };
  const result = onSessionManualUnreadMarked
    ? await onSessionManualUnreadMarked(sessionId, notifyMarked)
    : { marked: true };
  if (!result.marked) return { marked: false };
  notifyMarked(result);
  return result;
}

export function clearSessionAttention(
  sessionId: string,
  intent: SessionAttentionClearIntent = 'passive',
  expectedCompletionToken?: string,
  options?: { fromRemote?: boolean; onCompletionCleared?: (completionToken: string) => void },
): boolean {
  if (!sessionId) return false;
  const fromRemote = options?.fromRemote === true;
  const clearResult = fromRemote
    ? onSessionAttentionCleared?.(sessionId, intent, expectedCompletionToken, { fromRemote: true })
    : expectedCompletionToken !== undefined
      ? onSessionAttentionCleared?.(sessionId, intent, expectedCompletionToken)
      : onSessionAttentionCleared?.(sessionId, intent);
  const rejected =
    clearResult === false ||
    (typeof clearResult === 'object' && clearResult !== null && clearResult.cleared === false);
  if (rejected) return false;
  if (typeof clearResult === 'object' && clearResult?.completionToken) {
    options?.onCompletionCleared?.(clearResult.completionToken);
  }
  const confirmedCompletionToken =
    typeof clearResult === 'object' && clearResult !== null
      ? clearResult.completionToken
      : fromRemote
        ? expectedCompletionToken
        : undefined;
  const broadcastCompletionToken =
    confirmedCompletionToken && (fromRemote || expectedCompletionToken !== undefined)
      ? confirmedCompletionToken
      : undefined;
  const hadAppBadgeAttention = attentionSessionIds.delete(sessionId);
  if (
    hadAppBadgeAttention &&
    (projectedAttentionCount === null || !projectedSessionIds.has(sessionId))
  ) {
    applyBadge(getAttentionCount() === 0);
  }
  broadcastSessionAttentionCleared(sessionId, intent, {
    ...(broadcastCompletionToken ? { completionToken: broadcastCompletionToken } : {}),
    ...(fromRemote ? { fromRemote: true } : {}),
  });
  return clearResult === true || (typeof clearResult === 'object' && clearResult?.cleared === true);
}

function broadcastSessionAttentionMarked(sessionId: string, completionToken?: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(SESSION_ATTENTION_MARKED_CHANNEL, {
        sessionId,
        ...(completionToken ? { completionToken } : {}),
      });
    } catch (err) {
      log.warn('[app-badge] broadcast session-attention-marked failed:', err);
    }
  }
}

function broadcastSessionAttentionCleared(
  sessionId: string,
  intent: SessionAttentionClearIntent,
  options?: { completionToken?: string; fromRemote?: boolean },
): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(SESSION_ATTENTION_CLEARED_CHANNEL, {
        sessionId,
        intent,
        ...(options?.completionToken ? { completionToken: options.completionToken } : {}),
        ...(options?.fromRemote ? { fromRemote: true } : {}),
      });
    } catch (err) {
      log.warn('[app-badge] broadcast session-attention-cleared failed:', err);
    }
  }
}

export function clearAllSessionAttention(): void {
  attentionSessionIds.clear();
  projectedAttentionCount = null;
  projectedSessionIds.clear();
  applyBadge();
}

export function getAttentionCount(): number {
  if (projectedAttentionCount === null) return attentionSessionIds.size;
  return projectedAttentionCount;
}

export function hasSessionAttention(sessionId: string): boolean {
  return attentionSessionIds.has(sessionId);
}

function applyBadge(updateFlash = true): void {
  const count = getAttentionCount();
  if (process.platform === 'win32') {
    applyWindowsBadge(count, updateFlash);
    return;
  }
  if (process.platform === 'linux') {
    applyLinuxBadge(count, updateFlash);
    return;
  }
  applyCountBadge(count);
}

function linuxUrgencyStaysInTaskbar(env: NodeJS.ProcessEnv = process.env): boolean {
  const desktops = `${env.XDG_CURRENT_DESKTOP ?? ''}:${env.XDG_SESSION_DESKTOP ?? ''}`.toLowerCase();
  return !desktops.split(/[:;]/).some((name) => name === 'gnome' || name.endsWith('-gnome'));
}

function applyLinuxBadge(count: number, updateFlash = true): void {
  try {
    app.setBadgeCount?.(count);
  } catch (err) {
    log.warn('[app-badge] setBadgeCount failed:', err);
  }

  if (!updateFlash || !linuxUrgencyStaysInTaskbar()) return;
  const win = getWindow?.();
  if (!win || win.isDestroyed() || typeof win.flashFrame !== 'function') return;
  try {
    if (count > 0) {
      if (typeof win.isFocused === 'function' && win.isFocused()) return;
      win.flashFrame(true);
    } else {
      win.flashFrame(false);
    }
  } catch (err) {
    log.warn('[app-badge] linux flashFrame failed:', err);
  }
}

export function clearLinuxAttentionFlash(): void {
  if (process.platform !== 'linux') return;
  const win = getWindow?.();
  if (!win || win.isDestroyed() || typeof win.flashFrame !== 'function') return;
  try {
    win.flashFrame(false);
  } catch (err) {
    log.warn('[app-badge] linux clear flashFrame failed:', err);
  }
}

function applyCountBadge(count: number): void {
  try {
    app.setBadgeCount(count);
  } catch (err) {
    log.warn('[app-badge] setBadgeCount failed:', err);
  }

  if (process.platform !== 'darwin') return;
  try {
    app.dock?.setBadge(count > 0 ? String(count) : '');
  } catch (err) {
    log.warn('[app-badge] dock.setBadge failed:', err);
  }
}

export function refreshWindowsAppBadge(): void {
  if (process.platform === 'win32') applyWindowsBadge(getAttentionCount(), false);
}

function applyWindowsBadge(count: number, updateFlash = true): void {
  const win = getWindow?.();
  if (!win || win.isDestroyed()) return;
  try {
    if (updateFlash) win.flashFrame(count > 0);
    setWindowsTaskbarBadge(
      win,
      count,
      count > 0 ? t('appBadge.attentionCount').replace('{{count}}', String(count)) : '',
    );
  } catch (err) {
    log.warn('[app-badge] windows badge failed:', err);
  }
}
