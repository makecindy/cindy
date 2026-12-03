import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Survives a process restart: the native inbox keeps an unclaimed snapshot, so
 * the app cannot tell "shown but ignored" from "never seen" without this record.
 * Only a share that was actually presented to the user is ever recorded, so a
 * share that arrives while the user is still signing in never expires.
 */
const STORAGE_KEY = 'cindy.mobile.incoming-share.presented.v1';
/** Matches the share-copy retention in incomingShareCleanup.ts. */
export const INCOMING_SHARE_UNCLAIMED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 20;

interface PresentedRecord {
  firstSeenAt: number;
  presentedAt: number;
}

type PresentedRecords = Record<string, PresentedRecord>;

function isRecord(value: unknown): value is PresentedRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as { firstSeenAt?: unknown; presentedAt?: unknown };
  return typeof record.firstSeenAt === 'number' && Number.isFinite(record.firstSeenAt)
    && typeof record.presentedAt === 'number' && Number.isFinite(record.presentedAt);
}

async function readRecords(): Promise<PresentedRecords> {
  try {
    const parsed: unknown = JSON.parse(await AsyncStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const records: PresentedRecords = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (id && isRecord(value)) records[id] = value;
    }
    return records;
  } catch {
    return {};
  }
}

async function writeRecords(records: PresentedRecords): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Worst case the share stays available instead of expiring.
  }
}

export async function hasPresentedIncomingShares(): Promise<boolean> {
  return Object.keys(await readRecords()).length > 0;
}

/** Serializes every read-modify-write so a concurrent mark/forget cannot
 * overwrite the other share's record with a stale snapshot. */
let recordsUpdate: Promise<unknown> = Promise.resolve();
function updateRecords<T>(update: () => Promise<T>): Promise<T> {
  const result = recordsUpdate.then(update, update);
  recordsUpdate = result.catch(() => undefined);
  return result;
}

/** Idempotent per share: a later presentation keeps the first sighting. */
export function markIncomingSharePresented(id: string, now = Date.now()): Promise<void> {
  if (!id) return Promise.resolve();
  return updateRecords(async () => {
    const records = await readRecords();
    const existing = records[id];
    records[id] = { firstSeenAt: existing?.firstSeenAt ?? now, presentedAt: now };
    const ids = Object.keys(records);
    if (ids.length > MAX_RECORDS) {
      ids.sort((left, right) => records[left]!.presentedAt - records[right]!.presentedAt)
        .slice(0, ids.length - MAX_RECORDS)
        .forEach((stale) => { delete records[stale]; });
    }
    await writeRecords(records);
  });
}

export function forgetIncomingSharePresented(id: string): Promise<void> {
  if (!id) return Promise.resolve();
  return updateRecords(async () => {
    const records = await readRecords();
    if (!(id in records)) return;
    delete records[id];
    await writeRecords(records);
  });
}

/** True only for a share the user has already been shown and left unclaimed. */
export async function isIncomingShareExpired(id: string, now = Date.now()): Promise<boolean> {
  const record = (await readRecords())[id];
  return !!record && now - record.firstSeenAt >= INCOMING_SHARE_UNCLAIMED_TTL_MS;
}
