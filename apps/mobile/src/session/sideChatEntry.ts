import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  type SideChatsCacheScope,
  captureSideChatsCacheScope,
  claimSideChatConfirmationRevision,
  getCachedSideChats,
  hydrateSideChatsFromStore,
  isSideChatsCacheScopeCurrent,
  putCachedSideChats,
  upsertCachedSideChatRow,
} from './sideChatsCache';
import type { RemoteSession } from './types';

export type SideChatEntry =
  | { kind: 'open'; row: RemoteSession }
  | { kind: 'create' }
  | { kind: 'list' };

export interface SideChatSwitchInput {
  insideSideChat: boolean;
  row: Pick<RemoteSession, 'id' | 'source'>;
  currentSessionId: string;
  hasAttachmentInput: boolean;
  hasAttachments: boolean;
  hasQueueEdit: boolean;
  hasMessageEdit: boolean;
  hasStackedTarget: boolean;
}

export function canSwitchSideChatInPlace(input: SideChatSwitchInput): boolean {
  return input.insideSideChat && input.row.source === 'side-chat' && input.row.id !== input.currentSessionId
    && !input.hasAttachmentInput && !input.hasAttachments
    && !input.hasQueueEdit && !input.hasMessageEdit && !input.hasStackedTarget;
}

const UNSUPPORTED_HOST = /CHANNEL_NOT_ALLOWED|CHANNEL_UNSUPPORTED|UNSUPPORTED_CHANNEL|UNSUPPORTED_CAPABILITY|No handler/i;

function isUnsupportedHostError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return UNSUPPORTED_HOST.test(`${typeof code === 'string' ? code : ''} ${message}`);
}

function activityMs(row: RemoteSession): number {
  return Math.max(...[row.lastActivityAt, row.userSendAt, row.createdAt].map(value => Date.parse(value ?? '') || 0));
}

function isSideChatOf(row: RemoteSession | null | undefined, parentId: string): row is RemoteSession {
  return row?.source === 'side-chat' && row.parentSessionId === parentId
    && (row.status === 'active' || row.status === 'archived');
}

export function pickLatestSideChat(rows: readonly RemoteSession[]): RemoteSession | null {
  let latest: RemoteSession | null = null;
  for (const row of rows) {
    if (!latest) {
      latest = row;
    } else if (row.status === latest.status ? activityMs(row) > activityMs(latest) : row.status === 'active') {
      latest = row;
    }
  }
  return latest;
}

function readKnownSideChatRows(deviceId: string, parentId: string): RemoteSession[] {
  const byId = new Map<string, RemoteSession>();
  for (const row of [
    ...hydrateSideChatsFromStore(deviceId, parentId).rows,
    ...(getCachedSideChats(deviceId, parentId)?.rows ?? []),
  ]) {
    if (row.pendingLocalCreation || !isSideChatOf(row, parentId)) continue;
    const known = byId.get(row.id);
    if (!known || activityMs(row) > activityMs(known)) byId.set(row.id, row);
  }
  return [...byId.values()];
}

const SIDE_CHAT_FETCH_CONCURRENCY = 4;
let activeFetches = 0;
const fetchWaiters: Array<() => void> = [];
type InFlightFetch = { revocation: object | undefined; promise: Promise<RemoteSession | null> };
const fetchesInFlight = new WeakMap<MobileMakerTransport['getSession'], Map<string, InFlightFetch>>();

async function runInSlot<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } finally {
    const next = fetchWaiters.shift();
    if (next) next();
    else activeFetches -= 1;
  }
}

function runLimited<T>(task: () => Promise<T>): Promise<T> {
  if (activeFetches < SIDE_CHAT_FETCH_CONCURRENCY) {
    activeFetches += 1;
    return runInSlot(task);
  }
  return new Promise<T>((resolve, reject) => {
    fetchWaiters.push(() => { runInSlot(task).then(resolve, reject); });
  });
}

function fetchSideChatRow(
  scope: SideChatsCacheScope,
  parentId: string,
  id: string,
  maker: Pick<MobileMakerTransport, 'getSession'>,
): Promise<RemoteSession | null> {
  const getSession = maker.getSession;
  let byMaker = fetchesInFlight.get(getSession);
  if (!byMaker) {
    byMaker = new Map();
    fetchesInFlight.set(getSession, byMaker);
  }
  const key = JSON.stringify([
    scope.owner.accountKey, scope.owner.generation, scope.relayKey, scope.relayGeneration,
    scope.deviceId, parentId, id,
  ]);
  const running = byMaker.get(key);
  if (running && running.revocation === scope.revocation) return running.promise;
  const entry: InFlightFetch = {
    revocation: scope.revocation,
    promise: runLimited(async () => {
      if (!isSideChatsCacheScopeCurrent(scope)) return null;
      const row = await maker.getSession(id).catch(() => null);
      return isSideChatsCacheScopeCurrent(scope) ? row : null;
    }).finally(() => {
      if (byMaker.get(key) === entry) byMaker.delete(key);
    }),
  };
  byMaker.set(key, entry);
  return entry.promise;
}

