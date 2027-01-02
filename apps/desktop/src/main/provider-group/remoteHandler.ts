import { PROVIDER_METADATA_TRUST_MS, PROVIDER_RUNNING_TURNS_FIELD, readProviderMetadataContinuity } from '@cindy/device-link';

import {
  parseProviderGroupRemoteRequest,
  isProviderGroupProviderId,
  PROVIDER_GROUP_LOCAL_MEMBER_KEY,
  providerGroupDeviceCount,
  providerGroupSummaryForWire,
  publicProviderGroupConfig,
  type ProviderGroupConfig,
  type ProviderGroupRebalanceSuggestion,
  type ProviderGroupRemotePick,
  type ProviderGroupRemoteSessionGroup,
  type ProviderGroupRemoteUsageRow,
  type ProviderGroupSessionGroup,
  type ProviderGroupUsagePartAck,
  type ProviderGroupView,
} from '../../shared/providerGroup.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from './router.js';
import type { ProviderGroupOwnerScope } from './runtime.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS = 8 * 24 * 60 * 60_000;

export interface ProviderGroupRemoteHandlerDeps {
  readBoundReserve?(controller: string, request: Extract<ReturnType<typeof parseProviderGroupRemoteRequest>, { action: 'bound-reserve' }>): Promise<boolean | undefined>;
  readLocalReservePercent(providerId: string): number;
  prepareContinuity?(controller: string, request: Extract<ReturnType<typeof parseProviderGroupRemoteRequest>, { action: 'pick' }>,
    member: import('../../shared/providerGroup.js').ProviderGroupMember): Promise<Extract<ProviderGroupRemotePick, { kind: 'member' }>['continuity']>;
  bindFastPolicy?(input: { group: string; deviceId?: string | null; sessionId: string; controllerDeviceId?: string }): Promise<void>;
  scope(): ProviderGroupOwnerScope;
  readGroup(providerId: string): ProviderGroupConfig | null;
  isRemoteAllowed(providerId: string): boolean;
  now(): number;
  replaceReportedUsage?(controller: string, sinceDay: string | null, rows: ProviderGroupRemoteUsageRow[]): void;
  acceptReportedUsage?(controller: string, report: { seq: number; sinceDay: string | null; rows: ProviderGroupRemoteUsageRow[] }): Promise<boolean>;
  sessionGroup(sessionId: string): Promise<ProviderGroupSessionGroup>;
  rebalanceSuggestion?(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  rebalanceDecision?(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean>;
  rebalancePreference?(sessionId: string, enabled: boolean): Promise<boolean>;
}

const usageReportSeqs = new WeakMap<object, Map<string, number>>();

interface PendingUsageReport {
  seq: number;
  sinceDay: string | null;
  total: number;
  rows: ProviderGroupRemoteUsageRow[];
  lastAt: number;
}
const pendingUsageReports = new WeakMap<object, Map<string, PendingUsageReport>>();
export const PROVIDER_GROUP_USAGE_PART_TTL_MS = 10 * 60_000;

export function decorateProviderListWithGroups(
  result: unknown,
  readGroup: (providerId: string) => ProviderGroupConfig | null,
  running: ReadonlyMap<string, number> | null = null,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const value = result as { providers?: unknown };
  if (!Array.isArray(value.providers)) return result;
  return {
    ...value,
    providers: value.providers.map((provider: unknown) => {
      if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return provider;
      const entry = { ...(provider as Record<string, unknown>) };
      delete entry.group;
      delete entry[PROVIDER_RUNNING_TURNS_FIELD];
      if (typeof entry.id !== 'string') return entry;
      const config = isProviderGroupProviderId(entry.id) ? readGroup(entry.id) : null;
      if (config) entry.group = providerGroupSummaryForWire(config);
      if (entry.remoteInvocationEnabled !== true) return entry;
      if (running) entry[PROVIDER_RUNNING_TURNS_FIELD] = running.get(entry.id) ?? 0;
      return entry;
    }),
  };
}

export function sharedProviderGroupSize(
  deps: Pick<ProviderGroupRemoteHandlerDeps, 'readGroup' | 'isRemoteAllowed'>,
  providerId: string,
): number | null {
  if (!isProviderGroupProviderId(providerId) || !deps.isRemoteAllowed(providerId)) return null;
  const count = providerGroupDeviceCount(deps.readGroup(providerId)?.members ?? []);
  return count > 0 ? count : null;
}

export async function handleProviderGroupRemote(
  deps: ProviderGroupRemoteHandlerDeps,
  controller: string,
  raw: unknown,
): Promise<
  | ProviderGroupRemotePick
  | ProviderGroupView
  | ProviderGroupUsagePartAck
  | ProviderGroupRemoteSessionGroup
  | ProviderGroupRebalanceSuggestion
  | { ok: boolean }
  | { belowReserve: boolean }
  | Record<string, never>
> {
  const request = parseProviderGroupRemoteRequest(raw);
  if (request.action === 'session-group') return { group: await deps.sessionGroup(request.sessionId) };
  if (request.action === 'rebalance-suggestion') {
    return deps.rebalanceSuggestion ? await deps.rebalanceSuggestion(request.sessionId) : null;
  }
  if (request.action === 'rebalance-preference') {
    return { ok: await deps.rebalancePreference?.(request.sessionId, request.enabled) ?? false };
  }
  if (request.action === 'rebalance-decision') {
    return {
      ok: deps.rebalanceDecision
        ? await deps.rebalanceDecision(request.sessionId, request.memberKey, request.remember, request.clientId)
        : false,
    };
  }
  const scope = deps.scope();
  switch (request.action) {
    case 'bound-reserve': {
      if (!deps.isRemoteAllowed(request.providerId)) return {};
      const belowReserve = await deps.readBoundReserve?.(controller, request);
      return scope.isCurrent() && deps.isRemoteAllowed(request.providerId) && belowReserve !== undefined
        ? { belowReserve } : {};
    }
    case 'pick': {
      const { providerId } = request;
      if (!deps.isRemoteAllowed(providerId) || !deps.readGroup(providerId)) return { kind: 'none' };
      const excluded = new Set(request.exclude);
      while (true) {
        const configuration = JSON.stringify(deps.readGroup(providerId));
        const localReserve = deps.readLocalReservePercent(providerId);
        const pick = await scope.router.pick({
          providerId,
          agentKind: request.agentKind,
          model: request.model,
          exclude: excluded,
          ownComputer: true,
          ...(request.quotaRebalance ? { quotaRebalance: request.quotaRebalance } : {}),
          ...(request.reservePercent ? { reservePercent: request.reservePercent } : {}),
          ...(localReserve > 0 ? { localReservePercent: localReserve } : {}),
          ...(excluded.size > 0 ? { fresh: true } : {}),
          onPicked: (memberKey) =>
            scope.externalLoad.recordPick(controller, request.sessionId, providerId, memberKey),
        });
        if (!scope.isCurrent() || pick.kind === 'none') return { kind: 'none' };
        if (pick.kind === 'unavailable')
          return {
            kind: 'unavailable',
            ...(pick.full
              ? { full: true as const }
              : pick.usageLimit
                ? { usageLimit: pick.usageLimit }
                : pick.cooling
                  ? { cooling: pick.cooling }
                  : {}),
            ...(request.reservePercent ? { reserveApplied: true as const } : {}),
          };
        const { key, kind, agentDeviceId, providerId: memberProviderId } = pick.member;
        try {
          await deps.bindFastPolicy?.({
            group: providerId,
            deviceId: kind === 'local' ? null : agentDeviceId,
            sessionId: request.sessionId,
            controllerDeviceId: controller,
          });
        } catch (error) {
          if (!scope.isCurrent()) return { kind: 'none' };
          if (
            !deps.readGroup(providerId)?.autoSwitch ||
            !/REMOTE_AGENT_PEER_TOO_OLD|REMOTE_AGENT_UNAVAILABLE/.test(String(error))
          )
            throw error;
          if (excluded.has(key)) return { kind: 'unavailable' };
          excluded.add(key);
          continue;
        }
        if (!scope.isCurrent()) return { kind: 'none' };
        const continuity = await deps.prepareContinuity?.(controller, request, pick.member).catch(() => undefined);
        if (!scope.isCurrent()) return { kind: 'none' };
        if (!deps.isRemoteAllowed(providerId) || configuration !== JSON.stringify(deps.readGroup(providerId))) return { kind: 'unavailable' };
        return {
          kind: 'member',
          member: { key, kind, agentDeviceId, providerId: memberProviderId },
          label: pick.label,
          ...(continuity ? { continuity } : {}),
          ...(request.quotaRebalance ? { quotaRebalance: true as const } : {}),
          ...(request.reservePercent ? { reserveApplied: true as const } : {}),
        };
      }
    }
    case 'cool':
    case 'cool-model': {
      const config = deps.readGroup(request.providerId);
      if (!config || !config.members.some((m) => m.key === request.memberKey)) return {};
      const now = deps.now();
      const until = request.cause === 'usage-limit'
        ? Math.min(
          request.resetAt !== undefined && request.resetAt > now ? request.resetAt : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS,
          now + PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS,
        )
        : now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
      const model = request.cause === 'usage-limit' || request.cause === 'overload' ? request.model : undefined;
      scope.router.markCooling(request.providerId, request.memberKey,
        model ? until : Math.min(until, now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS), model, request.cause);
      return {};
    }
    case 'leases':
      scope.externalLoad.replaceLeases(controller, request.seq, request.entries);
      return {};
    case 'view': {
      if (!deps.isRemoteAllowed(request.providerId)) return { providerId: request.providerId, config: null, members: [] };
      const options = request.display !== undefined
        ? { display: request.display, includeGuestSupport: request.includeGuestSupport === true }
        : request.reservePercent !== undefined
        ? { model: request.model, agentKind: request.agentKind, reservePercent: request.reservePercent }
        : request.agentKind !== undefined
        ? { model: request.model, agentKind: request.agentKind, includeGuestSupport: request.includeGuestSupport === true }
        : request.model !== undefined
        ? request.includeGuestSupport === true
          ? { model: request.model, includeGuestSupport: true }
          : request.model
        : { includeGuestSupport: request.includeGuestSupport === true };
      const view = await scope.router.view(request.providerId, options);
      if (!scope.isCurrent() || !deps.isRemoteAllowed(request.providerId)) {
        return { providerId: request.providerId, config: null, members: [] };
      }
      return { ...view, config: view.config ? publicProviderGroupConfig(view.config) : null,
        providerContinuity: readProviderMetadataContinuity(view)
        ?? { stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS } };
    }
    case 'usage':
    case 'usage-part': {
      if (!scope.isCurrent()) return {};
      let seqs = usageReportSeqs.get(scope.externalLoad);
      if (!seqs) {
        seqs = new Map();
        usageReportSeqs.set(scope.externalLoad, seqs);
      }
      const ack = (committed: boolean): ProviderGroupUsagePartAck | Record<string, never> =>
        request.action === 'usage-part'
          ? { seq: request.seq, received: request.offset + request.rows.length, committed }
          : {};
      if ((seqs.get(controller) ?? -1) >= request.seq) return ack(true);
      let incoming = request.rows;
      let pending = pendingUsageReports.get(scope.externalLoad);
      if (request.action === 'usage-part') {
        if (!pending) {
          pending = new Map();
          pendingUsageReports.set(scope.externalLoad, pending);
        }
        const now = deps.now();
        for (const [device, report] of pending) {
          if (now - report.lastAt >= PROVIDER_GROUP_USAGE_PART_TTL_MS) pending.delete(device);
        }
        let report = pending.get(controller);
        if (!report || report.seq < request.seq) {
          if (request.offset !== 0) throwIpcError('PRECONDITION_FAILED', 'usage report must restart from first part');
          report = { seq: request.seq, sinceDay: request.sinceDay, total: request.total, rows: [], lastAt: now };
          pending.set(controller, report);
        }
        if (report.seq !== request.seq || report.total !== request.total || report.sinceDay !== request.sinceDay
          || request.offset !== report.rows.length) {
          throwIpcError('PRECONDITION_FAILED', 'usage report part does not match pending report');
        }
        incoming = [...report.rows, ...request.rows];
        if (incoming.length < report.total) {
          report.rows = incoming;
          report.lastAt = now;
          return ack(false);
        }
      }
      const rows = incoming.filter((row) => row.memberKey !== PROVIDER_GROUP_LOCAL_MEMBER_KEY);
      if (deps.acceptReportedUsage) await deps.acceptReportedUsage(controller, { seq: request.seq, sinceDay: request.sinceDay, rows });
      else if (deps.replaceReportedUsage) deps.replaceReportedUsage(controller, request.sinceDay, rows);
      else throwIpcError('UNSUPPORTED_CAPABILITY', 'Usage reports are not accepted on this computer');
      seqs.set(controller, Math.max(seqs.get(controller) ?? -1, request.seq));
      if ((pending?.get(controller)?.seq ?? Infinity) <= request.seq) pending?.delete(controller);
      return ack(true);
    }
  }
}
