import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  captureSideChatsCacheScope,
  getCachedSideChats,
  hydrateSideChatsFromStore,
  upsertCachedSideChatRow,
} from './sideChatsCache';
import type { RemoteSession } from './types';

export type SideChatEntry =
  | { kind: 'open'; row: RemoteSession }
  | { kind: 'create' }
  | { kind: 'list' };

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
    const fetched = await maker.getSession(id).catch(() => null);
    if (!isSideChatOf(fetched, parentId)) return null;
    if (getCachedSideChats(deviceId, parentId)?.confirmedHostIds?.includes(id)) {
      upsertCachedSideChatRow(deviceId, parentId, fetched, scope);
    }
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
  if (!captureSideChatsCacheScope(deviceId)) return { kind: 'list' };
  const hostIds = getCachedSideChats(deviceId, parent.id)?.confirmedHostIds
    ?? (remoteAvailable
      ? await maker.listSideChats(parent.id).then(rows => rows.map(row => row.id)).catch(() => undefined)
      : undefined);
  const [rows, pending] = await Promise.all([
    hostIds && remoteAvailable
      ? loadSideChatRows({ deviceId, parentId: parent.id, hostIds, maker })
      : readKnownSideChatRows(deviceId, parent.id).filter(row => !hostIds || hostIds.includes(row.id)),
    readPending(parent, new Set(hostIds)).catch((): RemoteSession[] => []),
  ]);
  const row = pickLatestSideChat([...rows, ...pending]);
  if (row) return { kind: 'open', row };
  return hostIds?.length || !remoteAvailable || parent.status !== 'active' ? { kind: 'list' } : { kind: 'create' };
}
