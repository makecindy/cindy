import { randomUUID } from 'node:crypto';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_SYNC_VALUE_MAX_BYTES,
  PROVIDER_USE_HEADER_KEY,
  applyProviderSyncIntent,
  assembleProviderUseTable,
  parseProviderListIndex,
  parseProviderSyncIntent,
  parseProviderSyncKey,
  parseProviderUseColumn,
  parseProviderUseHeader,
  providerSyncIntentKey,
  providerSyncValueBytes,
  providerUseColumnKey,
  stampProviderSyncChange,
  type ProviderListIndex,
  type ProviderSyncChange,
  type ProviderSyncIntent,
  type ProviderUseColumn,
  type ProviderUseTable,
} from '@cindy/model-providers/provider-use';
import {
  AccountPreferenceError,
  isAccountPreferenceConflict,
  type AccountPreferenceRow,
  type AccountPreferences,
} from '../account-preferences/accountPreferencesCore.js';

export const PROVIDER_SYNC_CHANGE_DEBOUNCE_MS = 2_000;
export const PROVIDER_SYNC_MAX_QUEUED_CHANGES = 256;
const MAX_WRITE_ATTEMPTS = 4;
const MAX_TRACKED_DEVICES = 64;
const READ_BATCH = 4;

export interface ProviderSyncStorage {
  load(account: string): Promise<unknown>;
  update(account: string, change: (current: unknown) => unknown): Promise<void>;
}

