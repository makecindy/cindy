import { PROJECT_ARCHIVE_CHANNEL } from '../../shared/projectArchive.js';
import { isPluginObserveTaskStatus, parseSessionStatusIds, SESSION_STATUS_PROJECTION } from '../../shared/pluginObserve.js';
import { DL_HISTORY_QUERY_CHANNEL, isScopedPeer, REMOTE_RESOURCE_INVOKE_CHANNEL, TASK_ACTIVITY_SNAPSHOT, topicForPush } from '@cindy/device-link';
import { hasPendingSessionInterruption } from '@cindy/maker-shared/session-activity';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { isBotDeletionReceipt } from '../localDb/ipc/botRemoteSettingsResource.js';
import { TEAMMATES_REMOTE_COLLECTION_ID } from '../localDb/ipc/botRemoteResourceProjection.js';
import { currentDbRpcAdmissionClass, type DbRpcAdmissionClass } from '../localDb/client/rpcAdmission.js';

export type RemoteBotSessionAccess = 'ordinary' | 'visible' | 'hidden' | 'background' | 'missing';

const PR_REFS_LIST_ALL_CHANNEL = 'git-context:pr-refs:list-all';
const REMOTE_PR_REFS_MAX_BYTES = 1024 * 1024;

const BACKGROUND_EXCLUDED_LIST_CHANNELS = new Set([
  PROJECT_ARCHIVE_CHANNEL,
  'local-db:sessions:list',
  'maker:list-active',
]);
export type RemoteSessionLookupKind = 'session' | 'active-session' | 'bot' | typeof SESSION_STATUS_PROJECTION;
type Lookup = (sessionId: string, kind?: RemoteSessionLookupKind) => Promise<RemoteBotSessionAccess>;
export type RemoteBotSessionBatchLookup = (ids: readonly string[], kind: RemoteSessionLookupKind) => Promise<ReadonlyMap<string, RemoteBotSessionAccess>>;
let lookup: Lookup | null = null;
let batchLookup: RemoteBotSessionBatchLookup | null = null;

export function setRemoteBotSessionLookup(value: Lookup | null, batch: RemoteBotSessionBatchLookup | null = null): void {
  lookup = value;
  batchLookup = value ? batch : null;
  pendingPushAccess.clear();
}

interface PushAccessRound {
  readonly ids: Set<string>;
  readonly result: Promise<ReadonlyMap<string, Promise<RemoteBotSessionAccess>>>;
}
const pendingPushAccess = new Map<`${DbRpcAdmissionClass}:${RemoteSessionLookupKind}`, PushAccessRound>();

function readSessionAccess(
  single: Lookup, batch: RemoteBotSessionBatchLookup | null, ids: readonly string[], kind: RemoteSessionLookupKind = 'session',
): ReadonlyMap<string, Promise<RemoteBotSessionAccess>> {
  const access = new Map<string, Promise<RemoteBotSessionAccess>>();
  if (batch) {
    const rows = batch(ids, kind);
    for (const id of ids) access.set(id, rows.then((map) => map.get(id) ?? 'hidden'));
  } else {
    let previous: Promise<unknown> = Promise.resolve();
    for (const id of ids) {
      const current = previous.then(() => single(id, kind));
      access.set(id, current);
      previous = current.catch(() => undefined);
    }
  }
  for (const pending of access.values()) pending.catch(() => undefined);
  return access;
}

function readPushSessionAccess(single: Lookup, ids: readonly string[], kind: RemoteSessionLookupKind = 'session'): Promise<RemoteBotSessionAccess[]> {
  const admission = `${currentDbRpcAdmissionClass()}:${kind}` as const;
  let round = pendingPushAccess.get(admission);
  if (!round) {
    const roundIds = new Set<string>();
    const activeBatch = batchLookup;
    let start!: () => void;
    const result = new Promise<void>((resolve) => { start = resolve; })
      .then(() => readSessionAccess(single, activeBatch, [...roundIds], kind));
    const created: PushAccessRound = { ids: roundIds, result };
    round = created;
    pendingPushAccess.set(admission, created);
    queueMicrotask(() => {
      if (pendingPushAccess.get(admission) === created) pendingPushAccess.delete(admission);
      start();
    });
  }
  for (const id of ids) round.ids.add(id);
  return round.result.then((access) => Promise.all(ids.map((id) => access.get(id) ?? 'hidden')));
}

