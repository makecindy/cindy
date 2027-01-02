import { app, ipcMain, nativeImage, Notification, type BrowserWindow } from 'electron';
import type { FeishuIM } from '@cindy/im';
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

import { markSessionNeedsAttention } from './appBadgeService';
import { getMobileNotifyGeneration, sendMobileSessionNotify } from './device-link';
import type { PermissionAlert, QuestionAlert } from './device-link/mobileNotify';
import { notificationPreview } from './notificationPreview';
import { companionAvatarThumbnail } from './agent-island/companionIdentity';
import { focusAppWindow, getDeepLinkMainWindow, openMainWindowChatMessage, openMainWindowSession, sendWindowDeepLink } from './deepLink';
import { findSecondaryWindowForSession, getSecondaryWindowSessionDeviceId } from './secondaryWindowRegistry';
import { isSessionNotificationsMutedSync } from './localDb/sessionFlagRegistry';
import type { ChatMessageNotification } from './maker-ipc/chatMessageNotifications';
import { readSessionNotificationPreview, type SessionNotificationPreview } from './localDb/sessionNotificationPreview';
import { drainSessionActiveTurnWrites, getSessionNotificationTurnSignal } from './localDb/sessionActiveTurn';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, type DataOwnerBroadcastScope } from './device-link/broadcast-tap';
import { drainPersistQueue } from './messagePersistBroadcaster.desktop';
import { getInputHandoffNoticeOwnership } from './im/shared/inputHandoffChannelNotice';
import { createLogger } from './logger';
import { isLocalPrivacyScreenActive } from './remote-desktop/privacyScreenPresence';
import { hasValidRemoteReadOwnerScope, setRemoteCompletionConfirmedMarker, setRemoteCompletionDismisser, setRemoteConfirmedCompletionDismisser } from './device-link/remoteReadConfirmation.js';
import { getDesktopNotificationsEnabled, setDesktopNotificationsEnabled } from './desktopNotificationPreference';
import { dismissLocalDesktopNotification, showLocalDesktopNotification } from './localDesktopNotification';
import {
  getNotificationImageLabel,
  getSessionExternalNotificationText,
  getSessionNotificationBody,
  getTeammateNotificationFallback,
  getSessionNotificationUntitled,
  type SessionEventKind,
} from './sessionNotificationCopy';

export type { SessionEventKind } from './sessionNotificationCopy';
export { getDesktopNotificationsEnabled } from './desktopNotificationPreference';

const log = createLogger('notificationService');
let shouldSilenceTaskNotification: (kind: SessionEventKind) => boolean = () => false;

export function showPrivacyScreenNotification(title: string, body: string, openSettings: () => void): void {
  showSettingsNotification(title, body, openSettings);
}

export function showSettingsNotification(title: string, body: string, openSettings: () => void): void {
  if (!getDesktopNotificationsEnabled() || isLocalPrivacyScreenActive() || !Notification.isSupported()) return;
  try {
    const notification = new Notification({ title, body });
    notification.on('click', () => openSettings());
    showLocalDesktopNotification(notification);
  } catch (error) {
    log.warn('Could not show settings notification', error);
  }
}

export async function showDesktopChatMessage(payload: ChatMessageNotification, current: () => boolean): Promise<void> {
  const visible = () => {
    if (payload.threadRootId) return false;
    const window = getDeepLinkMainWindow();
    if (!window?.isFocused() || !window.isVisible()) return false;
    try { return new URL(window.webContents.getURL()).hash.split('?')[0] === `#/bots/groups/${payload.groupId}`; }
    catch { return false; }
  };
  if (!current() || !getDesktopNotificationsEnabled() || isLocalPrivacyScreenActive() || visible() || !Notification.isSupported()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const thumbnail = await Promise.race([
    companionAvatarThumbnail(payload.avatar).catch(() => undefined),
    new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 600); }),
  ]).finally(() => clearTimeout(timer));
  if (!current() || !getDesktopNotificationsEnabled() || isLocalPrivacyScreenActive() || visible()) return;
  const icon = thumbnail ? nativeImage.createFromBuffer(Buffer.from(thumbnail, 'base64')) : undefined;
  const notification = new Notification({ title: payload.conversationKind === 'direct' ? payload.senderName : [payload.groupName,payload.threadName].filter(Boolean).join(' · '),
    body: payload.conversationKind === 'direct' ? payload.preview : [payload.senderName,payload.preview].filter(Boolean).join(': '),
    ...(icon && !icon.isEmpty() ? { icon } : devNotificationIcon ? { icon: devNotificationIcon } : {}),
  });
  notification.on('click', () => {
    if (current()) {
      if (payload.conversationKind === 'direct') openMainWindowChatMessage(payload.groupId, payload.messageId, payload.threadRootId, 'direct');
      else openMainWindowChatMessage(payload.groupId, payload.messageId, payload.threadRootId);
    }
  });
  showLocalDesktopNotification(notification);
}

const devNotificationIcon = !app.isPackaged
  ? (() => {
      const p = path.join(__dirname, '../../resources/icon.png');
      const img = nativeImage.createFromPath(p);
      return img.isEmpty() ? undefined : img;
    })()
  : undefined;

const CLIENT_NOTIFICATION_NAME = 'Cindy';

interface ShowSessionEventPayload {
  sessionId: string;
  title: string;
  kind: SessionEventKind;
  inputHandoffRequestId?: string;
  channels?: { desktop?: boolean; feishu?: boolean; mobile?: boolean };
  markAttention?: boolean;
  remoteDeviceId?: string;
  alertEventId?: string;
}

interface ReplyNotificationScope {
  latest?: { notification: Notification; dismiss: () => void };
  active: Set<Notification>;
  nextOrder: number;
  shownOrder: number;
}
const replyNotificationScopes = new Map<string, ReplyNotificationScope>();

interface InteractionNotification {
  active: boolean;
  dismiss?: () => void;
  release: () => void;
}
const interactionNotifications = new Map<string, Set<InteractionNotification>>();

