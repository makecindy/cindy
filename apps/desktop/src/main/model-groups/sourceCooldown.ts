import type { ModelGroupCandidate } from '../../shared/modelGroups.js';
import { pluginEngineHostProviderIdFromProviderId } from '../../shared/pluginEngines.js';

export type ModelGroupFailureCooldownKind = 'connection' | 'billing' | 'model' | 'device';

export interface ModelGroupFailureTarget {
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  accountId?: string | null;
}

export interface RecordRouteSourceFailureOptions {
  now?: number;
  providerWide?: boolean;
}

interface CooldownEntry {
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
  return JSON.stringify(['provider', scope, locOf(agentDeviceId), ownerProviderOf(agentDeviceId, providerId)]);
}

function accountKey(scope: string, agentDeviceId: string | null | undefined, providerId: string, accountId: string): string {
  return JSON.stringify(['account', scope, locOf(agentDeviceId), ownerProviderOf(agentDeviceId, providerId), accountId]);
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

function writeCooldown(key: string, kind: ModelGroupFailureCooldownKind, now: number): number {
  const existing = entries.get(key);
  const strikes = existing && existing.untilMs > now ? existing.strikes + 1 : 1;
  const steps = COOLDOWN_STEPS_MS[kind];
  const durationMs = steps[Math.min(strikes - 1, steps.length - 1)]!;
  const untilMs = Math.max(existing?.untilMs ?? 0, now + durationMs);
  entries.delete(key);
  pruneExpired(now);
  entries.set(key, { untilMs, strikes, kind });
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
    return writeCooldown(deviceKey(scope, deviceId), 'device', now);
  }

  if (!providerId) return 0;

  if (kind === 'model') {
    if (!agentKind || !model) return 0;
    return writeCooldown(modelKey(scope, deviceId, providerId, agentKind, model, accountId), 'model', now);
  }

  if (kind === 'connection' && options.providerWide) {
    const providerUntil = writeCooldown(providerKey(scope, deviceId, providerId), 'connection', now);
    if (accountId) {
      return Math.max(providerUntil, writeCooldown(accountKey(scope, deviceId, providerId, accountId), 'connection', now));
    }
    return providerUntil;
  }

  if (accountId) {
    return writeCooldown(accountKey(scope, deviceId, providerId, accountId), kind, now);
  }

  return writeCooldown(providerKey(scope, deviceId, providerId), kind, now);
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
  const filterProviderOwner = rawFilterProvider && (filterLoc === null || filterLoc === 'local')
    ? (pluginEngineHostProviderIdFromProviderId(rawFilterProvider) ?? rawFilterProvider)
    : rawFilterProvider;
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
      const ownerProvider = parsed[2] === 'local'
        ? (pluginEngineHostProviderIdFromProviderId(entryProvider) ?? entryProvider)
        : entryProvider;
      const matchesFilterId = (id: string) =>
        rawFilterProvider === null || id === rawFilterProvider || id === filterProviderOwner;
      const matchedExact = matchesFilterId(entryProvider) && (!providerMatches || providerMatches(entryProvider));
      const matchedOwner = ownerProvider !== entryProvider
        && matchesFilterId(ownerProvider)
        && (!providerMatches || providerMatches(ownerProvider));
      if (!matchedExact && !matchedOwner) continue;
    }
    if (filterAccount !== null) {
      if (kind === 'device') continue;
      if (kind === 'account' && parsed[4] !== filterAccount) continue;
      if (kind === 'model' && parsed[6] !== '' && parsed[6] !== filterAccount) continue;
    }
    entries.delete(key);
  }
}

export function routeSourceCooldownUntil(
  scope: string,
  candidate: Pick<ModelGroupCandidate, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>,
  now: number,
): number | null {
  const deviceId = candidate.agentDeviceId?.trim() || null;
  const providerId = candidate.providerId?.trim() || null;
  const accountId = candidate.accountId?.trim() || null;
  let untilMs = 0;
  if (deviceId) {
    untilMs = Math.max(untilMs, readCooldown(deviceKey(scope, deviceId), now) ?? 0);
  }
  if (providerId) {
    untilMs = Math.max(untilMs, readCooldown(providerKey(scope, deviceId, providerId), now) ?? 0);
    if (accountId) {
      untilMs = Math.max(untilMs, readCooldown(accountKey(scope, deviceId, providerId, accountId), now) ?? 0);
    }
    untilMs = Math.max(untilMs, readCooldown(modelKey(scope, deviceId, providerId, candidate.agentKind, candidate.model, accountId), now) ?? 0);
    if (accountId) {
      untilMs = Math.max(untilMs, readCooldown(modelKey(scope, deviceId, providerId, candidate.agentKind, candidate.model, null), now) ?? 0);
    }
  }
  return untilMs > now ? untilMs : null;
}

export function resetRouteSourceCooldownsForTests(): void {
  entries.clear();
}