function localOriginRefs(item: unknown): { sessionId: string; botId: string | null } | null {
  const origin = record(record(item)?.createdBySession);
  const sessionId = typeof origin?.sessionId === 'string' && origin.sessionId && !origin.sessionId.includes('::')
    ? origin.sessionId : null;
  if (!sessionId) return null;
  const botId = typeof origin?.botId === 'string' && origin.botId ? origin.botId : null;
  return { sessionId, botId };
}

function omitCreatedBySession(item: unknown): unknown {
  const row = record(item);
  if (!row || !('createdBySession' in row)) return item;
  const { createdBySession: _omitted, ...rest } = row;
  return rest;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function sessionIds(value: unknown): string[] {
  const row = record(value);
  if (!row) return [];
  return [
    ...(Array.isArray(row.sessionIds) ? row.sessionIds : []),
    row.sessionId, row.parentSessionId, record(row.session)?.id, record(row.message)?.sessionId]
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

function readSingleAccess(single: Lookup, id: string, kind: RemoteSessionLookupKind): Promise<RemoteBotSessionAccess> {
  return readPushSessionAccess(single, [id], kind).then((rows) => rows[0] ?? 'hidden');
}

export async function assertRemoteBotInvocationAllowed(args: unknown[], channel = '', response?: unknown): Promise<void> {
  if (channel === 'local-db:bots:dm-thread:list' || channel === 'local-db:bots:dm-thread:ensure') {
    const body = record(args[0]);
    const botId = body?.botId;
    const rootSessionId = body?.rootSessionId;
    const rootClientId = body?.rootClientId;
    if (args.length !== 1 || typeof botId !== 'string' || !/^\S{1,128}$/.test(botId)
      || typeof rootSessionId !== 'string' || !/^[^:\s]{1,128}$/.test(rootSessionId)
      || (channel.endsWith(':ensure') && (typeof rootClientId !== 'string' || !/^\S{1,256}$/.test(rootClientId)))) {
      throw new Error('[INVALID_PARAMS] Invalid private topic root');
    }
    if (!lookup) throw new Error('[HOST_NOT_READY] Topic visibility is not ready');
    const [botAccess, rootAccess] = await Promise.all([
      readSingleAccess(lookup, botId, 'bot'),
      readSingleAccess(lookup, rootSessionId, 'session'),
    ]);
    if (botAccess !== 'visible' || rootAccess === 'hidden') {
      throw new Error('[NOT_FOUND] Topic does not exist');
    }
    return;
  }
  if (channel === DL_HISTORY_QUERY_CHANNEL) {
    if (!lookup) throw new Error('[HOST_NOT_READY] History visibility is not ready');
    const request = record(args[0]);
    const query = record(request?.args);
    const ids = query?.session_ids;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== 'string' || !id || id.length > 512))) {
      throw new Error('[INVALID_PARAMS] Invalid history session IDs');
    }
    if (request?.tool === 'list_tasks') {
      const teammateId = query?.teammate_id;
      if (teammateId !== undefined) {
        if (typeof teammateId !== 'string' || !teammateId || teammateId.length > 256) {
          throw new Error('[INVALID_PARAMS] Invalid history teammate ID');
        }
        if (await readSingleAccess(lookup, teammateId, 'bot') === 'hidden') throw new Error('[NOT_FOUND] History page is no longer available');
      }
      const originId = query?.origin_session_id;
      if (originId !== undefined) {
        if (typeof originId !== 'string' || !originId || originId.length > 512) {
          throw new Error('[INVALID_PARAMS] Invalid history origin session ID');
        }
        if (!originId.includes('::')) {
          const access = await readSingleAccess(lookup, originId, 'session');
          if (access === 'hidden' || access === 'background') throw new Error('[NOT_FOUND] History page is no longer available');
        }
      }
    }
    return;
  }
  if (channel === 'maker:review:start') {
    const id = record(args[0])?.sourceSessionId;
    if (typeof id !== 'string' || !id.trim() || id.length > 512) {
      throw new Error('[INVALID_PARAMS] Invalid review source session ID');
    }
    if (lookup && await readSingleAccess(lookup, id.trim(), 'session') === 'hidden') {
      throw new Error('[NOT_FOUND] Session does not exist');
    }
    return;
  }
  if (channel === 'git-review:remote-op') {
    const id = record(record(args[0])?.payload)?.sessionId;
    if (typeof id !== 'string' || !id.trim() || id.length > 256) {
      throw new Error('[INVALID_PARAMS] Invalid review session ID');
    }
    if (lookup && await readSingleAccess(lookup, id, 'session') === 'hidden') {
      throw new Error('[NOT_FOUND] Session does not exist');
    }
    return;
  }
  if (channel === 'local-db:task-tags:execute') {
    const request = record(args[0]);
    const targets = request?.sessionIds;
    if (!request || args.length !== 1 || (
      targets !== undefined && (
        !Array.isArray(targets) || !targets.length || targets.length > 100 ||
        targets.some((id) => typeof id !== 'string' || !id.trim() || id.trim().length > 128)
      )
    ) || (['get', 'attach', 'detach'].includes(String(request.action)) && targets === undefined)) {
      throw new Error('[INVALID_PARAMS] Invalid task tag session IDs');
    }
    if (lookup && Array.isArray(targets)) {
      const uniqueTargets = [...new Set(targets.map((id: string) => id.trim()))];
      const accesses = await readPushSessionAccess(lookup, uniqueTargets, 'session');
      if (accesses.some((access) => access === 'hidden')) {
        throw new Error('[NOT_FOUND] Session does not exist');
      }
    }
    return;
  }
  if (!lookup) return;
  if (channel === 'maker:bot-direct-message-thread:get') {
    const viewerBotId = args[1];
    if (typeof viewerBotId !== 'string' || await readSingleAccess(lookup, viewerBotId, 'bot') !== 'visible') {
      throw new Error('[NOT_FOUND] Resource does not exist');
    }
    return;
  }
  const ids = [...new Set(args.flatMap((arg, index) => [
    ...(index === 0 && typeof arg === 'string' ? [arg] : []), ...sessionIds(arg),
  ]))];
  if (ids.length > 0) {
    const kind: RemoteSessionLookupKind = channel.startsWith('local-db:bots:') ? 'bot' : 'session';
    const accesses = await readPushSessionAccess(lookup, ids, kind);
    if (accesses.some((access) => access === 'hidden')) {
      throw new Error('[NOT_FOUND] Session does not exist');
    }
  }
  const botRefIds: string[] = [];
  for (const arg of args) {
    const row = record(arg);
    const ref = record(row?.ref) ?? record(row?.resourceRef);
    if (ref?.kind !== 'bot' || typeof ref.id !== 'string') continue;
    if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL && ref.collectionId === TEAMMATES_REMOTE_COLLECTION_ID
      && isBotDeletionReceipt(response, ref.id)) continue;
    botRefIds.push(ref.id);
  }
  if (botRefIds.length > 0) {
    const accesses = await readPushSessionAccess(lookup, [...new Set(botRefIds)], 'bot');
    if (accesses.some((access) => access === 'hidden')) {
      throw new Error('[NOT_FOUND] Resource does not exist');
    }
  }
}

