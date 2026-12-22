import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ChatActor } from '@/chat/chatServerClient';
import { resolveRemoteText } from '@cindy/device-link';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { deviceDisplayName, knownMobileDeviceName } from './deviceName';
import { isMobileRemoteCollectionSupported, normalizeRemoteCollectionItems, type ChatRowPreviewDescriptor, type HostedRemoteCollectionItem, type RemoteHomeCollection, type RemoteResourceHostTarget } from './remoteResources';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';

const PREFIX = 'cindy.remoteResources.v1.';
const LEGACY_FAILURE_READ_PREFIX = 'cindy.groupFailureReads.v1.';

function storageKeyForUser(userId: string): string {
  const relay = getActiveSelfHostedRelay();
  if (!relay) return PREFIX + userId;
  return `${PREFIX}${userId}.${coldStartRelayKey(relay)}`;
}
const LEGACY_FAILURE_READ_KEY_PREFIXES = ['cn', 'global'].map(realm => `["chat-failure:${realm}","thread:failure.`);
const isLegacyFailureReadKey = (key: string) => LEGACY_FAILURE_READ_KEY_PREFIXES.some(prefix => key.startsWith(prefix));
const MAX_CHARS = 256 * 1024;
const MAX_TARGETS = 32;
const MAX_TARGET_FIELD_CHARS = 256;
const MAX_READ_ENTRIES = 2000;
export type ChatRosterRow = HostedRemoteCollectionItem;
type ChatRoster = { items: ChatRosterRow[]; ids: string[] };
export type CachedCloudHome = { cindyIds?: string[]; supported: boolean; actors: ChatActor[]; deviceNames: Array<[string, string]> };
type Snapshot = { home: RemoteHomeCollection[]; items: Record<string, HostedRemoteCollectionItem[]>; read: Record<string, number>; readSequences?: Record<string, string>; chatRosters?: Record<string, ChatRoster>; cloudHomes?: Record<string, CachedCloudHome> };
const empty = (): Snapshot => ({ home: [], items: {}, read: {}, readSequences: {} });
const validSequence = (value: unknown): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value);
let epoch = 0;
type PendingWrite = { expected: number; change: (snapshot: Snapshot) => boolean; resolve: () => void };
const writeQueues = new Map<string, { pending: PendingWrite[]; running: Promise<void> }>();
const snapshots = new Map<string, Snapshot>();
const reading = new Map<string, Promise<Snapshot>>();
const unsaved = new Set<string>();
const listeners = new Set<() => void>();
let revision = 0;
const rowJsonLengthCache = new WeakMap<object, number>();
export const subscribeRemoteResourceCache = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const remoteResourceCacheRevision = () => revision;
const emit = () => { revision += 1; listeners.forEach((fn) => fn()); };

function normalizeHostTarget(raw: unknown): RemoteResourceHostTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const deviceId = typeof record.deviceId === 'string' ? record.deviceId : '';
  const deviceName = typeof record.deviceName === 'string' ? record.deviceName : '';
  if (!deviceId || deviceId.length > MAX_TARGET_FIELD_CHARS || deviceName.length > MAX_TARGET_FIELD_CHARS) {
    return null;
  }
  return { deviceId, deviceName: deviceDisplayName(deviceId, deviceName) };
}

function normalizeHostTargets(raw: unknown): RemoteResourceHostTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteResourceHostTarget[] = [];
  for (const item of raw.slice(0, MAX_TARGETS)) {
    const target = normalizeHostTarget(item);
    if (target) out.push(target);
  }
  return out;
}

function normalizeCloudHome(raw: unknown): CachedCloudHome | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const home = raw as Partial<CachedCloudHome>;
  if (typeof home.supported !== 'boolean' || !Array.isArray(home.actors) || !Array.isArray(home.deviceNames)) return null;
  const actors = home.actors.filter(actor => actor && typeof actor.id === 'string' && typeof actor.name === 'string'
    && typeof actor.kind === 'string' && typeof actor.externalId === 'string'
    && (actor.homeDeviceId === null || typeof actor.homeDeviceId === 'string')
    && (actor.avatar === null || typeof actor.avatar === 'string'));
  return {
    supported: home.supported,
    ...(Array.isArray(home.cindyIds) ? { cindyIds: home.cindyIds.filter(id => typeof id === 'string' && actors.some(actor => actor.retired !== true && actor.externalId === id)) } : {}),
    actors,
    deviceNames: home.deviceNames.flatMap(pair => {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(part => typeof part === 'string')) return [];
      const [id, name] = pair as [string, string];
      const known = knownMobileDeviceName(id, name);
      return known ? [[id, known] as [string, string]] : [];
    }),
  };
}

