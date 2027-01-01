import type { ModelGroupCandidate, ModelGroupTraceEntry } from '../../shared/modelGroups.js';
import { pluginEngineHostProviderIdFromProviderId } from '../../shared/pluginEngines.js';
import { createLogger } from '../logger.js';

const log = createLogger('model-groups:cooldown');

export type ModelGroupFailureCooldownKind = 'connection' | 'billing' | 'model' | 'device';

export interface ModelGroupFailureTarget {
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  accountId?: string | null;
}

const COOLDOWN_ORIGINS = ['recovery', 'recovery-candidate', 'before-send-candidate', 'start-retry', 'unspecified'] as const;
const COOLDOWN_TRIGGERS = [
  'auth', 'usage-limit', 'source-unavailable', 'unavailable', 'overload', 'failed', 'provider_safety_refusal',
  'connection-unreachable', 'device-unavailable', 'account-unavailable', 'unspecified',
] as const;

interface CooldownSource {
  origin: typeof COOLDOWN_ORIGINS[number];
  trigger: typeof COOLDOWN_TRIGGERS[number];
}

const UNKNOWN_SOURCE: CooldownSource = { origin: 'unspecified', trigger: 'unspecified' };
const COOLDOWN_SOURCE = Symbol('modelGroupCooldownSource');

function sameSource(a: CooldownSource, b: CooldownSource): boolean {
  return a.origin === b.origin && a.trigger === b.trigger;
}

function cooldownSourceOf(target: object | undefined): CooldownSource | undefined {
  return (target as { [COOLDOWN_SOURCE]?: CooldownSource } | undefined)?.[COOLDOWN_SOURCE];
}

function withCooldownSource<T extends object>(target: T, source: CooldownSource): T {
  return { ...target, [COOLDOWN_SOURCE]: source };
}

export function carryCooldownSource<T extends object>(target: T, from: object | undefined): T {
  const source = cooldownSourceOf(from);
  return source ? withCooldownSource(target, source) : target;
}

export interface ModelGroupCooldownDiagnostic {
  origin: typeof COOLDOWN_ORIGINS[number];
  trigger?: string;
}

export interface RecordRouteSourceFailureOptions {
  now?: number;
  providerWide?: boolean;
  diagnostic?: ModelGroupCooldownDiagnostic;
}

export function modelGroupRecoveryCooldownDiagnostic(recovery: {
  unavailableDeviceId?: string;
  connectionUnreachable?: boolean;
  cooldownTrigger?: string;
}): ModelGroupCooldownDiagnostic {
  return {
    origin: 'recovery',
    trigger: recovery.unavailableDeviceId ? 'device-unavailable'
      : recovery.connectionUnreachable ? 'connection-unreachable' : recovery.cooldownTrigger,
  };
}

function fixedValue<T extends string>(values: readonly T[], value: unknown): T | 'unspecified' {
  return values.find(item => item === value) ?? 'unspecified';
}

type CooldownScope = 'device' | 'provider' | 'account' | 'model';

interface CooldownHit {
  kind?: ModelGroupFailureCooldownKind;
  scope?: CooldownScope;
  untilMs: number;
  remainingSeconds?: number;
}

export function reportRouteCooldownSkip(
  stage: 'before-send' | 'task-start',
  hit: CooldownHit,
  carrier: object,
): void {
  try {
    const source = cooldownSourceOf(carrier) ?? UNKNOWN_SOURCE;
    log.info('model group cooldown skipped a candidate', {
      stage, origin: source.origin, trigger: source.trigger, kind: hit.kind, scope: hit.scope, untilMs: hit.untilMs, remainingSeconds: hit.remainingSeconds,
    });
  } catch {
  }
}

export function reportRouteStartCooldownSkips(trace: readonly ModelGroupTraceEntry[]): void {
  try {
    const picked = trace.findIndex(entry => entry.state === 'picked');
    const reported = new Set<string>();
    for (const entry of trace.slice(0, Math.max(picked, 0))) {
      if (entry.why !== 'cooldown' || entry.coolingUntilMs === undefined) continue;
      const source = cooldownSourceOf(entry) ?? UNKNOWN_SOURCE;
      const key = `${source.origin}:${source.trigger}:${entry.cooldownKind}:${entry.cooldownScope}:${entry.coolingUntilMs}`;
      if (reported.has(key)) continue;
      reported.add(key);
      reportRouteCooldownSkip('task-start', {
        kind: entry.cooldownKind, scope: entry.cooldownScope,
        untilMs: entry.coolingUntilMs, remainingSeconds: entry.cooldownRemainingSeconds,
      }, entry);
    }
  } catch {
  }
}

interface CooldownEntry {
  source: CooldownSource;
  untilMs: number;
  strikes: number;
  kind: ModelGroupFailureCooldownKind;
}

const MAX_COOLDOWN_ENTRIES = 512;

