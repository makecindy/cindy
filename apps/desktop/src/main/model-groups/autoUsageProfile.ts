import { and, eq, gte, lte, ne, or } from 'drizzle-orm';
import type { ModelGroupTraceQuota } from '../../shared/modelGroups.js';
import { pluginEngineHostProviderIdFromProviderId } from '../../shared/pluginEngines.js';
import { getSessionRuntimeControlSnapshot } from '../maker-ipc/sessionRuntimeControl.js';
import { getDbClient } from '../localDb/client/current.js';
import { localDayKey } from '../localDb/dailySpend.js';
import { dailySessionUsage, sessions } from '../localDb/schema.js';

export const AUTO_USAGE_WINDOW_DAYS = 14;
const AUTO_USAGE_WINDOW_MS = AUTO_USAGE_WINDOW_DAYS * 86_400_000;
const AUTO_USAGE_REFRESH_TTL_MS = 2 * 60_000;
const AUTO_USAGE_DIRTY_THROTTLE_MS = 15_000;
const MAX_PRIORITY_MODELS = 128;

export interface AutoUsageSample {
  sessionId?: string;
  origin?: 'manual' | 'auto' | 'background' | 'unknown';
  providerId: string;
  agentDeviceId?: string | null;
  model: string;
  atMs: number;
  tokens?: number;
}

export interface AutoUsageSourceStats {
  weight: number;
  sessions: number;
  tokens: number;
  lastActiveAt: number;
}

interface AutoUsageTrend {
  recentTokens: number;
  previousTokens: number;
  meteredDays: Set<string>;
}

export interface AutoUsageProfileSnapshot {
  computedAtMs: number;
  activeDays: number;
  weekdayActiveDays: number;
  weekendActiveDays: number;
  bySource: ReadonlyMap<string, AutoUsageSourceStats>;
  byCandidate: ReadonlyMap<string, AutoUsageSourceStats>;
  byModel: ReadonlyMap<string, AutoUsageSourceStats>;
  demandBySource: ReadonlyMap<string, AutoUsageTrend>;
  modelPriorities: Record<string, number>;
  sessionRoutes: ReadonlyMap<string, { providerId: string; agentDeviceId: string | null }>;
}

export function canonicalUsageModelId(model: string): string {
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return '';
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

export function autoUsageSourceKey(agentDeviceId: string | null | undefined, providerId: string): string {
  const effectiveProviderId = !agentDeviceId
    ? (pluginEngineHostProviderIdFromProviderId(providerId) ?? providerId)
    : providerId;
  return `${agentDeviceId ?? ''}\u0000${effectiveProviderId}`;
}

export function autoUsageCandidateKey(
  agentDeviceId: string | null | undefined,
  providerId: string,
  model: string,
): string {
  return `${agentDeviceId ?? ''}\u0000${providerId}\u0000${canonicalUsageModelId(model)}`;
}

function recencyDecay(ageMs: number): number {
  const days = Math.max(0, ageMs / 86_400_000);
  if (days <= 3) return 1.0;
  if (days <= 7) return 0.7;
  if (days <= AUTO_USAGE_WINDOW_DAYS) return 0.4;
  return 0;
}

function sampleWeight(ageMs: number, tokens: number): number {
  const decay = recencyDecay(ageMs);
  if (decay <= 0) return 0;
  const safeTokens = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  const volumeBoost = safeTokens > 0 ? Math.min(3, Math.log10(1 + safeTokens / 10_000)) : 0;
  return decay * (1 + volumeBoost);
}

function addStats(
  map: Map<string, AutoUsageSourceStats>,
  key: string,
  weight: number,
  tokens: number,
  atMs: number,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.weight += weight;
    existing.sessions += 1;
    existing.tokens += tokens;
    if (atMs > existing.lastActiveAt) existing.lastActiveAt = atMs;
  } else {
    map.set(key, { weight, sessions: 1, tokens, lastActiveAt: atMs });
  }
}

function computeModelPriorities(byModel: ReadonlyMap<string, AutoUsageSourceStats>): Record<string, number> {
  const modelEntries = [...byModel.entries()]
    .filter(([, stats]) => stats.weight > 0)
    .sort((a, b) => b[1].weight - a[1].weight || b[1].lastActiveAt - a[1].lastActiveAt)
    .slice(0, MAX_PRIORITY_MODELS);
  const topModelWeight = modelEntries[0]?.[1].weight ?? 0;
  const modelPriorities: Record<string, number> = {};
  if (topModelWeight > 0) {
    for (const [modelId, stats] of modelEntries) {
      modelPriorities[modelId] = Math.max(0.001, Math.round((stats.weight / topModelWeight) * 1000) / 1000);
    }
  }
  return modelPriorities;
}