function sessionDesktopNotificationKey(
  sessionId: string,
  deviceId?: string,
  owner: DataOwnerBroadcastScope = captureDataOwnerBroadcastScope(),
): string {
  return JSON.stringify([owner.ownerScopeKey ?? owner.ownerStamp ?? null, deviceId ?? null, sessionId]);
}

const pendingWindowsCompletions = new Set<{ key: string }>();
const windowsCompletions = new Map<string, { key: string; dismiss: () => void; confirmedByExecutor?: true }>();

function windowsCompletionKey(sessionId: string, kind: SessionEventKind, markAttention: boolean, deviceId?: string) {
  return process.platform === 'win32' && kind === 'done' && sessionId && markAttention && !deviceId
    ? sessionDesktopNotificationKey(sessionId) : undefined;
}

function windowsRemoteCompletionKey(
  sessionId: string,
  deviceId: string,
  completionToken: string,
  owner?: DataOwnerBroadcastScope,
) {
  return JSON.stringify([sessionDesktopNotificationKey(sessionId, deviceId, owner), completionToken]);
}

export function dismissReadRemoteCompletion(
  sessionId: string,
  deviceId: string,
  completionToken: string,
  owner?: DataOwnerBroadcastScope,
): void {
  const boundOwner = owner ?? captureDataOwnerBroadcastScope();
  if (!hasValidRemoteReadOwnerScope(boundOwner) || !isDataOwnerBroadcastScopeCurrent(boundOwner)) return;
  dismissCompletionsByKey(windowsRemoteCompletionKey(sessionId, deviceId, completionToken, boundOwner));
}

export function markRemoteCompletionConfirmed(
  sessionId: string,
  deviceId: string,
  completionToken: string,
  owner?: DataOwnerBroadcastScope,
): void {
  const boundOwner = owner ?? captureDataOwnerBroadcastScope();
  if (!hasValidRemoteReadOwnerScope(boundOwner) || !isDataOwnerBroadcastScopeCurrent(boundOwner)) return;
  const key = windowsRemoteCompletionKey(sessionId, deviceId, completionToken, boundOwner);
  for (const entry of windowsCompletions.values()) {
    if (entry.key === key) entry.confirmedByExecutor = true;
  }
}

export function dismissConfirmedRemoteCompletion(
  sessionId: string,
  deviceId: string,
  completionToken: string,
  owner?: DataOwnerBroadcastScope,
): boolean {
  const boundOwner = owner ?? captureDataOwnerBroadcastScope();
  if (!hasValidRemoteReadOwnerScope(boundOwner) || !isDataOwnerBroadcastScopeCurrent(boundOwner)) return false;
  const key = windowsRemoteCompletionKey(sessionId, deviceId, completionToken, boundOwner);
  let dismissed = false;
  for (const [id, entry] of windowsCompletions) {
    if (entry.key !== key || entry.confirmedByExecutor !== true) continue;
    windowsCompletions.delete(id);
    entry.dismiss();
    dismissed = true;
  }
  return dismissed;
}

export function dismissReadCompletions(sessionId: string): void {
  dismissCompletionsByKey(sessionDesktopNotificationKey(sessionId));
}

function dismissCompletionsByKey(key: string): void {
  for (const pending of pendingWindowsCompletions) {
    if (pending.key === key) pendingWindowsCompletions.delete(pending);
  }
  for (const [id, entry] of windowsCompletions) {
    if (entry.key !== key) continue;
    windowsCompletions.delete(id);
    entry.dismiss();
  }
}

function trackInteractionNotification(sessionId: string, deviceId?: string): InteractionNotification | undefined {
  if (process.platform !== 'darwin' || !sessionId) return undefined;
  const key = sessionDesktopNotificationKey(sessionId, deviceId);
  const entries = interactionNotifications.get(key) ?? new Set<InteractionNotification>();
  const entry: InteractionNotification = {
    active: true,
    release: () => {
      entry.active = false;
      entries.delete(entry);
      if (entries.size === 0 && interactionNotifications.get(key) === entries) interactionNotifications.delete(key);
    },
  };
  entries.add(entry);
  interactionNotifications.set(key, entries);
  return entry;
}

export function dismissSessionInteractionNotifications(sessionId: string, deviceId?: string): void {
  const entries = interactionNotifications.get(sessionDesktopNotificationKey(sessionId, deviceId));
  if (!entries) return;
  for (const entry of [...entries]) {
    entry.release();
    entry.dismiss?.();
  }
}
type NotifiedReply = { eventId: string } | { fallbackSentAt: number };
const MAX_NOTIFIED_DEDUP_KEYS = 2048;
const notifiedReplies = new Map<string, NotifiedReply>();
function rememberBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_NOTIFIED_DEDUP_KEYS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
interface NotifiedAlert {
  id: string;
  order: { source: 'turn' | 'delivery'; value: number };
  arrivedAt: number;
  content: string;
  kind: 'error' | 'needs-reply';
  senderId: number | undefined;
  senders?: ReadonlySet<number>;
  alias?: true;
  anchorId?: string;
}
const NOTIFIED_ALERTS_PER_KEY = 8;
const CROSS_WINDOW_ALERT_WINDOW_MS = 1_000;
const notifiedAlerts = new Map<string, NotifiedAlert[]>();
interface PendingAlertDelivery {
  alertEventId: string;
  order: NotifiedAlert['order'];
  arrivedAt: number;
  senderId: number | undefined;
  kind: 'error' | 'needs-reply';
}
const pendingAlertDeliveries = new Map<string, Map<string, PendingAlertDelivery[]>>();
let nextAlertDeliveryOrder = 0;
const pendingFeishuReplies = new Set<string>();
const pendingFeishuFallbacks = new Map<string, number>();
type ReplyNotificationChannel = 'desktop' | 'mobile' | 'feishu';

function replyNotificationKey(scope: string | number, sessionId: string, channel: ReplyNotificationChannel): string {
  return `${scope}:${sessionId}:${channel}`;
}

