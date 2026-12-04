import type { DeviceView } from '@cindy/device-link';
import type { RemoteSessionLiveActivity } from '@cindy/maker-shared/session-list';
import type { ChatActor } from '@/chat/chatServerClient';
import { selectCarPlayCompanion } from '@/carplay/companion';
import type { RemoteSession } from '@/session/types';
import type {
  ShortcutCatalogSnapshot,
  ShortcutCompanionCatalogItem,
  ShortcutComputerCatalogItem,
  ShortcutTaskStatusSnapshot,
} from './native';

const MOBILE_PLATFORMS = new Set(['ios', 'android', 'web']);

export function isShortcutComputer(device: DeviceView): boolean {
  return !device.isSelf && device.remoteControlEnabled && !MOBILE_PLATFORMS.has(device.platform ?? '');
}

/**
 * Ranks online remote-controllable computers: preferred computer first, then Macs, then others.
 * Mirrors `usageWidgetCandidates` so Shortcuts and Widgets agree on "Automatic".
 */
export function rankShortcutComputers(
  devices: readonly DeviceView[],
  preferredDeviceId?: string | null,
): DeviceView[] {
  const rank = (device: DeviceView) => {
    const onlineScore = device.online ? 0 : 10;
    const prefScore = device.deviceId === preferredDeviceId ? 0 : device.platform === 'darwin' ? 1 : 2;
    return onlineScore + prefScore;
  };
  return devices.filter(isShortcutComputer).sort((a, b) => rank(a) - rank(b));
}

export function buildShortcutComputers(
  devices: readonly DeviceView[],
  preferredDeviceId?: string | null,
): ShortcutComputerCatalogItem[] {
  return rankShortcutComputers(devices, preferredDeviceId).map((device) => ({
    id: device.deviceId,
    name: (device.name || device.selfName || device.deviceId).trim(),
    online: device.online === true,
    ...(device.platform ? { platform: device.platform } : {}),
  }));
}

