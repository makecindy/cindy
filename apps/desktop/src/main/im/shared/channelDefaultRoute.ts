import type { AgentKind, EngineKind } from '@cindy/maker-core';

import type { ImDefaultSettings } from '../../../shared/imDefaultSettings.js';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines.js';

export interface ImDefaultRoute {
  agentDeviceId?: string | null;
  agentKind: EngineKind;
  model: string;
  providerId: string | null;
  effort: string | null;
}

export type ImWorkspaceOrigin = 'settings' | 'manual';

export interface ImDefaultRouteRecordOptions {
  workspaceOrigin?: ImWorkspaceOrigin;
}

export interface ImDefaultRouteRecord {
  v: 1;
  fp: string;
  route: ImDefaultRoute;
  pendingRoute?: ImDefaultRoute;
  pendingFp?: string;
  pendingRev?: number;
  manual?: true;
  workspaceOrigin?: ImWorkspaceOrigin;
}

const AGENT_KINDS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const ENGINE_KINDS: readonly EngineKind[] = ['claude-code', 'codex', 'pi', 'acp'];

export function fingerprintImDefaultSettings(raw: ImDefaultSettings): string {
  const acp = raw.agents.acp;
  return JSON.stringify([
    raw.agentKind,
    AGENT_KINDS.map((agent) => {
      const settings = raw.agents[agent];
      return settings ? [settings.providerId ?? null, settings.model, settings.effort,
        ...(settings.agentDeviceId ? [settings.agentDeviceId] : [])] : null;
    }),
    ...(acp ? [[acp.providerId ?? null, acp.model, acp.effort,
      ...(acp.agentDeviceId ? [acp.agentDeviceId] : [])]] : []),
    ...(raw.modelGroup ? [raw.modelGroup] : []),
  ]);
}

export function defaultFingerprintUsesModelGroup(fp: string, modelGroupId: string): boolean {
  const start = fp.indexOf('[');
  if (start < 0) return false;
  let value: unknown;
  try {
    value = JSON.parse(fp.slice(start));
  } catch {
    return false;
  }
  return Array.isArray(value) && value.some((item) => typeof item === 'string'
    && (item === modelGroupId || defaultFingerprintUsesModelGroup(item, modelGroupId)));
}

function parseRoute(value: unknown): ImDefaultRoute | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (!ENGINE_KINDS.includes(r.agentKind as EngineKind)) return null;
  if (typeof r.model !== 'string' || !r.model) return null;
  if (r.providerId !== null && typeof r.providerId !== 'string') return null;
  if (r.effort !== null && typeof r.effort !== 'string') return null;
  if (r.agentDeviceId != null && typeof r.agentDeviceId !== 'string') return null;
  const providerId = (r.providerId as string | null) || null;
  if (r.agentKind === 'acp' && !pluginEngineKeyFromProviderId(providerId)) return null;
  return {
    ...(r.agentDeviceId ? { agentDeviceId: r.agentDeviceId as string } : {}),
    agentKind: r.agentKind as EngineKind,
    model: r.model,
    providerId,
    effort: (r.effort as string | null) || null,
  };
}

function workspaceOriginOf(value: unknown): ImWorkspaceOrigin | undefined {
  return value === 'settings' || value === 'manual' ? value : undefined;
}

export function parseImWorkspaceOrigin(json: string | null | undefined): ImWorkspaceOrigin | undefined {
  if (!json) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return workspaceOriginOf((value as Record<string, unknown>).workspaceOrigin);
}

export function preserveImWorkspaceOrigin(
  source: ImDefaultRouteRecord | string | null | undefined,
): ImDefaultRouteRecordOptions | undefined {
  const workspaceOrigin = typeof source === 'string' ? parseImWorkspaceOrigin(source) : source?.workspaceOrigin;
  return workspaceOrigin ? { workspaceOrigin } : undefined;
}

export function parseImDefaultRouteRecord(json: string | null | undefined): ImDefaultRouteRecord | null {
  if (!json) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (r.v !== 1 || typeof r.fp !== 'string') return null;
  const route = parseRoute(r.route);
  if (!route) return null;
  const manual = r.manual === true;
  const workspaceOrigin = workspaceOriginOf(r.workspaceOrigin);
  const pendingRoute = r.pendingRoute === undefined ? undefined : parseRoute(r.pendingRoute);
  if (pendingRoute === null) return null;
  const pendingFp = typeof r.pendingFp === 'string' ? r.pendingFp : undefined;
  const pendingRev = typeof r.pendingRev === 'number' && Number.isFinite(r.pendingRev) ? r.pendingRev : undefined;
  return {
    v: 1,
    fp: r.fp,
    route,
    ...(manual ? { manual: true } : {}),
    ...(workspaceOrigin ? { workspaceOrigin } : {}),
    ...(pendingRoute ? { pendingRoute } : {}),
    ...(pendingRoute && pendingFp ? { pendingFp } : {}),
    ...(pendingRoute && pendingRev !== undefined ? { pendingRev } : {}),
  };
}