export function buildAutoUsageProfile(
  samples: readonly AutoUsageSample[],
  nowMs: number,
): AutoUsageProfileSnapshot {
  const cutoffMs = nowMs - AUTO_USAGE_WINDOW_MS;
  const bySource = new Map<string, AutoUsageSourceStats>();
  const byCandidate = new Map<string, AutoUsageSourceStats>();
  const byModel = new Map<string, AutoUsageSourceStats>();
  const sessionRoutes = new Map<string, { providerId: string; agentDeviceId: string | null }>();
  const demandBySource = new Map<string, AutoUsageTrend>();
  const today = localDayKey(nowMs);
  const recentStart = new Date(nowMs);
  recentStart.setDate(recentStart.getDate() - 3);
  const recentDay = localDayKey(recentStart.getTime());
  const activeDayKeys = new Set<string>();
  const weekdayKeys = new Set<string>();
  const weekendKeys = new Set<string>();

  for (const sample of samples) {
    if (!sample.providerId || !Number.isFinite(sample.atMs)) continue;
    const providerId = sample.providerId.trim();
    const agentDeviceId = sample.agentDeviceId?.trim() || null;
    if (sample.sessionId) {
      sessionRoutes.set(sample.sessionId, { providerId, agentDeviceId });
    }
    if (sample.atMs < cutoffMs || sample.atMs > nowMs + 60_000) continue;
    const tokens = typeof sample.tokens === 'number' && Number.isFinite(sample.tokens) && sample.tokens > 0 ? sample.tokens : 0;
    const weight = sampleWeight(nowMs - sample.atMs, tokens);
    if (weight <= 0) continue;

    const dayKey = localDayKey(sample.atMs);
    const srcKey = autoUsageSourceKey(agentDeviceId, providerId);
    if (tokens > 0 && dayKey < today) {
      const trend = demandBySource.get(srcKey) ?? { recentTokens: 0, previousTokens: 0, meteredDays: new Set<string>() };
      if (dayKey >= recentDay) trend.recentTokens += tokens;
      else trend.previousTokens += tokens;
      trend.meteredDays.add(dayKey);
      demandBySource.set(srcKey, trend);
    }
    if (sample.origin === 'background') continue;
    activeDayKeys.add(dayKey);
    const dow = new Date(sample.atMs).getDay();
    if (dow === 0 || dow === 6) weekendKeys.add(dayKey);
    else weekdayKeys.add(dayKey);

    const canonicalModel = canonicalUsageModelId(sample.model);
    if (!canonicalModel) continue;
    addStats(byModel, canonicalModel, weight, tokens, sample.atMs);
    if (sample.origin !== 'manual') continue;
    addStats(bySource, srcKey, weight, tokens, sample.atMs);
    addStats(byCandidate, `${srcKey}\u0000${canonicalModel}`, weight, tokens, sample.atMs);
  }

  return {
    computedAtMs: nowMs,
    activeDays: activeDayKeys.size,
    weekdayActiveDays: weekdayKeys.size,
    weekendActiveDays: weekendKeys.size,
    bySource,
    byCandidate,
    byModel,
    demandBySource,
    modelPriorities: computeModelPriorities(byModel),
    sessionRoutes,
  };
}

export function autoUsageCandidateWeight(
  profile: AutoUsageProfileSnapshot | null | undefined,
  candidate: { providerId: string; agentDeviceId?: string | null; model: string },
): number {
  if (!profile) return 0;
  const exact = profile.byCandidate.get(autoUsageCandidateKey(candidate.agentDeviceId, candidate.providerId, candidate.model))?.weight ?? 0;
  const source = profile.bySource.get(autoUsageSourceKey(candidate.agentDeviceId, candidate.providerId))?.weight ?? 0;
  if (exact <= 0 && source <= 0) return 0;
  return exact * 0.7 + source * 0.3;
}