export interface ProviderSyncPorts {
  preferences: AccountPreferences;
  storage: ProviderSyncStorage;
  account(): string | null;
  deviceId(): string | null;
  now(): number;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface ProviderSyncSnapshot {
  phase: 'off' | 'waiting' | 'ready';
  fresh: boolean;
  unsupported: boolean;
  index: ProviderListIndex;
  table: ProviderUseTable;
  unsupportedDevices: string[];
  pending: number;
}

export type ProviderSyncRejection =
  | 'signed-out'
  | 'invalid'
  | 'unsupported'
  | 'too-large'
  | 'backlog'
  | 'storage-failed'
  | 'superseded';

export type ProviderSyncSubmitResult =
  | { status: 'saved' }
  | { status: 'queued' }
  | { status: 'rejected'; reason: ProviderSyncRejection };

export interface ProviderSync {
  start(): void;
  stop(): void;
  snapshot(): ProviderSyncSnapshot;
  subscribe(listener: () => void): () => void;
  submit(change: ProviderSyncChange): Promise<ProviderSyncSubmitResult>;
  notifyPreferenceChanged(key: string): void;
  sync(): Promise<void>;
}

interface QueuedChange {
  id: string;
  intent: ProviderSyncIntent;
}

interface StoredState {
  rows: Map<string, AccountPreferenceRow>;
  queue: QueuedChange[];
}

function emptySnapshot(): ProviderSyncSnapshot {
  return {
    phase: 'off',
    fresh: false,
    unsupported: false,
    index: { v: 1, entries: {}, order: [] },
    table: { devices: {}, deviceDefaults: {}, cells: {} },
    unsupportedDevices: [],
    pending: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTableKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  const kind = parseProviderSyncKey(key)?.kind;
  return kind === 'index' || kind === 'use-header' || kind === 'use-column';
}

function writeRank(key: string): number {
  const kind = parseProviderSyncKey(key)?.kind;
  return kind === 'use-column' ? 0 : kind === 'use-header' ? 1 : 2;
}

function outgrows(before: unknown, after: unknown): boolean {
  const size = providerSyncValueBytes(after);
  return size > PROVIDER_SYNC_VALUE_MAX_BYTES && size > providerSyncValueBytes(before);
}

function parseStored(raw: unknown): StoredState {
  const rows = new Map<string, AccountPreferenceRow>();
  const queue: QueuedChange[] = [];
  if (!isRecord(raw) || raw.v !== 1) return { rows, queue };
  if (isRecord(raw.rows)) {
    for (const [key, row] of Object.entries(raw.rows)) {
      if (rows.size >= MAX_TRACKED_DEVICES + 2) break;
      if (!isTableKey(key) || !isRecord(row) || typeof row.revision !== 'number') continue;
      rows.set(key, { value: row.value ?? null, revision: row.revision });
    }
  }
  if (Array.isArray(raw.queue)) {
    for (const item of raw.queue) {
      if (queue.length >= PROVIDER_SYNC_MAX_QUEUED_CHANGES) break;
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue;
      const intent = parseProviderSyncIntent(item.intent);
      if (intent) queue.push({ id: item.id, intent });
    }
  }
  return { rows, queue };
}

function isNewerStored(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.v === 'number' && raw.v > 1;
}

function storedChangeId(item: unknown): string | null {
  return isRecord(item) && typeof item.id === 'string' && item.id !== '' ? item.id : null;
}

interface QueueMerge {
  queue: unknown[];
  written: string[];
  refused: string[];
}

function mergeStoredQueue(
  disk: readonly unknown[],
  mine: readonly QueuedChange[],
  finished: ReadonlySet<string>,
  stored: ReadonlySet<string>,
): QueueMerge {
  const own = new Set(mine.map((item) => item.id));
  const onDisk = new Set<string>();
  const others: unknown[] = [];
  for (const item of disk) {
    const id = storedChangeId(item);
    if (id === null || onDisk.has(id)) continue;
    onDisk.add(id);
    if (!own.has(id) && !finished.has(id)) others.push(item);
  }
  let room = PROVIDER_SYNC_MAX_QUEUED_CHANGES - others.length - mine.filter((item) => onDisk.has(item.id)).length;
  const kept: QueuedChange[] = [];
  const refused: string[] = [];
  for (const item of mine) {
    if (onDisk.has(item.id)) {
      kept.push(item);
    } else if (room > 0) {
      room -= 1;
      kept.push(item);
    } else if (!stored.has(item.id)) {
      refused.push(item.id);
    }
  }
  return { queue: [...others, ...kept], written: kept.map((item) => item.id), refused };
}

function errorCode(error: unknown): string {
  if (error instanceof AccountPreferenceError) return error.code;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError' ? 'REQUEST_TIMEOUT' : 'UNREACHABLE';
}

export function createProviderSync(ports: ProviderSyncPorts): ProviderSync {
  let started = false;
  let epoch = 0;
  let account: string | null = null;
  let rows = new Map<string, AccountPreferenceRow>();
  let fresh = new Set<string>();
  let fullyRead = false;
  let queue: QueuedChange[] = [];
  let stored = new Set<string>();
  let finished = new Set<string>();
  let unsaved = false;
  let loaded: Promise<void> = Promise.resolve();
  let cached: ProviderSyncSnapshot | null = null;
  let refreshing: Promise<void> | null = null;
  let flushing: Promise<void> | null = null;
  let flushAgain = false;
  let persisting: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const reading = new Map<string, Promise<void>>();
  const waiting = new Set<string>();
  const rejections = new Map<string, ProviderSyncRejection>();
  const unstored = new Map<string, 'backlog' | 'storage-failed'>();

  function emit(): void {
    cached = null;
    for (const listener of [...listeners]) {
      try { listener(); } catch { ports.log.warn('provider sync listener failed'); }
    }
  }

  function reset(): void {
    epoch += 1;
    rows = new Map();
    fresh = new Set();
    fullyRead = false;
    queue = [];
    stored = new Set();
    finished = new Set();
    unsaved = false;
    loaded = Promise.resolve();
    refreshing = null;
    flushing = null;
    flushAgain = false;
    persisting = null;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    reading.clear();
    rejections.clear();
    unstored.clear();
  }

  function adopt(): boolean {
    const now = started ? ports.account() : null;
    if (now === account) return account !== null;
    reset();
    account = now;
    if (account !== null) {
      loaded = loadStored(account, epoch);
      void refresh().then(() => flush());
    }
    emit();
    return account !== null;
  }

  function current(at: number): boolean {
    adopt();
    return at === epoch;
  }

  function guard(at: number): () => void {
    return () => {
      if (!current(at)) throw new AccountPreferenceError('ACCOUNT_CHANGED');
    };
  }

  async function loadStored(owner: string, at: number): Promise<void> {
    let raw: unknown = null;
    try {
      raw = await ports.storage.load(owner);
    } catch {
      if (at === epoch) ports.log.warn('provider sync cache unreadable');
    }
    if (!current(at)) return;
    const state = parseStored(raw);
    if (state.rows.size === 0 && state.queue.length === 0) return;
    rows = state.rows;
    queue = state.queue;
    stored = new Set(queue.map((item) => item.id));
    emit();
  }

  function mergedValue(key: string): unknown {
    let value = rows.get(key)?.value ?? null;
    for (const item of queue) {
      if (providerSyncIntentKey(item.intent) !== key) continue;
      const result = applyProviderSyncIntent(value, item.intent, ports.now());
      if (result.status === 'changed') value = result.value;
    }
    return value;
  }

  function trackedColumnKeys(): string[] {
    const keys = new Set<string>();
    const self = ports.deviceId();
    if (self) keys.add(providerUseColumnKey(self));
    for (const item of queue) {
      const key = providerSyncIntentKey(item.intent);
      if (parseProviderSyncKey(key)?.kind === 'use-column') keys.add(key);
    }
    const header = parseProviderUseHeader(mergedValue(PROVIDER_USE_HEADER_KEY));
    if (header.status === 'ok') {
      for (const deviceId of Object.keys(header.value.devices)) keys.add(providerUseColumnKey(deviceId));
    }
    return [...keys].filter(isTableKey).slice(0, MAX_TRACKED_DEVICES);
  }

  function buildSnapshot(): ProviderSyncSnapshot {
    if (account === null) return emptySnapshot();
    const pending = queue.length;
    const index = parseProviderListIndex(mergedValue(PROVIDER_LIST_INDEX_KEY));
    const header = parseProviderUseHeader(mergedValue(PROVIDER_USE_HEADER_KEY));
    if (index.status !== 'ok' || header.status !== 'ok') {
      return { ...emptySnapshot(), phase: 'ready', fresh: fullyRead, unsupported: true, pending };
    }
    const columns: Record<string, ProviderUseColumn> = {};
    const unsupportedDevices: string[] = [];
    for (const deviceId of Object.keys(header.value.devices)) {
      const column = parseProviderUseColumn(deviceId, mergedValue(providerUseColumnKey(deviceId)));
      if (column.status === 'ok') columns[deviceId] = column.value;
      else unsupportedDevices.push(deviceId);
    }
    return {
      phase: fullyRead || rows.size > 0 || pending > 0 ? 'ready' : 'waiting',
      fresh: fullyRead,
      unsupported: false,
      index: index.value,
      table: assembleProviderUseTable(header.value, columns),
      unsupportedDevices,
      pending,
    };
  }

  function acceptRow(key: string, row: AccountPreferenceRow): boolean {
    const known = rows.get(key);
    const newer = !known || (fresh.has(key) ? row.revision > known.revision : row.revision !== known.revision);
    fresh.add(key);
    if (!newer) return false;
    rows.set(key, row);
    unsaved = true;
    return true;
  }

  function readRow(key: string): Promise<void> {
    const running = reading.get(key);
    if (running) return running;
    const at = epoch;
    const task = (async () => {
      const row = await ports.preferences.read(key, guard(at));
      if (current(at) && acceptRow(key, row)) emit();
    })().finally(() => {
      if (reading.get(key) === task) reading.delete(key);
    });
    if (at === epoch) reading.set(key, task);
    return task;
  }

  async function readRows(keys: readonly string[]): Promise<void> {
    for (let at = 0; at < keys.length; at += READ_BATCH) {
      await Promise.all(keys.slice(at, at + READ_BATCH).map((key) => readRow(key)));
    }
  }

  async function readNow(key: string, at: number): Promise<void> {
    await reading.get(key)?.catch(() => undefined);
    if (current(at)) await readRow(key);
  }

  function refresh(): Promise<void> {
    if (refreshing) return refreshing;
    const at = epoch;
    const task = (async () => {
      await loaded;
      if (!current(at)) return;
      try {
        await readRows([PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY]);
        if (!current(at)) return;
        const columns = trackedColumnKeys();
        await readRows(columns);
        if (!current(at)) return;
        const tracked = new Set([PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY, ...columns, ...trackedColumnKeys()]);
        for (const key of [...rows.keys()]) {
          if (tracked.has(key)) continue;
          rows.delete(key);
          fresh.delete(key);
          unsaved = true;
        }
        if (!fullyRead) {
          fullyRead = true;
          emit();
        }
      } catch (error) {
        if (current(at)) ports.log.warn('provider sync read failed', { code: errorCode(error) });
      } finally {
        if (at === epoch) void persist();
      }
    })().finally(() => {
      if (refreshing === task) refreshing = null;
    });
    if (at === epoch) refreshing = task;
    return task;
  }

  async function rereadChanged(key: string, at: number): Promise<void> {
    try {
      await loaded;
      if (!current(at)) return;
      await readNow(key, at);
      if (!current(at)) return;
      if (key === PROVIDER_USE_HEADER_KEY) await readRows(trackedColumnKeys().filter((column) => !fresh.has(column)));
    } catch (error) {
      if (current(at)) ports.log.warn('provider sync read failed', { code: errorCode(error) });
      if (at === epoch) void persist();
      return;
    }
    if (current(at)) await flush();
  }

  function applyQueued(value: unknown, items: readonly QueuedChange[], fit: boolean) {
    let next = value;
    let dirty = false;
    const dropped: Array<{ id: string; reason: ProviderSyncRejection }> = [];
    for (const item of items) {
      const result = applyProviderSyncIntent(next, item.intent, ports.now());
      if (result.status === 'unchanged') continue;
      if (result.status !== 'changed') {
        dropped.push({ id: item.id, reason: result.status });
      } else if (fit && outgrows(next, result.value)) {
        dropped.push({ id: item.id, reason: 'too-large' });
      } else {
        next = result.value;
        dirty = true;
      }
    }
    return { value: next, dirty, dropped };
  }

  async function flushKey(key: string, at: number): Promise<boolean> {
    const record = parseProviderSyncKey(key)?.kind;
    const asked = new Set<string>();
    let conflicts = 0;
    while (conflicts < MAX_WRITE_ATTEMPTS) {
      try {
        if (!fresh.has(key)) await readRow(key);
        if (!current(at)) return false;
        const pending = queue.filter((item) => providerSyncIntentKey(item.intent) === key);
        if (pending.length === 0) return true;
        const row = rows.get(key) ?? { value: null, revision: 0 };
        let batch = applyQueued(row.value, pending, false);
        if (batch.dirty && outgrows(row.value, batch.value)) batch = applyQueued(row.value, pending, true);
        if (batch.dirty) {
          const revision = await ports.preferences.write(key, batch.value, row.revision, guard(at));
          if (!current(at)) return false;
          acceptRow(key, { value: batch.value, revision });
        } else if (pending.some((item) => !asked.has(item.id))) {
          for (const item of pending) asked.add(item.id);
          await readNow(key, at);
          if (!current(at)) return false;
          continue;
        }
        if (batch.dropped.length > 0) {
          const failed = batch.dropped.filter(({ reason }) => reason !== 'superseded');
          const lost = batch.dropped.length - failed.length;
          if (failed.length > 0) ports.log.warn('provider sync changes dropped', { record, count: failed.length, reason: failed[0]?.reason });
          if (lost > 0) ports.log.info('provider sync changes superseded', { record, count: lost });
          for (const { id, reason } of batch.dropped) {
            if (waiting.has(id)) rejections.set(id, reason);
          }
        }
        const done = new Set(pending.map((item) => item.id));
        queue = queue.filter((item) => !done.has(item.id));
        for (const id of done) {
          finished.add(id);
          stored.delete(id);
        }
        unsaved = true;
        emit();
        return true;
      } catch (error) {
        if (!current(at)) return false;
        if (isAccountPreferenceConflict(error)) {
          fresh.delete(key);
          conflicts += 1;
          continue;
        }
        ports.log.warn('provider sync send failed', { record, code: errorCode(error) });
        return false;
      }
    }
    ports.log.warn('provider sync send kept conflicting', { record });
    return false;
  }

  function flush(): Promise<void> {
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    const at = epoch;
    const task = (async () => {
      await loaded;
      if (!current(at)) return;
      try {
        do {
          flushAgain = false;
          const keys = [...new Set(queue.map((item) => providerSyncIntentKey(item.intent)))]
            .sort((a, b) => writeRank(a) - writeRank(b));
          for (const key of keys) {
            if (!current(at) || !(await flushKey(key, at))) return;
          }
        } while (flushAgain && current(at));
      } finally {
        if (at === epoch) void persist();
      }
    })().finally(() => {
      if (flushing === task) flushing = null;
    });
    if (at === epoch) flushing = task;
    return task;
  }

  function persist(): Promise<void> {
    if (persisting) return persisting;
    if (!unsaved || account === null) return Promise.resolve();
    const at = epoch;
    const owner = account;
    const task = (async () => {
      while (unsaved && at === epoch) {
        unsaved = false;
        const tracked = new Set([PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY, ...trackedColumnKeys()]);
        const prune = fresh.has(PROVIDER_USE_HEADER_KEY);
        const mine = {
          rows: [...rows].filter(([key]) => fresh.has(key)),
          queue: [...queue],
          finished: new Set(finished),
          stored: new Set(stored),
        };
        const result: { merge?: QueueMerge } = {};
        try {
          await ports.storage.update(owner, (raw) => {
            if (isNewerStored(raw)) throw new Error('provider sync cache was written by a newer version');
            const disk = parseStored(raw);
            for (const [key, row] of mine.rows) disk.rows.set(key, row);
            const merge = mergeStoredQueue(
              isRecord(raw) && Array.isArray(raw.queue) ? raw.queue : [], mine.queue, mine.finished, mine.stored,
            );
            result.merge = merge;
            return {
              v: 1,
              rows: Object.fromEntries([...disk.rows].filter(([key]) => !prune || tracked.has(key))),
              queue: merge.queue,
            };
          });
        } catch {
          if (at !== epoch) return;
          unsaved = true;
          for (const item of mine.queue) {
            if (waiting.has(item.id) && !stored.has(item.id)) unstored.set(item.id, 'storage-failed');
          }
          ports.log.warn('provider sync cache write failed');
          return;
        }
        if (at !== epoch || !result.merge) return;
        for (const id of mine.finished) finished.delete(id);
        const live = new Set(queue.map((item) => item.id));
        for (const id of result.merge.written) {
          unstored.delete(id);
          if (live.has(id)) stored.add(id);
        }
        for (const id of result.merge.refused) {
          if (waiting.has(id)) unstored.set(id, 'backlog');
        }
      }
    })().finally(() => {
      if (persisting === task) persisting = null;
    });
    if (at === epoch) persisting = task;
    return task;
  }

  async function submit(change: ProviderSyncChange): Promise<ProviderSyncSubmitResult> {
    const rejected = (reason: ProviderSyncRejection): ProviderSyncSubmitResult => ({ status: 'rejected', reason });
    if (!adopt()) return rejected('signed-out');
    const at = epoch;
    await loaded;
    const deviceId = ports.deviceId();
    if (!current(at) || !deviceId) return rejected('signed-out');
    const key: unknown = providerSyncIntentKey(change);
    if (!isTableKey(key)) return rejected('invalid');
    const value = mergedValue(key);
    const intent = stampProviderSyncChange(change, { at: ports.now(), deviceId, raw: value });
    if (!intent) return rejected('invalid');
    const result = applyProviderSyncIntent(value, intent, ports.now());
    if (result.status !== 'changed' && result.status !== 'unchanged') return rejected(result.status);
    if (result.status === 'changed' && outgrows(value, result.value)) return rejected('too-large');
    if (queue.length >= PROVIDER_SYNC_MAX_QUEUED_CHANGES) return rejected('backlog');
    const id = randomUUID();
    queue.push({ id, intent });
    unsaved = true;
    waiting.add(id);
    try {
      emit();
      await persist();
      await flush();
      let retried = false;
      for (;;) {
        if (!current(at)) return rejected('signed-out');
        const reason = rejections.get(id);
        if (reason) return rejected(reason);
        if (!queue.some((item) => item.id === id)) return { status: 'saved' };
        if (stored.has(id)) return { status: 'queued' };
        if (flushing) {
          await flushing;
        } else if (persisting) {
          await persisting;
        } else if (!retried && unstored.get(id) !== 'backlog') {
          retried = true;
          unsaved = true;
          await persist();
        } else {
          queue = queue.filter((item) => item.id !== id);
          emit();
          return rejected(unstored.get(id) ?? 'storage-failed');
        }
      }
    } finally {
      waiting.delete(id);
      rejections.delete(id);
      unstored.delete(id);
    }
  }

  function notifyPreferenceChanged(key: string): void {
    if (!isTableKey(key) || !adopt()) return;
    if (parseProviderSyncKey(key)?.kind === 'use-column' && !trackedColumnKeys().includes(key)) return;
    if (timers.has(key)) return;
    const at = epoch;
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (current(at)) void rereadChanged(key, at);
    }, PROVIDER_SYNC_CHANGE_DEBOUNCE_MS));
  }

  return {
    start() {
      started = true;
      adopt();
    },
    stop() {
      started = false;
      adopt();
    },
    snapshot() {
      adopt();
      return (cached ??= buildSnapshot());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    submit,
    notifyPreferenceChanged,
    async sync() {
      if (!adopt()) return;
      await refresh();
      await flush();
    },
  };
}
