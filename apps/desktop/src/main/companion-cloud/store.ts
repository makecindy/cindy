import { createHash } from 'node:crypto';
import { canonicalJson } from './uploader.js';
import { chatRejection, type CompanionApi } from './types.js';

export type CompanionRow = { key: string; value: unknown; revision: number; fromStore?: true; prefRevision?: number };

export interface CompanionCloudKeyVersion {
  prefRevision: number;
  storeRevision: number;
}

export function storedValueHash(value: unknown, prefRevision: number) {
  return createHash('sha256').update(`${prefRevision}\n${canonicalJson(value)}`).digest('hex');
}

interface StoredValue { companionStore: 1; prefRevision: number; value: unknown }
const wrap = (value: unknown, prefRevision: number): StoredValue => ({ companionStore: 1, prefRevision, value });
function unwrap(stored: unknown): { value: unknown; prefRevision?: number } {
  const candidate = stored as Partial<StoredValue> | null;
  return candidate && typeof candidate === 'object' && candidate.companionStore === 1 && typeof candidate.prefRevision === 'number'
    ? { value: candidate.value, prefRevision: candidate.prefRevision } : { value: stored };
}
export const PREFERENCE_VALUE_MAX_BYTES = 60 * 1024;
export const PREFERENCE_KEY_MAX_LENGTH = 160;
export const STORE_INLINE_MAX_BYTES = 190 * 1024;
export const STORE_KEY_MAX_LENGTH = 300;
export const STORE_OFF_RETRY_MS = 10 * 60_000;

export interface CompanionStoreTransfer {
  putBlob: (url: string, type: string, bytes: Buffer) => Promise<void>;
  getBlob: (url: string, size: number) => Promise<Buffer>;
}

interface StoreEntry { key: string; revision: number; cursor: string; hash: string; size: number; deleted: boolean; value?: unknown; blob?: true }

export function preferenceFits(key: string, json: string) {
  return key.length <= PREFERENCE_KEY_MAX_LENGTH && Buffer.byteLength(json) <= PREFERENCE_VALUE_MAX_BYTES;
}

function assertPreferenceRows(rows: unknown): CompanionRow[] {
  if (!Array.isArray(rows)) throw new Error('PREFERENCES_RESPONSE_INVALID');
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('PREFERENCES_RESPONSE_INVALID');
    }
    const candidate = row as { key?: unknown; revision?: unknown };
    if (typeof candidate.key !== 'string' || candidate.key.length === 0
      || typeof candidate.revision !== 'number' || !Number.isSafeInteger(candidate.revision) || candidate.revision < 0) {
      throw new Error('PREFERENCES_RESPONSE_INVALID');
    }
  }
  return rows as CompanionRow[];
}

export async function readPreference(api: CompanionApi, actorId: string | undefined, key: string): Promise<CompanionRow | undefined> {
  const rows = assertPreferenceRows(await api<unknown>(`/preferences?key=${encodeURIComponent(key)}`, 'GET', undefined, actorId));
  return rows.find(row => row.key === key);
}

export async function readPreferences(api: CompanionApi, actorId: string): Promise<CompanionRow[]> {
  return assertPreferenceRows(await api<unknown>('/preferences', 'GET', undefined, actorId));
}

export type CompanionStore = ReturnType<typeof createCompanionStore>;

class CompanionStoreCursorError extends Error {
  constructor() { super('COMPANION_STORE_CURSOR_INVALID'); }
}

function nextStoreCursor(page: { cursor: unknown; hasMore: boolean }, seen: Set<string>): string | null {
  if (!page.hasMore) return null;
  const { cursor } = page;
  if (typeof cursor !== 'string' || cursor.length === 0 || seen.has(cursor)) throw new CompanionStoreCursorError();
  seen.add(cursor);
  return cursor;
}

