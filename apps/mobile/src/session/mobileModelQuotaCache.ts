import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { parseGhostHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { BucketSnapshotLike, BucketWindowLike } from '@cindy/maker-shared/codex-usage-buckets';
import type { BalanceAccountUsage } from '@cindy/maker-shared/mixed-balance';
import { sanitizeSubscriptionCapacityEstimates, type SubscriptionCapacityEstimate } from '@cindy/maker-shared/subscription-capacity';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { registerBackgroundCacheFlusher } from './backgroundCacheFlushRegistry';
import { coldStartRelayKey } from './mobileColdStartCache';
import type { BalancePool, BalancePoolAccount, RouteQuotaSamples } from './mobileMixedBalance';
import type { QuotaSource } from './mobileModelRowPresentation';
import { utf8ByteLength } from './utf8ByteLength';

export const MODEL_QUOTA_SWR_TTL_MS = 20 * 60_000;
export const ROUTE_QUOTA_SWR_TTL_MS = 5 * 60_000;

const STORAGE_PREFIX = 'xdt.mobileModelQuota.v1.';
const MAX_QUOTA_ENTRIES = 64;
const MAX_POOL_ENTRIES = 64;
const MAX_PLUGIN_ENTRIES = 32;
const MAX_ROUTE_ENTRIES = 64;
const MAX_ROW_BYTES = 32 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const WRITE_DELAY_MS = 400;
const SECRET_PATTERN = /[\u0000-\u001f\u007f]|:\/\/|(?:https?|file|data|urn|mailto):|(?:^|\s)Bearer\s|-----BEGIN|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\./i;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface QuotaCacheStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

export interface CachedQuotaValue {
  source: QuotaSource;
  raw: unknown;
  id?: string;
  accountKey?: string;
  accountIdentity?: string | null;
  plan?: string | null;
  capacity?: SubscriptionCapacityEstimate[];
  usage?: BalanceAccountUsage;
  members?: CachedQuotaValue[];
  pool?: BalancePool;
}

export interface CachedQuotaEntry {
  spec: string;
  value: CachedQuotaValue;
  fetchedAt: number;
  expiresAt: number;
  fromDisk?: true;
}

export interface CachedPoolEntry {
  pool: BalancePool;
  fetchedAt: number;
  expiresAt: number;
  fromDisk?: true;
}

export interface CachedPluginUsageEntry {
  usage: GhostHarnessUsage;
  fetchedAt: number;
  expiresAt: number;
  fromDisk?: true;
}

export interface CachedRouteQuotaEntry {
  samples: RouteQuotaSamples;
  fetchedAt: number;
  expiresAt: number;
  fromDisk?: true;
}

interface SerializedRouteQuota {
  entries: Array<[string, Array<[number | null, number]>]>;
}

interface PersistedQuotaRow {
  k: string;
  deviceId: string;
  spec: string;
  value: CachedQuotaValue;
  fetchedAt: number;
  expiresAt: number;
}

interface PersistedPoolRow {
  k: string;
  deviceId: string;
  pool: BalancePool;
  fetchedAt: number;
  expiresAt: number;
}

interface PersistedPluginRow {
  k: string;
  deviceId: string;
  engineKey: string;
  usage: GhostHarnessUsage;
  fetchedAt: number;
  expiresAt: number;
}

interface PersistedRouteRow {
  k: string;
  deviceId: string;
  routeId: string;
  data: SerializedRouteQuota;
  fetchedAt: number;
  expiresAt: number;
}

interface Scope {
  accountKey: string;
  relayKey: string;
  ownerGeneration: number;
  relayGeneration: number;
  storageKey: string;
  quotas: Map<string, CachedQuotaEntry & { deviceId: string }>;
  pools: Map<string, CachedPoolEntry & { deviceId: string }>;
  pluginUsage: Map<string, CachedPluginUsageEntry & { deviceId: string; engineKey: string }>;
  routeQuota: Map<string, CachedRouteQuotaEntry & { deviceId: string; routeId: string }>;
  touched: Set<string>;
  hydrated: boolean;
  hydrating: boolean;
  dirty: boolean;
  writeQueued: boolean;
  readFailed: boolean;
}

const digest = (value: string) => bytesToHex(sha256(utf8ToBytes(value)));
const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);

