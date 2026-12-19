import { DeviceLinkError, resolveRemoteText } from '@cindy/device-link';
import { isAccessRevokedRemoteError as isAccessRevokedError } from '@cindy/maker-shared/device-link-contract';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { listRemoteCollection, normalizeRemoteCollectionItems } from '@/device-link/remoteResources';
import { readCompanionTask } from './companionTaskReads';
import { runHomeDeviceSyncBatch } from './homeDeviceSync';
import { isTeammateTask, parseTaskCompanion, type TaskTeammate } from './teammateTaskSource';
import type { RemoteSession } from './types';

const BOT_DELEGATIONS_CONCURRENCY = 4;

export function buildInitialTeammateTaskSessions(input: {
  deviceId: string;
  sessions: readonly RemoteSession[];
  previous?: readonly RemoteSession[];
  status: string;
}): { sessions: RemoteSession[]; carriedTeammateIds: Set<string> } {
  const { deviceId, status } = input;
  const matches = (s: RemoteSession) => s.status !== 'deleted' && (status === 'all' || s.status === status || !!s.pinnedAt);
  const previous = new Map((input.previous ?? []).filter(row => row.deviceLinkDeviceId === deviceId).map(row => [row.id, row]));
  const initial = new Map<string, RemoteSession>();
  const carriedTeammateIds = new Set<string>();
  for (const row of input.sessions) if (row.source !== 'bot' || isTeammateTask(row)) {
    initial.set(row.id, { ...row, taskTeammate: row.taskTeammate ?? previous.get(row.id)?.taskTeammate });
  }
  for (const row of previous.values()) if (!initial.has(row.id) && isTeammateTask(row) && matches(row)) {
    initial.set(row.id, row);
    carriedTeammateIds.add(row.id);
  }
  return { sessions: [...initial.values()], carriedTeammateIds };
}

export async function readTeammateTasks(input: {
  invoke: RemoteInvoke; deviceId: string; deviceName: string; scope: string;
  sessions: readonly RemoteSession[]; previous?: readonly RemoteSession[];
  status: string; limit: number; current(): boolean;
  publishInitial?(sessions: RemoteSession[]): void;
}): Promise<RemoteSession[]> {
  const { invoke, deviceId, current, status, limit } = input;
  const matches = (s: RemoteSession) => s.status !== 'deleted' && (status === 'all' || s.status === status || !!s.pinnedAt);
  const rows = new Map(input.sessions.map(row => [row.id, row]));
  const previous = new Map((input.previous ?? []).filter(row => row.deviceLinkDeviceId === deviceId).map(row => [row.id, row]));
  if (!current()) return [];
  if (input.publishInitial) {
    input.publishInitial(buildInitialTeammateTaskSessions(input).sessions);
  }
  const completed = new Map<string, RemoteSession | null>();
  try {
    const links = new Map<string, NonNullable<RemoteSession['companion']>>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      if (!current()) return [];
      const reply = await invoke<{ ok: boolean; sessions: Array<RemoteSession>; hasMore?: boolean; nextCursor?: string }>(
        deviceId, 'local-db:history:query', [{ tool: 'list_sessions', args: {
          source: 'bot', time_field: 'activity', limit: 200, ...(cursor ? { cursor } : {}),
        } }]);
      if (!current()) return [];
      if (!reply?.ok || !Array.isArray(reply.sessions)) throw new Error('Invalid task history');
      for (const row of reply.sessions) {
        const companion = parseTaskCompanion(row.companion);
        if (typeof row.id === 'string' && isTeammateTask({ ...row, companion }) && matches(row)) links.set(row.id, companion!);
      }
      if (!reply.hasMore || links.size >= limit) break;
      if (!reply.nextCursor || cursors.has(reply.nextCursor)) throw new Error('Invalid task history cursor');
      cursor = reply.nextCursor;
      cursors.add(cursor);
    } while (current());
    const ids = [...links.keys()].slice(0, limit);
    await Promise.all(ids.map(async id => {
      const value = rows.get(id) ?? await readCompanionTask(input.scope, deviceId, id, invoke, current);
      const row = value as RemoteSession | null;
      completed.set(id, row && row.id === id && row.source === 'bot' && matches(row)
        ? { ...row, companion: links.get(id)! } : null);
    }));
  } catch (error) {
    if (isAccessRevokedError(error)) throw error;
    if (!(error instanceof DeviceLinkError && error.code === 'INVOKE_TIMEOUT')) completed.clear();
    for (const row of previous.values()) {
      if (!completed.has(row.id) && !rows.has(row.id) && isTeammateTask(row) && matches(row)) rows.set(row.id, row);
    }
  }
  if (!current()) return [];
  for (const row of completed.values()) if (row) rows.set(row.id, row);
  const creators = new Map<string, TaskTeammate>();
  const owners = new Map<string, TaskTeammate>();
  const checked = new Set<string>();
  let rosterRead = false;
  try {
    if (!current()) return [];
    const response = await listRemoteCollection(invoke, { deviceId, deviceName: input.deviceName }, 'teammates');
    if (!current()) return [];
    if (response.collectionId !== 'teammates' || !Array.isArray(response.items)) throw new Error('Invalid buddies');
    const items = normalizeRemoteCollectionItems(response, 'teammates').filter(item => item.ref.kind === 'bot');
    rosterRead = true;
    const delegationTargets: Array<{ bot: TaskTeammate; sessionId: string }> = [];
    for (const item of items) {
      const bot: TaskTeammate = { id: item.ref.id, name: resolveRemoteText(item.display.title), avatar: item.display.avatar };
      owners.set(bot.id, bot);
      const session = item.links?.find(link => link.rel === 'conversation' && link.target.kind === 'session')?.target;
      if (session?.kind === 'session') delegationTargets.push({ bot, sessionId: session.sessionId });
    }
    const delegationResults = await runHomeDeviceSyncBatch(
      delegationTargets,
      async ({ bot, sessionId }) => {
        if (!current()) return null;
        try {
          const reply = await invoke<{ ok: boolean; delegations: Array<{ requestingBotId: string; childSessionId: string }> }>(
            deviceId, 'maker:bot-delegations:list', [sessionId]);
          if (!current()) return null;
          if (!reply?.ok || !Array.isArray(reply.delegations)) return null;
          return { bot, delegations: reply.delegations };
        } catch (error) {
          if (isAccessRevokedError(error)) throw error;
          return null;
        }
      },
      BOT_DELEGATIONS_CONCURRENCY,
      { stopOnError: true },
    );
    if (!current()) return [];
    for (const result of delegationResults) {
      if (!result) continue;
      checked.add(result.bot.id);
      for (const task of result.delegations) {
        if (task.requestingBotId === result.bot.id && typeof task.childSessionId === 'string') {
          creators.set(task.childSessionId, result.bot);
        }
      }
    }
  } catch (error) { if (isAccessRevokedError(error)) throw error; }
  if (!current()) return [];
  return [...rows.values()].filter(row => row.source !== 'bot' || isTeammateTask(row)).map(row => {
    const old = previous.get(row.id)?.taskTeammate;
    const ownerId = isTeammateTask(row) ? row.companion!.id : undefined;
    const createdByBotId = row.createdBySession?.botId;
    const found = ownerId
      ? owners.get(ownerId)
      : (creators.get(row.id) ?? (createdByBotId ? owners.get(createdByBotId) : undefined));
    const retained = old && (!rosterRead || (owners.has(old.id) && !checked.has(old.id))) ? old : undefined;
    return { ...row, taskTeammate: found ?? retained ?? null };
  });
}