export async function projectRemoteSessionResult(channel: string, value: unknown, controllerDeviceId?: string): Promise<unknown> {
  if (!controllerDeviceId || isScopedPeer(controllerDeviceId) || !lookup ||
      !['local-db:sessions:list', 'local-db:sessions:get', 'local-db:sessions:get-many'].includes(channel)) {
    return projectVisibleSessionResult(channel, value);
  }
  const owner = getCurrentDbClientSnapshot();
  const visible = await projectVisibleSessionResult(channel, value);
  const page = channel === 'local-db:sessions:list' ? record(visible) : null;
  const items = page?.sessions ?? visible;
  const rows: unknown[] = Array.isArray(items) ? items : [items];
  const turns = new Map<string, number>();
  for (const item of rows) {
    const row = record(item);
    if (row && typeof row.id === 'string' && typeof row.interruptedTurnStartedAt === 'number' && hasPendingSessionInterruption(row)) {
      turns.set(row.id, row.interruptedTurnStartedAt);
    }
  }
  if (!turns.size) return visible;
  const assertCurrent = () => {
    if (!owner || getCurrentDbClientSnapshot() !== owner) throw new Error('[PRECONDITION_FAILED] Session owner changed');
  };
  if (!owner) throw new Error('[HOST_NOT_READY] Session owner is not ready');
  const { listInterruptedPendingRows } = await import('../localDb/sessionActiveTurn.js');
  const { findInterruptedAwaitingAnswerCards } = await import('../localDb/interruptedResumeCandidates.js');
  assertCurrent();
  const pending = await listInterruptedPendingRows({ client: owner.client, includeBotTasks: true, ids: [...turns.keys()] });
  assertCurrent();
  const cards = await findInterruptedAwaitingAnswerCards(
    pending.filter(row => turns.get(row.sessionId) === row.startedAt), owner.client,
  );
  assertCurrent();
  const projected = rows.map(item => {
    const row = record(item);
    if (!row || typeof row.id !== 'string' || !turns.has(row.id)) return item;
    return { ...row, interruptedAwaitingAnswerAt: cards.has(row.id) ? turns.get(row.id) : null };
  });
  if (page) return { ...page, sessions: projected };
  return Array.isArray(items) ? projected : projected[0];
}