function safeText(v: unknown, max = 256): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed || trimmed.length > max || SECRET_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeClaudeWindow(v: unknown): { utilization?: number | null; resetsAt?: number | null } | null {
  if (!isRecord(v)) return null;
  const out: { utilization?: number | null; resetsAt?: number | null } = {};
  if (isFiniteNumber(v.utilization)) out.utilization = v.utilization;
  else if (v.utilization === null) out.utilization = null;
  if (isFiniteNumber(v.resetsAt)) out.resetsAt = v.resetsAt;
  else if (v.resetsAt === null) out.resetsAt = null;
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeClaudeUsage(v: unknown): NonNullable<BalanceAccountUsage['claude']> | null {
  if (!isRecord(v)) return null;
  const fiveHour = sanitizeClaudeWindow(v.fiveHour);
  const sevenDay = sanitizeClaudeWindow(v.sevenDay);
  const scoped = Array.isArray(v.scoped)
    ? v.scoped.slice(0, 32).flatMap((item) => {
        if (!isRecord(item)) return [];
        const base = sanitizeClaudeWindow(item);
        if (!base) return [];
        const modelId = safeText(item.modelId, 160);
        const modelDisplayName = safeText(item.modelDisplayName, 160);
        if (!modelId && !modelDisplayName) return [];
        return [{
          ...base,
          ...(modelId ? { modelId } : {}),
          ...(modelDisplayName ? { modelDisplayName } : {}),
        }];
      })
    : undefined;
  if (!fiveHour && !sevenDay && (!scoped || scoped.length === 0)) return null;
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    ...(scoped && scoped.length > 0 ? { scoped } : {}),
  };
}

function sanitizeCodexWindow(v: unknown): BucketWindowLike | null {
  if (!isRecord(v)) return null;
  const out: BucketWindowLike = {};
  if (isFiniteNumber(v.usedPercent)) out.usedPercent = v.usedPercent;
  if (isFiniteNumber(v.windowMinutes)) out.windowMinutes = v.windowMinutes;
  else if (v.windowMinutes === null) out.windowMinutes = null;
  if (isFiniteNumber(v.resetsAt)) out.resetsAt = v.resetsAt;
  else if (v.resetsAt === null) out.resetsAt = null;
  return Object.keys(out).length > 0 ? out : null;
}

function sanitizeCodexBucket(v: unknown): BucketSnapshotLike | null {
  if (!isRecord(v)) return null;
  const out: BucketSnapshotLike = {};
  const limitId = safeText(v.limitId, 128);
  const limitName = safeText(v.limitName, 128);
  const primary = sanitizeCodexWindow(v.primary);
  const secondary = sanitizeCodexWindow(v.secondary);
  if (limitId) out.limitId = limitId;
  if (limitName) out.limitName = limitName;
  if (primary) out.primary = primary;
  if (secondary) out.secondary = secondary;
  return out;
}

function sanitizeCodexBuckets(v: unknown): Record<string, BucketSnapshotLike> | null {
  if (!isRecord(v)) return null;
  const buckets: Record<string, BucketSnapshotLike> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(v)) {
    if (count >= 32 || UNSAFE_KEYS.has(key)) continue;
    const safeKey = safeText(key, 128);
    if (!safeKey) continue;
    const bucket = sanitizeCodexBucket(entry);
    if (!bucket) continue;
    buckets[safeKey] = bucket;
    count += 1;
  }
  return count > 0 ? buckets : null;
}

function sanitizeCodexRaw(v: unknown): Record<string, unknown> | null {
  if (!isRecord(v)) return null;
  const rateLimits = sanitizeCodexBucket(v.rateLimits);
  const rateLimitsByLimitId = sanitizeCodexBuckets(v.rateLimitsByLimitId);
  if (!rateLimits && !rateLimitsByLimitId) return null;
  const out: Record<string, unknown> = {};
  const providerId = safeText(v.providerId, 160);
  if (providerId) out.providerId = providerId;
  if (isRecord(v.account)) {
    const planType = safeText(v.account.planType, 64);
    out.account = { planType: planType ?? null };
  }
  if (rateLimits) out.rateLimits = rateLimits;
  if (rateLimitsByLimitId) out.rateLimitsByLimitId = rateLimitsByLimitId;
  return out;
}

function sanitizeXaiRaw(v: unknown): Record<string, unknown> | null {
  if (!isRecord(v) || !isFiniteNumber(v.updatedAt) || !isFiniteNumber(v.creditUsagePercent)) return null;
  const out: Record<string, unknown> = {
    updatedAt: v.updatedAt,
    creditUsagePercent: v.creditUsagePercent,
  };
  const providerId = safeText(v.providerId, 160);
  if (providerId) out.providerId = providerId;
  if (isFiniteNumber(v.resetsAt)) out.resetsAt = v.resetsAt;
  else if (v.resetsAt === null) out.resetsAt = null;
  return out;
}