function normalizeHomeList(raw: unknown): RemoteHomeCollection[] {
  if (!Array.isArray(raw)) return [];
  const out: RemoteHomeCollection[] = [];
  for (const row of raw.slice(0, 32)) {
    if (!row || typeof row.id !== 'string' || row.id.length > 160 || typeof row.title !== 'string' || typeof row.resourceKind !== 'string') continue;
    if (!isMobileRemoteCollectionSupported(row.id)) continue;
    out.push({
      id: row.id,
      title: row.title.slice(0, 512),
      resourceKind: row.resourceKind.slice(0, 160),
      placement: 'home-scope',
      targets: normalizeHostTargets(row.targets),
    });
  }
  return out;
}

function normalizeCollectionRows(collectionId: string, rawRows: unknown): HostedRemoteCollectionItem[] {
  if (collectionId.length > 160 || !Array.isArray(rawRows) || !isMobileRemoteCollectionSupported(collectionId)) return [];
  const out: HostedRemoteCollectionItem[] = [];
  for (const row of rawRows.slice(0, 200)) {
    if (!row || typeof row !== 'object') continue;
    const host = normalizeHostTarget((row as Partial<HostedRemoteCollectionItem>).host);
    if (!host) continue;
    const [item] = normalizeRemoteCollectionItems({ items: [(row as Partial<HostedRemoteCollectionItem>).item] }, collectionId);
    if (!item) continue;
    out.push({ host, item, key: JSON.stringify([host.deviceId, item.ref.collectionId, item.ref.kind, item.ref.id]) });
  }
  return out;
}

function normalizeChatPreview(raw: unknown): ChatRowPreviewDescriptor | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Partial<ChatRowPreviewDescriptor>;
  if (value.kind === 'threadShare') {
    if (typeof value.own !== 'boolean' || typeof value.name !== 'string') return undefined;
    return { kind: 'threadShare', own: value.own, name: value.name.slice(0, 512) };
  }
  if (value.kind === 'message') {
    if (
      (value.speaker !== 'system' && value.speaker !== 'self' && value.speaker !== 'other' && value.speaker !== 'direct')
      || typeof value.name !== 'string'
      || typeof value.text !== 'string'
      || typeof value.isTask !== 'boolean'
    ) {
      return undefined;
    }
    return {
      kind: 'message',
      speaker: value.speaker,
      name: value.name.slice(0, 512),
      text: value.text.slice(0, 512),
      isTask: value.isTask,
    };
  }
  return undefined;
}

function normalizeChatRoster(raw: unknown): ChatRoster | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const roster = raw as Partial<ChatRoster>;
  if (!Array.isArray(roster.items) || !Array.isArray(roster.ids)) return null;
  const items = roster.items.slice(0, 200).flatMap(row => {
    const [rawItem] = normalizeRemoteCollectionItems({ items: [row?.item] }, 'bot-groups');
    if (!rawItem || rawItem.ref.kind !== 'bot-group') return [];
    const item = rawItem.display.teammateActivity?.phase === 'error'
      ? { ...rawItem, display: { ...rawItem.display, teammateActivity: { phase: 'idle' } } }
      : rawItem;
    const groupMembers = Array.isArray(row.groupMembers) ? row.groupMembers.slice(0, 200).flatMap(member => {
      if (!member || typeof member.botId !== 'string' || typeof member.name !== 'string') return [];
      return [{ botId: member.botId.slice(0, 160), name: member.name.slice(0, 512),
        avatar: typeof member.avatar === 'string' ? member.avatar.slice(0, 8192) : '',
        ...(typeof member.avatarUrl === 'string' && member.avatarUrl.startsWith('https://') ? { avatarUrl: member.avatarUrl.slice(0, 8192) } : {}),
        avatarColor: typeof member.avatarColor === 'string' ? member.avatarColor.slice(0, 64) : '' }];
    }) : undefined;
    const chatPreview = normalizeChatPreview(row.chatPreview);
    return [{ key: `chat:${item.ref.id}`, host: { deviceId: '', deviceName: '' }, item, groupMembers,
      ...(chatPreview ? { chatPreview } : {}),
      ...(row.chatUnread && Number.isInteger(row.chatUnread.count) && row.chatUnread.count >= 0
        && typeof row.chatUnread.mentioned === 'boolean' && Number.isInteger(row.chatUnread.threadCount)
        && row.chatUnread.threadCount >= 0 && row.chatUnread.threadCount <= row.chatUnread.count
        && typeof row.chatUnread.threadMentioned === 'boolean'
        ? { chatUnread: { count: Math.min(row.chatUnread.count, 999), mentioned: row.chatUnread.mentioned, threadCount: Math.min(row.chatUnread.threadCount, 999), threadMentioned: row.chatUnread.threadMentioned } } : {}),
      ...(validSequence(row.lastReplySequence) ? { lastReplySequence: row.lastReplySequence } : {}) }];
  });
  return { items, ids: [...new Set(roster.ids.filter(id => typeof id === 'string' && id.length <= 160))].slice(-2000) };
}