export function effectiveRemainingTimeFactor(
  profile: AutoUsageProfileSnapshot | null | undefined,
  nowMs: number,
  resetAtMs: number | null,
): number {
  if (!profile || profile.activeDays < 4 || resetAtMs === null || resetAtMs <= nowMs) return 1;
  const remainingDays = (resetAtMs - nowMs) / 86_400_000;
  if (remainingDays < 0.25 || remainingDays > 7.5) return 1;
  const weekdayRate = profile.weekdayActiveDays / 10;
  const weekendRate = profile.weekendActiveDays / 4;
  const avgRate = (weekdayRate * 5 + weekendRate * 2) / 7;
  if (avgRate <= 0.05) return 1;

  const steps = Math.max(1, Math.min(28, Math.ceil(remainingDays * 4)));
  const stepMs = (resetAtMs - nowMs) / steps;
  let expectedRateSum = 0;
  for (let i = 0; i < steps; i += 1) {
    const mid = nowMs + stepMs * (i + 0.5);
    const dow = new Date(mid).getDay();
    expectedRateSum += dow === 0 || dow === 6 ? weekendRate : weekdayRate;
  }
  const remainingAvgRate = expectedRateSum / steps;
  const ratio = remainingAvgRate / avgRate;
  return Math.max(0.75, Math.min(1.25, ratio));
}

export function projectedQuotaWastePercent(
  profile: AutoUsageProfileSnapshot | null | undefined,
  candidate: { providerId: string; agentDeviceId?: string | null },
  quota: ModelGroupTraceQuota | null,
  nowMs: number,
): number | null {
  if (!profile || !quota || quota.resetAtMs === null || !Number.isFinite(quota.resetAtMs)
    || !Number.isFinite(quota.windowMs) || quota.windowMs <= 86_400_000
    || !Number.isFinite(quota.usedPercent) || quota.usedPercent < 0 || quota.usedPercent > 100) return null;
  const remainingMs = quota.resetAtMs - nowMs;
  const elapsedMs = quota.windowMs - remainingMs;
  if (!(remainingMs > 0 && elapsedMs >= 86_400_000)) return null;
  const trend = profile.demandBySource.get(autoUsageSourceKey(candidate.agentDeviceId, candidate.providerId));
  if (!trend || trend.meteredDays.size < 4 || trend.previousTokens <= 0) return null;
  const recentRate = trend.recentTokens / 3;
  const baselineRate = (trend.previousTokens + trend.recentTokens) / AUTO_USAGE_WINDOW_DAYS;
  const paceChange = Math.max(0.75, Math.min(1.25, recentRate / baselineRate));
  const timeFactor = effectiveRemainingTimeFactor(profile, nowMs, quota.resetAtMs);
  const expectedUse = quota.usedPercent * (remainingMs / elapsedMs) * paceChange * timeFactor;
  return Math.max(0, 100 - quota.usedPercent - expectedUse);
}

export async function readLocalAutoUsageSamples(
  sinceMs: number,
  nowMs: number,
  client = getDbClient(),
): Promise<AutoUsageSample[]> {
  const db = client.drizzle;
  const sinceDay = localDayKey(sinceMs);
  const today = localDayKey(nowMs);
  const sourceColumns = {
    sessionId: sessions.id,
    providerId: sessions.providerId,
    agentDeviceId: sessions.agentDeviceId,
    model: sessions.model,
    source: sessions.source,
    orcaRole: sessions.orcaRole,
  };
  const [sessionRows, usageRows] = await Promise.all([
    db
      .select({ ...sourceColumns, userSendAt: sessions.userSendAt, updatedAt: sessions.updatedAt })
      .from(sessions)
      .where(and(ne(sessions.status, 'deleted'), or(gte(sessions.updatedAt, sinceMs), gte(sessions.userSendAt, sinceMs))))
      .all(),
    db
      .select({ ...sourceColumns, day: dailySessionUsage.day, tokens: dailySessionUsage.tokens, atMs: dailySessionUsage.updatedAt })
      .from(dailySessionUsage)
      .innerJoin(sessions, eq(sessions.id, dailySessionUsage.sessionId))
      .where(and(gte(dailySessionUsage.day, sinceDay), lte(dailySessionUsage.day, today), ne(sessions.status, 'deleted')))
      .all(),
  ]);

  const samples: AutoUsageSample[] = [];
  const latestUsageDay = new Map<string, string>();
  const background = (row: { source: string; orcaRole: string | null }) =>
    row.orcaRole === 'worker' || row.source === 'scheduler' || row.source === 'review'
    || row.source === 'learn' || row.source === 'bot' || row.source === 'plugin';
  for (const row of usageRows) {
    const { sessionId, providerId, agentDeviceId, model, day, tokens, atMs } = row;
    if (!providerId) continue;
    const activityAt = localDayKey(atMs) === day ? atMs : new Date(`${day}T12:00:00`).getTime();
    if (!Number.isFinite(activityAt) || activityAt < sinceMs) continue;
    const previousDay = latestUsageDay.get(sessionId);
    if (!previousDay || day > previousDay) latestUsageDay.set(sessionId, day);
    samples.push({
      sessionId, providerId, agentDeviceId, model, atMs: Math.min(activityAt, nowMs), tokens,
      origin: background(row) ? 'background' : 'unknown',
    });
  }

  for (const row of sessionRows) {
    const { sessionId, providerId, agentDeviceId, model, userSendAt, updatedAt } = row;
    if (!providerId) continue;
    const change = !background(row) && getSessionRuntimeControlSnapshot(sessionId).lastRouteChange;
    if (change && change.by === 'user' && change.to.providerId === providerId && change.to.model === model
      && change.to.agentDeviceId === agentDeviceId) {
      samples.push({ sessionId, providerId, agentDeviceId, model, atMs: Date.parse(change.at), origin: 'manual' });
    }
    const meteredThrough = latestUsageDay.get(sessionId);
    const atMs = meteredThrough ? userSendAt : Math.max(userSendAt ?? 0, updatedAt);
    if (atMs == null || atMs < sinceMs || (meteredThrough && localDayKey(atMs) <= meteredThrough)) continue;
    samples.push({ sessionId, providerId, agentDeviceId, model, atMs, origin: background(row) ? 'background' : 'unknown' });
  }
  return samples;
}