export function createCompanionStore(api: CompanionApi, options: { enabled: () => boolean; transfer?: CompanionStoreTransfer }) {
  let offUntil = 0;
  const active = () => Date.now() >= offUntil && options.enabled();
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try { return await run(); } catch (error) {
      if (chatRejection(error, 404, 'COMPANION_STORE_DISABLED') || chatRejection(error, 404, 'NOT_FOUND')) offUntil = Date.now() + STORE_OFF_RETRY_MS;
      throw error;
    }
  };

  async function page(actorId: string, after: string, values: boolean, request = api) {
    return guard(() => request<{ entries: StoreEntry[]; cursor: string; hasMore: boolean }>(
      `/companion-store/changes?after=${after}&limit=200${values ? '&values=1' : ''}`, 'GET', undefined, actorId));
  }

  async function blobValue(actorId: string, entry: StoreEntry): Promise<{ value: unknown; prefRevision?: number }> {
    if (!options.transfer) throw new Error('MEDIA_STORAGE_UNAVAILABLE');
    const meta = await guard(() => api<{ url: string; size: number; hash: string }>(`/companion-store/blob?key=${encodeURIComponent(entry.key)}`, 'GET', undefined, actorId));
    const bytes = await options.transfer.getBlob(meta.url, meta.size);
    if (createHash('sha256').update(bytes).digest('hex') !== meta.hash) throw new Error('COMPANION_BLOB_MISMATCH');
    return unwrap(JSON.parse(bytes.toString('utf8')));
  }
  const inline = (entry: StoreEntry) => unwrap(entry.value);

  return {
    active,
    supported: options.enabled,
    retryNow() { offUntil = 0; },
    async revisions(actorId: string, request = api): Promise<Map<string, { revision: number; hash: string }>> {
      const out = new Map<string, { revision: number; hash: string }>();
      let after = '0';
      const seen = new Set([after]);
      for (;;) {
        const result = await page(actorId, after, false, request);
        const next = nextStoreCursor(result, seen);
        for (const entry of result.entries) out.set(entry.key, { revision: entry.revision, hash: entry.hash });
        if (next === null) return out;
        after = next;
      }
    },
    async values(actorId: string): Promise<CompanionRow[]> {
      const rows: CompanionRow[] = [];
      let after = '0';
      const seen = new Set([after]);
      for (;;) {
        const result = await page(actorId, after, true);
        const next = nextStoreCursor(result, seen);
        for (const entry of result.entries) {
          const stored = entry.deleted ? { value: null } : entry.blob ? await blobValue(actorId, entry) : inline(entry);
          rows.push({ key: entry.key, revision: entry.revision, ...stored });
        }
        if (next === null) return rows;
        after = next;
      }
    },
    async entry(actorId: string, key: string) {
      const entry = await guard(() => api<StoreEntry>(`/companion-store/entry?key=${encodeURIComponent(key)}`, 'GET', undefined, actorId));
      return entry && !entry.deleted && !entry.blob ? { ...entry, ...inline(entry) } : entry;
    },
    async write(actorId: string, key: string, raw: unknown, expectedRevision: number, prefRevision = 0, request = api): Promise<number> {
      const value = raw === null ? null : wrap(raw, prefRevision);
      const json = canonicalJson(value);
      const operation = createHash('sha256').update(`${key}\n${expectedRevision}\n${json}`).digest('hex').slice(0, 48);
      if (value === null || Buffer.byteLength(json) <= STORE_INLINE_MAX_BYTES) {
        const result = await guard(() => request<{ revision: number }>('/companion-store/entry', 'POST',
          { operationId: `cstore:${operation}`, key, expectedRevision, value }, actorId));
        return result.revision;
      }
      if (!options.transfer) throw new Error('MEDIA_STORAGE_UNAVAILABLE');
      const bytes = Buffer.from(json, 'utf8');
      const hash = createHash('sha256').update(bytes).digest('hex');
      const prepared = await guard(() => request<{ uploadId: string; uploadUrl: string }>('/companion-store/blob', 'POST',
        { operationId: `cblob:${operation}`, key, expectedRevision, hash, size: bytes.length, type: 'application/json' }, actorId));
      await options.transfer.putBlob(prepared.uploadUrl, 'application/json', bytes);
      const done = await guard(() => request<{ revision: number }>('/companion-store/blob/complete', 'POST',
        { operationId: `cseal:${prepared.uploadId}`, uploadId: prepared.uploadId }, actorId));
      return done.revision;
    },
    blobHash: (value: unknown, prefRevision = 0) => createHash('sha256').update(canonicalJson(wrap(value, prefRevision)), 'utf8').digest('hex'),
    async valueOf(actorId: string, key: string, includeDeleted = false): Promise<CompanionRow | undefined> {
      const entry = await guard(() => api<StoreEntry>(`/companion-store/entry?key=${encodeURIComponent(key)}`, 'GET', undefined, actorId));
      if (!entry || entry.revision === 0) return undefined;
      if (entry.deleted) return includeDeleted ? { key, revision: entry.revision, value: null, fromStore: true } : undefined;
      return { key, revision: entry.revision, ...(entry.blob ? await blobValue(actorId, entry) : inline(entry)), fromStore: true };
    },
  };
}