function pruneRecord<T>(record: Record<string, T>, maxEntries: number): void {
  const keys = Object.keys(record);
  if (keys.length <= maxEntries) return;
  const dropCount = keys.length - maxEntries;
  for (let i = 0; i < dropCount; i += 1) {
    delete record[keys[i]!];
  }
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  let leftCount = 0;
  for (const key of Object.keys(leftObj)) {
    const lv = leftObj[key];
    if (lv === undefined) continue;
    leftCount += 1;
    if (!jsonValuesEqual(lv, rightObj[key])) return false;
  }
  let rightCount = 0;
  for (const key of Object.keys(rightObj)) {
    if (rightObj[key] !== undefined) rightCount += 1;
  }
  return leftCount === rightCount;
}

function normalize(raw: unknown): Snapshot {
  const out = empty();
  if (!raw || typeof raw !== 'object') return out;
  const value = raw as Partial<Snapshot>;
  if (value.cloudHomes && typeof value.cloudHomes === 'object') for (const realm of ['cn', 'global']) {
    const home = normalizeCloudHome(value.cloudHomes[realm]);
    if (home) (out.cloudHomes ??= {})[realm] = home;
  }
  out.home = normalizeHomeList(value.home);
  if (value.items && typeof value.items === 'object') for (const [id, rows] of Object.entries(value.items).slice(0, 32)) {
    if (id.length > 160 || !Array.isArray(rows) || !isMobileRemoteCollectionSupported(id)) continue;
    out.items[id] = normalizeCollectionRows(id, rows);
  }
  if (value.read && typeof value.read === 'object') for (const [key, at] of Object.entries(value.read).slice(-MAX_READ_ENTRIES)) {
    if (key.length <= 600 && !isLegacyFailureReadKey(key) && typeof at === 'number' && Number.isFinite(at) && at >= 0) out.read[key] = at;
  }
  if (value.readSequences && typeof value.readSequences === 'object') for (const [key, sequence] of Object.entries(value.readSequences).slice(-MAX_READ_ENTRIES)) {
    if (key.length <= 600 && validSequence(sequence)) out.readSequences![key] = sequence;
  }
  if (value.chatRosters && typeof value.chatRosters === 'object') for (const realm of ['cn', 'global']) {
    const roster = normalizeChatRoster(value.chatRosters[realm]);
    if (roster) (out.chatRosters ??= {})[realm] = roster;
  }
  return out;
}

const loadSnapshot = async (userId: string): Promise<Snapshot> => {
  const expected = epoch;
  const raw = await AsyncStorage.getItem(storageKeyForUser(userId)).catch(() => null);
  let value = empty();
  try { if (raw && raw.length <= MAX_CHARS) value = normalize(JSON.parse(raw)); } catch { }
  if (epoch !== expected) return empty();
  if (!snapshots.has(userId)) {
    snapshots.set(userId, value);
    if (raw) emit();
  }
  return snapshots.get(userId)!;
};