function sanitizeBalanceUsage(v: unknown): BalanceAccountUsage | undefined {
  if (!isRecord(v)) return undefined;
  const out: BalanceAccountUsage = {};
  const claude = sanitizeClaudeUsage(v.claude);
  if (claude) out.claude = claude;
  if (isRecord(v.codex)) {
    const buckets = sanitizeCodexBuckets(v.codex.buckets);
    if (buckets) out.codex = { buckets };
  }
  if (v.plugin !== undefined) {
    const plugin = parseGhostHarnessUsage(v.plugin);
    if (plugin) out.plugin = plugin;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeBalancePoolAccount(v: unknown): BalancePoolAccount | null {
  if (!isRecord(v)) return null;
  const out: BalancePoolAccount = {};
  const id = safeText(v.id, 128);
  const status = safeText(v.status, 32);
  const identity = safeText(v.identity, 256);
  const accountKey = safeText(v.accountKey, 128);
  const plan = safeText(v.plan, 128);
  const capacity = sanitizeSubscriptionCapacityEstimates(v.capacity);
  const usage = sanitizeBalanceUsage(v.usage);
  if (id) out.id = id;
  if (typeof v.paused === 'boolean') out.paused = v.paused;
  if (status) out.status = status;
  if (isFiniteNumber(v.running) && v.running >= 0) out.running = v.running;
  if (identity) out.identity = identity;
  if (accountKey) out.accountKey = accountKey;
  if (plan) out.plan = plan;
  if (capacity) out.capacity = capacity;
  if (usage) out.usage = usage;
  if (isFiniteNumber(v.left)) out.left = Math.max(0, Math.min(100, v.left));
  else if (v.left === null) out.left = null;
  return out;
}

export function sanitizeBalancePoolSnapshot(v: unknown): BalancePool | null {
  if (!isRecord(v) || !Array.isArray(v.accounts)) return null;
  const accounts = v.accounts
    .slice(0, 64)
    .map(sanitizeBalancePoolAccount)
    .filter((item): item is BalancePoolAccount => item !== null);
  return { accounts };
}

function sanitizeQuotaRaw(source: QuotaSource, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (source === 'claude') return sanitizeClaudeUsage(raw);
  if (source === 'codex') return sanitizeCodexRaw(raw);
  if (source === 'xai') return sanitizeXaiRaw(raw);
  return null;
}

export function sanitizeCachedQuotaValue(v: unknown, depth = 0): CachedQuotaValue | null {
  if (!isRecord(v)) return null;
  const source = v.source;
  if (source !== 'codex' && source !== 'claude' && source !== 'xai') return null;
  const raw = sanitizeQuotaRaw(source, v.raw);
  const id = safeText(v.id, 128);
  const accountKey = safeText(v.accountKey, 128);
  const accountIdentity = v.accountIdentity === null ? null : safeText(v.accountIdentity, 256);
  const plan = v.plan === null ? null : safeText(v.plan, 128);
  const capacity = sanitizeSubscriptionCapacityEstimates(v.capacity);
  const usage = sanitizeBalanceUsage(v.usage);
  const pool = v.pool !== undefined ? sanitizeBalancePoolSnapshot(v.pool) ?? undefined : undefined;
  const members = depth === 0 && Array.isArray(v.members)
    ? v.members
        .slice(0, 64)
        .map((member) => sanitizeCachedQuotaValue(member, 1))
        .filter((member): member is CachedQuotaValue => member !== null)
    : undefined;
  return {
    source,
    raw,
    ...(id ? { id } : {}),
    ...(accountKey ? { accountKey } : {}),
    ...(accountIdentity !== undefined ? { accountIdentity } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(capacity ? { capacity } : {}),
    ...(usage ? { usage } : {}),
    ...(members && members.length > 0 ? { members } : {}),
    ...(pool ? { pool } : {}),
  };
}

function serializeRouteSamples(samples: RouteQuotaSamples, now: number): SerializedRouteQuota | null {
  const entries: Array<[string, Array<[number | null, number]>]> = [];
  for (const [key, windows] of samples) {
    if (entries.length >= 128) break;
    if (typeof key !== 'string' || !key || key.length > 512) continue;
    const list: Array<[number | null, number]> = [];
    for (const [resetAtMs, left] of windows) {
      if (list.length >= 16) break;
      if (resetAtMs !== null && (!isFiniteNumber(resetAtMs) || resetAtMs <= now)) continue;
      if (!isFiniteNumber(left)) continue;
      list.push([resetAtMs, Math.max(0, Math.min(100, left))]);
    }
    if (list.length > 0) entries.push([key, list]);
  }
  return entries.length > 0 ? { entries } : null;
}

function deserializeRouteSamples(raw: unknown, now: number): RouteQuotaSamples | null {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) return null;
  const samples: RouteQuotaSamples = new Map();
  for (const pair of raw.entries.slice(0, 128)) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !pair[0] || pair[0].length > 512) continue;
    if (!Array.isArray(pair[1])) continue;
    const windows = new Map<number | null, number>();
    for (const entry of pair[1].slice(0, 16)) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [resetAtMs, left] = entry;
      if (resetAtMs !== null && (!isFiniteNumber(resetAtMs) || resetAtMs <= now)) continue;
      if (!isFiniteNumber(left)) continue;
      windows.set(resetAtMs, Math.max(0, Math.min(100, left)));
    }
    if (windows.size > 0) samples.set(pair[0], windows);
  }
  return samples.size > 0 ? samples : null;
}

