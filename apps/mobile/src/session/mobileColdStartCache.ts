import { PROVIDER_METADATA_TRUST_MS, readProviderMetadataContinuity } from '@cindy/device-link';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { coldStartDeviceId, coldStartProjections, type ColdStartKind, type ColdStartValues } from './coldStartProjection';
import { utf8ByteLength } from './utf8ByteLength';

export const LAST_SESSION_WINDOW_MS = 24 * 60 * 60_000;
const PREFIX = 'xdt.mobileColdStart.v1.';
const MAX_ROWS = 48;
const MAX_ROW_BYTES = 128 * 1024;
const MAX_BYTES = 512 * 1024;
const WRITE_DELAY = 400;
const digest = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
export const coldStartRelayKey = (relay: { relayId: string; baseUrl: string } | null) =>
  relay ? digest(JSON.stringify([relay.relayId, relay.baseUrl])) : 'official';

interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}
interface Row {
  kind: ColdStartKind;
  id: string;
  expiresAt: number;
  value: ColdStartValues[ColdStartKind];
}
const rowKey = (kind: ColdStartKind, id: string) => kind + ' ' + id;
function retainAfterExpiry(kind: ColdStartKind): boolean {
  return kind === 'defaults' || kind === 'directories' || kind === 'favorites';
}
function validId(kind: ColdStartKind, id: unknown): id is string {
  if (kind === 'route') return id === 'last';
  if (kind === 'capabilities' && typeof id === 'string') {
    const [device, agent, extra] = id.split(' ');
    return coldStartDeviceId(device) && ['codex', 'claude-code', 'pi'].includes(agent) && extra === undefined;
  }
  if (kind === 'controlledPluginEngines' && typeof id === 'string') {
    const [host, agent, extra] = id.split(' ');
    return coldStartDeviceId(host) && coldStartDeviceId(agent) && extra === undefined;
  }
  return coldStartDeviceId(id);
}
function project(kind: ColdStartKind, id: string, value: unknown, expiresAt: number, accountKey: string, stored = false): Row | null {
  const now = Date.now();
  const ttl = kind === 'route' ? LAST_SESSION_WINDOW_MS : PROVIDER_METADATA_TRUST_MS;
  if (!Object.hasOwn(coldStartProjections, kind) || !validId(kind, id)
    || !Number.isFinite(expiresAt) || expiresAt <= 0 || (!retainAfterExpiry(kind) && expiresAt <= now) || expiresAt > now + ttl) return null;
  const safe = kind === 'providers'
    ? coldStartProjections.providers(value, stored)
    : kind === 'providerShares'
      ? coldStartProjections.providerShares(value, stored)
      : coldStartProjections[kind](value);
  if (!safe) return null;
  if ('viewedAt' in safe && (safe.accountKey !== accountKey || safe.viewedAt + ttl !== expiresAt)) return null;
  const row = { kind, id, expiresAt, value: safe };
  return utf8ByteLength(JSON.stringify(row)) <= MAX_ROW_BYTES ? row : null;
}

interface Scope {
  accountKey: string;
  relayKey: string;
  key: string;
  rows: Map<string, Row>;
  touched: Set<string>;
  hydrated: boolean;
  dirty: boolean;
  writeQueued: boolean;
  readFailed: boolean;
}
let storage: Storage | undefined;
let active: Scope | null = null;
let queue = Promise.resolve();
let revision = 0;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let writeTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
function notify() { revision++; for (const listener of listeners) listener(); }
let activeRelayKey = 'official';
let relayRouteGeneration = 0;
const relayRouteListeners = new Set<() => void>();
export function setColdStartRelayRoute(relayKey: string, nextGeneration: number): void {
  if (activeRelayKey === relayKey && relayRouteGeneration === nextGeneration) return;
  activeRelayKey = relayKey;
  relayRouteGeneration = nextGeneration;
  for (const listener of relayRouteListeners) listener();
}
export function getColdStartRelayKey(): string { return activeRelayKey; }
export function getColdStartRelayGeneration(): number { return relayRouteGeneration; }
export function subscribeColdStartRelayRoute(listener: () => void): () => void {
  relayRouteListeners.add(listener);
  return () => { relayRouteListeners.delete(listener); };
}