export async function readRemoteResourceSnapshot(userId: string): Promise<Snapshot> {
  if (!userId) return empty();
  const cached = snapshots.get(userId);
  if (cached) return cached;
  const inFlight = reading.get(userId);
  if (inFlight) return inFlight;
  const read = loadSnapshot(userId).finally(() => { if (reading.get(userId) === read) reading.delete(userId); });
  reading.set(userId, read);
  return read;
}

export const peekRemoteResourceSnapshot = (userId: string): Snapshot | undefined => snapshots.get(userId);
export const peekCachedChatRoster = (userId: string, realm: string): ChatRoster | null => snapshots.get(userId)?.chatRosters?.[realm] ?? null;
export const peekCachedCloudHome = (userId: string, realm: string): CachedCloudHome | null => snapshots.get(userId)?.cloudHomes?.[realm] ?? null;
export const readCachedCloudHome = async (userId: string, realm: string): Promise<CachedCloudHome | null> =>
  (await readRemoteResourceSnapshot(userId)).cloudHomes?.[realm] ?? null;
export const cacheCloudHome = (userId: string, realm: string, value: CachedCloudHome, current: () => boolean = () => true) => update(userId, s => {
  if ((realm !== 'cn' && realm !== 'global') || !current()) return false;
  const next = normalizeCloudHome(value);
  if (!next) return false;
  const prev = s.cloudHomes?.[realm];
  if (prev && jsonValuesEqual(prev, next)) return false;
  (s.cloudHomes ??= {})[realm] = next;
  return true;
});

export const patchCachedCloudHome = (userId: string, realm: string,
  patch: Pick<CachedCloudHome, 'cindyIds'> & Partial<Pick<CachedCloudHome, 'deviceNames'>>,
  current: () => boolean,
) => update(userId, s => {
  if ((realm !== 'cn' && realm !== 'global') || !current()) return false;
  const home = s.cloudHomes?.[realm];
  if (!home) return false;
  const next = normalizeCloudHome({ ...home, ...patch });
  if (!next || jsonValuesEqual(home, next)) return false;
  s.cloudHomes![realm] = next;
  return true;
});

function rowJsonLength(row: HostedRemoteCollectionItem): number {
  const cached = rowJsonLengthCache.get(row);
  if (cached !== undefined) return cached;
  const length = JSON.stringify(row).length;
  rowJsonLengthCache.set(row, length);
  return length;
}

function estimateRowChars(row: HostedRemoteCollectionItem): number {
  const cached = rowJsonLengthCache.get(row);
  if (cached !== undefined) return cached;
  let estimate = 240 + (row.item.display.avatar?.value.length ?? 0);
  if (typeof row.item.display.preview === 'string') estimate += row.item.display.preview.length;
  if (row.chatPreview) {
    estimate += 64 + row.chatPreview.name.length + (row.chatPreview.kind === 'message' ? row.chatPreview.text.length : 0);
  }
  if (row.groupMembers) {
    for (const member of row.groupMembers) {
      estimate += 80 + member.avatar.length + (member.avatarUrl?.length ?? 0) + member.name.length;
    }
  }
  return estimate;
}