let storage: QuotaCacheStorage | undefined;
let active: Scope | null = null;
let queue: Promise<void> = Promise.resolve();
let revision = 0;
let writeTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

export function getModelQuotaCacheRevision(): number {
  return revision;
}

export function subscribeModelQuotaCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function installModelQuotaStorage(port: QuotaCacheStorage | undefined): void {
  storage = port;
}

function enqueue(work: () => Promise<void>): Promise<void> {
  queue = queue.then(work).catch(() => undefined);
  return queue;
}

function clearWriteTimer(): void {
  if (writeTimer !== undefined) {
    clearTimeout(writeTimer);
    writeTimer = undefined;
  }
}

function scheduleWrite(scope: Scope, immediate = false): void {
  if (!storage || scope.readFailed) return;
  scope.dirty = true;
  if (immediate) {
    void flushModelQuotaCache();
    return;
  }
  if (writeTimer === undefined) {
    writeTimer = setTimeout(() => {
      writeTimer = undefined;
      void flushModelQuotaCache();
    }, WRITE_DELAY_MS);
  }
}

function currentScopeIdentity(): {
  accountKey: string;
  relayKey: string;
  ownerGeneration: number;
  relayGeneration: number;
} | null {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey || owner.switching) return null;
  return {
    accountKey: owner.accountKey,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    ownerGeneration: owner.generation,
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function createScope(
  accountKey: string,
  relayKey: string,
  ownerGeneration: number,
  relayGeneration: number,
): Scope {
  return {
    accountKey,
    relayKey,
    ownerGeneration,
    relayGeneration,
    storageKey: `${STORAGE_PREFIX}${digest(accountKey)}.${relayKey}`,
    quotas: new Map(),
    pools: new Map(),
    pluginUsage: new Map(),
    routeQuota: new Map(),
    touched: new Set(),
    hydrated: false,
    hydrating: false,
    dirty: false,
    writeQueued: false,
    readFailed: false,
  };
}

function ensureActiveScope(): Scope | null {
  const identity = currentScopeIdentity();
  if (!identity) {
    if (active) {
      clearWriteTimer();
      active = null;
    }
    return null;
  }
  if (
    active
    && active.accountKey === identity.accountKey
    && active.relayKey === identity.relayKey
    && active.ownerGeneration === identity.ownerGeneration
    && active.relayGeneration === identity.relayGeneration
  ) {
    return active;
  }
  clearWriteTimer();
  active = createScope(
    identity.accountKey,
    identity.relayKey,
    identity.ownerGeneration,
    identity.relayGeneration,
  );
  return active;
}

function enforceLimit<V>(map: Map<string, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function buildPersistedPayload(scope: Scope, now: number): {
  version: 1;
  owner: string;
  relay: string;
  quotas: PersistedQuotaRow[];
  pools: PersistedPoolRow[];
  pluginUsage: PersistedPluginRow[];
  routeQuota: PersistedRouteRow[];
} | null {
  let bytes = 256;
  const quotas: PersistedQuotaRow[] = [];
  const pools: PersistedPoolRow[] = [];
  const pluginUsage: PersistedPluginRow[] = [];
  const routeQuota: PersistedRouteRow[] = [];

  for (const [k, row] of [...scope.quotas.entries()].sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)) {
    if (row.expiresAt <= now) {
      scope.quotas.delete(k);
      continue;
    }
    if (quotas.length >= MAX_QUOTA_ENTRIES) {
      scope.quotas.delete(k);
      continue;
    }
    const item: PersistedQuotaRow = {
      k,
      deviceId: row.deviceId,
      spec: row.spec,
      value: row.value,
      fetchedAt: row.fetchedAt,
      expiresAt: row.expiresAt,
    };
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    if (itemBytes > MAX_ROW_BYTES || bytes + itemBytes > MAX_TOTAL_BYTES) continue;
    quotas.push(item);
    bytes += itemBytes;
  }

  for (const [k, row] of [...scope.pools.entries()].sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)) {
    if (row.expiresAt <= now) {
      scope.pools.delete(k);
      continue;
    }
    if (pools.length >= MAX_POOL_ENTRIES) {
      scope.pools.delete(k);
      continue;
    }
    const item: PersistedPoolRow = {
      k,
      deviceId: row.deviceId,
      pool: row.pool,
      fetchedAt: row.fetchedAt,
      expiresAt: row.expiresAt,
    };
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    if (itemBytes > MAX_ROW_BYTES || bytes + itemBytes > MAX_TOTAL_BYTES) continue;
    pools.push(item);
    bytes += itemBytes;
  }

  for (const [k, row] of [...scope.pluginUsage.entries()].sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)) {
    if (row.expiresAt <= now) {
      scope.pluginUsage.delete(k);
      continue;
    }
    if (pluginUsage.length >= MAX_PLUGIN_ENTRIES) {
      scope.pluginUsage.delete(k);
      continue;
    }
    const item: PersistedPluginRow = {
      k,
      deviceId: row.deviceId,
      engineKey: row.engineKey,
      usage: row.usage,
      fetchedAt: row.fetchedAt,
      expiresAt: row.expiresAt,
    };
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    if (itemBytes > MAX_ROW_BYTES || bytes + itemBytes > MAX_TOTAL_BYTES) continue;
    pluginUsage.push(item);
    bytes += itemBytes;
  }

  for (const [k, row] of [...scope.routeQuota.entries()].sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)) {
    if (row.expiresAt <= now) {
      scope.routeQuota.delete(k);
      continue;
    }
    if (routeQuota.length >= MAX_ROUTE_ENTRIES) {
      scope.routeQuota.delete(k);
      continue;
    }
    const serialized = serializeRouteSamples(row.samples, now);
    if (!serialized) {
      scope.routeQuota.delete(k);
      continue;
    }
    const item: PersistedRouteRow = {
      k,
      deviceId: row.deviceId,
      routeId: row.routeId,
      data: serialized,
      fetchedAt: row.fetchedAt,
      expiresAt: row.expiresAt,
    };
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    if (itemBytes > MAX_ROW_BYTES || bytes + itemBytes > MAX_TOTAL_BYTES) continue;
    routeQuota.push(item);
    bytes += itemBytes;
  }

  if (!quotas.length && !pools.length && !pluginUsage.length && !routeQuota.length) return null;
  return {
    version: 1,
    owner: digest(scope.accountKey),
    relay: scope.relayKey,
    quotas,
    pools,
    pluginUsage,
    routeQuota,
  };
}

