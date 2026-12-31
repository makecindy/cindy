export type StandbySyncFailureKind = 'not_found' | 'bad_request' | 'conflict';

export interface StandbySyncBackoffOptions {
  now?: () => number;
  baseMs?: number;
  maxMs?: number;
  maxEntries?: number;
}

export interface StandbySyncBackoffFailure {
  kind: StandbySyncFailureKind;
  failures: number;
  delayMs: number;
  firstFailure: boolean;
}

export const STANDBY_SYNC_BACKOFF_BASE_MS = 60_000;
export const STANDBY_SYNC_BACKOFF_MAX_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 256;
export const STANDBY_USAGE_REPORT_BACKOFF_MAX_ENTRIES = 20_000;
export const STANDBY_PREPARE_BACKOFF_MAX_ENTRIES = 20_000;
const MAX_PUBLISHED_POLICY_ENTRIES = 1024;
const MAX_CONVERGED_DISABLED_ENTRIES = 2048;
const MAX_CATALOG_RESET_GENERATIONS = 2048;

export function classifyStandbySyncFailure(error: unknown): StandbySyncFailureKind | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { code?: unknown; statusCode?: unknown; status?: unknown };
  const status = typeof candidate.statusCode === 'number'
    ? candidate.statusCode
    : typeof candidate.status === 'number'
      ? candidate.status
      : undefined;
  if (status === 404 || candidate.code === 'NOT_FOUND' || candidate.code === 'HTTP_404') return 'not_found';
  if (status === 400 || candidate.code === 'HTTP_400' || candidate.code === 'INVALID_PARAMS') return 'bad_request';
  if (status === 409 || candidate.code === 'CONFLICT' || candidate.code === 'HTTP_409') return 'conflict';
  return null;
}

interface BackoffEntry {
  kind: StandbySyncFailureKind;
  disabledRevocation: boolean;
  failures: number;
  recordedAt: number;
  until: number;
}

export function createStandbySyncBackoff(options: StandbySyncBackoffOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const baseMs = options.baseMs ?? STANDBY_SYNC_BACKOFF_BASE_MS;
  const maxMs = options.maxMs ?? STANDBY_SYNC_BACKOFF_MAX_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const entries = new Map<string, BackoffEntry>();

  return {
    remaining(key: string): number {
      const entry = entries.get(key);
      if (!entry) return 0;
      const t = now();
      if (t < entry.recordedAt) return 0;
      return Math.max(0, entry.until - t);
    },
    kind(key: string): StandbySyncFailureKind | undefined {
      return entries.get(key)?.kind;
    },
    isDisabledRevocation(key: string): boolean {
      return entries.get(key)?.disabledRevocation === true;
    },
    fail(key: string, kind: StandbySyncFailureKind, options: { disabledRevocation?: boolean } = {}): StandbySyncBackoffFailure {
      const disabledRevocation = options.disabledRevocation === true;
      const prev = entries.get(key);
      const sameBucket = prev?.kind === kind && prev.disabledRevocation === disabledRevocation;
      const failures = sameBucket ? prev.failures + 1 : 1;
      const delayMs = Math.min(maxMs, baseMs * 2 ** Math.min(failures - 1, 10));
      const t = now();
      entries.delete(key);
      if (entries.size >= maxEntries) {
        for (const [existingKey, existingEntry] of entries) {
          if (t >= existingEntry.until || t < existingEntry.recordedAt) entries.delete(existingKey);
        }
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
      }
      entries.set(key, { kind, disabledRevocation, failures, recordedAt: t, until: t + delayMs });
      return { kind, failures, delayMs, firstFailure: !sameBucket };
    },
    success(key: string): boolean {
      return entries.delete(key);
    },
    clearMatching(predicate: (key: string, kind: StandbySyncFailureKind) => boolean): void {
      for (const [key, entry] of entries) {
        if (predicate(key, entry.kind)) entries.delete(key);
      }
    },
    clear(): void {
      entries.clear();
    },
  };
}