export interface AutoUsageProfileStorePorts {
  scope(): string;
  readSamples(sinceMs: number, nowMs: number): Promise<readonly AutoUsageSample[]>;
  now?(): number;
}

export function createAutoUsageProfileStore(ports: AutoUsageProfileStorePorts) {
  const now = ports.now ?? Date.now;
  let cached: { scope: string; snapshot: AutoUsageProfileSnapshot; dirtyAt: number | null } | null = null;
  let inFlight: { scope: string; promise: Promise<AutoUsageProfileSnapshot | null> } | null = null;

  function triggerRefresh(scope: string): Promise<AutoUsageProfileSnapshot | null> {
    if (inFlight?.scope === scope) return inFlight.promise;
    const startedAt = now();
    const promise = Promise.resolve()
      .then(() => ports.readSamples(startedAt - AUTO_USAGE_WINDOW_MS, startedAt))
      .then((samples) => {
        if (ports.scope() !== scope || inFlight?.promise !== promise) return null;
        const snapshot = buildAutoUsageProfile(samples, now());
        cached = { scope, snapshot, dirtyAt: null };
        return snapshot;
      })
      .catch(() => (cached?.scope === scope ? cached.snapshot : null))
      .finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
    inFlight = { scope, promise };
    return promise;
  }

  function needsRefresh(entry: typeof cached, scope: string, currentMs: number): boolean {
    if (!entry || entry.scope !== scope) return true;
    if (currentMs - entry.snapshot.computedAtMs >= AUTO_USAGE_REFRESH_TTL_MS) return true;
    if (entry.dirtyAt !== null && currentMs - entry.dirtyAt >= AUTO_USAGE_DIRTY_THROTTLE_MS) return true;
    return false;
  }

  function peek(): AutoUsageProfileSnapshot | null {
    const scope = ports.scope();
    const currentMs = now();
    if (cached && cached.scope !== scope) {
      cached = null;
    }
    if (needsRefresh(cached, scope, currentMs)) {
      void triggerRefresh(scope);
    }
    return cached?.scope === scope ? cached.snapshot : null;
  }

  async function readForPreview(maxWaitMs = 200): Promise<AutoUsageProfileSnapshot | null> {
    const scope = ports.scope();
    const currentMs = now();
    if (cached && cached.scope !== scope) {
      cached = null;
    }
    const existing = cached?.scope === scope ? cached.snapshot : null;
    const previewFresh = existing && currentMs - existing.computedAtMs < 10_000 && cached?.dirtyAt === null;
    if (previewFresh) return existing;
    const work = triggerRefresh(scope);
    if (maxWaitMs <= 0) return existing;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snapshot = await Promise.race([
        work,
        new Promise<AutoUsageProfileSnapshot | null>((resolve) => {
          timer = setTimeout(() => resolve(existing), maxWaitMs);
        }),
      ]);
      return ports.scope() === scope ? snapshot : null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function markDirty(): void {
    const scope = ports.scope();
    if (cached?.scope === scope && cached.dirtyAt === null) {
      cached.dirtyAt = now();
    }
  }

  function recordPick(_candidate: { providerId: string; agentDeviceId?: string | null; model: string }): void {
    markDirty();
  }

  function dispose(): void {
    cached = null;
    inFlight = null;
  }

  return { peek, readForPreview, markDirty, recordPick, dispose };
}

export type AutoUsageProfileStore = ReturnType<typeof createAutoUsageProfileStore>;