function serializeDiskSnapshot(snapshot: Snapshot): string {
  let diskChatRosters: Record<string, ChatRoster> | undefined;
  if (snapshot.chatRosters) {
    diskChatRosters = {};
    for (const [realm, roster] of Object.entries(snapshot.chatRosters)) {
      let sliced = false;
      const diskItems = roster.items.map(row => {
        if (row.groupMembers && row.groupMembers.length > 5) {
          sliced = true;
          return { ...row, groupMembers: row.groupMembers.slice(0, 5) };
        }
        return row;
      });
      diskChatRosters[realm] = sliced ? { items: diskItems, ids: roster.ids } : roster;
    }
  }
  const diskView: Snapshot = diskChatRosters
    ? { ...snapshot, chatRosters: diskChatRosters }
    : snapshot;

  let estimatedChars = 128 + snapshot.home.length * 160
    + Object.keys(snapshot.read).length * 48
    + Object.keys(snapshot.readSequences ?? {}).length * 56;
  for (const rows of Object.values(snapshot.items)) {
    for (const row of rows) estimatedChars += estimateRowChars(row);
  }
  for (const roster of Object.values(diskChatRosters ?? {})) {
    estimatedChars += roster.ids.length * 40;
    for (const row of roster.items) estimatedChars += estimateRowChars(row);
  }
  if (estimatedChars <= Math.floor(MAX_CHARS * 0.85)) {
    const fast = JSON.stringify(diskView);
    if (fast.length <= MAX_CHARS) return fast;
  }

  const emptyItems: Record<string, HostedRemoteCollectionItem[]> = {};
  for (const id of Object.keys(snapshot.items)) emptyItems[id] = [];
  const emptyChatRosters: Record<string, ChatRoster> | undefined = diskChatRosters
    ? Object.fromEntries(Object.entries(diskChatRosters).map(([realm, roster]) => [realm, { items: [], ids: roster.ids }]))
    : undefined;
  const shell: Snapshot = {
    home: snapshot.home,
    items: emptyItems,
    read: snapshot.read,
    ...(snapshot.readSequences !== undefined ? { readSequences: snapshot.readSequences } : {}),
    ...(emptyChatRosters !== undefined ? { chatRosters: emptyChatRosters } : {}),
    ...(snapshot.cloudHomes !== undefined ? { cloudHomes: snapshot.cloudHomes } : {}),
  };

  type ListEntry = { kind: 'item'; id: string; rows: HostedRemoteCollectionItem[] }
    | { kind: 'chat'; realm: string; rows: HostedRemoteCollectionItem[] };
  const lists: ListEntry[] = [
    ...Object.entries(snapshot.items).map(([id, rows]) => ({ kind: 'item' as const, id, rows })),
    ...Object.entries(diskChatRosters ?? {}).map(([realm, roster]) => ({ kind: 'chat' as const, realm, rows: roster.items })),
  ];
  const remainingCounts = lists.map(list => list.rows.length);
  const candidates: Array<{ listIndex: number; row: HostedRemoteCollectionItem; len: number }> = [];
  let totalLen = JSON.stringify(shell).length;
  for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
    const rows = lists[listIndex]!.rows;
    if (rows.length > 1) totalLen += rows.length - 1;
    for (const row of rows) {
      const len = rowJsonLength(row);
      totalLen += len;
      candidates.push({ listIndex, row, len });
    }
  }
  if (totalLen <= MAX_CHARS) {
    const full = JSON.stringify(diskView);
    if (full.length <= MAX_CHARS) return full;
  }

  candidates.sort((a, b) => (a.row.item.display.lastReplyAt ?? 0) - (b.row.item.display.lastReplyAt ?? 0));
  const removed = new Set<HostedRemoteCollectionItem>();
  for (const candidate of candidates) {
    if (totalLen <= MAX_CHARS) break;
    removed.add(candidate.row);
    const comma = remainingCounts[candidate.listIndex]! > 1 ? 1 : 0;
    remainingCounts[candidate.listIndex]! -= 1;
    totalLen -= candidate.len + comma;
  }

  const trimmedItems: Record<string, HostedRemoteCollectionItem[]> = {};
  const trimmedChatRosters: Record<string, ChatRoster> | undefined = diskChatRosters ? {} : undefined;
  for (const entry of lists) {
    const kept = entry.rows.filter(row => !removed.has(row));
    if (entry.kind === 'item') trimmedItems[entry.id] = kept;
    else trimmedChatRosters![entry.realm] = { items: kept, ids: diskChatRosters![entry.realm]!.ids };
  }

  const trimmed: Snapshot = {
    home: snapshot.home,
    items: trimmedItems,
    read: snapshot.read,
    ...(snapshot.readSequences !== undefined ? { readSequences: snapshot.readSequences } : {}),
    ...(trimmedChatRosters !== undefined ? { chatRosters: trimmedChatRosters } : {}),
    ...(snapshot.cloudHomes !== undefined ? { cloudHomes: snapshot.cloudHomes } : {}),
  };

  if (totalLen <= MAX_CHARS) {
    const out = JSON.stringify(trimmed);
    if (out.length <= MAX_CHARS) return out;
    totalLen = out.length;
  }

  let remaining = totalLen - MAX_CHARS;
  const trimmedRead = { ...snapshot.read };
  const trimmedSequences = snapshot.readSequences ? { ...snapshot.readSequences } : undefined;
  const trimmedHome = [...snapshot.home];
  const trimmedCloudHomes = snapshot.cloudHomes
    ? Object.fromEntries(Object.entries(snapshot.cloudHomes).map(([realm, home]) => [
        realm,
        { ...home, actors: [...home.actors], deviceNames: [...home.deviceNames] },
      ]))
    : undefined;
  if (trimmedChatRosters) {
    for (const [realm, roster] of Object.entries(trimmedChatRosters)) {
      trimmedChatRosters[realm] = { items: roster.items, ids: [...roster.ids] };
    }
  }
  for (const map of [trimmedRead, trimmedSequences ?? {}]) for (const key of Object.keys(map)) {
    if (remaining <= 0) break;
    remaining -= JSON.stringify(key).length + JSON.stringify(map[key]).length + 2;
    delete map[key];
  }
  for (const roster of Object.values(trimmedChatRosters ?? {})) while (remaining > 0 && roster.ids.length) {
    remaining -= JSON.stringify(roster.ids.shift()).length + 1;
  }
  while (remaining > 0 && trimmedHome.length) remaining -= JSON.stringify(trimmedHome.shift()).length + 1;
  for (const home of Object.values(trimmedCloudHomes ?? {})) {
    while (remaining > 0 && home.actors.length) remaining -= JSON.stringify(home.actors.pop()).length + 1;
    while (remaining > 0 && home.deviceNames.length) remaining -= JSON.stringify(home.deviceNames.pop()).length + 1;
  }
  return JSON.stringify({
    home: trimmedHome,
    items: trimmedItems,
    read: trimmedRead,
    ...(trimmedSequences !== undefined ? { readSequences: trimmedSequences } : {}),
    ...(trimmedChatRosters !== undefined ? { chatRosters: trimmedChatRosters } : {}),
    ...(trimmedCloudHomes !== undefined ? { cloudHomes: trimmedCloudHomes } : {}),
  });
}