function alertOrder(alertEventId: string, deliveryOrder: number): NotifiedAlert['order'] {
  const turn = /^turn:(\d{1,16})(?::|$)/.exec(alertEventId)?.[1];
  if (turn !== undefined) {
    const value = Number(turn);
    if (Number.isSafeInteger(value) && value > 0) return { source: 'turn', value };
  }
  return { source: 'delivery', value: deliveryOrder };
}

function alertContentKey(alertEventId: string): string {
  return alertEventId.replace(/^turn:\d{1,16}:/, '');
}

function readAlertSenderId(event: unknown): number | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const id = (event as { sender?: { id?: unknown } }).sender?.id;
  return typeof id === 'number' && Number.isSafeInteger(id) ? id : undefined;
}

type NotifiedAlertMatch =
  | { matched: 'exact' }
  | { matched: 'cross-window'; order: NotifiedAlert['order']; anchorId: string };

function senderHasNotJoinedAlert(alert: NotifiedAlert, senderId: number | undefined): boolean {
  if (alert.senders) {
    if (senderId === undefined) return alert.senders.size > 0;
    return !alert.senders.has(senderId);
  }
  return alert.senderId !== senderId;
}

function rememberJoinedSender(key: string, anchorId: string, senderId: number | undefined): void {
  if (senderId === undefined) return;
  const current = notifiedAlerts.get(key);
  if (!current) return;
  const index = current.findIndex(alert => alert.id === anchorId && alert.alias !== true);
  if (index < 0) return;
  const alert = current[index]!;
  const previous = alert.senders ?? new Set(alert.senderId === undefined ? [] : [alert.senderId]);
  if (previous.has(senderId)) return;
  const senders = new Set(previous);
  senders.add(senderId);
  const next = current.slice();
  next[index] = { ...alert, senders };
  rememberBoundedMapEntry(notifiedAlerts, key, next);
}

function anchorIdForAlert(alert: NotifiedAlert): string {
  return alert.alias === true && alert.anchorId !== undefined ? alert.anchorId : alert.id;
}

function pendingDeliveriesFor(key: string, content: string): PendingAlertDelivery[] {
  return pendingAlertDeliveries.get(key)?.get(content) ?? [];
}

function trackPendingAlertDelivery(key: string, delivery: PendingAlertDelivery): void {
  const byContent = new Map(pendingAlertDeliveries.get(key) ?? []);
  const content = alertContentKey(delivery.alertEventId);
  const bucket = byContent.get(content) ?? [];
  byContent.set(content, [...bucket, delivery]);
  pendingAlertDeliveries.set(key, byContent);
}

function releasePendingAlertDelivery(key: string, delivery: PendingAlertDelivery): void {
  const current = pendingAlertDeliveries.get(key);
  if (!current) return;
  const content = alertContentKey(delivery.alertEventId);
  const bucket = current.get(content);
  if (!bucket) return;
  const nextBucket = bucket.filter(item => item !== delivery);
  const byContent = new Map(current);
  if (nextBucket.length === 0) byContent.delete(content);
  else byContent.set(content, nextBucket);
  if (byContent.size === 0) pendingAlertDeliveries.delete(key);
  else pendingAlertDeliveries.set(key, byContent);
}

const SAME_FAILURE_TURN_SKEW_MS = 50;

function sameFailureTurn(leftId: string, rightId: string): boolean {
  const left = alertOrder(leftId, 0);
  const right = alertOrder(rightId, 0);
  if (left.source !== 'turn' || right.source !== 'turn') return true;
  return Math.abs(left.value - right.value) <= SAME_FAILURE_TURN_SKEW_MS;
}

function inflightCrossWindowPartner(
  key: string,
  delivery: PendingAlertDelivery,
): PendingAlertDelivery | undefined {
  const content = alertContentKey(delivery.alertEventId);
  const ordered = pendingDeliveriesFor(key, content)
    .filter(pending => pending.kind === delivery.kind && sameFailureTurn(pending.alertEventId, delivery.alertEventId))
    .slice()
    .sort((left, right) => left.arrivedAt - right.arrivedAt || left.alertEventId.localeCompare(right.alertEventId));
  const partnerOf = new Map<PendingAlertDelivery, PendingAlertDelivery>();
  for (const pending of ordered) {
    const partner = ordered.find(earlier =>
      earlier !== pending
      && earlier.arrivedAt <= pending.arrivedAt
      && !partnerOf.has(earlier)
      && differentAlertSender(earlier.senderId, pending.senderId)
      && Math.abs(pending.arrivedAt - earlier.arrivedAt) < CROSS_WINDOW_ALERT_WINDOW_MS,
    );
    if (partner) {
      partnerOf.set(pending, partner);
      partnerOf.set(partner, pending);
    }
  }
  return partnerOf.get(delivery);
}

function differentAlertSender(left: number | undefined, right: number | undefined): boolean {
  return left !== undefined && right !== undefined && left !== right;
}

function matchNotifiedAlert(
  key: string,
  alertEventId: string | undefined,
  arrivedAt: number,
  senderId: number | undefined,
  kind: 'error' | 'needs-reply',
): NotifiedAlertMatch | undefined {
  if (!alertEventId) return undefined;
  const current = notifiedAlerts.get(key);
  if (!current) return undefined;
  const exact = current.find(alert => alert.id === alertEventId);
  if (exact) {
    rememberJoinedSender(key, anchorIdForAlert(exact), senderId);
    return { matched: 'exact' };
  }
  const content = alertContentKey(alertEventId);
  const cross = current.find(alert =>
    alert.alias !== true
    && alert.kind === kind
    && alert.content === content
    && sameFailureTurn(alert.id, alertEventId)
    && senderHasNotJoinedAlert(alert, senderId)
    && Math.abs(arrivedAt - alert.arrivedAt) < CROSS_WINDOW_ALERT_WINDOW_MS,
  );
  return cross ? { matched: 'cross-window', order: cross.order, anchorId: cross.id } : undefined;
}