export function buildShortcutCompanions(
  actors: readonly ChatActor[],
  devices: readonly DeviceView[],
  cindyPresetIds: readonly string[],
): ShortcutCompanionCatalogItem[] {
  const hostById = new Map<string, { name: string; online: boolean }>();
  for (const device of devices) {
    hostById.set(device.deviceId, {
      name: (device.name || device.selfName || device.deviceId).trim(),
      online: device.online === true && device.remoteControlEnabled !== false,
    });
  }
  const defaultActor = selectCarPlayCompanion(actors, null, cindyPresetIds);
  const bots = actors.filter((actor) => actor.kind === 'bot' && !!actor.externalId);
  const sorted = [...bots].sort((a, b) => {
    if (a.id === defaultActor?.id) return -1;
    if (b.id === defaultActor?.id) return 1;
    const aOnline = a.homeDeviceId ? hostById.get(a.homeDeviceId)?.online === true : false;
    const bOnline = b.homeDeviceId ? hostById.get(b.homeDeviceId)?.online === true : false;
    if (aOnline !== bOnline) return aOnline ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return sorted.slice(0, 24).map((actor) => {
    const host = actor.homeDeviceId ? hostById.get(actor.homeDeviceId) : undefined;
    return {
      id: actor.id,
      botId: actor.externalId,
      name: actor.name.trim() || 'Cindy',
      ...(actor.homeDeviceId ? { deviceId: actor.homeDeviceId } : {}),
      ...(host?.name ? { hostName: host.name } : {}),
      ...(host ? { hostOnline: host.online } : {}),
      ...(actor.id === defaultActor?.id ? { isDefault: true } : {}),
    };
  });
}

export interface TopPriorityTask {
  sessionId: string;
  deviceId: string;
  title: string;
  deviceName?: string;
  kind: 'waiting' | 'unread' | 'running';
  deepLink: string;
}

/**
 * Selects the highest-priority visible task using the exact same hierarchy as the iPhone
 * Live Activity (`AgentActivityBridge`): waiting for user action > unread result > running.
 */
export function selectTopPriorityTask(
  sessions: readonly RemoteSession[],
  getActivity: (session: RemoteSession) => RemoteSessionLiveActivity | null | undefined,
  buildSessionLink: (deviceId: string, sessionId: string) => string,
  deviceNameById?: ReadonlyMap<string, string>,
): {
  waitingCount: number;
  unreadCount: number;
  runningCount: number;
  topTask: TopPriorityTask | null;
} {
  let waitingCount = 0;
  let unreadCount = 0;
  let runningCount = 0;
  let topWaiting: { session: RemoteSession; updatedAt: number } | null = null;
  let topUnread: { session: RemoteSession; updatedAt: number } | null = null;
  let topRunning: { session: RemoteSession; updatedAt: number } | null = null;

  for (const session of sessions) {
    if (
      session.status !== 'active' ||
      !session.deviceLinkDeviceId ||
      session.cacheSeeded ||
      session.pendingLocalCreation
    ) {
      continue;
    }
    const activity = getActivity(session);
    if (!activity) continue;
    const parsedTime = Date.parse(session.updatedAt || '');
    const updatedAt = Number.isFinite(parsedTime) ? parsedTime : 0;

    const isWaiting = activity.phase === 'needs-interaction';
    const isUnread =
      (activity.phase === 'completed' || activity.phase === 'error') &&
      activity.attention === true;
    const isRunning = activity.phase === 'running';

    if (isWaiting) {
      waitingCount += 1;
      if (!topWaiting || updatedAt > topWaiting.updatedAt) {
        topWaiting = { session, updatedAt };
      }
    } else if (isUnread) {
      unreadCount += 1;
      if (!topUnread || updatedAt > topUnread.updatedAt) {
        topUnread = { session, updatedAt };
      }
    } else if (isRunning) {
      runningCount += 1;
      if (!topRunning || updatedAt > topRunning.updatedAt) {
        topRunning = { session, updatedAt };
      }
    }
  }

  const chosen = topWaiting
    ? { session: topWaiting.session, kind: 'waiting' as const }
    : topUnread
      ? { session: topUnread.session, kind: 'unread' as const }
      : topRunning
        ? { session: topRunning.session, kind: 'running' as const }
        : null;

  if (!chosen) {
    return { waitingCount, unreadCount, runningCount, topTask: null };
  }

  const deviceId = chosen.session.deviceLinkDeviceId!;
  const title = (chosen.session.title || '').trim() || 'Cindy';
  const deviceName = deviceNameById?.get(deviceId);
  return {
    waitingCount,
    unreadCount,
    runningCount,
    topTask: {
      sessionId: chosen.session.id,
      deviceId,
      title: title.slice(0, 100),
      ...(deviceName ? { deviceName } : {}),
      kind: chosen.kind,
      deepLink: buildSessionLink(deviceId, chosen.session.id),
    },
  };
}

export function buildShortcutCatalogSnapshot(input: {
  accountId: string;
  devices: readonly DeviceView[];
  actors: readonly ChatActor[];
  cindyPresetIds: readonly string[];
  preferredDeviceId?: string | null;
  sessions: readonly RemoteSession[];
  getActivity: (session: RemoteSession) => RemoteSessionLiveActivity | null | undefined;
  buildSessionLink: (deviceId: string, sessionId: string) => string;
  serverCounts?: { waitingCount: number; unreadCount: number; runningCount: number } | null;
  now?: number;
}): ShortcutCatalogSnapshot {
  const now = input.now ?? Date.now();
  const computers = buildShortcutComputers(input.devices, input.preferredDeviceId);
  const companions = buildShortcutCompanions(input.actors, input.devices, input.cindyPresetIds);
  const deviceNameById = new Map(computers.map((c) => [c.id, c.name]));
  const local = selectTopPriorityTask(
    input.sessions,
    input.getActivity,
    input.buildSessionLink,
    deviceNameById,
  );
  const waitingCount = input.serverCounts?.waitingCount ?? local.waitingCount;
  const unreadCount = input.serverCounts?.unreadCount ?? local.unreadCount;
  const runningCount = input.serverCounts?.runningCount ?? local.runningCount;
  const defaultDeviceId =
    computers.find((c) => c.id === input.preferredDeviceId && c.online)?.id ??
    computers.find((c) => c.online)?.id ??
    computers[0]?.id ??
    null;

  const taskStatus: ShortcutTaskStatusSnapshot = {
    waitingCount,
    unreadCount,
    runningCount,
    updatedAtMs: now,
    ...(local.topTask
      ? {
          topTaskTitle: local.topTask.title,
          ...(local.topTask.deviceName ? { topTaskDeviceName: local.topTask.deviceName } : {}),
          topTaskLink: local.topTask.deepLink,
          topTaskKind: local.topTask.kind,
        }
      : {}),
  };

  return {
    version: 1,
    accountId: input.accountId,
    updatedAtMs: now,
    defaultDeviceId,
    computers,
    companions,
    taskStatus,
  };
}

/** Compares catalog snapshots ignoring timestamps so App Group writes stay minimal. */
export function shortcutCatalogSignature(snapshot: ShortcutCatalogSnapshot): string {
  return JSON.stringify({
    accountId: snapshot.accountId,
    defaultDeviceId: snapshot.defaultDeviceId,
    computers: snapshot.computers,
    companions: snapshot.companions,
    taskStatus: snapshot.taskStatus
      ? {
          waitingCount: snapshot.taskStatus.waitingCount,
          unreadCount: snapshot.taskStatus.unreadCount,
          runningCount: snapshot.taskStatus.runningCount,
          topTaskTitle: snapshot.taskStatus.topTaskTitle ?? null,
          topTaskDeviceName: snapshot.taskStatus.topTaskDeviceName ?? null,
          topTaskLink: snapshot.taskStatus.topTaskLink ?? null,
          topTaskKind: snapshot.taskStatus.topTaskKind ?? null,
        }
      : null,
  });
}