export const getColdStartRevision = () => revision;
export function subscribeColdStart(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const getColdStartScope = () => active;
export function installColdStartStorage(port: Storage) { storage = port; }

function enqueue(work: () => Promise<void>) {
  queue = queue.then(work).catch(() => undefined);
  return queue;
}
function armExpiry(scope: Scope) {
  clearTimeout(expiryTimer);
  const deadline = Math.min(...Array.from(scope.rows.values(), r => retainAfterExpiry(r.kind) ? Infinity : r.expiresAt));
  if (!Number.isFinite(deadline)) return;
  expiryTimer = setTimeout(() => {
    if (active !== scope) return;
    for (const [key, row] of scope.rows) if (!retainAfterExpiry(row.kind) && row.expiresAt <= Date.now()) scope.rows.delete(key);
    armExpiry(scope);
    notify();
    scheduleWrite(scope);
  }, Math.max(0, deadline - Date.now()));
}

function boundedRows(scope: Scope) {
  let size = 240;
  const result: Row[] = [];
  for (const row of [...scope.rows.values()].sort((a, b) =>
    Number(b.kind === 'route') - Number(a.kind === 'route') || Number(b.kind === 'defaults') - Number(a.kind === 'defaults') || b.expiresAt - a.expiresAt)) {
    const bytes = utf8ByteLength(JSON.stringify(row)) + 1;
    if ((!retainAfterExpiry(row.kind) && row.expiresAt <= Date.now()) || size + bytes > MAX_BYTES || result.length >= MAX_ROWS) {
      scope.rows.delete(rowKey(row.kind, row.id));
      continue;
    }
    result.push(row);
    size += bytes;
  }
  return result;
}

export function flushColdStartCache(): Promise<void> {
  clearTimeout(writeTimer);
  writeTimer = undefined;
  const scope = active;
  if (!scope?.dirty || scope.writeQueued || scope.readFailed) return queue;
  scope.writeQueued = true;
  return enqueue(async () => {
    scope.writeQueued = false;
    if (active !== scope || !scope.dirty || scope.readFailed || !storage) return;
    const rows = boundedRows(scope);
    scope.dirty = false;
    try {
      if (rows.length) await storage.setItem(scope.key, JSON.stringify({
        version: 1, owner: digest(scope.accountKey), relay: scope.relayKey, rows,
      }));
      else await storage.removeItem(scope.key);
    } catch {
      scope.dirty = true;
    }
  });
}
registerBackgroundCacheFlusher('cold-start', flushColdStartCache);
function scheduleWrite(scope: Scope, immediate = false) {
  scope.dirty = true;
  if (immediate) { void flushColdStartCache(); return; }
  if (!writeTimer) writeTimer = setTimeout(() => { void flushColdStartCache(); }, WRITE_DELAY);
}

export function activateColdStartScope(accountKey: string, relayKey: string) {
  if (active?.accountKey === accountKey && active.relayKey === relayKey) return queue;
  clearTimeout(writeTimer); writeTimer = undefined;
  clearTimeout(expiryTimer);
  active = null;
  if (!accountKey || !storage) { notify(); return queue; }
  const owner = digest(accountKey);
  const scope: Scope = { accountKey, relayKey, key: PREFIX + owner + '.' + relayKey,
    rows: new Map(), touched: new Set(), hydrated: false, dirty: false, writeQueued: false, readFailed: false };
  active = scope;
  notify();
  return enqueue(async () => {
    try {
      let raw: string | null;
      try { raw = await storage!.getItem(scope.key); }
      catch { scope.readFailed = true; return; }
      if (!raw || active !== scope) return;
      if (raw.length > MAX_BYTES || utf8ByteLength(raw) > MAX_BYTES) throw new Error();
      const saved = JSON.parse(raw);
      if (saved?.version !== 1 || saved.owner !== owner || saved.relay !== relayKey
        || !Array.isArray(saved.rows) || saved.rows.length > MAX_ROWS) throw new Error();
      for (const r of saved.rows) {
        const row = r && project(r.kind, r.id, r.value, r.expiresAt, accountKey, true);
        if (!row) { scope.dirty = true; continue; }
        const key = rowKey(row.kind, row.id);
        if (!scope.touched.has(key)) scope.rows.set(key, row);
        else if (row.kind === 'defaults') {
          const live = scope.rows.get(key);
          if (live) live.value = { ...row.value, ...live.value };
        }
      }
    } catch {
      if (active === scope) scope.dirty = true;
    } finally {
      if (active === scope) {
        scope.hydrated = true;
        scope.touched.clear();
        armExpiry(scope);
        notify();
        if (scope.dirty && !scope.readFailed) scheduleWrite(scope);
      }
    }
  });
}
export function clearColdStartAccount(accountKey: string) {
  const prefix = PREFIX + digest(accountKey) + '.';
  if (active?.accountKey === accountKey) activateColdStartScope('', '');
  return enqueue(async () => {
    if (!storage || !accountKey) return;
    const keys = (await storage.getAllKeys()).filter(key => key.startsWith(prefix));
    await Promise.all(keys.map(key => storage!.removeItem(key)));
  });
}
export function getColdStartValue<K extends ColdStartKind>(kind: K, id: string, options?: { allowRetainedDisplay: boolean }): ColdStartValues[K] | null {
  const row = active?.rows.get(rowKey(kind, id));
  return row && (row.expiresAt > Date.now() || (options?.allowRetainedDisplay && retainAfterExpiry(kind))) ? row.value as ColdStartValues[K] : null;
}
export function putColdStartValue(kind: ColdStartKind, id: string, value: unknown,
  expiresAt = Date.now() + PROVIDER_METADATA_TRUST_MS) {
  const scope = active;
  if (!scope || !validId(kind, id)) return;
  const key = rowKey(kind, id);
  if (!scope.hydrated) scope.touched.add(key);
  const row = value === null ? null : project(kind, id, value, expiresAt, scope.accountKey);
  if (row) scope.rows.set(key, row);
  else if (!scope.rows.delete(key) && scope.hydrated) return;
  if (scope.rows.size > MAX_ROWS) boundedRows(scope);
  armExpiry(scope);
  scheduleWrite(scope, kind === 'route' || !row);
}

export function metadataDiskDeadline(raw: unknown, requestedAt: { wall: number; mono: number }) {
  const ttl = readProviderMetadataContinuity(raw)?.remainingMs ?? PROVIDER_METADATA_TRUST_MS;
  return Math.min(requestedAt.wall + ttl, Date.now() + ttl - Math.max(0, performance.now() - requestedAt.mono));
}
