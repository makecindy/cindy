import { createHash } from 'node:crypto';
import { parseGhostHarnessUsage, routableHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientUserId, tryGetDbClient } from '../localDb/client/current.js';
import type { ClaudeAccountUsageSnapshot, OrganizationQuotaOwner } from './organizationAccountUsageCore.js';

export type PersistedUsageNamespace =
  | 'provider-usage'
  | 'plugin-usage'
  | 'plugin-pool-usage'
  | 'org-quota'
  | 'xai-account';

const MAX_PERSISTED_USAGE_BYTES = 64 * 1024;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface StoredEnvelope {
  v: 1;
  savedAt: number;
  data: unknown;
}

type PendingWrite = {
  clear: (() => Promise<void>) | null;
  next: (() => Promise<void>) | null;
  promise: Promise<void>;
};

const pendingWrites = new Map<string, PendingWrite>();

export function usagePersistenceKey(namespace: PersistedUsageNamespace, identityParts: readonly (string | number | null | undefined)[]): string {
  const digest = createHash('sha256').update(JSON.stringify(identityParts)).digest('hex').slice(0, 32);
  return `${namespace}:${digest}`;
}

function captureDbScope(key: string) {
  const owner = activeOwnerScopeKey();
  const dbOwner = getCurrentDbClientUserId();
  const db = tryGetDbClient();
  const current = () =>
    Boolean(db && dbOwner)
    && owner === activeOwnerScopeKey()
    && dbOwner === getCurrentDbClientUserId()
    && !isAppSessionBoundaryPending();
  return { db, owner, key, queueKey: `${owner}:${key}`, current };
}

export function canReadPersistedUsageSnapshots(): boolean {
  return Boolean(tryGetDbClient() && getCurrentDbClientUserId() && !isAppSessionBoundaryPending());
}

export async function readPersistedUsageSnapshot<T>(
  key: string,
  options: {
    maxAgeMs?: number;
    now?: () => number;
    validate?: (value: unknown) => T | null;
  } = {},
): Promise<{ data: T; savedAt: number } | null> {
  const scope = captureDbScope(key);
  if (!scope.current() || !scope.db) return null;
  await pendingWrites.get(scope.queueKey)?.promise.catch(() => undefined);
  if (!scope.current()) return null;
  let row: { snapshot: string | null } | undefined;
  try {
    row = await scope.db.queryOne<{ snapshot: string | null }>(
      'SELECT snapshot FROM account_usage_snapshots WHERE agent_kind = ?',
      [key],
    );
  } catch {
    return null;
  }
  if (!scope.current() || !row?.snapshot) return null;
  try {
    const parsed = JSON.parse(row.snapshot) as Partial<StoredEnvelope> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null;
    const savedAt = typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt) && parsed.savedAt > 0
      ? parsed.savedAt
      : 0;
    if (!savedAt) return null;
    const now = (options.now ?? Date.now)();
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    if (maxAgeMs > 0 && now - savedAt > maxAgeMs) return null;
    const data = options.validate ? options.validate(parsed.data) : (parsed.data as T);
    if (data === null || data === undefined) return null;
    return { data, savedAt };
  } catch {
    return null;
  }
}

export async function writePersistedUsageSnapshot(
  key: string,
  data: unknown | null,
  options: {
    isCurrent?: () => boolean;
    canWrite?: () => boolean;
    now?: () => number;
    onSettled?: (written: boolean) => void;
  } = {},
): Promise<void> {
  const scope = captureDbScope(key);
  if (!scope.current() || !scope.db) {
    options.onSettled?.(false);
    return;
  }
  const db = scope.db;
  const isCurrent = options.isCurrent ?? (() => true);
  const canWrite = options.canWrite ?? (() => true);
  const now = options.now ?? Date.now;

  let serialized: string | null = null;
  if (data !== null && data !== undefined) {
    const envelope: StoredEnvelope = { v: 1, savedAt: now(), data };
    serialized = JSON.stringify(envelope);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PERSISTED_USAGE_BYTES) {
      options.onSettled?.(false);
      return;
    }
  }

  const runWrite = async () => {
    if (!scope.current() || !isCurrent() || !canWrite()) {
      options.onSettled?.(false);
      return;
    }
    try {
      if (serialized === null) {
        await db.exec('DELETE FROM account_usage_snapshots WHERE agent_kind = ?', [key]);
        options.onSettled?.(true);
        return;
      }
      await db.exec(
        `INSERT INTO account_usage_snapshots (agent_kind, snapshot, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(agent_kind) DO UPDATE SET
           snapshot = excluded.snapshot,
           updated_at = excluded.updated_at`,
        [key, serialized, now()],
      );
      options.onSettled?.(true);
    } catch (error) {
      options.onSettled?.(false);
      throw error;
    }
  };

  const existing = pendingWrites.get(scope.queueKey);
  if (existing) {
    if (serialized === null) {
      existing.next = null;
      existing.clear = runWrite;
    } else {
      existing.next = runWrite;
    }
    return existing.promise;
  }

  const entry: PendingWrite = {
    clear: serialized === null ? runWrite : null,
    next: serialized === null ? null : runWrite,
    promise: Promise.resolve(),
  };
  entry.promise = Promise.resolve().then(async () => {
    try {
      while (entry.clear || entry.next) {
        const task = entry.clear ?? entry.next!;
        if (entry.clear === task) entry.clear = null;
        else entry.next = null;
        await task().catch(() => undefined);
      }
    } finally {
      if (pendingWrites.get(scope.queueKey) === entry) pendingWrites.delete(scope.queueKey);
    }
  });
  pendingWrites.set(scope.queueKey, entry);
  return entry.promise;
}