export function expectedErrorsForStandbyProbe(kind: StandbySyncFailureKind | undefined): readonly { status: number }[] | undefined {
  if (kind === 'not_found') return [{ status: 404 }];
  if (kind === 'bad_request') return [{ status: 400 }];
  if (kind === 'conflict') return [{ status: 409 }];
  return undefined;
}

function parsePublishKey(key: string): unknown[] | null {
  try {
    const parsed = JSON.parse(key) as unknown;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function keyMatchesShareId(key: string, shareId: string): boolean {
  return parsePublishKey(key)?.[3] === shareId;
}

export function standbyOwnerQuotaKey(publishKey: string, shareId: string, providerId: string): string {
  const parsed = parsePublishKey(publishKey);
  if (parsed && parsed.length === 4 && parsed[3] === shareId) {
    return JSON.stringify([parsed[0], parsed[1], parsed[2], providerId]);
  }
  return providerId;
}

export const standbyPublishBackoff = createStandbySyncBackoff();
export const standbyPrepareBackoff = createStandbySyncBackoff({ maxEntries: STANDBY_PREPARE_BACKOFF_MAX_ENTRIES });
export const standbyCatalogBackoff = createStandbySyncBackoff();
export const standbyUsageImportBackoff = createStandbySyncBackoff();
export const standbyUsageReportBackoff = createStandbySyncBackoff({ maxEntries: STANDBY_USAGE_REPORT_BACKOFF_MAX_ENTRIES });

const lastPublishedPolicies = new Map<string, { revision: number; fingerprint: string }>();
const convergedDisabledShares = new Set<string>();
const convergedUsageAbsentShares = new Set<string>();
const failedOwnerQuotaReads = new Set<string>();

export function getStandbyPublishedPolicy(key: string): { revision: number; fingerprint: string } | undefined {
  return lastPublishedPolicies.get(key);
}

export function setStandbyPublishedPolicy(key: string, revision: number, fingerprint: string): void {
  lastPublishedPolicies.delete(key);
  if (lastPublishedPolicies.size >= MAX_PUBLISHED_POLICY_ENTRIES) {
    lastPublishedPolicies.delete(lastPublishedPolicies.keys().next().value!);
  }
  lastPublishedPolicies.set(key, { revision, fingerprint });
}

export function clearStandbyPublishedPolicy(key: string): void {
  lastPublishedPolicies.delete(key);
}

export function clearStandbyPublishedPolicyForShare(shareId: string): void {
  for (const key of lastPublishedPolicies.keys()) {
    if (keyMatchesShareId(key, shareId)) lastPublishedPolicies.delete(key);
  }
}

export function isStandbyDisabledConverged(key: string): boolean {
  return convergedDisabledShares.has(key);
}

export function markStandbyDisabledConverged(key: string): void {
  convergedDisabledShares.delete(key);
  if (convergedDisabledShares.size >= MAX_CONVERGED_DISABLED_ENTRIES) {
    convergedDisabledShares.delete(convergedDisabledShares.keys().next().value!);
  }
  convergedDisabledShares.add(key);
}

export function clearStandbyDisabledConvergence(key: string): void {
  convergedDisabledShares.delete(key);
  convergedUsageAbsentShares.delete(key);
}

export function isStandbyUsageAbsentConverged(key: string): boolean {
  return convergedUsageAbsentShares.has(key);
}

export function markStandbyUsageAbsentConverged(key: string): void {
  convergedUsageAbsentShares.delete(key);
  if (convergedUsageAbsentShares.size >= MAX_CONVERGED_DISABLED_ENTRIES) {
    convergedUsageAbsentShares.delete(convergedUsageAbsentShares.keys().next().value!);
  }
  convergedUsageAbsentShares.add(key);
}

export function clearStandbyUsageAbsentConvergence(key: string): void {
  convergedUsageAbsentShares.delete(key);
}

export function recordStandbyOwnerQuotaReadFailure(key: string): boolean {
  const firstFailure = !failedOwnerQuotaReads.has(key);
  failedOwnerQuotaReads.delete(key);
  if (failedOwnerQuotaReads.size >= DEFAULT_MAX_ENTRIES) {
    failedOwnerQuotaReads.delete(failedOwnerQuotaReads.keys().next().value!);
  }
  failedOwnerQuotaReads.add(key);
  return firstFailure;
}

export function clearStandbyOwnerQuotaReadFailure(key: string): void {
  failedOwnerQuotaReads.delete(key);
}

export function resetStandbyPublishBackoff(options: { kind?: StandbySyncFailureKind; shareId?: string } = {}): void {
  if (!options.kind && !options.shareId) {
    standbyPublishBackoff.clear();
    lastPublishedPolicies.clear();
    failedOwnerQuotaReads.clear();
    return;
  }
  standbyPublishBackoff.clearMatching((key, kind) =>
    (!options.kind || kind === options.kind)
    && (!options.shareId || keyMatchesShareId(key, options.shareId)));
  if (options.shareId) {
    clearStandbyPublishedPolicyForShare(options.shareId);
  }
}

export function resetStandbyUsageBackoff(options: { shareId?: string } = {}): void {
  if (!options.shareId) {
    standbyUsageImportBackoff.clear();
    standbyUsageReportBackoff.clear();
    convergedUsageAbsentShares.clear();
    return;
  }
  const shareId = options.shareId;
  standbyUsageImportBackoff.clearMatching(key => keyMatchesShareId(key, shareId));
  standbyUsageReportBackoff.clearMatching(key => keyMatchesShareId(key, shareId));
  for (const key of convergedUsageAbsentShares) {
    if (keyMatchesShareId(key, shareId) && !convergedDisabledShares.has(key)) convergedUsageAbsentShares.delete(key);
  }
}

let standbyCatalogResetSequence = 0;
let standbyCatalogGlobalResetGeneration = 0;
const standbyCatalogShareResetGenerations = new Map<string, number>();

export function standbyCatalogBackoffGeneration(shareId: string): number {
  return Math.max(standbyCatalogGlobalResetGeneration, standbyCatalogShareResetGenerations.get(shareId) ?? 0);
}

export function resetStandbyCatalogBackoff(options: { shareId?: string } = {}): void {
  if (!options.shareId) {
    standbyCatalogGlobalResetGeneration = ++standbyCatalogResetSequence;
    standbyCatalogShareResetGenerations.clear();
    standbyCatalogBackoff.clear();
    return;
  }
  const shareId = options.shareId;
  const nextGeneration = ++standbyCatalogResetSequence;
  standbyCatalogShareResetGenerations.delete(shareId);
  if (standbyCatalogShareResetGenerations.size >= MAX_CATALOG_RESET_GENERATIONS) {
    const oldestKey = standbyCatalogShareResetGenerations.keys().next().value!;
    const oldestGeneration = standbyCatalogShareResetGenerations.get(oldestKey) ?? 0;
    standbyCatalogShareResetGenerations.delete(oldestKey);
    standbyCatalogGlobalResetGeneration = Math.max(standbyCatalogGlobalResetGeneration, oldestGeneration);
  }
  standbyCatalogShareResetGenerations.set(shareId, nextGeneration);
  standbyCatalogBackoff.clearMatching(key => keyMatchesShareId(key, shareId));
}

export function resetAllStandbySyncBackoff(): void {
  standbyPublishBackoff.clear();
  standbyPrepareBackoff.clear();
  standbyCatalogGlobalResetGeneration = ++standbyCatalogResetSequence;
  standbyCatalogShareResetGenerations.clear();
  standbyCatalogBackoff.clear();
  standbyUsageImportBackoff.clear();
  standbyUsageReportBackoff.clear();
  lastPublishedPolicies.clear();
  convergedDisabledShares.clear();
  convergedUsageAbsentShares.clear();
  failedOwnerQuotaReads.clear();
}
