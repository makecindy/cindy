import { getFeishuNotificationsEnabled } from '@/hooks/useFeishuNotificationSettings';
import { getNotificationsEnabled } from '@/hooks/useNotificationSettings';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { getRemoteSessionActivity, subscribeRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { isReviewSessionSource } from '../../shared/sessionSource';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { readLocalSessionInFlight } from '@/lib/localSessionReadFlight';

export type SessionEventNotificationKind = 'done' | 'error' | 'needs-reply';

export function findSessionNotificationSession<T extends { id: string; title?: unknown }>(
  sessionId: string,
  sources: readonly (readonly T[])[],
): T | null {
  let fallback: T | null = null;
  for (const source of sources) {
    const session = source.find((candidate) => candidate.id === sessionId);
    if (!session) continue;
    fallback ??= session;

    if (
      typeof session.title === 'string'
      && session.title.trim()
      && !isDefaultDraftSessionTitle(session.title)
    ) {
      return session;
    }
  }
  return fallback;
}

export const BOT_GROUP_LANE_SESSION: unique symbol = Symbol('bot-group-lane-session');

export async function isReviewSessionNotificationTarget(sessionId: string): Promise<boolean> {
  const row = await readLocalSessionInFlight(sessionId).catch(() => null);
  return (
    !!row
    && typeof row === 'object'
    && (
      isReviewSessionSource((row as { source?: unknown }).source)
      || isBackgroundTaskNotificationTarget(row as { hiddenAt?: unknown })
    )
  );
}

export function isBackgroundTaskNotificationTarget(session: { hiddenAt?: unknown } | null | undefined): boolean {
  return typeof session?.hiddenAt === 'string' && session.hiddenAt.length > 0;
}

export async function botOwnedSessionNotificationTitle(
  sessionId: string,
): Promise<string | null | typeof BOT_GROUP_LANE_SESSION> {
  const bots = await window.electronAPI.localDb.bots.list().catch(() => []);
  if (!Array.isArray(bots)) return null;
  for (const candidate of bots) {
    if (!candidate || typeof candidate !== 'object') continue;
    const bot = candidate as { name?: unknown; sessions?: unknown };
    if (typeof bot.name !== 'string' || !Array.isArray(bot.sessions)) continue;
    const session = bot.sessions.find((row) =>
      !!row
      && typeof row === 'object'
      && (row as { id?: unknown }).id === sessionId,
    ) as { title?: unknown; role?: unknown; kind?: unknown } | undefined;
    if (!session) continue;
    if (
      session.role === 'group' || session.kind === 'group'
      || session.role === 'channel' || session.kind === 'channel'
    ) return BOT_GROUP_LANE_SESSION;
    const sessionTitle = typeof session.title === 'string' ? session.title.trim() : '';
    return sessionTitle && sessionTitle !== bot.name
      ? `${bot.name} · ${sessionTitle}`
      : bot.name;
  }
  return null;
}

export function sendSessionEventNotification(
  sessionId: string,
  title: string,
  kind: SessionEventNotificationKind,
  options: {
    remoteDevice?: boolean;
    remoteDeviceId?: string | null;
    mobile?: boolean;
    feishu?: boolean;
    inputHandoff?: true;
    inputHandoffRequestId?: string;
    alertEventId?: string;
  } = {},
): void {
  if (typeof document !== 'undefined' && document.hasFocus()) return;

  if (kind === 'needs-reply' && options.inputHandoff) {
    deliverSessionEventNotification(sessionId, title, kind, options.remoteDevice === true,
      { ...options, mobile: false, feishu: false });
    if (options.remoteDevice !== true && options.feishu !== false && options.inputHandoffRequestId
      && getFeishuNotificationsEnabled()) {
      void sendUnhandledHandoffFeishuNotification(sessionId, title, options.inputHandoffRequestId);
    }
    return;
  }

  if (kind === 'done' && options.remoteDeviceId) {
    sendRemoteCompletionNotification(sessionId, options.remoteDeviceId, () =>
      deliverSessionEventNotification(sessionId, title, kind, true, options));
    return;
  }

  deliverSessionEventNotification(sessionId, title, kind, options.remoteDevice === true, options);
}

async function sendUnhandledHandoffFeishuNotification(sessionId: string, title: string, requestId: string): Promise<void> {
  const owner = getDataOwnerGeneration();
  try {
    const row = await readLocalSessionInFlight(sessionId);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return;
    if (!isDataOwnerGenerationCurrent(owner) || !getFeishuNotificationsEnabled()
      || (typeof document !== 'undefined' && document.hasFocus())) return;
    await window.electronAPI.notificationShowSessionEvent({
      sessionId, title, kind: 'needs-reply', markAttention: false,
      inputHandoffRequestId: requestId,
      channels: { desktop: false, feishu: true, mobile: false },
    });
  } catch {
  }
}

const pendingRemoteCompletions = new Map<string, () => void>();

function sendRemoteCompletionNotification(sessionId: string, deviceId: string, deliver: () => void): void {
  const key = JSON.stringify([deviceId, sessionId]);
  if (pendingRemoteCompletions.has(key)) return;
  const activity = getRemoteSessionActivity(sessionId, deviceId);
  if (!activity) return;
  if (activity.recovered) {
    if (activity.phase !== 'completed') return;
  } else {
    if (activity.phase === 'completed' && (activity.completionNotification === 'teammate' || activity.completionNotification === 'silent')) return;
    if (activity?.phase === 'error' || activity?.phase === 'needs-interaction') return;
    if (activity.phase === 'completed' && activity.completionNotification !== 'pending') {
      deliver();
      return;
    }
  }
  let sawPendingCompletion = activity.phase === 'completed' && !activity.recovered;
  const cancel = subscribeRemoteSessionActivity((changedDeviceId, changedSessionId) => {
    if (changedDeviceId && changedDeviceId !== deviceId) return;
    if (changedSessionId && changedSessionId !== sessionId) return;
    const latest = getRemoteSessionActivity(sessionId, deviceId);
    if (latest?.recovered) return;
    if (latest?.phase === 'completed' && latest.completionNotification === 'pending') {
      sawPendingCompletion = true;
      return;
    }
    if (latest?.phase === 'running' && !sawPendingCompletion) return;
    cancel();
    pendingRemoteCompletions.delete(key);
    if (latest?.phase === 'completed' && latest.completionNotification !== 'teammate' && latest.completionNotification !== 'silent') deliver();
  });
  pendingRemoteCompletions.set(key, cancel);
}

function deliverSessionEventNotification(
  sessionId: string,
  title: string,
  kind: SessionEventNotificationKind,
  remoteDevice: boolean,
  options: { mobile?: boolean; feishu?: boolean; remoteDeviceId?: string | null; alertEventId?: string },
): void {
  if (typeof document !== 'undefined' && document.hasFocus()) return;

  if (!remoteDevice) void window.electronAPI.notificationMarkSessionAttention(sessionId);
  void window.electronAPI.notificationShowSessionEvent({
    sessionId,
    title,
    kind,
    ...(remoteDevice ? { markAttention: false } : {}),
    ...(options.remoteDeviceId ? { remoteDeviceId: options.remoteDeviceId } : {}),
    ...(kind !== 'done' && options.alertEventId ? { alertEventId: options.alertEventId } : {}),
    channels: {
      desktop: !remoteDevice && getNotificationsEnabled(),
      feishu: options.feishu !== false && getFeishuNotificationsEnabled(),
      mobile: options.mobile !== false,
    },
  });
}