export async function flushPersistedUsageSnapshotsForTest(): Promise<void> {
  await Promise.all([...pendingWrites.values()].map((entry) => entry.promise.catch(() => undefined)));
}

export function createPluginHarnessUsagePersistence(canWrite: () => boolean = () => true) {
  return {
    async read(cacheKey: string): Promise<{ value: GhostHarnessUsage; savedAt: number } | null> {
      const persisted = await readPersistedUsageSnapshot<GhostHarnessUsage>(
        usagePersistenceKey('plugin-usage', [cacheKey]),
        { validate: (value) => parseGhostHarnessUsage(value) ?? null },
      );
      return persisted ? { value: persisted.data, savedAt: persisted.savedAt } : null;
    },
    async write(cacheKey: string, value: GhostHarnessUsage | null, isCurrent: () => boolean): Promise<boolean> {
      let written = false;
      await writePersistedUsageSnapshot(
        usagePersistenceKey('plugin-usage', [cacheKey]),
        routableHarnessUsage(value) ?? null,
        { isCurrent, canWrite, onSettled: (ok) => { written = ok; } },
      );
      return written;
    },
  };
}

function parsePersistedOrganizationQuota(value: unknown): ClaudeAccountUsageSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.spend !== 'number' || !Number.isFinite(row.spend) || row.spend < 0
    || typeof row.maxBudget !== 'number' || !Number.isFinite(row.maxBudget) || row.maxBudget <= 0
    || (row.currency !== 'CNY' && row.currency !== 'USD')
    || (row.budgetResetAt !== null && row.budgetResetAt !== undefined
      && (typeof row.budgetResetAt !== 'string' || !Number.isFinite(Date.parse(row.budgetResetAt))))
    || (row.todaySpend !== null && (typeof row.todaySpend !== 'number' || !Number.isFinite(row.todaySpend) || row.todaySpend < 0))
    || typeof row.fetchedAt !== 'number' || !Number.isFinite(row.fetchedAt) || row.fetchedAt <= 0
  ) {
    return null;
  }
  return {
    spend: row.spend,
    maxBudget: row.maxBudget,
    currency: row.currency,
    budgetResetAt: (row.budgetResetAt as string | null | undefined) ?? null,
    todaySpend: row.todaySpend,
    dailyLimitEnabled: row.dailyLimitEnabled === true,
    fetchedAt: row.fetchedAt,
  };
}

function stableOwnerIdentity(ownerKey: string): string {
  return ownerKey.replace(/:\d+$/, '');
}

export function createOrganizationQuotaPersistence(canWrite: () => boolean = () => true) {
  const keyFor = (owner: OrganizationQuotaOwner) =>
    usagePersistenceKey('org-quota', [owner.sourceKey ?? 'default', stableOwnerIdentity(owner.ownerKey)]);
  return {
    async read(owner: OrganizationQuotaOwner): Promise<ClaudeAccountUsageSnapshot | null> {
      const persisted = await readPersistedUsageSnapshot<ClaudeAccountUsageSnapshot>(keyFor(owner), {
        maxAgeMs: 24 * 60 * 60 * 1000,
        validate: parsePersistedOrganizationQuota,
      });
      return persisted?.data ?? null;
    },
    write(
      owner: OrganizationQuotaOwner,
      snapshot: ClaudeAccountUsageSnapshot | null,
      isCurrent: () => boolean,
    ): Promise<void> {
      return writePersistedUsageSnapshot(keyFor(owner), snapshot, { isCurrent, canWrite });
    },
  };
}