function rememberAlert(
  key: string,
  alertEventId: string,
  order: NotifiedAlert['order'],
  arrivedAt: number,
  senderId: number | undefined,
  kind: 'error' | 'needs-reply',
  alias = false,
  anchorId?: string,
): void {
  const current = notifiedAlerts.get(key) ?? [];
  if (current.some(alert => alert.id === alertEventId)) return;
  const entry: NotifiedAlert = {
    id: alertEventId,
    order,
    arrivedAt,
    content: alertContentKey(alertEventId),
    senderId,
    ...(senderId === undefined ? {} : { senders: new Set<number>([senderId]) }),
    kind,
    ...(alias ? { alias: true as const, ...(anchorId !== undefined ? { anchorId } : {}) } : {}),
  };
  const newerAt = current.findIndex(alert => alert.order.source === order.source && alert.order.value > order.value);
  const next = newerAt === -1
    ? [...current, entry]
    : [...current.slice(0, newerAt), entry, ...current.slice(newerAt)];
  rememberBoundedMapEntry(
    notifiedAlerts,
    key,
    next.length > NOTIFIED_ALERTS_PER_KEY ? next.slice(-NOTIFIED_ALERTS_PER_KEY) : next,
  );
}

function wasReplyNotified(key: string, eventId: string | undefined): boolean {
  const notified = notifiedReplies.get(key);
  if (!notified) return false;
  if (!eventId) return !('eventId' in notified);
  if ('eventId' in notified) return notified.eventId === eventId;
  const startedAt = /^turn:(\d+):\d+$/.exec(eventId)?.[1];
  if (startedAt && Number(startedAt) < notified.fallbackSentAt) {
    rememberBoundedMapEntry(notifiedReplies, key, { eventId });
    return true;
  }
  return false;
}

function isFeishuReplyPending(key: string, eventId: string | undefined): boolean {
  if (pendingFeishuReplies.has(`${key}:${eventId ?? 'pending'}`)) return true;
  const fallbackSentAt = pendingFeishuFallbacks.get(key);
  if (fallbackSentAt === undefined || !eventId) return false;
  const startedAt = /^turn:(\d+):\d+$/.exec(eventId)?.[1];
  return startedAt !== undefined && Number(startedAt) < fallbackSentAt;
}
const NOTIFICATION_PREVIEW_WAIT_MS = 1_000;

function matchesNotificationDevice(win: BrowserWindow, deviceId?: string): boolean {
  return getSecondaryWindowSessionDeviceId(win) === (deviceId?.trim() || 'local');
}

function isFocusedSecondaryWindowViewing(sessionId: string, deviceId?: string): boolean {
  const match = findSecondaryWindowForSession({ sessionId, deviceId });
  if (!match || match.matchKind !== 'direct') return false;
  const win = match.window;
  if (!matchesNotificationDevice(win, deviceId)) return false;
  if (win.isDestroyed() || !win.isFocused()) return false;
  if (typeof win.isVisible === 'function' && !win.isVisible()) return false;
  return typeof win.isMinimized !== 'function' || !win.isMinimized();
}

export function showDesktopSessionEvent(
  getWindow: () => BrowserWindow | null,
  payload: Pick<ShowSessionEventPayload, 'sessionId' | 'title' | 'kind'> & {
    deviceId?: string;
    messageClientId?: string;
    body?: string;
    teammate?: boolean;
    avatarJpeg?: string;
    markAttention?: boolean;
    completionToken?: string;
  },
): boolean {
  const { sessionId, title, kind } = payload;
  const isLocalSession = !!sessionId && payload.markAttention !== false;
  if (isLocalSession) markSessionNeedsAttention(sessionId);
  if (isLocalSession && isSessionNotificationsMutedSync(sessionId)) return false;
  if (sessionId && isFocusedSecondaryWindowViewing(sessionId, payload.deviceId)) return false;
  const safeTitle = title?.trim() || sessionId.slice(0, 8) || getSessionNotificationUntitled();
  const owner = captureDataOwnerBroadcastScope();
  const replyKey = process.platform === 'darwin' && kind === 'done' && sessionId
    ? sessionDesktopNotificationKey(sessionId, payload.deviceId)
    : undefined;
  const completionKey = process.platform === 'win32' && kind === 'done' && payload.deviceId && payload.completionToken
    ? windowsRemoteCompletionKey(sessionId, payload.deviceId, payload.completionToken)
    : windowsCompletionKey(sessionId, kind, isLocalSession, payload.deviceId);
  const interaction = kind === 'needs-reply' ? trackInteractionNotification(sessionId, payload.deviceId) : undefined;
  try {
    return showDesktopToast(safeTitle, kind, () => {
      if (!isDataOwnerBroadcastScopeCurrent(owner)) return;
      if (sessionId) {
        const link = {
          type: 'session' as const,
          id: sessionId,
          ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
          ...(payload.messageClientId ? { messageClientId: payload.messageClientId } : {}),
        };
        const secondary = findSecondaryWindowForSession({ sessionId, deviceId: payload.deviceId });
        if (secondary && matchesNotificationDevice(secondary.window, payload.deviceId)) {
          const win = secondary.window;
          const needsNavigation = secondary.matchKind !== 'direct' || Boolean(payload.messageClientId);
          if (!needsNavigation || sendWindowDeepLink(win, link)) {
            const alreadyFocused = win.isFocused()
              && (typeof win.isVisible !== 'function' || win.isVisible())
              && (typeof win.isMinimized !== 'function' || !win.isMinimized());
            if (!alreadyFocused) focusAppWindow(win);
            return;
          }
        }
        openMainWindowSession(sessionId, {
          ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
          ...(payload.messageClientId ? { messageClientId: payload.messageClientId } : {}),
        });
      }
    }, payload.body, payload.teammate, payload.avatarJpeg, !sessionId, replyKey, interaction, completionKey);
  } catch (error) {
    interaction?.release();
    throw error;
  }
}

export function showDeviceSessionDesktopEvent(
  getWindow: () => BrowserWindow | null,
  event: { sessionId: string; deviceId: string; title: string | null; deviceName: string | null; kind: SessionEventKind; completionToken?: string },
): void {
  if (!getDesktopNotificationsEnabled()) return;
  showDesktopSessionEvent(getWindow, {
    sessionId: event.sessionId,
    deviceId: event.deviceId,
    title: [event.title ?? getSessionNotificationUntitled(), event.deviceName].filter(Boolean).join(' · '),
    kind: event.kind,
    markAttention: false,
    completionToken: event.completionToken,
  });
}

