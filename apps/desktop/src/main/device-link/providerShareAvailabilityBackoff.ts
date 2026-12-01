/**
 * 备用执行后台同步（policy / publish / usage-read / usage-report）的确定性失败退避。
 * 仅用于内存级节流与抑制重复 WARN 日志；绝不缓存成功授权，也不影响显式禁用／撤销路径。
 */
export type StandbySyncFailureKind = 'not_found' | 'bad_request';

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
  /** 首次进入退避或失败类型切换（如 400 → 404）时为 true，应记录一次 WARN。 */
  firstFailure: boolean;
}

export const STANDBY_SYNC_BACKOFF_BASE_MS = 60_000;
export const STANDBY_SYNC_BACKOFF_MAX_MS = 30 * 60_000;
const DEFAULT_MAX_ENTRIES = 256;
// 与 providerShareAvailabilityUsage outbox 上限（20,000 条）对齐，防止积压失败条目相互挤出退避表。
export const STANDBY_USAGE_REPORT_BACKOFF_MAX_ENTRIES = 20_000;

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
  return null;
}

interface BackoffEntry {
  kind: StandbySyncFailureKind;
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
    fail(key: string, kind: StandbySyncFailureKind): StandbySyncBackoffFailure {
      const prev = entries.get(key);
      const sameKind = prev?.kind === kind;
      const failures = sameKind ? prev.failures + 1 : 1;
      const delayMs = Math.min(maxMs, baseMs * 2 ** Math.min(failures - 1, 10));
      const t = now();
      entries.delete(key);
      if (entries.size >= maxEntries) {
        // 优先回收已到期或因时钟回拨失效的旧条目，避免挤出仍在退避窗口内的条目。
        for (const [existingKey, existingEntry] of entries) {
          if (t >= existingEntry.until || t < existingEntry.recordedAt) entries.delete(existingKey);
        }
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
      }
      entries.set(key, { kind, failures, recordedAt: t, until: t + delayMs });
      return { kind, failures, delayMs, firstFailure: !sameKind };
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
  return undefined;
}

function keyMatchesShareId(key: string, shareId: string): boolean {
  try {
    const parsed = JSON.parse(key) as unknown[];
    return parsed[3] === shareId;
  } catch {
    return false;
  }
}

export const standbyPublishBackoff = createStandbySyncBackoff();
export const standbyUsageImportBackoff = createStandbySyncBackoff();
export const standbyUsageReportBackoff = createStandbySyncBackoff({ maxEntries: STANDBY_USAGE_REPORT_BACKOFF_MAX_ENTRIES });

export function resetStandbyPublishBackoff(options: { kind?: StandbySyncFailureKind; shareId?: string } = {}): void {
  if (!options.kind && !options.shareId) {
    standbyPublishBackoff.clear();
    return;
  }
  standbyPublishBackoff.clearMatching((key, kind) =>
    (!options.kind || kind === options.kind)
    && (!options.shareId || keyMatchesShareId(key, options.shareId)));
}

export function resetStandbyUsageBackoff(options: { shareId?: string } = {}): void {
  if (!options.shareId) {
    standbyUsageImportBackoff.clear();
    standbyUsageReportBackoff.clear();
    return;
  }
  const shareId = options.shareId;
  standbyUsageImportBackoff.clearMatching(key => keyMatchesShareId(key, shareId));
  standbyUsageReportBackoff.clearMatching(key => keyMatchesShareId(key, shareId));
}

export function resetAllStandbySyncBackoff(): void {
  standbyPublishBackoff.clear();
  standbyUsageImportBackoff.clear();
  standbyUsageReportBackoff.clear();
}