async function projectVisibleSessionResult(channel: string, value: unknown): Promise<unknown> {
  if (channel === TASK_ACTIVITY_SNAPSHOT) return projectRemoteBotPush(value, channel);
  if (channel === 'local-db:conversations:search') {
    if (!lookup) throw new Error('[HOST_NOT_READY] History visibility is not ready');
    const row = record(value);
    if (!row || !Array.isArray(row.results)) return value;
    const ids = [...new Set(row.results.flatMap(item => {
      const id = record(record(item)?.session)?.id;
      return typeof id === 'string' ? [id] : [];
    }))];
    const access = batchLookup
      ? await batchLookup(ids, 'session')
      : new Map(await Promise.all(ids.map(async id => [id, await lookup!(id, 'session')] as const)));
    const results = row.results.filter(item => {
      const id = record(record(item)?.session)?.id;
      const status = typeof id === 'string' ? access.get(id) : undefined;
      return status === 'ordinary' || status === 'visible' || status === 'background';
    });
    return { ...row, results };
  }
  if (channel === PR_REFS_LIST_ALL_CHANNEL) {
    if (!Array.isArray(value)) return value;
    if (!lookup) throw new Error('[HOST_NOT_READY] Task visibility is not ready');
    const sessionOf = (item: unknown) => {
      const id = record(item)?.sessionId;
      return typeof id === 'string' && id ? id : null;
    };
    const ids = [...new Set(value.map(sessionOf).filter((id): id is string => id !== null))];
    if (!ids.length) return [];
    const access = batchLookup
      ? await batchLookup(ids, 'session')
      : new Map(await Promise.all(ids.map(async id => [id, await lookup!(id, 'session')] as const)));
    const encoder = new TextEncoder();
    const bounded: unknown[] = [];
    let bytes = 2;
    for (const item of value) {
      const id = sessionOf(item);
      const status = id === null ? undefined : access.get(id);
      if (status !== 'ordinary' && status !== 'visible') continue;
      bytes += encoder.encode(JSON.stringify(item)).length + 1;
      if (bytes > REMOTE_PR_REFS_MAX_BYTES) break;
      bounded.push(item);
    }
    return bounded;
  }
  if (channel === DL_HISTORY_QUERY_CHANNEL) {
    if (!lookup) throw new Error('[HOST_NOT_READY] History visibility is not ready');
    const row = record(value);
    if (!row || row.ok !== true) return value;
    if (Array.isArray(row.teammates)) {
      await assertHistoryReferences(row.teammates.map(item => record(item)?.id), 'bot');
      return value;
    }
    if (Array.isArray(row.relationships)) {
      await assertHistoryReferences([row.teammateId], 'bot');
      await assertHistoryReferences(row.relationships.map(item => record(item)?.sessionId), 'session');
      return value;
    }
    if (Array.isArray(row.tasks)) {
      if (typeof row.teammate_id === 'string') {
        await assertHistoryReferences([row.teammate_id], 'bot');
      }
      const recent = Array.isArray(row.recentInView) ? row.recentInView : null;
      const taskRows = [...row.tasks, ...(recent ?? [])].map(record);
      await assertHistoryReferences(taskRows.map(item => item?.id), 'session', false);
      const botIds = [...new Set(taskRows.flatMap(item => [item?.ownerBotId, record(item?.companion)?.id])
        .filter((id): id is string => typeof id === 'string'))];
      if (!botIds.length) return value;
      const visible = batchLookup
        ? await batchLookup(botIds, 'bot')
        : new Map(await Promise.all(botIds.map(async id => [id, await lookup!(id, 'bot')] as const)));
      const projectTask = (item: unknown) => {
        const { ownerBotId, companion, ...task } = record(item)!;
        const companionRef = record(companion);
        const companionId = companionRef?.id;
        const canShowCompanion = typeof companionId === 'string' && visible.get(companionId) === 'visible';
        if (!canShowCompanion && companionRef && (
          companionRef.role !== 'collab' || task.kind === 'companion'
            || (typeof companionRef.name === 'string' && task.title === companionRef.name.trim().slice(0, 100))
        )) {
          throw new Error('[NOT_FOUND] History page is no longer available');
        }
        return {
          ...task,
          ...(typeof ownerBotId === 'string' && visible.get(ownerBotId) === 'visible' ? { ownerBotId } : {}),
          ...(canShowCompanion ? { companion } : {}),
        };
      };
      return { ...row, tasks: row.tasks.map(projectTask), ...(recent ? { recentInView: recent.map(projectTask) } : {}) };
    }
    const listing = Array.isArray(row.sessions);
    if (!listing && !Array.isArray(row.hits)) throw new Error('[INVALID_PARAMS] Invalid history result');
    const entries = (listing ? row.sessions : row.hits) as unknown[];
    const ids = [...new Set(entries.flatMap((item) => {
      const entry = record(item);
      const origin = record(entry?.createdBySession);
      const originSessionId = typeof origin?.sessionId === 'string' && !origin.sessionId.includes('::')
        ? origin.sessionId : undefined;
      return [listing ? entry?.id : entry?.sessionId, ...(listing ? [entry?.parentSessionId, originSessionId] : [])]
        .filter((id): id is string => typeof id === 'string');
    }))];
    const access = new Map<string, RemoteBotSessionAccess>();
    if (batchLookup) {
      for (const [id, status] of await batchLookup(ids, 'session')) access.set(id, status);
    } else {
      for (const id of ids) access.set(id, await lookup(id, 'session'));
    }
    const visible = (id: unknown) => typeof id === 'string'
      && (access.get(id) === 'ordinary' || access.get(id) === 'visible' || access.get(id) === 'background');
    if (entries.some((item) => !visible(listing ? record(item)?.id : record(item)?.sessionId))) {
      throw new Error('[NOT_FOUND] History page is no longer available');
    }
    if (Array.isArray(row.sessions)) {
      const sessions = row.sessions.map((item) => {
        const { parentSessionId, createdBySession, ...session } = record(item)!;
        const origin = record(createdBySession);
        const originId = typeof origin?.sessionId === 'string' ? origin.sessionId : null;
        const keepOrigin = originId !== null && (originId.includes('::') || visible(originId));
        return {
          ...session,
          ...(visible(parentSessionId) ? { parentSessionId } : {}),
          ...(keepOrigin ? { createdBySession } : {}),
        };
      });
      return { ...row, sessions };
    }
    const allowed = new Set(entries.map((hit) => record(hit)?.sessionId));
    return { ...row,
      sessions: Object.fromEntries(Object.entries(record(row.sessions) ?? {}).filter(([id]) => allowed.has(id))),
      pool_size: undefined,
    };
  }
  const statusRows = channel === 'local-db:sessions:get-many' ? record(value)?.sessions : undefined;
  if (Array.isArray(statusRows)) {
    if (!lookup) throw new Error('[HOST_NOT_READY] Task visibility is not ready');
    if (!statusRows.length) return { sessions: [] };
    const rows = statusRows.map(row => ({ id: row?.id, status: row?.status }));
    const ids = parseSessionStatusIds(rows.map(row => row.id));
    if (!ids || rows.some(row => !isPluginObserveTaskStatus(row.status))) {
      throw new Error('[INVALID_PARAMS] Invalid session status result');
    }
    const access = readSessionAccess(lookup, batchLookup, ids, SESSION_STATUS_PROJECTION);
    const visibility = await Promise.all(rows.map(row => access.get(row.id)));
    return { sessions: rows.filter((_, index) => visibility[index] === 'ordinary') };
  }
  if (!lookup || ![
      PROJECT_ARCHIVE_CHANNEL, 'local-db:task-tags:execute',
      'local-db:sessions:get', 'local-db:sessions:get-many', 'local-db:sessions:list', 'maker:list-active', 'local-db:sessions:interrupted-pending', 'local-db:bots:get', 'local-db:bots:list', 'maker:remote-resources:get', 'maker:remote-resources:list'].includes(channel)) return value;
  if (channel === 'local-db:task-tags:execute') {
    const row = record(value);
    if (!row) return value;
    return {
      ...row,
      sessions: await projectRemoteSessionResult('local-db:sessions:list', row.sessions),
    };
  }
  const activeLookup = lookup;
  const activeBatchLookup = batchLookup;
  const excludeBackground = BACKGROUND_EXCLUDED_LIST_CHANNELS.has(channel);
  const lookupKind = (kind: 'session' | 'bot'): RemoteSessionLookupKind =>
    kind === 'session' && excludeBackground ? 'active-session' : kind;
  const excluded = (access: RemoteBotSessionAccess) =>
    access === 'hidden' || (excludeBackground && access === 'background');
  const identity = (item: unknown) => {
    const row = record(item);
    const ref = record(row?.ref);
    if (channel.startsWith('maker:remote-resources:') && ref?.kind !== 'bot') return null;
    const id = ref?.id ?? row?.id ?? row?.sessionId;
    if (!row || typeof id !== 'string') return null;
    return { id, kind: ref?.kind === 'bot' || channel.startsWith('local-db:bots:') ? 'bot' as const : 'session' as const };
  };
  const redactHiddenOrigin = (
    item: unknown,
    sessionAccess: ReadonlyMap<string, RemoteBotSessionAccess>,
    botAccess: ReadonlyMap<string, RemoteBotSessionAccess>,
  ): unknown => {
    const refs = localOriginRefs(item);
    if (!refs) return item;
    const originSessionStatus = sessionAccess.get(refs.sessionId) ?? 'hidden';
    if (excluded(originSessionStatus)) return omitCreatedBySession(item);
    if (excludeBackground && refs.botId && (botAccess.get(refs.botId) ?? 'hidden') === 'hidden') {
      return omitCreatedBySession(item);
    }
    return item;
  };
  const project = async (item: unknown) => {
    const key = identity(item);
    if (!key) return item;
    if (excluded(await activeLookup(key.id, lookupKind(key.kind)))) return null;
    const refs = key.kind === 'session' ? localOriginRefs(item) : null;
    if (!refs) return item;
    if (excluded(await activeLookup(refs.sessionId, lookupKind('session')))) return omitCreatedBySession(item);
    if (excludeBackground && refs.botId && await activeLookup(refs.botId, 'bot') === 'hidden') {
      return omitCreatedBySession(item);
    }
    return item;
  };
  if (Array.isArray(value)) {
    const identities = value.map(identity);
    const accessByKind = new Map<'session' | 'bot', ReadonlyMap<string, RemoteBotSessionAccess>>();
    for (const kind of ['session', 'bot'] as const) {
      const originIds = kind === 'session'
        ? value.map(localOriginRefs).map((refs) => refs?.sessionId ?? null).filter((id): id is string => id !== null)
        : excludeBackground
          ? value.map(localOriginRefs).map((refs) => refs?.botId ?? null).filter((id): id is string => id !== null)
          : [];
      const ids = [...new Set([
        ...identities.filter((key) => key?.kind === kind).map((key) => key!.id),
        ...originIds,
      ])];
      if (!ids.length) continue;
      if (activeBatchLookup) {
        accessByKind.set(kind, await activeBatchLookup(ids, lookupKind(kind)));
      } else {
        const access = new Map<string, RemoteBotSessionAccess>();
        for (const id of ids) access.set(id, await activeLookup(id, lookupKind(kind)));
        accessByKind.set(kind, access);
      }
    }
    const sessionAccess = accessByKind.get('session') ?? new Map<string, RemoteBotSessionAccess>();
    const botAccess = accessByKind.get('bot') ?? new Map<string, RemoteBotSessionAccess>();
    return value
      .filter((item, index) => {
        const key = identities[index];
        return item !== null && (!key || !excluded(accessByKind.get(key.kind)?.get(key.id) ?? 'hidden'));
      })
      .map((item) => redactHiddenOrigin(item, sessionAccess, botAccess));
  }
  const row = record(value);
  if (row && !row.id && Array.isArray(row.sessions)) return { ...row, sessions: await projectRemoteSessionResult(channel, row.sessions) };
  if (row && Array.isArray(row.items)) {
    const items = await projectRemoteSessionResult(channel, row.items) as unknown[];
    return { ...row, items, ...(items.length !== row.items.length ? { revision: items.map((item) => record(item)?.revision ?? '').join('|') } : {}) };
  }
  const projected = await project(value);
  if (projected === null && channel.endsWith(':get')) throw new Error('[NOT_FOUND] Resource does not exist');
  return projected;
}

