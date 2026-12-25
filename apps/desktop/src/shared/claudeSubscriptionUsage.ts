import {
  matchScopedWindowForModel,
  scopedWindowBelongsToFamily,
  type ClaudeExtraUsageSnapshot,
  type ClaudeScopedUsageWindow,
  type ClaudeSubscriptionUsageSnapshot,
  type ClaudeUsageWindow,
} from '@cindy/maker-shared/subscription-usage';
import { claudeOveragePlanReset } from './accountUsageLimit.js';

export type {
  ClaudeExtraUsageSnapshot,
  ClaudeScopedUsageWindow,
  ClaudeSubscriptionUsageSnapshot,
  ClaudeUsageWindow,
} from '@cindy/maker-shared/subscription-usage';
export { claudeModelFamily, matchScopedWindowForModel } from '@cindy/maker-shared/subscription-usage';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toFiniteNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clampPercent(v: number): number {
  return Math.min(100, Math.max(0, v));
}

function toEpochSeconds(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  if (typeof v === 'string' && v.length > 0) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function toOptionalString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function toPositiveTimestamp(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function stripWindowUpdatedAt<T extends ClaudeUsageWindow>(window: T): T {
  if (!('updatedAt' in window)) return window;
  const { updatedAt: _dropped, ...rest } = window;
  return rest as T;
}

function parseLimitEntryWindow(entry: Record<string, unknown>, now: number): ClaudeUsageWindow | null {
  const percent = toFiniteNumber(entry.percent);
  if (percent === null) return null;
  return {
    utilization: clampPercent(percent),
    utilizationSource: 'oauth-endpoint',
    resetsAt: toEpochSeconds(entry.resets_at),
    severity: toOptionalString(entry.severity),
    updatedAt: now,
  };
}

function parseLegacyWindow(v: unknown, now: number): ClaudeUsageWindow | null {
  if (!isPlainObject(v)) return null;
  const utilization = toFiniteNumber(v.utilization);
  if (utilization === null) return null;
  return {
    utilization: clampPercent(utilization),
    utilizationSource: 'oauth-endpoint',
    resetsAt: toEpochSeconds(v.resets_at),
    updatedAt: now,
  };
}

function extraUsageNumber(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  return toFiniteNumber(value);
}

function parseExtraUsage(v: unknown): ClaudeExtraUsageSnapshot | null {
  if (!isPlainObject(v)) return null;
  const isEnabled = v.is_enabled === true;
  const utilization = extraUsageNumber(v.utilization);
  const usedCredits = extraUsageNumber(v.used_credits);
  const monthlyLimit = extraUsageNumber(v.monthly_limit);
  if (!isEnabled && utilization === null && usedCredits === null) return null;
  return {
    isEnabled,
    utilization: utilization === null ? null : clampPercent(utilization),
    usedCredits,
    monthlyLimit,
  };
}

export function parseClaudeOAuthUsageResponse(
  data: unknown,
  now: number,
): ClaudeSubscriptionUsageSnapshot | null {
  if (!isPlainObject(data)) return null;

  let fiveHour: ClaudeUsageWindow | null = null;
  let sevenDay: ClaudeUsageWindow | null = null;
  const scoped: ClaudeScopedUsageWindow[] = [];

  const limits = Array.isArray(data.limits) ? data.limits : [];
  for (const raw of limits) {
    if (!isPlainObject(raw)) continue;
    const window = parseLimitEntryWindow(raw, now);
    if (!window) continue;
    const kind = toOptionalString(raw.kind);
    if (kind === 'session') {
      fiveHour = window;
    } else if (kind === 'weekly_all') {
      sevenDay = window;
    } else if (kind === 'weekly_scoped') {
      const scope = isPlainObject(raw.scope) ? raw.scope : null;
      const model = scope && isPlainObject(scope.model) ? scope.model : null;
      const displayName = model ? toOptionalString(model.display_name) : null;
      if (displayName) {
        scoped.push({
          ...window,
          modelDisplayName: displayName,
          modelId: model ? toOptionalString(model.id) : null,
        });
      }
    }
  }

  if (!fiveHour) fiveHour = parseLegacyWindow(data.five_hour, now);
  if (!sevenDay) sevenDay = parseLegacyWindow(data.seven_day, now);
  const legacyScoped: Array<[unknown, string]> = [
    [data.seven_day_opus, 'Opus'],
    [data.seven_day_sonnet, 'Sonnet'],
    [(data as { seven_day_fable?: unknown }).seven_day_fable, 'Fable'],
  ];
  for (const [raw, displayName] of legacyScoped) {
    const family = displayName.toLowerCase();
    if (scoped.some((w) => scopedWindowBelongsToFamily(w, family))) continue;
    const window = parseLegacyWindow(raw, now);
    if (window) scoped.push({ ...window, modelDisplayName: displayName });
  }

  const extraUsage = parseExtraUsage(data.extra_usage);
  const hasExtraReading = extraUsage?.isEnabled && (extraUsage.usedCredits != null || extraUsage.utilization != null);
  if (!fiveHour && !sevenDay && scoped.length === 0 && !hasExtraReading) return null;

  return {
    fiveHour,
    sevenDay,
    scoped,
    extraUsage,
    source: 'oauth-endpoint',
    updatedAt: now,
  };
}

const UNIFIED_HEADER_PREFIX = 'anthropic-ratelimit-unified-';

function parseHeaderUtilization(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return clampPercent(n * 100);
}

function parseHeaderEpochSeconds(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function parseClaudeUnifiedRateLimitHeaders(
  headers: Readonly<Record<string, string>>,
  now: number,
): ClaudeSubscriptionUsageSnapshot | null {
  const fiveHourUtil = parseHeaderUtilization(headers[`${UNIFIED_HEADER_PREFIX}5h-utilization`]);
  const sevenDayUtil = parseHeaderUtilization(headers[`${UNIFIED_HEADER_PREFIX}7d-utilization`]);
  const status = toOptionalString(headers[`${UNIFIED_HEADER_PREFIX}status`]);
  const representativeClaim = toOptionalString(
    headers[`${UNIFIED_HEADER_PREFIX}representative-claim`],
  );

  if (fiveHourUtil === null && sevenDayUtil === null && !status) return null;

  return {
    fiveHour: fiveHourUtil === null
      ? null
      : {
        utilization: fiveHourUtil,
        resetsAt: parseHeaderEpochSeconds(headers[`${UNIFIED_HEADER_PREFIX}5h-reset`]),
      },
    sevenDay: sevenDayUtil === null
      ? null
      : {
        utilization: sevenDayUtil,
        resetsAt: parseHeaderEpochSeconds(headers[`${UNIFIED_HEADER_PREFIX}7d-reset`]),
      },
    rateLimitStatus: status,
    representativeClaim,
    source: 'unified-headers',
    updatedAt: now,
  };
}

export function parseClaudeSdkRateLimitInfo(
  info: unknown,
  now: number,
): ClaudeSubscriptionUsageSnapshot | null {
  if (!isPlainObject(info)) return null;
  const status = toOptionalString(info.status);
  const rateLimitType = toOptionalString(info.rateLimitType);
  const rawUtilization = toFiniteNumber(info.utilization);
  const utilization = rawUtilization === null
    ? null
    : clampPercent(rawUtilization <= 1 ? rawUtilization * 100 : rawUtilization);
  const rawResetsAt = toFiniteNumber(info.resetsAt);
  const resetsAt = rawResetsAt === null || rawResetsAt <= 0
    ? null
    : Math.floor(rawResetsAt > 1e12 ? rawResetsAt / 1000 : rawResetsAt);
  const window = utilization === null ? null : { utilization, resetsAt };
  const unified = isPlainObject(info.unifiedWindows) ? info.unifiedWindows : null;
  const unifiedWindow = (name: 'five_hour' | 'seven_day') => {
    const entry = unified?.[name];
    if (!isPlainObject(entry)) return null;
    const used = toFiniteNumber(entry.utilization);
    if (used === null) return null;
    const reset = toFiniteNumber(entry.resetsAt);
    return {
      utilization: clampPercent(used <= 1 ? used * 100 : used),
      resetsAt: reset === null || reset <= 0 ? null : Math.floor(reset > 1e12 ? reset / 1000 : reset),
    };
  };
  const fiveHour = unifiedWindow('five_hour') ?? (rateLimitType === 'five_hour' ? window : null);
  const sevenDay = unifiedWindow('seven_day') ?? (rateLimitType === 'seven_day' ? window : null);
  const overageStatus = toOptionalString(info.overageStatus);
  const usingOverage: boolean | undefined = info.isUsingOverage === true || info.overageInUse === true
    || rateLimitType === 'overage'
    || (status === 'rejected' && overageStatus !== null)
    ? true
    : (info.isUsingOverage === false || info.overageInUse === false ? false : undefined);
  if (!fiveHour && !sevenDay && !status && usingOverage === undefined) return null;
  return {
    fiveHour,
    sevenDay,
    rateLimitStatus: status,
    representativeClaim: rateLimitType === 'five_hour' || rateLimitType === 'seven_day' ? rateLimitType : null,
    ...(usingOverage !== undefined ? { usingOverage } : {}),
    source: 'unified-headers',
    updatedAt: now,
  };
}

const normalizedWindowSource = new WeakMap<ClaudeUsageWindow, ClaudeUsageWindow>();

function mergeHeaderWindow(
  previous: ClaudeUsageWindow | null | undefined,
  incoming: ClaudeUsageWindow | null | undefined,
  updatedAt: number | null | undefined,
  previousSource: ClaudeSubscriptionUsageSnapshot['source'],
  previousUpdatedAt: number | null | undefined,
  overrideOnExhaustion = false,
): ClaudeUsageWindow | null | undefined {
  const source = previous?.utilizationSource ?? previousSource;
  const authority = source === 'oauth-endpoint' || source === 'unified-headers' ? source : undefined;
  const previousObservedAt = authority === 'oauth-endpoint'
    ? (toPositiveTimestamp(previous?.updatedAt)
      ?? (previousSource === 'oauth-endpoint' ? toPositiveTimestamp(previousUpdatedAt) : null))
    : null;
  const carriedWindow = (window: ClaudeUsageWindow) => {
    if (window.utilizationSource === authority && window.updatedAt === (previousObservedAt ?? undefined)) return window;
    const carried: ClaudeUsageWindow = {
      ...stripWindowUpdatedAt(window),
      ...(authority ? { utilizationSource: authority } : {}),
      ...(previousObservedAt !== null ? { updatedAt: previousObservedAt } : {}),
    };
    normalizedWindowSource.set(carried, window);
    return carried;
  };
  if (!incoming) return previous ? carriedWindow(previous) : previous;
  const cleanIncoming = stripWindowUpdatedAt(incoming);
  const changedWindow = previous?.resetsAt != null && cleanIncoming.resetsAt != null
    && previous.resetsAt !== cleanIncoming.resetsAt;
  const expiredWindow = previous?.resetsAt != null && updatedAt != null
    && previous.resetsAt * 1000 <= updatedAt;
  if (!previous || changedWindow || expiredWindow)
    return { ...cleanIncoming, utilizationSource: 'unified-headers' };
  if (overrideOnExhaustion && cleanIncoming.utilization >= 100 && previous.utilization < 100) {
    return {
      ...cleanIncoming,
      utilizationSource: 'unified-headers',
      resetsAt: cleanIncoming.resetsAt ?? previous.resetsAt,
      severity: cleanIncoming.severity ?? previous.severity,
    };
  }
  if (authority === 'oauth-endpoint' && previous.resetsAt != null && updatedAt != null
      && previous.resetsAt * 1000 > updatedAt) {
    const known = carriedWindow(previous);
    return cleanIncoming.severity == null || cleanIncoming.severity === previous.severity
      ? known : { ...known, severity: cleanIncoming.severity };
  }
  return {
    ...cleanIncoming,
    utilizationSource: 'unified-headers',
    resetsAt: cleanIncoming.resetsAt ?? previous.resetsAt,
    severity: cleanIncoming.severity ?? previous.severity,
  };
}

export function hasLiveClaudeQuotaWindow(snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined, nowMs: number): boolean {
  if (!snapshot) return false;
  const live = (w: { utilization?: unknown; resetsAt?: number | null } | null | undefined) =>
    typeof w?.utilization === 'number'
    && Number.isFinite(w.utilization)
    && (w.resetsAt == null || !Number.isFinite(w.resetsAt) || w.resetsAt <= 0 || w.resetsAt * 1000 > nowMs);
  return live(snapshot.fiveHour) || live(snapshot.sevenDay)
    || (snapshot.scoped ?? []).some((w) => live(w));
}

function carryScopedWindows(
  previous: ClaudeScopedUsageWindow[] | undefined,
  previousSource: ClaudeSubscriptionUsageSnapshot['source'],
  previousUpdatedAt: number | null | undefined,
): ClaudeScopedUsageWindow[] | undefined {
  if (!previous) return previous;
  return previous.map((window) => {
    const authority = window.utilizationSource ?? previousSource;
    if (authority !== 'oauth-endpoint') {
      const clean = stripWindowUpdatedAt(window);
      return authority === 'unified-headers' ? { ...clean, utilizationSource: 'unified-headers' } : clean;
    }
    const observedAt = toPositiveTimestamp(window.updatedAt)
      ?? (previousSource === 'oauth-endpoint' ? toPositiveTimestamp(previousUpdatedAt) : null);
    return {
      ...stripWindowUpdatedAt(window),
      utilizationSource: 'oauth-endpoint',
      ...(observedAt !== null ? { updatedAt: observedAt } : {}),
    };
  });
}

export function mergeClaudeSubscriptionUsageSnapshot(
  prev: ClaudeSubscriptionUsageSnapshot | null,
  incoming: ClaudeSubscriptionUsageSnapshot,
): ClaudeSubscriptionUsageSnapshot {
  if (!prev) return incoming;

  if (
    prev.accountFingerprint
    && incoming.accountFingerprint
    && prev.accountFingerprint !== incoming.accountFingerprint
  ) {
    return incoming;
  }

  if (typeof prev.updatedAt === 'number' && typeof incoming.updatedAt === 'number'
      && incoming.updatedAt < prev.updatedAt) return prev;

  if (incoming.source === 'unified-headers') {
    const alreadyRejected = (claim: 'five_hour' | 'seven_day') =>
      incoming.rateLimitStatus === 'rejected' && incoming.representativeClaim === claim;
    const nextFiveHour = mergeHeaderWindow(
      prev.fiveHour, incoming.fiveHour, incoming.updatedAt, prev.source, prev.updatedAt, !alreadyRejected('five_hour'),
    );
    const nextSevenDay = mergeHeaderWindow(
      prev.sevenDay, incoming.sevenDay, incoming.updatedAt, prev.source, prev.updatedAt, !alreadyRejected('seven_day'),
    );
    const nextScoped = carryScopedWindows(prev.scoped, prev.source, prev.updatedAt);
    const overageReset = prev.usingOverage === true ? claudeOveragePlanReset(prev) : null;
    const usingOverage = incoming.usingOverage ?? (overageReset !== null && overageReset * 1000 <= (incoming.updatedAt ?? 0)
      ? false : prev.usingOverage);
    return {
      ...prev,
      fiveHour: nextFiveHour,
      sevenDay: nextSevenDay,
      ...(nextScoped !== undefined ? { scoped: nextScoped } : {}),
      rateLimitStatus: incoming.rateLimitStatus ?? prev.rateLimitStatus,
      representativeClaim: incoming.rateLimitStatus != null
        ? incoming.representativeClaim ?? null
        : incoming.representativeClaim ?? prev.representativeClaim,
      ...(usingOverage !== undefined ? { usingOverage } : {}),
      updatedAt: incoming.updatedAt ?? prev.updatedAt,
      accountFingerprint: incoming.accountFingerprint ?? prev.accountFingerprint,
      planDisplayName: incoming.planDisplayName === undefined ? prev.planDisplayName : incoming.planDisplayName,
      source: 'unified-headers',
    };
  }

  return {
    ...incoming,
    subscriptionType: incoming.subscriptionType ?? prev.subscriptionType,
    planTier: incoming.planTier ?? prev.planTier,
    planDisplayName: incoming.planDisplayName === undefined ? prev.planDisplayName : incoming.planDisplayName,
    accountFingerprint: incoming.accountFingerprint ?? prev.accountFingerprint,
  };
}

export function mergeClaudeSubscriptionUsageDuringRead(
  before: ClaudeSubscriptionUsageSnapshot | null | undefined,
  read: ClaudeSubscriptionUsageSnapshot,
  latest: ClaudeSubscriptionUsageSnapshot,
): ClaudeSubscriptionUsageSnapshot {
  if (read.accountFingerprint && latest.accountFingerprint && read.accountFingerprint !== latest.accountFingerprint)
    return read;
  const oldWindow = (key: 'fiveHour' | 'sevenDay') => {
    const readReset = read[key]?.resetsAt;
    const eventReset = latest[key]?.resetsAt;
    if (eventReset == null) return false;
    return readReset == null ? eventReset * 1000 <= (read.updatedAt ?? 0) : eventReset < readReset;
  };
  const oldClaim = latest.representativeClaim === 'five_hour' ? oldWindow('fiveHour')
    : latest.representativeClaim === 'seven_day' ? oldWindow('sevenDay') : false;
  const deltaWindow = (key: 'fiveHour' | 'sevenDay') => {
    const window = latest[key];
    const prior = before?.[key];
    if (!window || window === prior || (prior && normalizedWindowSource.get(window) === prior)
        || oldWindow(key)) return undefined;
    return { ...window, severity: window.severity !== prior?.severity ? window.severity : undefined };
  };
  return mergeClaudeSubscriptionUsageSnapshot(read, {
    source: 'unified-headers',
    updatedAt: Math.max(read.updatedAt ?? 0, latest.updatedAt ?? 0),
    fiveHour: deltaWindow('fiveHour'),
    sevenDay: deltaWindow('sevenDay'),
    rateLimitStatus: oldClaim ? undefined : latest.rateLimitStatus,
    representativeClaim: oldClaim ? undefined : latest.representativeClaim,
    ...(latest.usingOverage !== before?.usingOverage && !oldClaim ? { usingOverage: latest.usingOverage } : {}),
  });
}

const WINDOW_ALERT_UTILIZATION_PERCENT = 90;

export function isClaudeUsageWindowAlerting(
  window: ClaudeUsageWindow | null | undefined,
): boolean {
  if (!window) return false;
  if (
    typeof window.utilization === 'number'
    && Number.isFinite(window.utilization)
    && clampPercent(window.utilization) >= WINDOW_ALERT_UTILIZATION_PERCENT
  ) {
    return true;
  }
  const severity = window.severity?.trim().toLowerCase();
  return Boolean(severity && severity !== 'normal');
}

export function hasAlertingClaudeSessionWindow(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  modelId: string | null | undefined,
): boolean {
  if (!snapshot) return false;
  return (
    isClaudeUsageWindowAlerting(snapshot.fiveHour)
    || isClaudeUsageWindowAlerting(snapshot.sevenDay)
    || isClaudeUsageWindowAlerting(matchScopedWindowForModel(snapshot.scoped, modelId))
  );
}

export function isClaudeSubscriptionAlerting(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  modelId: string | null | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.rateLimitStatus?.trim().toLowerCase() === 'rejected') return true;
  return hasAlertingClaudeSessionWindow(snapshot, modelId);
}