export interface NotificationServiceDeps {
  shouldSilenceTaskNotification?: (kind: SessionEventKind) => boolean;
  isTaskAlertShownElsewhere?: (kind: 'done' | 'error' | 'needs-reply') => boolean;
  pendingInteractionAlert?: (sessionId: string) => { permission?: PermissionAlert; question?: QuestionAlert } | undefined;
  getWindow: () => BrowserWindow | null;
  feishuIm: FeishuIM;
}

export function initNotificationService(deps: NotificationServiceDeps): void {
  const { getWindow, feishuIm } = deps;
  setRemoteCompletionDismisser(dismissReadRemoteCompletion);
  setRemoteCompletionConfirmedMarker(markRemoteCompletionConfirmed);
  setRemoteConfirmedCompletionDismisser(dismissConfirmedRemoteCompletion);
  shouldSilenceTaskNotification = deps.shouldSilenceTaskNotification ?? (() => false);

  ipcMain.handle('notification:set-desktop-enabled', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      throw new TypeError('notification desktop enabled must be a boolean');
    }
    setDesktopNotificationsEnabled(enabled);
    return { ok: true as const };
  });

  ipcMain.handle(
    'notification:show-session-event',
    async (event, payload: ShowSessionEventPayload): Promise<void> => {
      assertTrustedAppRendererEvent(event);
      const alertEventId = takeUsableAlertEventId(payload);
      const alertDeliveryOrder = alertEventId === undefined ? undefined : nextAlertDeliveryOrder++;
      const alertArrivedAt = alertEventId === undefined ? undefined : Date.now();
      const alertSenderId = alertEventId === undefined ? undefined : readAlertSenderId(event);
      assertValidSessionEventPayload(payload);
      const { sessionId, title, kind, channels } = payload;
      const markAttention = payload.markAttention !== false;
      const generation = getMobileNotifyGeneration();
      const signal = kind === 'done' ? getSessionNotificationTurnSignal(sessionId) : undefined;
      if (signal && !signal.ended) return;
      const ownerScope = captureDataOwnerBroadcastScope();
      const safeTitle = title.trim() || sessionId.slice(0, 8);
      const wantDesktop = (channels?.desktop ?? true) && deps.isTaskAlertShownElsewhere?.(kind) !== true;
      const wantFeishu = channels?.feishu === true;
      if (markAttention) markSessionNeedsAttention(sessionId);
      if (markAttention && isSessionNotificationsMutedSync(sessionId)) return;
      const isViewingLocalTaskInDetachedWindow = () =>
        !payload.remoteDeviceId && isFocusedSecondaryWindowViewing(sessionId);
      if (isViewingLocalTaskInDetachedWindow()) return;

      const completionKey = wantDesktop && windowsCompletionKey(sessionId, kind, markAttention, payload.remoteDeviceId);
      const pendingCompletion = completionKey ? { key: completionKey } : undefined;
      if (pendingCompletion) pendingWindowsCompletions.add(pendingCompletion);
      const interactionDelivery = kind === 'needs-reply' && wantDesktop
        ? trackInteractionNotification(sessionId, payload.remoteDeviceId) : undefined;

      const pendingAlert = kind !== 'done' && wantDesktop && alertEventId !== undefined && alertArrivedAt !== undefined && alertDeliveryOrder !== undefined
        ? {
            alertEventId,
            order: alertOrder(alertEventId, alertDeliveryOrder),
            arrivedAt: alertArrivedAt,
            senderId: alertSenderId,
            kind,
          } satisfies PendingAlertDelivery
        : undefined;
      const pendingAlertKey = pendingAlert === undefined
        ? undefined
        : replyNotificationKey(ownerScope.ownerScopeKey ?? JSON.stringify(ownerScope.ownerStamp ?? null), sessionId, 'desktop');
      if (pendingAlert && pendingAlertKey) trackPendingAlertDelivery(pendingAlertKey, pendingAlert);

      void (async () => {
        let preview: SessionNotificationPreview | undefined;
        const releasePending = () => {
          if (pendingAlert && pendingAlertKey) releasePendingAlertDelivery(pendingAlertKey, pendingAlert);
          interactionDelivery?.release();
        };
        let teammateBotId: string | undefined;
        let teammateLinkToCanonical: boolean | undefined;
        let teammateThreadRoot: SessionNotificationPreview['threadRoot'];
        let postDrainPreviewReady = false;
        let replyEventId = signal?.persistedEventId;
        let lateDesktopTarget: { messageClientId?: string } | undefined;
        let detail: string | undefined;
        let avatarJpeg: string | undefined;
        if (kind === 'done' || wantDesktop || channels?.mobile === true) {
          let finished = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const canReadReply = () => isDataOwnerBroadcastScopeCurrent(ownerScope)
            && (!finished || (lateDesktopTarget && getSessionNotificationTurnSignal(sessionId)?.id === signal?.id));
          const readAvatar = async (identity: SessionNotificationPreview) => {
            if (!wantDesktop) return;
            const avatar = identity.teammateAvatar;
            const jpeg = avatar?.kind === 'jpeg' ? avatar.value
              : avatar?.kind === 'preset' ? await companionAvatarThumbnail(`cindy://avatar/preset/${avatar.value}`) : undefined;
            if (!finished) avatarJpeg = jpeg;
          };
          const routeRead = kind !== 'done'
            ? readSessionNotificationPreview(sessionId, false, true).then(
              async (identity) => {
                if (!finished) {
                  teammateBotId = identity.teammateBotId;
                  teammateLinkToCanonical = identity.linkToTeammate;
                  teammateThreadRoot = identity.threadRoot;
                  preview = identity;
                  await readAvatar(identity);
                }
              },
              () => undefined)
            : undefined;
          try {
            await Promise.race([
              Promise.all([(async () => {
                if (kind !== 'done') return;
                const identity = await readSessionNotificationPreview(sessionId, false, true);
                if (!finished) {
                  if (!signal && !identity.suppress) replyEventId = identity.eventId;
                  preview = {
                    teammateName: identity.teammateName,
                    ...(identity.teammateAvatar ? { teammateAvatar: identity.teammateAvatar } : {}),
                    ...(identity.linkToTeammate === false ? { linkToTeammate: false } : {}),
                  };
                  teammateBotId = identity.teammateBotId;
                  teammateLinkToCanonical = identity.linkToTeammate;
                  teammateThreadRoot = identity.threadRoot;
                  if (identity.teammateAvatar) await readAvatar(identity);
                }
                if (!canReadReply()) return;
                await drainPersistQueue();
                await drainSessionActiveTurnWrites(sessionId);
                if (!canReadReply()) return;
                const result = await readSessionNotificationPreview(sessionId, true, !finished, identity);
                if (finished) {
                  if (!lateDesktopTarget || !result.reply || result.suppress || !replyEventId
                    || result.eventId !== replyEventId || !canReadReply()) return;
                  if (!signal) {
                    const current = await readSessionNotificationPreview(sessionId, false, false);
                    if (current.suppress || current.eventId !== replyEventId || !canReadReply()) return;
                  }
                  if (!teammateThreadRoot && !result.threadRoot) lateDesktopTarget.messageClientId = result.reply.clientId;
                  return;
                }
                preview = result;
                postDrainPreviewReady = true;
                detail = preview.reply?.text;
                await readAvatar(preview);
              })(), routeRead]),
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  if (channels?.mobile && !preview) log.info('[notification] mobile preview timed out before sender lookup completed');
                  resolve();
                }, NOTIFICATION_PREVIEW_WAIT_MS);
              }),
            ]);
          } catch (err) {
            log.warn('[notification] preview unavailable; using fallback', err);
          } finally {
            finished = true;
            clearTimeout(timer);
          }
        }
        if (!isDataOwnerBroadcastScopeCurrent(ownerScope) || interactionDelivery?.active === false) {
          releasePending();
          return;
        }
        const currentSignal = kind === 'done' ? getSessionNotificationTurnSignal(sessionId) : undefined;
        if (kind === 'done') {
          if (currentSignal?.id !== signal?.id || (currentSignal && !currentSignal.ended)) {
            releasePending();
            return;
          }
        }
        if (postDrainPreviewReady && preview?.suppress) {
          if (kind !== 'done' || !signal?.ended || currentSignal?.id !== signal.id) {
            releasePending();
            return;
          }
          detail = undefined;
        }
        const teammate = !!preview?.teammateName;
        const notificationTitle = preview?.teammateName ?? safeTitle;
        const eventId = signal?.id ?? preview?.eventId;
        const usableAlertEventId = kind === 'done' ? undefined : alertEventId;
        const usableAlertOrder = usableAlertEventId !== undefined && alertDeliveryOrder !== undefined
          ? alertOrder(usableAlertEventId, alertDeliveryOrder)
          : undefined;
        const mobileEventId = preview?.eventId ?? signal?.fallbackEventId;
        const ownerKey = ownerScope.ownerScopeKey ?? JSON.stringify(ownerScope.ownerStamp ?? null);
        const desktopKey = replyNotificationKey(ownerKey, sessionId, 'desktop');
        const mobileKey = replyNotificationKey(generation, sessionId, 'mobile');
        const feishuKey = replyNotificationKey(ownerKey, sessionId, 'feishu');
        if ((markAttention && isSessionNotificationsMutedSync(sessionId)) || isViewingLocalTaskInDetachedWindow()) {
          releasePending();
          return;
        }
        const fallbackBody = teammate && kind === 'done' ? getTeammateNotificationFallback() : undefined;
        const mobileTeammateBotId = preview?.teammateBotId ?? teammateBotId;
        const mobileLinkToTeammate = preview?.linkToTeammate ?? teammateLinkToCanonical;
        const mobileThreadRoot = preview?.threadRoot ?? teammateThreadRoot;
        const inflightPartner = pendingAlert
          ? inflightCrossWindowPartner(desktopKey, pendingAlert)
          : undefined;
        const priorAlert = kind !== 'done' && usableAlertEventId !== undefined && alertArrivedAt !== undefined
          ? matchNotifiedAlert(desktopKey, usableAlertEventId, alertArrivedAt, alertSenderId, kind)
          : undefined;
        const partnerAlreadyDecided = inflightPartner !== undefined && (notifiedAlerts.get(desktopKey)?.some(alert =>
          alert.id === inflightPartner.alertEventId || alert.anchorId === inflightPartner.alertEventId,
        ) ?? false);
        const collapsedIntoInflight = priorAlert === undefined && partnerAlreadyDecided;
        if (wantDesktop && (!pendingCompletion || pendingWindowsCompletions.has(pendingCompletion)) && (kind === 'done'
          ? !wasReplyNotified(desktopKey, eventId)
          : priorAlert === undefined && !collapsedIntoInflight)) {
          try {
            const desktopEvent = {
              sessionId, title: notificationTitle, kind, teammate, markAttention, avatarJpeg,
              deviceId: payload.remoteDeviceId,
              messageClientId: mobileThreadRoot ? undefined : preview?.reply?.clientId,
              body: teammate ? notificationPreview(detail ?? '', 240, getNotificationImageLabel()) || fallbackBody : undefined,
            };
            const accepted = showDesktopSessionEvent(getWindow, desktopEvent);
            if (kind === 'done' && accepted) {
              if (!postDrainPreviewReady && !payload.remoteDeviceId && markAttention && replyEventId) {
                lateDesktopTarget = desktopEvent;
              }
              rememberBoundedMapEntry(notifiedReplies, desktopKey, eventId ? { eventId } : { fallbackSentAt: Date.now() });
            } else if (accepted && kind !== 'done' && usableAlertEventId && usableAlertOrder && alertArrivedAt !== undefined) {
              rememberAlert(desktopKey, usableAlertEventId, usableAlertOrder, alertArrivedAt, alertSenderId, kind);
            }
          } catch (err) {
            log.warn('[notification] desktop reply notification failed (non-fatal)', err);
          }
        } else if (
          wantDesktop
          && kind !== 'done'
          && usableAlertEventId
          && alertArrivedAt !== undefined
          && (priorAlert?.matched === 'cross-window' || collapsedIntoInflight)
        ) {
          const anchorId = priorAlert?.matched === 'cross-window' ? priorAlert.anchorId : inflightPartner!.alertEventId;
          const anchorOrder = priorAlert?.matched === 'cross-window' ? priorAlert.order : inflightPartner!.order;
          rememberJoinedSender(desktopKey, anchorId, alertSenderId);
          rememberAlert(
            desktopKey,
            usableAlertEventId,
            anchorOrder,
            alertArrivedAt,
            alertSenderId,
            kind,
            true,
            anchorId,
          );
        }
        releasePending();
        if (channels?.mobile === true && (kind !== 'done' || !wasReplyNotified(mobileKey, eventId))) {
          try {
            const waiting = kind === 'needs-reply' && !payload.remoteDeviceId
              ? deps.pendingInteractionAlert?.(sessionId) : undefined;
            const permission = waiting?.permission;
            const question = permission ? undefined : waiting?.question;
            const phoneEventId = (kind === 'done' ? undefined : usableAlertEventId)
              ?? (permission ? `permission:${permission.requestId}` : question ? `question:${question.requestId}` : mobileEventId);
            const accepted = sendMobileSessionNotify({
              sessionId, title: notificationTitle, kind, generation, ...(detail ? { detail } : {}),
              ...(fallbackBody ? { fallbackBody } : {}), ...(phoneEventId ? { eventId: phoneEventId } : {}),
              ...(permission ? { permission } : {}), ...(question ? { question } : {}),
              ...(kind === 'done' ? { reply: true } : {}),
              ...(mobileTeammateBotId ? { teammateBotId: mobileTeammateBotId } : {}),
              ...(preview?.teammateAvatar ? { teammateAvatar: preview.teammateAvatar } : {}),
              ...(mobileLinkToTeammate === false ? { linkToTeammate: false } : {}),
              ...(mobileThreadRoot ? { threadRoot: mobileThreadRoot } : {}),
              ...(markAttention ? {} : { muteExempt: true }),
              ...(payload.remoteDeviceId ? { remoteDeviceId: payload.remoteDeviceId } : {}),
            });
            if (kind === 'done' && accepted) {
              rememberBoundedMapEntry(notifiedReplies, mobileKey, eventId ? { eventId } : { fallbackSentAt: Date.now() });
            }
          } catch (err) {
            log.warn('[notification] mobile reply notification failed (non-fatal)', err);
          }
        }
        if (wantFeishu && kind === 'done' && !wasReplyNotified(feishuKey, eventId)) {
          const pendingKey = `${feishuKey}:${eventId ?? 'pending'}`;
          if (!isFeishuReplyPending(feishuKey, eventId)) {
            pendingFeishuReplies.add(pendingKey);
            if (!eventId) pendingFeishuFallbacks.set(feishuKey, Date.now());
            try {
              const body = teammate ? notificationPreview(detail ?? '', 240, getNotificationImageLabel()) || fallbackBody : undefined;
              const accepted = await sendFeishuMessage(feishuIm, notificationTitle, kind, body);
              if (accepted) {
                rememberBoundedMapEntry(notifiedReplies, feishuKey, eventId ? { eventId } : { fallbackSentAt: Date.now() });
              }
            } finally {
              pendingFeishuReplies.delete(pendingKey);
              if (!eventId) pendingFeishuFallbacks.delete(feishuKey);
            }
          }
        }
      })().catch((err) => log.warn('[notification] reply notification failed (non-fatal)', err))
        .finally(() => {
          if (pendingCompletion) pendingWindowsCompletions.delete(pendingCompletion);
          interactionDelivery?.release();
        });

      if (wantFeishu && kind !== 'done') {
        if (payload.inputHandoffRequestId) {
          const ownership = getInputHandoffNoticeOwnership(sessionId, payload.inputHandoffRequestId);
          if (!ownership || await ownership.catch(err => {
            log.warn('[notification] handoff routing unavailable', err);
            return true;
          })) return;
          if (!isDataOwnerBroadcastScopeCurrent(ownerScope) || getWindow()?.isFocused()
            || isViewingLocalTaskInDetachedWindow()
            || isSessionNotificationsMutedSync(sessionId)) return;
        }
        await sendFeishuMessage(feishuIm, safeTitle, kind);
      }
    },
  );
}