const COOLDOWN_STEPS_MS: Record<ModelGroupFailureCooldownKind, readonly number[]> = {
  device: [90_000, 180_000, 300_000],
  connection: [120_000, 240_000, 300_000],
  model: [180_000, 360_000],
  billing: [300_000, 600_000, 900_000],
};

const entries = new Map<string, CooldownEntry>();

function locOf(agentDeviceId?: string | null): string {
  return agentDeviceId?.trim() || 'local';
}

function ownerProviderOf(agentDeviceId: string | null | undefined, providerId: string): string {
  return locOf(agentDeviceId) === 'local'
    ? (pluginEngineHostProviderIdFromProviderId(providerId) ?? providerId)
    : providerId;
}

function deviceKey(scope: string, agentDeviceId: string): string {
  return JSON.stringify(['device', scope, agentDeviceId]);
}

function providerKey(scope: string, agentDeviceId: string | null | undefined, providerId: string): string {
  return JSON.stringify(['provider', scope, locOf(agentDeviceId), providerId]);
}

function accountKey(scope: string, agentDeviceId: string | null | undefined, providerId: string, accountId: string): string {
  return JSON.stringify(['account', scope, locOf(agentDeviceId), providerId, accountId]);
}

function modelKey(
  scope: string,
  agentDeviceId: string | null | undefined,
  providerId: string,
  agentKind: string,
  model: string,
  accountId?: string | null,
): string {
  const normalizedKind = agentKind === 'claude-code' ? 'cc' : agentKind;
  return JSON.stringify(['model', scope, locOf(agentDeviceId), providerId, normalizedKind, model, accountId?.trim() || '']);
}

function pruneExpired(now: number): void {
  for (const [key, entry] of entries) {
    if (entry.untilMs <= now) entries.delete(key);
  }
  while (entries.size >= MAX_COOLDOWN_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

function writeCooldown(
  key: string,
  scope: CooldownScope,
  kind: ModelGroupFailureCooldownKind,
  now: number,
  diagnostic: ModelGroupCooldownDiagnostic | undefined,
): number {
  const existing = entries.get(key);
  const strikes = existing && existing.untilMs > now ? existing.strikes + 1 : 1;
  const steps = COOLDOWN_STEPS_MS[kind];
  const durationMs = steps[Math.min(strikes - 1, steps.length - 1)]!;
  const untilMs = Math.max(existing?.untilMs ?? 0, now + durationMs);
  entries.delete(key);
  pruneExpired(now);
  const written: CooldownSource = {
    origin: fixedValue(COOLDOWN_ORIGINS, diagnostic?.origin),
    trigger: fixedValue(COOLDOWN_TRIGGERS, diagnostic?.trigger),
  };
  const mixed = existing && existing.untilMs > now && !sameSource(existing.source, written);
  entries.set(key, { untilMs, strikes, kind, source: mixed ? UNKNOWN_SOURCE : written });
  try {
    log.info('model group cooldown written', {
      origin: written.origin,
      trigger: written.trigger,
      kind, scope, strikes, durationMs: untilMs - now, untilMs,
    });
  } catch {
  }
  return untilMs;
}

function readCooldown(key: string, now: number): number | null {
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.untilMs <= now) {
    entries.delete(key);
    return null;
  }
  return entry.untilMs;
}

export function recordRouteSourceFailure(
  scope: string,
  target: ModelGroupFailureTarget,
  kind: ModelGroupFailureCooldownKind,
  options: RecordRouteSourceFailureOptions = {},
): number {
  const now = options.now ?? Date.now();
  const deviceId = target.agentDeviceId?.trim() || null;
  const providerId = target.providerId?.trim() || null;
  const accountId = target.accountId?.trim() || null;
  const agentKind = target.agentKind?.trim() || null;
  const model = target.model?.trim() || null;

  if (kind === 'device') {
    if (!deviceId) return 0;
    return writeCooldown(deviceKey(scope, deviceId), 'device', 'device', now, options.diagnostic);
  }

  if (!providerId) return 0;

  if (kind === 'model') {
    if (!agentKind || !model) return 0;
    return writeCooldown(
      modelKey(scope, deviceId, providerId, agentKind, model, accountId), 'model', 'model', now, options.diagnostic,
    );
  }

  if (kind === 'connection' && options.providerWide) {
    const providerUntil = writeCooldown(
      providerKey(scope, deviceId, providerId), 'provider', 'connection', now, options.diagnostic,
    );
    if (accountId) {
      return Math.max(providerUntil, writeCooldown(
        accountKey(scope, deviceId, providerId, accountId), 'account', 'connection', now, options.diagnostic,
      ));
    }
    return providerUntil;
  }

  if (accountId) {
    return writeCooldown(accountKey(scope, deviceId, providerId, accountId), 'account', kind, now, options.diagnostic);
  }

  return writeCooldown(providerKey(scope, deviceId, providerId), 'provider', kind, now, options.diagnostic);
}

export function clearRouteSourceFailure(scope: string, target: ModelGroupFailureTarget): void {
  const deviceId = target.agentDeviceId?.trim() || null;
  const providerId = target.providerId?.trim() || null;
  const accountId = target.accountId?.trim() || null;
  const agentKind = target.agentKind?.trim() || null;
  const model = target.model?.trim() || null;

  if (deviceId) entries.delete(deviceKey(scope, deviceId));
  if (!providerId) return;
  entries.delete(providerKey(scope, deviceId, providerId));
  if (accountId) entries.delete(accountKey(scope, deviceId, providerId, accountId));
  if (agentKind && model) {
    entries.delete(modelKey(scope, deviceId, providerId, agentKind, model, accountId));
    if (accountId) entries.delete(modelKey(scope, deviceId, providerId, agentKind, model, null));
  }
}

export function clearRouteScopeFailures(
  scope: string,
  filter?: {
    providerId?: string | null;
    providerMatches?: (providerId: string) => boolean;
    agentDeviceId?: string | null;
    accountId?: string | null;
  },
): void {
  const rawFilterProvider = filter?.providerId?.trim() || null;
  const providerMatches = filter?.providerMatches;
  const hasProviderFilter = rawFilterProvider !== null || providerMatches !== undefined;
  const filterAccount = filter?.accountId?.trim() || null;
  const hasDeviceFilter = filter?.agentDeviceId !== undefined;
  const filterLoc = hasDeviceFilter ? locOf(filter?.agentDeviceId) : null;
  const matchesProvider = (id: string) =>
    (rawFilterProvider === null || id === rawFilterProvider) && (!providerMatches || providerMatches(id));
  for (const key of [...entries.keys()]) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || parsed[1] !== scope) continue;
    if (filterLoc !== null && parsed[2] !== filterLoc) continue;
    const kind = parsed[0];
    if (hasProviderFilter) {
      if (kind === 'device' || typeof parsed[3] !== 'string') continue;
      const entryProvider = parsed[3];
      const ownerProvider = ownerProviderOf(parsed[2], entryProvider);
      if (!matchesProvider(entryProvider) && (ownerProvider === entryProvider || !matchesProvider(ownerProvider))) continue;
    }
    if (filterAccount !== null) {
      if (kind === 'device') continue;
      if (kind === 'account' && parsed[4] !== filterAccount) continue;
      if (kind === 'model' && parsed[6] !== '' && parsed[6] !== filterAccount) continue;
    }
    entries.delete(key);
  }
}