export async function readCompanionValue(api: CompanionApi, store: CompanionStore | undefined, actorId: string, key: string,
  options: { probe?: boolean } = {}): Promise<CompanionRow | undefined> {
  const row = await readPreference(api, actorId, key);
  if (!row && options.probe) store?.retryNow();
  if (row || !store?.active()) return row;
  try { return await store.valueOf(actorId, key); } catch (error) {
    if (!store.active()) return undefined;
    throw error;
  }
}

function storeRowWins(row: CompanionRow, prefRevision: number | undefined): boolean {
  if (prefRevision === undefined) return true;
  if (preferenceFits(row.key, canonicalJson(row.value))) return false;
  return row.prefRevision === undefined || prefRevision <= row.prefRevision;
}

export async function readCompanionRestoreValue(api: CompanionApi, store: CompanionStore | undefined, actorId: string, key: string): Promise<CompanionRow | undefined> {
  return (await readCompanionRestoreSnapshot(api, store, actorId, key)).source;
}

export async function readCompanionRestoreSnapshot(api: CompanionApi, store: CompanionStore | undefined, actorId: string, key: string, probe = true) {
  if (probe) store?.retryNow();
  let stored: CompanionRow | undefined;
  if (store?.active()) {
    try { stored = await store.valueOf(actorId, key, true); }
    catch (error) { if (store.active()) throw error; }
  }
  const row = await readPreference(api, actorId, key);
  const source = stored && stored.value !== null && storeRowWins(stored, row?.revision) ? stored : row;
  return { source, prefRevision: row?.revision ?? 0, storeRevision: stored?.revision ?? 0 };
}

export async function readCompanionKeyVersions(
  api: CompanionApi,
  store: CompanionStore | undefined,
  actorId: string,
  keys: readonly string[],
): Promise<Map<string, CompanionCloudKeyVersion>> {
  let storeRevs = new Map<string, { revision: number; hash: string }>();
  if (store?.active()) {
    try { storeRevs = await store.revisions(actorId, api); } catch (error) {
      if (error instanceof CompanionStoreCursorError || store.active()) throw error;
    }
  }
  const out = new Map<string, CompanionCloudKeyVersion>();
  for (const key of keys) {
    const pref = await readPreference(api, actorId, key);
    out.set(key, {
      prefRevision: pref?.revision ?? 0,
      storeRevision: storeRevs.get(key)?.revision ?? 0,
    });
  }
  return out;
}

export async function readCompanionRowsWithVersions(
  api: CompanionApi,
  store: CompanionStore | undefined,
  actorId: string,
): Promise<{ rows: CompanionRow[]; versions: Map<string, CompanionCloudKeyVersion> }> {
  store?.retryNow();
  const fromPrefsOnly = async () => {
    const rows = await readPreferences(api, actorId);
    const versions = new Map<string, CompanionCloudKeyVersion>();
    for (const row of rows) versions.set(row.key, { prefRevision: row.revision, storeRevision: 0 });
    return { rows, versions };
  };
  if (!store?.active()) return fromPrefsOnly();
  let stored: CompanionRow[];
  try { stored = await store.values(actorId); } catch (error) {
    if (error instanceof CompanionStoreCursorError || store.active()) throw error;
    return fromPrefsOnly();
  }
  const rows = await readPreferences(api, actorId);
  const prefRevisions = new Map(rows.map(row => [row.key, row.revision]));
  const storeRevisions = new Map(stored.map(row => [row.key, row.revision]));
  const versions = new Map<string, CompanionCloudKeyVersion>();
  for (const key of new Set([...prefRevisions.keys(), ...storeRevisions.keys()])) {
    versions.set(key, {
      prefRevision: prefRevisions.get(key) ?? 0,
      storeRevision: storeRevisions.get(key) ?? 0,
    });
  }
  const extra = stored.filter(row => storeRowWins(row, prefRevisions.get(row.key)))
    .map(row => ({ ...row, fromStore: true as const }));
  const replaced = new Set(extra.map(row => row.key));
  return { rows: [...rows.filter(row => !replaced.has(row.key)), ...extra], versions };
}

export async function readCompanionRows(api: CompanionApi, store: CompanionStore | undefined, actorId: string): Promise<CompanionRow[]> {
  return (await readCompanionRowsWithVersions(api, store, actorId)).rows;
}