async function assertHistoryReferences(ids: unknown[], kind: 'session' | 'bot', allowBackground = true): Promise<void> {
  if (!lookup) throw new Error('[HOST_NOT_READY] History visibility is not ready');
  if (ids.length > 1000 || ids.some(id => typeof id !== 'string' || !id || id.length > 512))
    throw new Error('[INVALID_PARAMS] Invalid history result');
  const unique = [...new Set(ids as string[])];
  const access = batchLookup ? await batchLookup(unique, kind)
    : new Map(await Promise.all(unique.map(async id => [id, await lookup!(id, kind)] as const)));
  const allowed: RemoteBotSessionAccess[] = kind === 'bot' ? ['visible'] : ['ordinary', 'visible'];
  if (kind === 'session' && allowBackground) allowed.push('background');
  if (unique.some(id => !allowed.includes(access.get(id) ?? 'hidden')))
    throw new Error('[NOT_FOUND] History page is no longer available');
}

export async function projectRemoteBotPush(value: unknown, channel = ''): Promise<unknown | null> {
  if (channel === TASK_ACTIVITY_SNAPSHOT) {
    const selected = record(record(value)?.selected);
    if (!selected) return value;
    if (!lookup || typeof selected.sessionId !== 'string') return { unavailable: true };
    const [access] = await readPushSessionAccess(lookup, [selected.sessionId], 'active-session');
    return access === 'ordinary' || access === 'visible' || access === 'background' ? value : { unavailable: true };
  }
  const activeLookup = lookup;
  if (!activeLookup) return value;
  const ids = sessionIds(value);
  const row = record(value);
  if (channel === 'local-db:sessions:created' && typeof row?.id === 'string') ids.push(row.id);
  const pushOriginTarget =
    channel === 'local-db:sessions:created'
      ? (record(row?.session) ? 'session' as const : 'root' as const)
      : channel === 'local-db:sessions:patched' && record(row?.patch)
        ? 'patch' as const
        : null;
  const pushOriginHolder =
    pushOriginTarget === 'session' ? record(row?.session)
      : pushOriginTarget === 'patch' ? record(row?.patch)
        : pushOriginTarget === 'root' ? row
          : null;
  const pushOrigin = pushOriginHolder ? localOriginRefs(pushOriginHolder) : null;
  const primaryIds = [...new Set(ids)];
  const lookupIds = pushOrigin && !primaryIds.includes(pushOrigin.sessionId)
    ? [...primaryIds, pushOrigin.sessionId]
    : primaryIds;
  if (!lookupIds.length) return value;
  const statuses = await readPushSessionAccess(activeLookup, lookupIds,
    topicForPush(channel, value) === 'sessions' ? 'active-session' : 'session');
  const statusById = new Map(lookupIds.map((id, index) => [id, statuses[index] ?? 'hidden'] as const));
  for (const id of primaryIds) {
    const status = statusById.get(id) ?? 'hidden';
    if (status === 'hidden' || (status === 'missing' && row?.source === 'bot')) return null;
  }
  if (pushOrigin) {
    const originStatus = statusById.get(pushOrigin.sessionId) ?? 'hidden';
    let omitOrigin = originStatus === 'hidden' || originStatus === 'background';
    if (!omitOrigin && pushOrigin.botId) {
      omitOrigin = (await activeLookup(pushOrigin.botId, 'bot')) === 'hidden';
    }
    if (omitOrigin) {
      if (pushOriginTarget === 'session' && row) {
        return { ...row, session: omitCreatedBySession(row.session) };
      }
      if (pushOriginTarget === 'patch' && row) {
        return { ...row, patch: omitCreatedBySession(row.patch) };
      }
      return omitCreatedBySession(value);
    }
  }
  return value;
}

export function hasRemoteBotSessionLookup(): boolean { return lookup !== null; }