async function drainWriteQueue(userId: string, queue: { pending: PendingWrite[]; running: Promise<void> }): Promise<void> {
  try {
    while (queue.pending.length > 0) {
      const firstBatch = queue.pending.splice(0);
      const valid = firstBatch.filter((item) => {
        if (item.expected !== epoch) { item.resolve(); return false; }
        return true;
      });
      if (valid.length === 0) continue;
      const expected = valid[0].expected;
      const snapshot = await readRemoteResourceSnapshot(userId);
      while (queue.pending.length > 0 && queue.pending[0].expected === expected) {
        valid.push(queue.pending.shift()!);
      }
      if (expected !== epoch) {
        for (const item of valid) item.resolve();
        continue;
      }
      let changed = false;
      for (const item of valid) {
        if (item.change(snapshot)) changed = true;
      }
      if (changed || unsaved.has(userId)) {
        if (changed) emit();
        const storageKey = storageKeyForUser(userId);
        let saved = true;
        try {
          await AsyncStorage.setItem(storageKey, serializeDiskSnapshot(snapshot));
        } catch { saved = false; }
        if (expected !== epoch) {
          await AsyncStorage.removeItem(storageKey).catch(() => undefined);
          for (const item of valid) item.resolve();
          continue;
        }
        if (saved) unsaved.delete(userId); else unsaved.add(userId);
      }
      for (const item of valid) item.resolve();
    }
  } finally {
    for (const item of queue.pending.splice(0)) item.resolve();
    if (writeQueues.get(userId) === queue) writeQueues.delete(userId);
  }
}

function update(userId: string, change: (snapshot: Snapshot) => boolean): Promise<void> {
  if (!userId) return Promise.resolve();
  const expected = epoch;
  return new Promise<void>((resolve) => {
    let queue = writeQueues.get(userId);
    if (!queue) {
      const pending: PendingWrite[] = [{ expected, change, resolve }];
      const created = { pending, running: Promise.resolve() };
      writeQueues.set(userId, created);
      created.running = drainWriteQueue(userId, created);
      queue = created;
    } else {
      queue.pending.push({ expected, change, resolve });
    }
  });
}
export const cacheRemoteResourceHome = (userId: string, home: RemoteHomeCollection[]) => update(userId, (s) => {
  const next = normalizeHomeList(home);
  if (jsonValuesEqual(s.home, next)) return false;
  s.home = next;
  return true;
});
export const readCachedChatRoster = async (userId: string, realm: string): Promise<ChatRoster | null> =>
  (await readRemoteResourceSnapshot(userId)).chatRosters?.[realm] ?? null;
