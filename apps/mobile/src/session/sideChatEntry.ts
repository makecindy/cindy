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
  if (parent.status !== 'active' || !captureSideChatsCacheScope(deviceId)) return { kind: 'list' };
  let hostIds: readonly string[] | undefined = getCachedSideChats(deviceId, parent.id)?.confirmedHostIds;
  if (!hostIds && remoteAvailable) {
    try {
      hostIds = (await maker.listSideChats(parent.id)).map(row => row.id);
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