export function routeSourceCooldownDetails(
  scope: string,
  candidate: Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>,
  now: number,
): { untilMs: number; kind: ModelGroupFailureCooldownKind; scope: 'device' | 'provider' | 'account' | 'model' } | null {
  const deviceId = candidate.agentDeviceId?.trim() || null;
  const providerId = candidate.providerId?.trim() || null;
  const accountId = candidate.accountId?.trim() || null;
  const keys: { key: string; scope: 'device' | 'provider' | 'account' | 'model' }[] = [];
  if (deviceId) keys.push({ key: deviceKey(scope, deviceId), scope: 'device' });
  if (providerId) {
    const owner = ownerProviderOf(deviceId, providerId);
    for (const id of owner === providerId ? [providerId] : [providerId, owner]) {
      keys.push({ key: providerKey(scope, deviceId, id), scope: 'provider' });
      if (accountId) keys.push({ key: accountKey(scope, deviceId, id, accountId), scope: 'account' });
    }
    keys.push({ key: modelKey(scope, deviceId, providerId, candidate.agentKind, candidate.model, accountId), scope: 'model' });
    if (accountId) keys.push({ key: modelKey(scope, deviceId, providerId, candidate.agentKind, candidate.model, null), scope: 'model' });
  }
  let best: { untilMs: number; kind: ModelGroupFailureCooldownKind; scope: 'device' | 'provider' | 'account' | 'model' } | null = null;
  let source: CooldownSource | undefined;
  for (const item of keys) {
    const untilMs = readCooldown(item.key, now);
    const entry = entries.get(item.key);
    if (untilMs === null || !entry) continue;
    if (best === null || untilMs > best.untilMs) {
      best = { untilMs, kind: entry.kind, scope: item.scope };
      source = entry.source;
    } else if (untilMs === best.untilMs && source && !sameSource(source, entry.source)) {
      source = UNKNOWN_SOURCE;
    }
  }
  return best && source && !sameSource(source, UNKNOWN_SOURCE) ? withCooldownSource(best, source) : best;
}

export function routeSourceCooldownUntil(
  scope: string,
  candidate: Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>,
  now: number,
): number | null {
  return routeSourceCooldownDetails(scope, candidate, now)?.untilMs ?? null;
}

export function resetRouteSourceCooldownsForTests(): void {
  entries.clear();
}