export function flushModelQuotaCache(): Promise<void> {
  clearWriteTimer();
  const scope = active;
  if (!scope?.dirty || scope.writeQueued || scope.readFailed || !storage) return queue;
  scope.writeQueued = true;
  return enqueue(async () => {
    scope.writeQueued = false;
    if (active !== scope || !scope.dirty || scope.readFailed || !storage) return;
    const payload = buildPersistedPayload(scope, Date.now());
    scope.dirty = false;
    try {
      if (payload) {
        await storage.setItem(scope.storageKey, JSON.stringify(payload));
      } else {
        await storage.removeItem(scope.storageKey);
      }
    } catch {
      if (active === scope) scope.dirty = true;
    }
  });
}

registerBackgroundCacheFlusher('model-quota', flushModelQuotaCache);

export function activateModelQuotaScope(accountKey: string, relayKey: string): Promise<void> {
  if (!accountKey || !storage) {
    clearWriteTimer();
    active = null;
    notify();
    return queue;
  }
  const owner = getMobileAuthOwner();
  const relayGen = getSelfHostedRelayRouteGeneration();
  const sameScope = active && active.accountKey === accountKey && active.relayKey === relayKey;
  if (sameScope && (active!.hydrated || active!.hydrating)) return queue;
  clearWriteTimer();
  const scope = sameScope
    ? active!
    : createScope(accountKey, relayKey, owner.generation, relayGen);
  scope.hydrating = true;
  active = scope;
  notify();
  const expectedOwner = digest(accountKey);
  return enqueue(async () => {
    try {
      let raw: string | null;
      try {
        raw = await storage!.getItem(scope.storageKey);
      } catch {
        if (active === scope) scope.readFailed = true;
        return;
      }
      if (!raw || active !== scope) return;
      if (raw.length > MAX_TOTAL_BYTES || utf8ByteLength(raw) > MAX_TOTAL_BYTES) {
        scope.dirty = true;
        return;
      }
      const saved = JSON.parse(raw) as unknown;
      if (
        !isRecord(saved)
        || saved.version !== 1
        || saved.owner !== expectedOwner
        || saved.relay !== relayKey
      ) {
        scope.dirty = true;
        return;
      }
      const now = Date.now();
      if (Array.isArray(saved.quotas)) {
        for (const row of saved.quotas.slice(0, MAX_QUOTA_ENTRIES)) {
          if (!isRecord(row) || typeof row.k !== 'string' || typeof row.deviceId !== 'string' || typeof row.spec !== 'string') {
            scope.dirty = true;
            continue;
          }
          if (!isFiniteNumber(row.fetchedAt) || !isFiniteNumber(row.expiresAt) || row.expiresAt <= now || row.expiresAt > now + MODEL_QUOTA_SWR_TTL_MS) {
            scope.dirty = true;
            continue;
          }
          const value = sanitizeCachedQuotaValue(row.value);
          if (!value) {
            scope.dirty = true;
            continue;
          }
          const touchKey = `q:${row.k}`;
          if (!scope.touched.has(touchKey)) {
            scope.quotas.set(row.k, {
              deviceId: row.deviceId,
              spec: row.spec,
              value,
              fetchedAt: row.fetchedAt,
              expiresAt: row.expiresAt,
              fromDisk: true,
            });
          }
        }
      }
      if (Array.isArray(saved.pools)) {
        for (const row of saved.pools.slice(0, MAX_POOL_ENTRIES)) {
          if (!isRecord(row) || typeof row.k !== 'string' || typeof row.deviceId !== 'string') {
            scope.dirty = true;
            continue;
          }
          if (!isFiniteNumber(row.fetchedAt) || !isFiniteNumber(row.expiresAt) || row.expiresAt <= now || row.expiresAt > now + MODEL_QUOTA_SWR_TTL_MS) {
            scope.dirty = true;
            continue;
          }
          const pool = sanitizeBalancePoolSnapshot(row.pool);
          if (!pool) {
            scope.dirty = true;
            continue;
          }
          const touchKey = `p:${row.k}`;
          if (!scope.touched.has(touchKey)) {
            scope.pools.set(row.k, {
              deviceId: row.deviceId,
              pool,
              fetchedAt: row.fetchedAt,
              expiresAt: row.expiresAt,
              fromDisk: true,
            });
          }
        }
      }
      if (Array.isArray(saved.pluginUsage)) {
        for (const row of saved.pluginUsage.slice(0, MAX_PLUGIN_ENTRIES)) {
          if (!isRecord(row) || typeof row.k !== 'string' || typeof row.deviceId !== 'string' || typeof row.engineKey !== 'string') {
            scope.dirty = true;
            continue;
          }
          if (!isFiniteNumber(row.fetchedAt) || !isFiniteNumber(row.expiresAt) || row.expiresAt <= now || row.expiresAt > now + MODEL_QUOTA_SWR_TTL_MS) {
            scope.dirty = true;
            continue;
          }
          const usage = parseGhostHarnessUsage(row.usage);
          if (!usage) {
            scope.dirty = true;
            continue;
          }
          const touchKey = `u:${row.k}`;
          if (!scope.touched.has(touchKey)) {
            scope.pluginUsage.set(row.k, {
              deviceId: row.deviceId,
              engineKey: row.engineKey,
              usage,
              fetchedAt: row.fetchedAt,
              expiresAt: row.expiresAt,
              fromDisk: true,
            });
          }
        }
      }
      if (Array.isArray(saved.routeQuota)) {
        for (const row of saved.routeQuota.slice(0, MAX_ROUTE_ENTRIES)) {
          if (!isRecord(row) || typeof row.k !== 'string' || typeof row.deviceId !== 'string' || typeof row.routeId !== 'string') {
            scope.dirty = true;
            continue;
          }
          if (!isFiniteNumber(row.fetchedAt) || !isFiniteNumber(row.expiresAt) || row.expiresAt <= now || row.expiresAt > now + ROUTE_QUOTA_SWR_TTL_MS) {
            scope.dirty = true;
            continue;
          }
          const samples = deserializeRouteSamples(row.data, now);
          if (!samples) {
            scope.dirty = true;
            continue;
          }
          const touchKey = `r:${row.k}`;
          if (!scope.touched.has(touchKey)) {
            scope.routeQuota.set(row.k, {
              deviceId: row.deviceId,
              routeId: row.routeId,
              samples,
              fetchedAt: row.fetchedAt,
              expiresAt: row.expiresAt,
              fromDisk: true,
            });
          }
        }
      }
    } catch {
      if (active === scope) scope.dirty = true;
    } finally {
      if (active === scope) {
        scope.hydrated = true;
        scope.hydrating = false;
        scope.touched.clear();
        notify();
        if (scope.dirty && !scope.readFailed) scheduleWrite(scope);
      }
    }
  });
}