export async function loadSideChatRows({ deviceId, parentId, hostIds, maker }: {
  deviceId: string;
  parentId: string;
  hostIds: Iterable<string>;
  maker: Pick<MobileMakerTransport, 'getSession'>;
}): Promise<RemoteSession[]> {
  const scope = captureSideChatsCacheScope(deviceId);
  if (!scope) return [];
  const known = new Map(readKnownSideChatRows(deviceId, parentId).map(row => [row.id, row]));
  const rows = await Promise.all([...hostIds].map(async id => {
    const existing = known.get(id);
    if (existing) return existing;
    const fetched = await fetchSideChatRow(scope, parentId, id, maker);
    if (!isSideChatOf(fetched, parentId)) return null;
    const confirmedHostIds = getCachedSideChats(deviceId, parentId)?.confirmedHostIds;
    if (confirmedHostIds && !confirmedHostIds.includes(id)) return null;
    if (confirmedHostIds) upsertCachedSideChatRow(deviceId, parentId, fetched, scope);
    return fetched;
  }));
  return rows.filter(row => row !== null);
}

export async function resolveSideChatEntry({ parent, deviceId, maker, remoteAvailable, readPending }: {
  parent: RemoteSession;
  deviceId: string;
  maker: Pick<MobileMakerTransport, 'getSession' | 'listSideChats'>;
  remoteAvailable: boolean;
  readPending(parent: RemoteSession, hostIds: ReadonlySet<string>): Promise<RemoteSession[]>;
}): Promise<SideChatEntry> {
  const scope = captureSideChatsCacheScope(deviceId);
  if (parent.status !== 'active' || !scope) return { kind: 'list' };
  const cachedEntry = getCachedSideChats(deviceId, parent.id);
  const cachedHostIds = cachedEntry?.confirmedHostIds;
  const initialConfirmationRevision = cachedEntry?.confirmedHostIdsRevision ?? 0;
  let hostIds: readonly string[] | undefined = cachedHostIds?.length || !remoteAvailable ? cachedHostIds : undefined;
  if (!hostIds && remoteAvailable) {
    try {
      const requestRevision = claimSideChatConfirmationRevision();
      const listedIds = (await maker.listSideChats(parent.id)).map(row => row.id);
      const latestEntry = getCachedSideChats(deviceId, parent.id);
      const latestRevision = latestEntry?.confirmedHostIdsRevision ?? 0;
      const shouldRecheck = latestEntry?.confirmedHostIds !== undefined && (
        latestRevision > requestRevision
          ? (latestEntry.confirmedHostIds.length === 0) !== (listedIds.length === 0)
          : latestRevision > initialConfirmationRevision
            && latestEntry.confirmedHostIds.length > 0
            && listedIds.length === 0
      );
      if (shouldRecheck) {
        if (!isSideChatsCacheScopeCurrent(scope)) return { kind: 'list' };
        const recheckRevision = claimSideChatConfirmationRevision();
        const recheckedIds = (await maker.listSideChats(parent.id)).map(row => row.id);
        const postRecheckEntry = getCachedSideChats(deviceId, parent.id);
        if (
          postRecheckEntry?.confirmedHostIds !== undefined
          && (postRecheckEntry.confirmedHostIdsRevision ?? 0) > recheckRevision
        ) {
          hostIds = postRecheckEntry.confirmedHostIds;
        } else {
          hostIds = recheckedIds;
          putCachedSideChats(scope, deviceId, parent.id, {
            confirmedHostIds: hostIds,
            confirmedHostIdsRevision: recheckRevision,
            count: Math.max(hostIds.length, postRecheckEntry?.count ?? 0),
          });
        }
      } else if (latestEntry?.confirmedHostIds !== undefined && latestRevision > requestRevision) {
        hostIds = latestEntry.confirmedHostIds;
      } else {
        hostIds = listedIds;
        if (cachedHostIds || latestEntry?.confirmedHostIds !== undefined) {
          putCachedSideChats(scope, deviceId, parent.id, {
            confirmedHostIds: hostIds,
            confirmedHostIdsRevision: requestRevision,
            count: Math.max(hostIds.length, latestEntry?.count ?? 0),
          });
        }
      }
    } catch (error) {
      if (!isUnsupportedHostError(error)) return { kind: 'list' };
    }
  }
  const wanted = new Set(hostIds);
  const [rows, pending] = await Promise.all([
    hostIds && remoteAvailable
      ? loadSideChatRows({ deviceId, parentId: parent.id, hostIds, maker })
      : readKnownSideChatRows(deviceId, parent.id).filter(row => !hostIds || wanted.has(row.id)),
    readPending(parent, wanted).catch((): RemoteSession[] => []),
  ]);
  if (hostIds && remoteAvailable && new Set(rows.map(row => row.id)).size < wanted.size) return { kind: 'list' };
  const row = pickLatestSideChat([...rows, ...pending]);
  if (row) return { kind: 'open', row };
  return hostIds?.length || !remoteAvailable ? { kind: 'list' } : { kind: 'create' };
}
