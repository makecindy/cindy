import type { InvokeResultPayload } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { botGroupLiveTaskStateOfPhase, type BotGroupLiveTaskState } from '../../shared/botGroupChat.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import {
  isPluginObserveTaskStatus,
  SESSION_STATUS_PROJECTION,
  type PluginObserveTaskStatus,
} from '../../shared/pluginObserve.js';
import type { GroupTaskStatusSnapshot } from './botGroupChatService.js';

const BATCH_CHANNEL = 'local-db:sessions:get-many';
export const REMOTE_GROUP_TASK_STATUS_TIMEOUT_MS = 3_000;

export function mapPluginObserveStatusToGroupTaskState(
  status: PluginObserveTaskStatus,
  archived: boolean,
): BotGroupLiveTaskState | undefined {
  switch (status) {
    case 'running':
      return 'running';
    case 'awaiting':
      return 'waiting';
    case 'error':
      return 'failed';
    case 'done':
      return 'idle';
    case 'idle':
      return archived ? 'idle' : undefined;
  }
}

export function resolveLocalGroupTaskStatus(input: {
  title: string;
  status: string;
  phase: string;
  activeOrQueued: boolean;
  prUrl?: string;
  model?: string;
}): GroupTaskStatusSnapshot | null {
  if (input.status === 'deleted') return null;
  const archived = input.status === 'archived';
  const mapped = botGroupLiveTaskStateOfPhase(input.phase);
  const state = archived && !input.activeOrQueued
    ? 'idle'
    : mapped ?? (input.activeOrQueued ? 'running' : undefined);
  return {
    title: input.title,
    ...(state ? { state } : {}),
    ...(input.prUrl ? { prUrl: input.prUrl } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(archived ? { archived: true } : {}),
    ...(input.activeOrQueued ? { activeOrQueued: true } : {}),
  };
}

type RemoteStatusDevice = Pick<
  DeviceLinkDeviceView,
  'deviceId' | 'platform' | 'online' | 'controlEnabled' | 'remoteControlEnabled'
>;

export interface RemoteGroupTaskStatusPorts {
  canUseDeviceLink(): boolean;
  isPeerLocallyOffline?(deviceId: string): boolean;
  listDevices(): Promise<readonly RemoteStatusDevice[]>;
  invoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options: { noResultCache: true },
  ): Promise<InvokeResultPayload>;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readRemoteGroupTaskStatusesCore(
  ports: RemoteGroupTaskStatusPorts,
  deviceId: string,
  taskIds: readonly string[],
  timeoutMs = REMOTE_GROUP_TASK_STATUS_TIMEOUT_MS,
): Promise<ReadonlyMap<string, GroupTaskStatusSnapshot | null | undefined>> {
  const results = new Map<string, GroupTaskStatusSnapshot | null | undefined>();
  const uniqueIds = [...new Set(taskIds.filter(id => id.trim().length > 0))];
  if (!uniqueIds.length || !ports.canUseDeviceLink() || ports.isPeerLocallyOffline?.(deviceId)) {
    return results;
  }
  const devices = await withTimeout(ports.listDevices().catch(() => undefined), timeoutMs);
  if (!devices) return results;
  const target = devices.find(row => row.deviceId === deviceId && !isMobilePlatform(row.platform));
  if (!target || !target.online || !target.controlEnabled || !target.remoteControlEnabled) {
    return results;
  }
  const [statusReply, sessionReply] = await Promise.all([
    withTimeout(
      ports.invoke(deviceId, BATCH_CHANNEL, [{ projection: SESSION_STATUS_PROJECTION, ids: uniqueIds }], {
        noResultCache: true,
      }).catch(() => undefined),
      timeoutMs,
    ),
    withTimeout(
      ports.invoke(deviceId, BATCH_CHANNEL, [uniqueIds], { noResultCache: true }).catch(() => undefined),
      timeoutMs,
    ),
  ]);
  if (!statusReply?.ok || !sessionReply?.ok) return results;
  const statusRows = (statusReply.result as { sessions?: unknown } | null)?.sessions;
  const sessionRows = sessionReply.result;
  if (!Array.isArray(statusRows) || !Array.isArray(sessionRows)) return results;

  const statusById = new Map<string, PluginObserveTaskStatus>();
  for (const row of statusRows) {
    if (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
      && isPluginObserveTaskStatus((row as { status?: unknown }).status)) {
      statusById.set((row as { id: string }).id, (row as { status: PluginObserveTaskStatus }).status);
    }
  }
  const sessionById = new Map<string, { title: string; status: string }>();
  for (const row of sessionRows) {
    if (row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string') {
      const record = row as { id: string; title?: unknown; status?: unknown };
      sessionById.set(record.id, {
        title: typeof record.title === 'string' ? record.title : '',
        status: typeof record.status === 'string' ? record.status : 'active',
      });
    }
  }

  for (const taskId of uniqueIds) {
    const row = sessionById.get(taskId);
    if (!row || row.status === 'deleted') {
      results.set(taskId, null);
      continue;
    }
    const archived = row.status === 'archived';
    const observed = statusById.get(taskId);
    if (!observed) {
      if (archived) {
        results.set(taskId, { title: row.title, state: 'idle', archived: true });
      }
      continue;
    }
    const state = mapPluginObserveStatusToGroupTaskState(observed, archived);
    const activeOrQueued = observed === 'running' || observed === 'awaiting';
    results.set(taskId, {
      title: row.title,
      ...(state ? { state } : {}),
      ...(archived ? { archived: true } : {}),
      ...(activeOrQueued ? { activeOrQueued: true } : {}),
    });
  }
  return results;
}