export function clearModelQuotaAccount(accountKey: string): Promise<void> {
  if (!accountKey) return queue;
  const prefix = `${STORAGE_PREFIX}${digest(accountKey)}.`;
  if (active?.accountKey === accountKey) {
    clearWriteTimer();
    active = null;
    notify();
  }
  return enqueue(async () => {
    if (!storage) return;
    try {
      const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(prefix));
      await Promise.all(keys.map((key) => storage!.removeItem(key)));
    } catch {
    }
  });
}

export function clearModelQuotaMemory(): void {
  clearWriteTimer();
  if (!active) return;
  active = null;
  notify();
}

export function clearMobileModelQuotaCache(): Promise<void> {
  clearModelQuotaMemory();
  return enqueue(async () => {
    if (!storage) return;
    try {
      const keys = (await storage.getAllKeys()).filter((key) => key.startsWith(STORAGE_PREFIX));
      await Promise.all(keys.map((key) => storage!.removeItem(key).catch(() => undefined)));
    } catch {
    }
  });
}

export function resetMobileModelQuotaCacheForTests(): void {
  clearWriteTimer();
  active = null;
  notify();
}

subscribeMobileAuthOwner(() => {
  clearModelQuotaMemory();
});

subscribeSelfHostedRelayRoute(() => {
  clearModelQuotaMemory();
});