export function serializeImDefaultRouteRecord(record: ImDefaultRouteRecord): string {
  return JSON.stringify(record);
}

export function buildImDefaultRouteRecord(
  fp: string,
  route: ImDefaultRoute,
  pending?: { route: ImDefaultRoute; fp: string; rev?: number },
  options?: ImDefaultRouteRecordOptions,
): string {
  return serializeImDefaultRouteRecord({
    v: 1,
    fp,
    route,
    ...(options?.workspaceOrigin ? { workspaceOrigin: options.workspaceOrigin } : {}),
    ...(pending
      ? {
          pendingRoute: pending.route,
          pendingFp: pending.fp,
          ...(pending.rev !== undefined ? { pendingRev: pending.rev } : {}),
        }
      : {}),
  });
}

export function buildImManualRouteOverrideRecord(
  route: ImDefaultRoute,
  options?: ImDefaultRouteRecordOptions,
): string {
  return serializeImDefaultRouteRecord({
    v: 1,
    fp: '',
    route,
    manual: true,
    ...(options?.workspaceOrigin ? { workspaceOrigin: options.workspaceOrigin } : {}),
  });
}

export function sameImDefaultRoute(
  a: ImDefaultRoute,
  b: ImDefaultRoute,
  normalizeProvider: (route: ImDefaultRoute) => string | null = (route) => route.providerId,
): boolean {
  return (
    a.agentKind === b.agentKind &&
    (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null) &&
    a.model === b.model &&
    (a.effort || null) === (b.effort || null) &&
    normalizeProvider(a) === normalizeProvider(b)
  );
}

export function imDefaultRouteMayNeedSync(
  record: ImDefaultRouteRecord | null,
  fp: string,
): record is ImDefaultRouteRecord {
  return !!record && record.fp !== fp;
}

export type ImDefaultRouteDecision =
  | { kind: 'adopt'; cancelPendingIntent?: true }
  | { kind: 'staged' }
  | { kind: 'switch' }
  | { kind: 'manual'; clearStalePending?: true };

export function recordClaimsPendingIntent(
  record: ImDefaultRouteRecord | null | undefined,
  pendingIntent: ImDefaultRoute | undefined,
  pendingRev: number | undefined,
  normalizeProvider?: (route: ImDefaultRoute) => string | null,
): boolean {
  if (!record || record.manual || !record.pendingRoute || !pendingIntent) return false;
  return (
    sameImDefaultRoute(pendingIntent, record.pendingRoute, normalizeProvider) &&
    (pendingRev === undefined || record.pendingRev === pendingRev)
  );
}

export function decideImDefaultRoute(input: {
  record: ImDefaultRouteRecord;
  current: ImDefaultRoute;
  target: ImDefaultRoute;
  targetFp: string;
  pendingIntent?: ImDefaultRoute;
  pendingRev?: number;
  movedByModelGroup?: boolean;
  normalizeProvider?: (route: ImDefaultRoute) => string | null;
}): ImDefaultRouteDecision {
  const same = (a: ImDefaultRoute, b: ImDefaultRoute) =>
    sameImDefaultRoute(a, b, input.normalizeProvider);
  const { record, current, target, pendingIntent } = input;
  if (record.manual) return { kind: 'manual' };
  const followingNow = input.movedByModelGroup === true
    || same(current, record.route) || (!!record.pendingRoute && same(current, record.pendingRoute));
  if (pendingIntent) {
    const ours = recordClaimsPendingIntent(record, pendingIntent, input.pendingRev, input.normalizeProvider);
    if (!ours) {
      return record.pendingRoute ? { kind: 'manual', clearStalePending: true } : { kind: 'manual' };
    }
    if (record.pendingFp ? record.pendingFp === input.targetFp : same(pendingIntent, target)) {
      return { kind: 'staged' };
    }
    return same(current, target) ? { kind: 'adopt', cancelPendingIntent: true } : { kind: 'switch' };
  }
  if (same(current, target)) return followingNow ? { kind: 'adopt' } : { kind: 'manual' };
  if (followingNow) return { kind: 'switch' };
  return { kind: 'manual' };
}