export const cacheChatRoster = (userId: string, realm: string, items: ChatRosterRow[], ids: Iterable<string>) => update(userId, s => {
  if (realm !== 'cn' && realm !== 'global') return false;
  const next = normalizeChatRoster({ items, ids: [...ids] });
  if (!next) return false;
  const prev = s.chatRosters?.[realm];
  if (prev && jsonValuesEqual(prev, next)) return false;
  (s.chatRosters ??= {})[realm] = next;
  return true;
});
export const hideCachedChatRooms = (userId: string, realm: string, ids: string[]) => update(userId, s => {
  const roster = s.chatRosters?.[realm];
  if (!roster) return false;
  const next = normalizeChatRoster({
    items: roster.items.filter(row => !ids.includes(row.item.ref.id)),
    ids: [...roster.ids, ...ids],
  });
  if (!next || jsonValuesEqual(roster, next)) return false;
  s.chatRosters![realm] = next;
  return true;
});
export const remoteResourceReadKey = (deviceId: string, resourceId: string) => JSON.stringify([deviceId, resourceId]);
export const cacheRemoteResourceItems = (userId: string, collectionId: string, items: HostedRemoteCollectionItem[]) => update(userId, (s) => {
  if (collectionId.length > 160 || !isMobileRemoteCollectionSupported(collectionId)) return false;
  const next = normalizeCollectionRows(collectionId, items);
  let changed = false;
  const prev = s.items[collectionId];
  if (prev === undefined || !jsonValuesEqual(prev, next)) {
    if (prev !== undefined || Object.keys(s.items).length < 32) {
      s.items[collectionId] = next;
      changed = true;
    }
  }
  for (const row of next) {
    const key = remoteResourceReadKey(row.host.deviceId, row.item.ref.id);
    if (key.length > 600) continue;
    if ((row.item.ref.kind === 'bot' || row.item.ref.kind === 'bot-group') && s.read[key] === undefined) {
      const initial = row.item.display.lastReplyAt ?? 0;
      if (Number.isFinite(initial) && initial >= 0) {
        s.read[key] = initial;
        changed = true;
      }
    }
    const hostRead = row.item.display.lastReadAt;
    if (typeof hostRead === 'number' && Number.isFinite(hostRead) && hostRead >= 0 && hostRead > (s.read[key] ?? 0)) {
      s.read[key] = hostRead;
      changed = true;
    }
  }
  if (changed) pruneRecord(s.read, MAX_READ_ENTRIES);
  return changed;
});
export const markRemoteResourceRead = (userId: string, deviceId: string, resourceId: string, at: number, sequence?: string) => update(userId, (s) => {
  const key = remoteResourceReadKey(deviceId, resourceId);
  if (key.length > 600 || isLegacyFailureReadKey(key)) return false;
  let changed = false;
  if (Number.isFinite(at) && at >= 0) {
    const prev = s.read[key];
    const nextAt = Math.max(prev ?? 0, at);
    if (prev === undefined || nextAt !== prev) {
      s.read[key] = nextAt;
      changed = true;
    }
  }
  if (validSequence(sequence)) {
    const sequences = s.readSequences ??= {};
    const prevSeq = sequences[key];
    if (prevSeq === undefined || BigInt(sequence) > BigInt(prevSeq)) {
      sequences[key] = sequence;
      changed = true;
    }
  }
  if (changed) {
    pruneRecord(s.read, MAX_READ_ENTRIES);
    if (s.readSequences) pruneRecord(s.readSequences, MAX_READ_ENTRIES);
  }
  return changed;
});
export function peekRemoteResourceReadAt(userId: string, deviceId: string, resourceId: string): number | null | undefined {
  const snapshot = snapshots.get(userId);
  const key = remoteResourceReadKey(deviceId, resourceId);
  return snapshot && (snapshot.read[key] ?? null);
}
export async function readRemoteResourceReadAt(userId: string, deviceId: string, resourceId: string): Promise<number | null> {
  const snapshot = await readRemoteResourceSnapshot(userId);
  const key = remoteResourceReadKey(deviceId, resourceId);
  return snapshot.read[key] ?? null;
}
export function isRemoteResourceUnread(userId: string, deviceId: string, resourceId: string, at?: number, sequence?: string): boolean {
  const snapshot = snapshots.get(userId);
  const key = remoteResourceReadKey(deviceId, resourceId);
  if (validSequence(sequence)) return BigInt(sequence) > BigInt(snapshot?.readSequences?.[key] ?? '0');
  const read = snapshot?.read[key];
  return at !== undefined && read !== undefined && at > read;
}
export function cachedBotIdForSession(userId: string, collectionId: string, deviceId: string, sessionId: string): string {
  const row = snapshots.get(userId)?.items[collectionId]?.find(({ host, item }) => host.deviceId === deviceId
    && item.ref.kind === 'bot' && item.links.some(({ rel, target }) => rel === 'conversation'
      && target.kind === 'session' && target.sessionId === sessionId));
  return row?.item.ref.id ?? '';
}
const NO_FOLLOWERS: readonly HostedRemoteCollectionItem[] = [];
let followIndex: { userId: string; revision: number; byTask: Map<string, HostedRemoteCollectionItem[]> } | null = null;
export function cachedTaskFollowers(userId: string, deviceId: string, sessionId: string): readonly HostedRemoteCollectionItem[] {
  if (!userId || !deviceId) return NO_FOLLOWERS;
  if (followIndex?.userId !== userId || followIndex.revision !== revision) {
    const byTask = new Map<string, HostedRemoteCollectionItem[]>();
    for (const row of snapshots.get(userId)?.items.teammates ?? []) {
      if (row.item.ref.kind !== 'bot') continue;
      for (const { rel, target } of row.item.links) {
        if (rel !== 'following' || target.kind !== 'session') continue;
        const key = JSON.stringify([row.host.deviceId, target.sessionId]);
        let list = byTask.get(key);
        if (!list) {
          list = [];
          byTask.set(key, list);
        }
        list.push(row);
      }
    }
    const name = (row: HostedRemoteCollectionItem) => resolveRemoteText(row.item.display.title);
    for (const rows of byTask.values()) rows.sort((left, right) => name(left).localeCompare(name(right)));
    followIndex = { userId, revision, byTask };
  }
  return followIndex.byTask.get(JSON.stringify([deviceId, sessionId])) ?? NO_FOLLOWERS;
}
export function cachedBotItem(userId: string, collectionId: string, deviceId: string, botId: string) {
  return snapshots.get(userId)?.items[collectionId]?.find(({ host, item }) => host.deviceId === deviceId
    && item.ref.kind === 'bot' && item.ref.id === botId)?.item ?? null;
}
export async function clearRemoteResourceCache(): Promise<void> {
  epoch += 1; snapshots.clear(); reading.clear(); unsaved.clear(); followIndex = null; emit();
  await Promise.allSettled([...writeQueues.values()].map((queue) => queue.running));
  const keys = await AsyncStorage.getAllKeys().catch(() => []);
  await AsyncStorage.multiRemove(keys.filter((key) => key.startsWith(PREFIX) || key.startsWith(LEGACY_FAILURE_READ_PREFIX))).catch(() => undefined);
}

subscribeSelfHostedRelayRoute(() => {
  epoch += 1;
  snapshots.clear();
  reading.clear();
  unsaved.clear();
  followIndex = null;
  emit();
});

export const forgetRemoteResource = (userId: string, resourceId: string) => update(userId, s => {
  let changed = false;
  for (const id of Object.keys(s.items)) {
    const filtered = s.items[id]!.filter(row => row.item.ref.id !== resourceId);
    if (filtered.length !== s.items[id]!.length) {
      s.items[id] = filtered;
      changed = true;
    }
  }
  for (const [realm, roster] of Object.entries(s.chatRosters ?? {})) {
    const filtered = roster.items.filter(row => row.item.ref.id !== resourceId);
    if (filtered.length !== roster.items.length) {
      s.chatRosters![realm] = { items: filtered, ids: roster.ids };
      changed = true;
    }
  }
  for (const map of [s.read, s.readSequences ?? {}]) for (const key of Object.keys(map)) {
    try {
      if (JSON.parse(key)[1] === resourceId) {
        delete map[key];
        changed = true;
      }
    } catch { }
  }
  return changed;
});