export function quotaEntryKey(deviceId: string, providerId: string, taskId?: string): string {
  return JSON.stringify([deviceId, providerId, taskId ?? '']);
}

export function subscriptionPoolEntryKey(deviceId: string, providerId: string): string {
  return JSON.stringify([deviceId, providerId]);
}

export function pluginUsageEntryKey(deviceId: string, engineKey: string): string {
  return JSON.stringify([deviceId, engineKey]);
}

export function routeQuotaEntryKey(deviceId: string, routeId: string): string {
  return JSON.stringify([deviceId, routeId]);
}

export function sameQuotaValue(a: CachedQuotaValue | undefined, b: CachedQuotaValue | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function getCachedModelQuota(
  deviceId: string,
  providerId: string,
  taskId: string | undefined,
  expectedSpec: string,
  now = Date.now(),
): CachedQuotaEntry | null {
  const scope = ensureActiveScope();
  if (!scope) return null;
  const k = quotaEntryKey(deviceId, providerId, taskId);
  const entry = scope.quotas.get(k);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    scope.quotas.delete(k);
    return null;
  }
  if (entry.spec !== expectedSpec) return null;
  return entry;
}

export function putCachedModelQuota(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  deviceId: string,
  providerId: string,
  taskId: string | undefined,
  spec: string,
  value: CachedQuotaValue,
  now = Date.now(),
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const safe = sanitizeCachedQuotaValue(value);
  if (!safe) return;
  const k = quotaEntryKey(deviceId, providerId, taskId);
  const previous = scope.quotas.get(k);
  const pk = subscriptionPoolEntryKey(deviceId, providerId);
  const previousPool = scope.pools.get(pk);
  if (!scope.hydrated) scope.touched.add(`q:${k}`);
  scope.quotas.delete(k);
  scope.quotas.set(k, {
    deviceId,
    spec,
    value: safe,
    fetchedAt: now,
    expiresAt: now + MODEL_QUOTA_SWR_TTL_MS,
  });
  enforceLimit(scope.quotas, MAX_QUOTA_ENTRIES);
  if (safe.pool) {
    if (!scope.hydrated) scope.touched.add(`p:${pk}`);
    scope.pools.delete(pk);
    scope.pools.set(pk, {
      deviceId,
      pool: safe.pool,
      fetchedAt: now,
      expiresAt: now + MODEL_QUOTA_SWR_TTL_MS,
    });
    enforceLimit(scope.pools, MAX_POOL_ENTRIES);
  }
  const unchanged = previous !== undefined
    && previous.spec === spec
    && sameQuotaValue(previous.value, safe)
    && (safe.pool === undefined
      || (previousPool !== undefined && JSON.stringify(previousPool.pool) === JSON.stringify(safe.pool)));
  if (unchanged && !scope.dirty) return;
  scheduleWrite(scope);
}

export function deleteCachedModelQuota(deviceId: string, providerId: string, taskId?: string): void {
  const scope = ensureActiveScope();
  if (!scope) return;
  const k = quotaEntryKey(deviceId, providerId, taskId);
  if (!scope.hydrated) scope.touched.add(`q:${k}`);
  const removedQuota = scope.quotas.delete(k);
  const pk = subscriptionPoolEntryKey(deviceId, providerId);
  if (!scope.hydrated) scope.touched.add(`p:${pk}`);
  const removedPool = scope.pools.delete(pk);
  if (removedQuota || removedPool) {
    scheduleWrite(scope, true);
  }
}

export function getCachedSubscriptionPool(
  deviceId: string,
  providerId: string,
  now = Date.now(),
): CachedPoolEntry | null {
  const scope = ensureActiveScope();
  if (!scope) return null;
  const k = subscriptionPoolEntryKey(deviceId, providerId);
  const entry = scope.pools.get(k);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    scope.pools.delete(k);
    return null;
  }
  return entry;
}

export function putCachedSubscriptionPool(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  deviceId: string,
  providerId: string,
  pool: BalancePool,
  now = Date.now(),
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const safe = sanitizeBalancePoolSnapshot(pool);
  if (!safe) return;
  const k = subscriptionPoolEntryKey(deviceId, providerId);
  if (!scope.hydrated) scope.touched.add(`p:${k}`);
  scope.pools.delete(k);
  scope.pools.set(k, {
    deviceId,
    pool: safe,
    fetchedAt: now,
    expiresAt: now + MODEL_QUOTA_SWR_TTL_MS,
  });
  enforceLimit(scope.pools, MAX_POOL_ENTRIES);
  scheduleWrite(scope);
}