const SESSION_EVENT_KINDS: ReadonlySet<string> = new Set(['done', 'error', 'needs-reply']);
const SESSION_ID_MAX_LENGTH = 256;
const SESSION_TITLE_MAX_LENGTH = 1024;
const ALERT_EVENT_ID_MAX_LENGTH = 256;

function takeUsableAlertEventId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as { alertEventId?: unknown; kind?: unknown };
  const id = record.alertEventId;
  const usable = record.kind !== 'done'
    && typeof id === 'string'
    && id.length > 0
    && id.length <= ALERT_EVENT_ID_MAX_LENGTH;
  if (!usable && id !== undefined) delete record.alertEventId;
  return usable ? id : undefined;
}

function assertValidSessionEventPayload(
  payload: unknown,
): asserts payload is ShowSessionEventPayload {
  const p = payload as Partial<ShowSessionEventPayload> | null;
  if (
    !p ||
    typeof p !== 'object' ||
    typeof p.sessionId !== 'string' ||
    p.sessionId.length === 0 ||
    p.sessionId.length > SESSION_ID_MAX_LENGTH ||
    typeof p.title !== 'string' ||
    p.title.length > SESSION_TITLE_MAX_LENGTH ||
    typeof p.kind !== 'string' ||
    !SESSION_EVENT_KINDS.has(p.kind) ||
    (p.channels !== undefined && (typeof p.channels !== 'object' || p.channels === null)) ||
    (p.markAttention !== undefined && typeof p.markAttention !== 'boolean') ||
    (p.remoteDeviceId !== undefined && (typeof p.remoteDeviceId !== 'string'
      || p.remoteDeviceId.length === 0 || p.remoteDeviceId.length > SESSION_ID_MAX_LENGTH)) ||
    (p.inputHandoffRequestId !== undefined && (
      p.kind !== 'needs-reply' || typeof p.inputHandoffRequestId !== 'string'
      || p.inputHandoffRequestId.length === 0 || p.inputHandoffRequestId.length > 256
    ))
  ) {
    throw new TypeError('invalid session event payload');
  }
}