export function getCachedPluginEngineUsage(
  deviceId: string,
  engineKey: string,
  now = Date.now(),
): CachedPluginUsageEntry | null {
  const scope = ensureActiveScope();
  if (!scope) return null;
  const k = pluginUsageEntryKey(deviceId, engineKey);
  const entry = scope.pluginUsage.get(k);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    scope.pluginUsage.delete(k);
    return null;
  }
  return entry;
}

export function putCachedPluginEngineUsage(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  deviceId: string,
  engineKey: string,
  usage: GhostHarnessUsage,
  now = Date.now(),
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const safe = parseGhostHarnessUsage(usage);
  if (!safe) return;
  const k = pluginUsageEntryKey(deviceId, engineKey);
  if (!scope.hydrated) scope.touched.add(`u:${k}`);
  scope.pluginUsage.delete(k);
  scope.pluginUsage.set(k, {
    deviceId,
    engineKey,
    usage: safe,
    fetchedAt: now,
    expiresAt: now + MODEL_QUOTA_SWR_TTL_MS,
  });
  enforceLimit(scope.pluginUsage, MAX_PLUGIN_ENTRIES);
  scheduleWrite(scope);
}

export function retainCachedPluginEngineUsage(
  deviceId: string,
  engines: readonly { key: string; reportsUsage?: boolean }[],
): void {
  const scope = ensureActiveScope();
  if (!scope) return;
  const reporting = new Set(engines.filter((engine) => engine.reportsUsage === true).map((engine) => engine.key));
  let removed = false;
  for (const [k, row] of scope.pluginUsage) {
    if (row.deviceId !== deviceId) continue;
    const separator = row.engineKey.indexOf('|');
    const base = separator < 0 ? row.engineKey : row.engineKey.slice(0, separator);
    if (!reporting.has(base)) {
      if (!scope.hydrated) scope.touched.add(`u:${k}`);
      scope.pluginUsage.delete(k);
      removed = true;
    }
  }
  if (removed) scheduleWrite(scope, true);
}

export function getCachedRouteQuotaSamples(
  deviceId: string,
  routeId: string,
  now = Date.now(),
): CachedRouteQuotaEntry | null {
  const scope = ensureActiveScope();
  if (!scope) return null;
  const k = routeQuotaEntryKey(deviceId, routeId);
  const entry = scope.routeQuota.get(k);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    scope.routeQuota.delete(k);
    return null;
  }
  return entry;
}

export function putCachedRouteQuotaSamples(
  owner: ReturnType<typeof getMobileAuthOwner>,
  relayGeneration: number,
  deviceId: string,
  routeId: string,
  samples: RouteQuotaSamples,
  now = Date.now(),
): void {
  if (!isMobileAuthOwnerCurrent(owner) || getSelfHostedRelayRouteGeneration() !== relayGeneration) return;
  const scope = ensureActiveScope();
  if (!scope) return;
  const serialized = serializeRouteSamples(samples, now);
  const k = routeQuotaEntryKey(deviceId, routeId);
  if (!scope.hydrated) scope.touched.add(`r:${k}`);
  if (!serialized) {
    if (scope.routeQuota.delete(k)) scheduleWrite(scope);
    return;
  }
  const cloned = deserializeRouteSamples(serialized, now);
  if (!cloned) return;
  scope.routeQuota.delete(k);
  scope.routeQuota.set(k, {
    deviceId,
    routeId,
    samples: cloned,
    fetchedAt: now,
    expiresAt: now + ROUTE_QUOTA_SWR_TTL_MS,
  });
  enforceLimit(scope.routeQuota, MAX_ROUTE_ENTRIES);
  scheduleWrite(scope);
}

export function invalidateModelQuotaCacheForDevice(deviceId: string): void {
  const scope = ensureActiveScope();
  if (!scope || !deviceId) return;
  let removed = false;
  for (const [k, row] of scope.quotas) {
    if (row.deviceId !== deviceId) continue;
    if (!scope.hydrated) scope.touched.add(`q:${k}`);
    scope.quotas.delete(k);
    removed = true;
  }
  for (const [k, row] of scope.pools) {
    if (row.deviceId !== deviceId) continue;
    if (!scope.hydrated) scope.touched.add(`p:${k}`);
    scope.pools.delete(k);
    removed = true;
  }
  for (const [k, row] of scope.routeQuota) {
    if (row.deviceId !== deviceId) continue;
    if (!scope.hydrated) scope.touched.add(`r:${k}`);
    scope.routeQuota.delete(k);
    removed = true;
  }
  for (const [k, row] of scope.pluginUsage) {
    if (row.deviceId !== deviceId) continue;
    if (!scope.hydrated) scope.touched.add(`u:${k}`);
    scope.pluginUsage.delete(k);
    removed = true;
  }
  if (removed) {
    notify();
    scheduleWrite(scope, true);
  }
}