function windowsSessionToastXml(id: string, title: string, body: string, silent: boolean): string {
  const escape = (text: string) => text
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, ' ')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const detail = body ? `<text>${escape(body)}</text>` : '';
  const audio = silent ? '<audio silent="true"/>' : '';
  return `<toast launch="type=click&amp;tag=${escape(id)}"><visual><binding template="ToastGeneric">`
    + `<text>${escape(title)}</text>${detail}</binding></visual>${audio}</toast>`;
}

function showDesktopToast(
  safeTitle: string, kind: SessionEventKind, onClick: () => void, previewBody?: string,
  teammate = false, avatarJpeg?: string, keepSystemSound = false, replyKey?: string,
  interaction?: InteractionNotification, completionKey?: string,
): boolean {
  const body = previewBody ?? getSessionNotificationBody(kind);

  if (isLocalPrivacyScreenActive()) {
    interaction?.release();
    return false;
  }

  if (!Notification.isSupported()) {
    interaction?.release();
    log.warn('[notification] Notification.isSupported() === false, skip');
    return false;
  }

  const avatar = avatarJpeg ? nativeImage.createFromBuffer(Buffer.from(avatarJpeg, 'base64')) : undefined;
  const title = teammate && safeTitle.trim().toLowerCase() === 'cindy'
    ? CLIENT_NOTIFICATION_NAME : `${CLIENT_NOTIFICATION_NAME} · ${safeTitle}`;
  const silent = !keepSystemSound && shouldSilenceTaskNotification(kind);
  const icon = avatar && !avatar.isEmpty() ? avatar : devNotificationIcon;
  const completionId = completionKey ? randomBytes(8).toString('hex') : undefined;
  const notif = new Notification({
    title, body, silent, ...(icon ? { icon } : {}), ...(completionId ? { id: completionId } : {}),
  });
  const replyScope = replyKey ? replyNotificationScopes.get(replyKey) ?? {
    active: new Set<Notification>(), nextOrder: 0, shownOrder: 0,
  } as ReplyNotificationScope : undefined;
  const replyOrder = replyScope ? ++replyScope.nextOrder : 0;
  if (replyScope && replyKey) {
    replyScope.active.add(notif);
    replyNotificationScopes.set(replyKey, replyScope);
  }

  const release = () => {
    interaction?.release();
    if (replyScope && replyKey) {
      replyScope.active.delete(notif);
      if (replyScope.latest?.notification === notif) delete replyScope.latest;
      if (replyScope.active.size === 0 && replyNotificationScopes.get(replyKey) === replyScope) {
        replyNotificationScopes.delete(replyKey);
      }
    }
  };
  const dismiss = () => {
    try { dismissLocalDesktopNotification(notif); }
    catch (error) { log.warn('[notification] failed to dismiss notification:', error); }
  };

  if (process.platform === 'win32' && !icon && notif.id) {
    notif.toastXml = windowsSessionToastXml(notif.id, title, body, silent);
    notif.once('click', onClick);
  } else {
    notif.on('click', onClick);
  }
  notif.on('failed', (_e, error) => {
    log.warn('[notification] failed to show:', error);
  });
  if (interaction) {
    interaction.dismiss = dismiss;
    notif.on('show', () => { if (!interaction.active) dismiss(); });
  }
  if (replyScope) {
    notif.on('show', () => {
      if (!replyScope.active.has(notif) || replyOrder < replyScope.shownOrder) {
        dismiss();
        return;
      }
      const previous = replyScope.latest;
      replyScope.latest = { notification: notif, dismiss };
      replyScope.shownOrder = replyOrder;
      if (previous?.notification !== notif) previous?.dismiss();
    });
  }
  if (completionKey && completionId) {
    const forget = () => windowsCompletions.delete(completionId);
    let read = false;
    rememberBoundedMapEntry(windowsCompletions, completionId, {
      key: completionKey,
      dismiss: () => { read = true; dismiss(); },
    });
    notif.once('click', forget);
    notif.once('failed', forget);
    notif.on('close', event => {
      if (event?.reason === 'userCanceled' || event?.reason === 'applicationHidden') forget();
    });
    notif.on('show', () => { if (read) dismiss(); });
    try {
      const shown = showLocalDesktopNotification(notif, release);
      if (!shown) forget();
      return shown;
    } catch (error) {
      forget();
      throw error;
    }
  }
  return showLocalDesktopNotification(notif, release);
}

async function sendFeishuMessage(
  feishuIm: FeishuIM,
  safeTitle: string,
  kind: SessionEventKind,
  teammateBody?: string,
): Promise<boolean> {
  const ownerOpenId = feishuIm.getOwnerOpenId();
  if (!ownerOpenId) {
    log.warn('[notification] feishu skipped: no bot owner bound (user must DM the bot once)');
    return false;
  }
  try {
    if (teammateBody) {
      await feishuIm.sendText(ownerOpenId, `${safeTitle}\n${teammateBody}`);
    } else {
      await feishuIm.sendMarkdownText(
        ownerOpenId,
        getSessionExternalNotificationText(safeTitle, kind),
      );
    }
    return true;
  } catch (err) {
    const r = (err as { response?: { data?: unknown; status?: number } }).response;
    log.warn(
      `[notification] feishu send failed status=${r?.status ?? 'n/a'} body=${JSON.stringify(r?.data ?? null)} target=...${ownerOpenId.slice(-8)}`,
    );
    return false;
  }
}
