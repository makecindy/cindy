import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';
import { pluginGroupOffersModel, pluginGroupUsageState } from './pluginGroupRoutingFacts.js';
import { findCatalogModel, isModelSelectableForNewRoute } from '@cindy/model-providers';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import type { RemoteAgentCaps } from '@cindy/device-link';
import type { SubscriptionPoolScheduling } from '../../shared/subscriptionAccounts.js';

import {
  effectiveConcurrencyLimit,
  readProviderGroupCoolingInfo,
  type ProviderGroupConfig,
  type ProviderGroupCoolingInfo,
  type ProviderGroupMember,
  type ProviderGroupMemberQuota,
  type ProviderGroupDisplayRead,
  type ProviderGroupView,
  type ProviderGroupUsageLimit,
} from '../../shared/providerGroup.js';
import type { ProviderGroupBinding } from './bindings.desktop.js';
import type { ProviderGroupDirectory, ResolvedProviderGroupMember } from './directory.js';
import type { ProviderGroupFailureCause } from './failurePolicy.js';
import { applyRouteWeightStep, fiveHourTightFor, pickRouteMember, routeMembersFull, type RouteWeightStep, type SchedulableMember } from './scheduler.js';
import { createGuestSupportReader } from './sharedStatus.js';
import { providerGroupMemberUsageState, providerGroupRebalanceTarget, providerGroupUsageMatches, PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS,
  sharedClaudeQuotaAvailableSince, type ProviderGroupShareQuotaSnapshot, type ProviderGroupUsageInvalidation } from './usage.js';
import { coolingScope, currentCooling, PROVIDER_GROUP_COOLING_SCOPE_CAP, PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
  type ProviderGroupCoolingRecovery, type ProviderGroupPersistedCooling } from './cooling.js';
export { PROVIDER_GROUP_FAILURE_COOLDOWN_MS, type ProviderGroupPersistedCooling } from './cooling.js';

export function providerGroupImageModelId(
  view: NonNullable<ResolvedProviderGroupMember['view']>,
  providerId: string,
  model: string,
): string | undefined {
  if (view.subscriptionPool === 'openai') return undefined;
  const sourcePrefix = `${providerId}/`;
  const memberModel = model.startsWith(sourcePrefix) ? `${view.id}/${model.slice(sourcePrefix.length)}` : model;
  return view.imageModels?.find(item => item.id === memberModel && !item.disabled
    && item.availability !== 'requires_payment'
    && (!view.remoteModelIds || view.remoteModelIds.includes(item.id))
    && (!view.availableMediaModelIds || view.availableMediaModelIds.includes(item.id))
    && (!item.modalities || (item.modalities.input.includes('text') && item.modalities.output.includes('image'))))?.id;
}

export const PROVIDER_GROUP_DEFAULT_COOLDOWN_MS = 30 * 60_000;
export const PROVIDER_GROUP_TURN_WINDOW_MS = 30 * 60_000;

export const PROVIDER_GROUP_PICK_QUICK_MS = 3_000;

export interface ProviderGroupRouterDeps {
  directory: ProviderGroupDirectory;
  prepareGroup?(providerId: string): Promise<void>;
  readCaps?(member: ProviderGroupMember): Promise<RemoteAgentCaps>;
  readPoolModelAvailability?(member: ProviderGroupMember, model: string, options: { remote: boolean; ownComputer?: boolean }): Promise<boolean | null>;
  readPoolScheduling?(member: ProviderGroupMember, model: string, options: { remote: boolean; ownComputer?: boolean; capability?: 'image.generate'; reservePercent?: number }): Promise<SubscriptionPoolScheduling | null>;
  readGroup(providerId: string): ProviderGroupConfig | null;
  listBindings(): Record<string, ProviderGroupBinding>;
  isTurnRunning(sessionId: string): boolean;
  externalRunning?(providerId: string, memberKey: string): number;
  externalPending?(providerId: string, memberKey: string): number;
  externalResident?(providerId: string, memberKey: string): number;
  coolingStore?: {
    read(): ProviderGroupPersistedCooling;
    write(value: ProviderGroupPersistedCooling, recovered?: ProviderGroupCoolingRecovery): void;
  };
  now(): number;
}

export type ProviderGroupPickInput = {
  providerId: string;
  model: string;
  capability?: 'image.generate';
  localTask?: true;
  ownComputer?: true;
  exclude?: ReadonlySet<string>;
  fresh?: boolean;
  reservePercent?: number;
  localReservePercent?: number;
  quotaRebalance?: string;
  onPicked?(memberKey: string): void;
  reservePick?(member: ProviderGroupMember, settle: (accepted: boolean) => void): void;
  reserveFor?: string;
  preview?: true;
} & ({ agentKind: AgentKind } | { agentKind: 'acp'; capability?: never; localTask: true });

export const PROVIDER_GROUP_PREVIEW_FACTS_MS = 60_000;

export const PROVIDER_GROUP_LOCAL_PROVISIONAL_MS = 30_000;

export type ProviderGroupPickResult =
  | { kind: 'none' }
  | { kind: 'member'; member: ProviderGroupMember; label: string; resolved: ResolvedProviderGroupMember[]; facts?: SchedulableMember }
  | { kind: 'unavailable'; resolved: ResolvedProviderGroupMember[]; usageLimit?: ProviderGroupUsageLimit; cooling?: ProviderGroupCoolingInfo; full?: true };

export interface ProviderGroupRouter {
  pick(input: ProviderGroupPickInput): Promise<ProviderGroupPickResult>;
  rebalanceCandidates(
    input: Pick<ProviderGroupPickInput, 'providerId' | 'agentKind' | 'model' | 'localTask'> & { exclude: ReadonlySet<string> },
    resolved: readonly ResolvedProviderGroupMember[],
  ): { key: string; label: string; quota: ProviderGroupMemberQuota }[];
  view(providerId: string, options?: string | { model?: string; agentKind?: EngineKind; includeGuestSupport?: boolean; display?: ProviderGroupDisplayRead; reservePercent?: number }): Promise<ProviderGroupView>;
  memberViews(providerId: string): ReadonlyMap<string, () => Promise<ProviderGroupView>>;
  running(providerId: string, memberKey: string): number;
  pickProgress?(providerId: string): { lastPicked: string | null; roundPicks?: number; weightCounters?: ReadonlyMap<string, number> };
  markCooling(providerId: string, memberKey: string, until: number, model?: string, cause?: ProviderGroupFailureCause): void;
  coolingUntil(providerId: string, memberKey: string, model?: string, resolved?: ResolvedProviderGroupMember): number | null;
  markTried(sessionId: string, memberKey: string): ReadonlySet<string>;
  triedThisTurn(sessionId: string): ReadonlySet<string>;
  releaseReservation?(sessionId: string): void;
  resetTurn(sessionId: string): void;
}

function groupCoolingScope(providerId: string, model?: string): string {
  return isPluginGroupProviderId(providerId) ? (model ? `model:${model}` : '') : coolingScope(model);
}

function coolKey(providerId: string, memberKey: string): string {
  return `${providerId}\u0000${memberKey}`;
}

function createPickProgress() {
  type Round = { key: string; count: number; reset: boolean; pending: boolean; weightStep?: RouteWeightStep };
  const rounds: Round[] = [];
  let committedWeights: Map<string, number> | undefined;

  function read() {
    let lastPicked: string | null = null;
    let roundPicks: number | undefined;
    let weightCounters = committedWeights;
    for (const round of rounds) {
      roundPicks = !round.reset && lastPicked === round.key ? (roundPicks ?? 0) + round.count : round.count;
      lastPicked = round.key;
      if (round.weightStep) weightCounters = applyRouteWeightStep(weightCounters, round.weightStep);
    }
    return { lastPicked, roundPicks, weightCounters };
  }

  function reserve(key: string, weightStep?: RouteWeightStep) {
    const round: Round = { key, count: 1, reset: false, pending: true, weightStep };
    rounds.push(round);
    return (accepted: boolean) => {
      if (!round.pending) return;
      round.pending = false;
      if (!accepted) rounds.splice(rounds.indexOf(round), 1);
      else if (weightStep) {
        committedWeights = applyRouteWeightStep(committedWeights, weightStep);
        round.weightStep = undefined;
      }
      for (let i = rounds.length - 1; i > 0; i--) {
        const previous = rounds[i - 1], current = rounds[i];
        if (previous.pending || current.pending) continue;
        if (!current.reset && previous.key === current.key) current.count += previous.count;
        current.reset ||= previous.reset || previous.key !== current.key;
        rounds.splice(i - 1, 1);
      }
    };
  }

  return { read, reserve };
}

export function createProviderGroupRouter(deps: ProviderGroupRouterDeps): ProviderGroupRouter & {
  invalidatePreviewSchedules(scope?: ProviderGroupUsageInvalidation): void;
} {
  const guestSupportReader = deps.readCaps ? createGuestSupportReader(deps.readCaps) : null;
  const cooling = new Map<string, Record<string, number>>();
  const coolingReports = new WeakMap<Record<string, number>, Map<string, { at: number; backoffUntil: number }>>();
  let hasLegacyCooling = false;
  try {
    for (const [providerId, members] of Object.entries(deps.coolingStore?.read() ?? {})) {
      for (const [memberKey, value] of Object.entries(members)) {
        if (typeof value === 'number') hasLegacyCooling = true;
        const now = deps.now();
        const scopes = currentCooling(value, now);
        coolingReports.set(scopes, new Map(Object.entries(scopes).map(([scope, until]) =>
          [scope, { at: now, backoffUntil: until <= now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS ? until : 0 }])));
        cooling.set(coolKey(providerId, memberKey), scopes);
      }
    }
  } catch {
  }

  function persistCooling(recovered?: ProviderGroupCoolingRecovery): void {
    if (!deps.coolingStore) return;
    const now = deps.now();
    const value: ProviderGroupPersistedCooling = {};
    for (const [key, remembered] of cooling) {
      const scopes = currentCooling(remembered, now);
      if (Object.keys(scopes).length === 0) continue;
      const split = key.indexOf('\u0000');
      (value[key.slice(0, split)] ??= {})[key.slice(split + 1)] = scopes;
    }
    try {
      deps.coolingStore.write(value, recovered);
    } catch {
    }
  }

  if (hasLegacyCooling) persistCooling();

  const progress = new Map<string, ReturnType<typeof createPickProgress>>();
  const tried = new Map<string, { at: number; keys: Set<string> }>();
  const provisional = new Map<string, { providerId: string; memberKey: string; until: number }>();
  const poolReads = new Map<string, { cooling: Record<string, number>; apply: boolean; result: Promise<boolean | null> }>();
  const previewSchedules = new Map<string, { at: number; summary: SubscriptionPoolScheduling }>();

  function recoverableShareFailure(remembered: Record<string, number>, scope: string, now: number) {
    const report = coolingReports.get(remembered)?.get(scope);
    return report && remembered[scope] > now && !(remembered[''] > now) && report.backoffUntil <= now ? report : null;
  }

  function shareRecovered(resolved: ResolvedProviderGroupMember, model: string, remembered: Record<string, number>, scope: string) {
    const now = deps.now();
    const report = recoverableShareFailure(remembered, scope, now);
    return resolved.member.kind === 'share' && resolved.state === 'ok' && !resolved.pending
      && !resolved.providerContinuity?.stale && report !== null
      && sharedClaudeQuotaAvailableSince(resolved.shareQuota, model, now, report.at);
  }

  async function recoverPoolCooling(providerId: string, resolved: ResolvedProviderGroupMember, model: string, remote: boolean,
    ownComputer: boolean, preview = false): Promise<Record<string, number> | null> {
    const member = resolved.member;
    const key = coolKey(providerId, member.key);
    const remembered = cooling.get(key);
    const scope = groupCoolingScope(providerId, model);
    if (!scope || !remembered || !(remembered[scope] > deps.now())) return null;
    const clear = () => {
      if (cooling.get(key) === remembered && remembered[scope] > deps.now()) {
        const next = { ...remembered };
        delete next[scope];
        const report = coolingReports.get(remembered);
        if (report) coolingReports.set(next, report);
        cooling.set(key, next);
        persistCooling({ providerId, memberKey: member.key, scope, until: remembered[scope] });
      }
    };
    if (member.kind === 'share') {
      if (!shareRecovered(resolved, model, remembered, scope)) return null;
      if (!preview) clear();
      return remembered;
    }
    if (!deps.readPoolModelAvailability) return null;
    const readKey = `${key}\u0000${model}\u0000${remote}\u0000${ownComputer}`;
    let read = poolReads.get(readKey);
    if (!read) {
      const entry: { cooling: Record<string, number>; apply: boolean; result: Promise<boolean | null> } = {
        cooling: remembered, apply: !preview, result: Promise.resolve(null),
      };
      entry.result = deps.readPoolModelAvailability(member, model,
        { remote, ...(remote && ownComputer ? { ownComputer: true } : {}) }).catch(() => null).then(available => {
        if (available === true && entry.apply) clear();
        return available;
      });
      read = entry;
      poolReads.set(readKey, read);
      void read.result.finally(() => { if (poolReads.get(readKey) === read) poolReads.delete(readKey); });
    } else if (!preview) read.apply = true;
    if (read.cooling !== remembered) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const available = await Promise.race([read.result, new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS);
      })]);
      if (available === true && !preview) clear();
      return available === true && cooling.get(key) === remembered ? remembered : null;
    } finally {
      clearTimeout(timer);
    }
  }

  function currentTried(sessionId: string): Set<string> | null {
    const entry = tried.get(sessionId);
    if (!entry) return null;
    if (deps.now() - entry.at > PROVIDER_GROUP_TURN_WINDOW_MS) {
      tried.delete(sessionId);
      return null;
    }
    return entry.keys;
  }

  function coolingUntil(providerId: string, memberKey: string, model?: string, modelRecovered = false): number | null {
    const key = coolKey(providerId, memberKey);
    const scopes = currentCooling(cooling.get(key), deps.now());
    if (Object.keys(scopes).length === 0) {
      cooling.delete(key);
      return null;
    }
    const until = Math.max(scopes[''] ?? 0, modelRecovered ? 0 : scopes[groupCoolingScope(providerId, model)] ?? 0);
    return until || null;
  }

  function memberCoolingUntil(providerId: string, memberKey: string, model?: string, resolved?: ResolvedProviderGroupMember) {
    const remembered = cooling.get(coolKey(providerId, memberKey));
    const recovered = !!(model && remembered && resolved?.member.key === memberKey
      && shareRecovered(resolved, model, remembered, groupCoolingScope(providerId, model)));
    return coolingUntil(providerId, memberKey, model, recovered);
  }

  function running(providerId: string, memberKey: string): number {
    let count = 0;
    for (const [sessionId, binding] of Object.entries(deps.listBindings())) {
      if (binding.providerId === providerId && binding.memberKey === memberKey && deps.isTurnRunning(sessionId)) {
        count++;
      }
    }
    const now = deps.now();
    for (const [sessionId, entry] of provisional) {
      if (entry.until <= now || deps.isTurnRunning(sessionId)) {
        provisional.delete(sessionId);
        continue;
      }
      if (entry.providerId === providerId && entry.memberKey === memberKey) count++;
    }
    return count + (isPluginGroupProviderId(providerId) ? 0 : deps.externalRunning?.(providerId, memberKey) ?? 0);
  }

  function memberRunning(providerId: string, resolved: ResolvedProviderGroupMember): number {
    return Math.max(running(providerId, resolved.member.key), resolved.reportedRunning ?? 0);
  }

  function pendingLocalRunning(providerId: string, memberKey: string): number {
    let count = 0;
    for (const [sessionId, entry] of provisional) {
      if (entry.providerId === providerId && entry.memberKey === memberKey && entry.until > deps.now()
        && !deps.isTurnRunning(sessionId)) count++;
    }
    return count;
  }

  function offersModel(
    resolved: ResolvedProviderGroupMember,
    { agentKind, model, capability, providerId }: Pick<ProviderGroupPickInput, 'providerId' | 'agentKind' | 'model' | 'capability'>,
  ): boolean {
    if (resolved.state !== 'ok') return false;
    if (agentKind === 'acp') return isPluginGroupProviderId(providerId) && !!resolved.pluginEngine
      && pluginGroupOffersModel(resolved.pluginEngine, model)
      && pluginGroupUsageState(resolved.pluginQuota, model, deps.now()).available;
    if (!resolved.view || isPluginGroupProviderId(providerId)) return false;
    if (capability === 'image.generate') {
      return providerGroupImageModelId(resolved.view, providerId, model) !== undefined;
    }
    const found = findCatalogModel(resolved.view, model, agentKind);
    return found !== undefined
      && isModelSelectableForNewRoute(found, { userProvider: resolved.view.source === 'user' });
  }

  function usageState(r: ResolvedProviderGroupMember, model: string | undefined, now: number, agentKind?: EngineKind) {
    if (isPluginGroupProviderId(r.member.providerId) || agentKind === 'acp') return pluginGroupUsageState(r.pluginQuota, model, now);
    return providerGroupMemberUsageState(r, model, now, agentKind);
  }

  function usableFor(input: Pick<ProviderGroupPickInput, 'providerId' | 'agentKind' | 'model' | 'capability'>,
    recovered?: (memberKey: string) => boolean) {
    return (r: ResolvedProviderGroupMember) =>
      (r.providerContinuity === undefined || r.providerContinuity.remainingMs > 0)
      && offersModel(r, input) && coolingUntil(input.providerId, r.member.key, input.model, recovered?.(r.member.key)) === null
      && !usageState(r, input.model, deps.now(), input.agentKind).limited;
  }

  function pausedFor(input: Pick<ProviderGroupPickInput, 'localTask'>) {
    return (r: ResolvedProviderGroupMember) => r.member.paused && !(input.localTask === true && r.member.kind === 'local');
  }

  function poolReadOptions(input: ProviderGroupPickInput, member: ProviderGroupMember) {
    return {
      remote: member.kind !== 'local' || input.localTask !== true,
      ownComputer: input.ownComputer === true || (input.localTask === true && member.kind === 'device'),
    };
  }

  return {
    invalidatePreviewSchedules(scope) {
      for (const key of previewSchedules.keys()) {
        if (providerGroupUsageMatches(key, scope)) previewSchedules.delete(key);
      }
    },
    async pick(input) {
      const pluginGroup = isPluginGroupProviderId(input.providerId);
      if (pluginGroup !== (input.agentKind === 'acp') || (pluginGroup && (input.localTask !== true || input.quotaRebalance))) return { kind: 'none' };
      if (!pluginGroup) await deps.prepareGroup?.(input.providerId);
      const config = deps.readGroup(input.providerId);
      if (!config) return { kind: 'none' };
      if (config.localAccountIds?.length) return { kind: 'unavailable', resolved: [] };
      const recovered = new Map<string, Record<string, number>>();
      const recoveredNow = (memberKey: string) => {
        const evidence = recovered.get(memberKey);
        return evidence !== undefined && cooling.get(coolKey(input.providerId, memberKey)) === evidence;
      };
      const cooledUntil = (memberKey: string) => coolingUntil(input.providerId, memberKey, input.model, recoveredNow(memberKey));
      const offers = usableFor(input, recoveredNow);
      const usable = (r: ResolvedProviderGroupMember) => offers(r)
        && (!input.quotaRebalance || !r.providerContinuity?.stale);
      const paused = pausedFor(input);
      const selectionConfig = input.exclude?.size ? { ...config, members: config.members.filter((member) =>
        member.kind === 'local' || !input.exclude!.has(member.key) || member.key === input.quotaRebalance) } : config;
      let resolved = await deps.directory.resolveMembers(input.providerId, selectionConfig, {
        ...(pluginGroup ? { pluginModel: input.model } : {}),
        quickMs: PROVIDER_GROUP_PICK_QUICK_MS,
        enough: (r) => usable(r)
          && !paused(r)
          && !input.exclude?.has(r.member.key)
          && memberRunning(input.providerId, r) < effectiveConcurrencyLimit(r.member),
        ...(input.fresh ? { fresh: true } : {}),
      });
      if (!pluginGroup) await Promise.all(resolved.filter((r) => !r.pending && !r.providerContinuity?.stale
        && offersModel(r, input) && !paused(r) && !input.exclude?.has(r.member.key))
        .map(async (r) => {
          const options = poolReadOptions(input, r.member);
          const evidence = await recoverPoolCooling(input.providerId, r, input.model, options.remote, options.ownComputer, input.preview === true);
          if (evidence && input.preview) recovered.set(r.member.key, evidence);
        }));
      const memberReserve = (member: ProviderGroupMember): number =>
        member.kind === 'local'
          ? Math.max(input.reservePercent ?? 0, input.localReservePercent ?? 0)
          : (input.reservePercent ?? 0);
      const schedules = new Map<string, SubscriptionPoolScheduling>();
      if (!pluginGroup && deps.readPoolScheduling && !input.quotaRebalance) await Promise.all(resolved
        .filter(r => !r.pending && !r.providerContinuity?.stale && r.member.kind !== 'share'
          && offersModel(r, input) && cooledUntil(r.member.key) === null
          && !paused(r) && !input.exclude?.has(r.member.key))
        .map(async r => {
          const model = input.capability === 'image.generate' && r.view
            ? providerGroupImageModelId(r.view, input.providerId, input.model) : input.model;
          if (!model) return;
          const options = poolReadOptions(input, r.member);
          const effectiveReserve = memberReserve(r.member);
          const factsKey = JSON.stringify([r.member.agentDeviceId ?? '', r.member.providerId,
            input.providerId, r.member.key, model, options.remote, options.ownComputer, input.capability, effectiveReserve || undefined]);
          const known = previewSchedules.get(factsKey);
          if (input.preview && known && deps.now() - known.at < PROVIDER_GROUP_PREVIEW_FACTS_MS) {
            schedules.set(r.member.key, known.summary);
            return;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const summary = await Promise.race([
              deps.readPoolScheduling!(r.member, model, {
                ...options,
                ...(input.capability ? { capability: input.capability } : {}),
                ...(effectiveReserve > 0 ? { reservePercent: effectiveReserve } : {}),
              }).catch(() => null),
              new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS); }),
            ]);
            if (summary) {
              schedules.set(r.member.key, summary);
              if (r.member.kind === 'local' && summary.accounts === 0 && !summary.full) {
                previewSchedules.delete(factsKey);
              } else {
                previewSchedules.set(factsKey, { at: deps.now(), summary });
              }
              if (previewSchedules.size > 256) for (const [entry, item] of previewSchedules) {
                if (deps.now() - item.at >= PROVIDER_GROUP_PREVIEW_FACTS_MS) previewSchedules.delete(entry);
              }
            }
          } finally { clearTimeout(timer); }
        }));
      let now = deps.now();
      const resolvedByKey = new Map(resolved.map((r) => [r.member.key, r]));
      const scheduleMember = (member: ProviderGroupMember): SchedulableMember => {
        const r = resolvedByKey.get(member.key);
        if (!r) return { key: member.key, usable: false, paused: member.paused,
          running: 0, limit: 0, weight: member.weight };
        const quota = usageState(r, input.model, now, input.agentKind);
        const schedule = schedules.get(r.member.key);
        const physicalRunning = memberRunning(input.providerId, r);
        const accountFull = schedule?.accounts === 0 && schedule.full;
        const ready = schedule
          ? (r.providerContinuity === undefined || r.providerContinuity.remainingMs > 0)
            && offersModel(r, input)
            && cooledUntil(r.member.key) === null
          : usable(r);
        const minWindowLeft = schedule?.minWindowLeft ?? (schedule ? undefined : quota.minWindowLeft);
        const effectiveReserve = memberReserve(r.member);
        const belowReserve = effectiveReserve > 0 && minWindowLeft != null && minWindowLeft <= effectiveReserve;
        const residentLoad = pluginGroup ? 0 : deps.externalResident?.(input.providerId, r.member.key) ?? 0;
        return {
          key: r.member.key,
          usable: ready && !belowReserve && (!schedule || schedule.accounts > 0 || accountFull) && (!input.quotaRebalance
            || (r.member.kind !== 'share' && memberRunning(input.providerId, r) < effectiveConcurrencyLimit(r.member)
              && !!quota.quota && !fiveHourTightFor({ ...quota, running: physicalRunning }))),
          paused: paused(r),
          running: physicalRunning,
          ...(residentLoad > 0 ? { residentLoad } : {}),
          limit: accountFull ? 0 : effectiveConcurrencyLimit(r.member),
          ...(schedule?.accounts ? {
            selectionRunning: schedule.running + Math.max(pendingLocalRunning(input.providerId, r.member.key)
              + (deps.externalPending?.(input.providerId, r.member.key) ?? 0),
              running(input.providerId, r.member.key) - schedule.totalRunning),
            roundSlots: schedule.accounts,
          } : {}),
          weight: r.member.weight,
          urgency: schedule ? schedule.urgency : quota.urgency,
          fiveHourTight: schedule ? schedule.fiveHourTight : quota.fiveHourTight,
          ...(schedule
            ? (schedule.minWindowLeft !== undefined ? { minWindowLeft: schedule.minWindowLeft } : {})
            : {
                fiveHourLeft: quota.fiveHourLeft,
                ...(quota.minWindowLeft !== undefined ? { minWindowLeft: quota.minWindowLeft } : {}),
                ...('quotaSpent' in quota && quota.quotaSpent ? { quotaSpent: true } : {}),
              }),
          headroom: schedule ? (schedule.headroom ?? null) : quota.headroom,
        };
      };
      const select = (members: SchedulableMember[]) => pickRouteMember(members, config.strategy, {
        exclude: input.exclude,
        ...progress.get(input.providerId)?.read(),
        keepUnknownQuota: true,
        rotateTies: true,
      });
      let schedulable = config.members.map(scheduleMember);
      let picked = select(schedulable);
      if (!picked.key && !pluginGroup && !input.preview && !input.quotaRebalance) {
        const scope = groupCoolingScope(input.providerId, input.model);
        const exhausted = new Map<string, number>();
        const retry = resolved.filter(r => {
          const { member } = r;
          if (member.kind !== 'share' || paused(r) || input.exclude?.has(member.key)) return false;
          if (input.agentKind === 'claude-code' && r.shareQuota?.providerKind === 'claude'
            && usageState(r, input.model, now, input.agentKind).limited) {
            exhausted.set(member.key, Math.max(r.shareQuota.updatedAt, ...(r.shareQuota.otherAccounts ?? []).map(a => a.updatedAt)));
          }
          if (cooledUntil(member.key) === null) return r.state === 'offline'
            || (r.state === 'ok' && (exhausted.has(member.key) || r.providerContinuity?.stale === true || !offersModel(r, input)));
          const remembered = cooling.get(coolKey(input.providerId, member.key));
          return input.agentKind === 'claude-code' && !!remembered && !!recoverableShareFailure(remembered, scope, now);
        }).map(r => r.member);
        if (retry.length) {
          const acceptShareQuota = (member: ProviderGroupMember, quota: ProviderGroupShareQuotaSnapshot | null) => {
            const limitedAt = exhausted.get(member.key);
            if (limitedAt === undefined) return true;
            const at = deps.now();
            return sharedClaudeQuotaAvailableSince(quota, input.model, at, limitedAt)
              || (quota?.providerKind === 'claude' && quota.updatedAt > limitedAt && quota.updatedAt <= at
                && providerGroupMemberUsageState({ shareQuota: quota }, input.model, at, input.agentKind).limited);
          };
          const refreshed = await deps.directory.resolveMembers(input.providerId, { ...config, members: retry },
            { fresh: true, liveShares: true, acceptShareQuota, quickMs: PROVIDER_GROUP_PICK_QUICK_MS, enough: () => true });
          for (const r of refreshed) {
            if (r.pending) continue;
            if (r.state === 'ok' && !acceptShareQuota(r.member, r.shareQuota ?? null)) {
              resolvedByKey.set(r.member.key, { ...r, shareQuota: resolvedByKey.get(r.member.key)?.shareQuota });
              continue;
            }
            resolvedByKey.set(r.member.key, r);
            if (r.member.kind === 'share' && !r.providerContinuity?.stale && offersModel(r, input) && !paused(r)) {
              const options = poolReadOptions(input, r.member);
              await recoverPoolCooling(input.providerId, r, input.model, options.remote, options.ownComputer);
            }
          }
          resolved = Array.from(resolvedByKey.values());
          now = deps.now();
          schedulable = config.members.map(scheduleMember);
          picked = select(schedulable);
        }
      }
      const key = picked.key;
      if (!key) {
        if (!input.quotaRebalance && routeMembersFull(schedulable, { exclude: input.exclude })) {
          return { kind: 'unavailable', resolved, full: true };
        }
        const eligible = resolved.filter((r) => !paused(r) && !input.exclude?.has(r.member.key)
          && offersModel(r, input));
        let limited = false;
        let resetAtMs: number | null = null;
        let earliestCooling = Infinity;
        for (const r of eligible) {
          if (r.providerContinuity !== undefined && r.providerContinuity.remainingMs <= 0) continue;
          const quota = usageState(r, input.model, now, input.agentKind);
          const until = cooledUntil(r.member.key);
          if (quota.limited) {
            limited = true;
            if (quota.resetAtMs !== null) {
              resetAtMs = Math.min(resetAtMs ?? Infinity, Math.max(quota.resetAtMs, until ?? 0));
            }
          } else if (!input.quotaRebalance && until !== null && until > now) {
            earliestCooling = Math.min(earliestCooling, Math.ceil(until));
          }
        }
        const cooling = Number.isFinite(earliestCooling)
          ? readProviderGroupCoolingInfo({ model: input.model, resetAtMs: earliestCooling })
          : undefined;
        if (limited && (!cooling || (resetAtMs !== null && resetAtMs <= cooling.resetAtMs))) {
          return { kind: 'unavailable', resolved, usageLimit: { resetAtMs } };
        }
        return { kind: 'unavailable', resolved, ...(cooling ? { cooling } : {}) };
      }
      if (input.quotaRebalance) {
        const current = resolved.find((r) => r.member.key === input.quotaRebalance);
        const chosen = resolved.find((r) => r.member.key === key)!;
        const currentQuota = current && !current.providerContinuity?.stale
          && usageState(current, input.model, now, input.agentKind).quota;
        const targetQuota = usageState(chosen, input.model, now, input.agentKind).quota;
        if (!currentQuota || !targetQuota || providerGroupRebalanceTarget(currentQuota, [{ key, quota: targetQuota }], now) !== key) {
          return { kind: 'unavailable', resolved };
        }
      }
      const chosen = resolved.find((r) => r.member.key === key)!;
      if (input.preview) {
        return { kind: 'member', member: chosen.member, label: chosen.label, resolved, facts: schedulable.find((row) => row.key === key) };
      }
      let state = progress.get(input.providerId);
      if (!state) progress.set(input.providerId, state = createPickProgress());
      const settle = state.reserve(key, picked.weightStep);
      if (input.reservePick) input.reservePick(chosen.member, settle);
      else settle(true);
      if (input.reserveFor) {
        provisional.set(input.reserveFor, {
          providerId: input.providerId,
          memberKey: key,
          until: deps.now() + PROVIDER_GROUP_LOCAL_PROVISIONAL_MS,
        });
      }
      input.onPicked?.(key);
      return { kind: 'member', member: chosen.member, label: chosen.label, resolved };
    },

    rebalanceCandidates(input, resolved) {
      if (isPluginGroupProviderId(input.providerId)) return [];
      const config = deps.readGroup(input.providerId);
      if (!config) return [];
      const now = deps.now();
      const usable = usableFor(input);
      const paused = pausedFor(input);
      return resolved.flatMap((r) => {
        if (r.member.kind === 'share' || input.exclude.has(r.member.key) || r.providerContinuity?.stale || !usable(r) || paused(r)) return [];
        const memberLoad = memberRunning(input.providerId, r);
        if (memberLoad >= effectiveConcurrencyLimit(r.member)) return [];
        const state = usageState(r, input.model, now, input.agentKind);
        if (!state.quota || fiveHourTightFor({ ...state, running: memberLoad })) return [];
        const sameComputer = config.members.filter((m) => m.kind === r.member.kind && m.agentDeviceId === r.member.agentDeviceId);
        const account = r.view?.name || r.member.providerName;
        const label = sameComputer.length > 1 && account ? `${r.label} · ${account}` : r.label;
        return [{ key: r.member.key, label, quota: state.quota }];
      });
    },

    async view(providerId, options) {
      return readView(providerId, deps.readGroup(providerId), options);
    },

    memberViews(providerId) {
      const config = deps.readGroup(providerId);
      return new Map(config?.members.filter(member => !member.paused).map(member => [member.key,
        () => readView(providerId, { ...config, members: [member] }, { display: { memberKey: member.key, details: true } }),
      ]));
    },

    running,
    pickProgress(providerId) {
      const state = progress.get(providerId)?.read();
      return {
        lastPicked: state?.lastPicked ?? null,
        roundPicks: state?.roundPicks,
        ...(state?.weightCounters ? { weightCounters: new Map(state.weightCounters) } : {}),
      };
    },

    markCooling(providerId, memberKey, until, model, cause) {
      const key = coolKey(providerId, memberKey);
      const now = deps.now();
      const previous = cooling.get(key);
      const scopes = currentCooling(previous, now);
      const scope = groupCoolingScope(providerId, model);
      if (scope && !(scope in scopes) && Object.keys(scopes).length >= PROVIDER_GROUP_COOLING_SCOPE_CAP - 1) return;
      const reports = new Map(previous && coolingReports.get(previous));
      for (const previousScope of reports.keys()) if (!(previousScope in scopes)) reports.delete(previousScope);
      const backoff = cause === undefined ? until <= now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS : cause !== 'usage-limit';
      const backoffUntil = Math.max(reports.get(scope)?.backoffUntil ?? 0, backoff ? until : 0);
      reports.set(scope, { at: now, backoffUntil });
      scopes[scope] = Math.max(scopes[scope] ?? 0, until);
      coolingReports.set(scopes, reports);
      cooling.set(key, scopes);
      persistCooling();
    },

    coolingUntil: memberCoolingUntil,

    markTried(sessionId, memberKey) {
      const keys = currentTried(sessionId) ?? new Set<string>();
      keys.add(memberKey);
      tried.set(sessionId, { at: deps.now(), keys });
      return keys;
    },

    triedThisTurn(sessionId) {
      return currentTried(sessionId) ?? new Set<string>();
    },

    releaseReservation(sessionId) { provisional.delete(sessionId); },
    resetTurn(sessionId) {
      tried.delete(sessionId);
    },
  };

  async function readView(providerId: string, config: ProviderGroupConfig | null,
    options?: Parameters<ProviderGroupRouter['view']>[1]): Promise<ProviderGroupView> {
    if (!config) return { providerId, config: null, members: [] };
    const viewOptions = typeof options === 'string' ? { model: options } : options;
    const display = viewOptions?.display;
    if (display === 'roster') return { providerId, config, members: [], rosterOnly: true };
    if (display) {
      const member = config.members.find(entry => entry.key === display.memberKey);
      if (!member) return { providerId, config: null, members: [] };
      config = { ...config, members: [member] };
    }
    const basic = display !== undefined && !display.details;
    const model = viewOptions?.model;
    const optionsForMembers = basic ? { skipUsage: true } : undefined;
    const resolved = await deps.directory.resolveMembers(providerId, config, model && isPluginGroupProviderId(providerId)
      ? { ...optionsForMembers, pluginModel: model } : optionsForMembers);
    const readSupport = !isPluginGroupProviderId(providerId) && !basic && viewOptions?.includeGuestSupport ? guestSupportReader : null;
    const providerContinuity = (() => {
      const stamps = resolved.flatMap((entry) => entry.providerContinuity ? [entry.providerContinuity] : []);
      if (!stamps.length) return undefined;
      return { stale: stamps.some((stamp) => stamp.stale),
        remainingMs: Math.min(...stamps.map((stamp) => stamp.remainingMs)) };
    })();
    return {
      providerId,
      config,
      members: await Promise.all(resolved.map(async (r) => {
        const guestSupport = readSupport
          ? (r.member.kind === 'local' || r.state === 'ok' ? await readSupport(r.member) : 'unknown' as const)
          : undefined;
        const quota = usageState(r, model, deps.now(), viewOptions?.agentKind);
        const remembered = memberCoolingUntil(providerId, r.member.key, model, r);
        const until = quota.limited && quota.resetAtMs === null ? null
          : remembered === null ? quota.resetAtMs
          : quota.resetAtMs === null ? remembered : Math.max(remembered, quota.resetAtMs);
        const count = memberRunning(providerId, r);
        const providerName = r.pluginEngine?.name || r.view?.name || r.member.providerName;
        const state = r.member.paused
          ? 'paused' as const
          : r.state !== 'ok'
            ? r.state
            : r.pluginEngine && ((model !== undefined && !pluginGroupOffersModel(r.pluginEngine, model))
              || !pluginGroupUsageState(r.pluginQuota, model, deps.now()).available)
              ? 'unavailable' as const
            : until !== null || quota.limited
              ? 'cooling' as const
              : count >= effectiveConcurrencyLimit(r.member)
                ? 'full' as const
                : 'available' as const;
        return {
          key: r.member.key,
          kind: r.member.kind,
          label: r.label,
          ...(providerName ? { providerName } : {}),
          ...(r.ownerName ? { ownerName: r.ownerName } : {}),
          ...(r.appVersion ? { appVersion: r.appVersion } : {}),
          ...(guestSupport ? { guestSupport } : {}),
          state,
          ...(r.reason ? { reason: r.reason } : {}),
          ...(r.pluginGroupReason ? { pluginGroupReason: r.pluginGroupReason } : {}),
          running: count,
          limit: r.member.limit,
          ...(r.member.limitSet ? { limitSet: true as const } : {}),
          weight: r.member.weight,
          paused: r.member.paused,
          ...(until !== null ? { coolingUntil: until } : {}),
          ...(state === 'cooling' && quota.limited ? { usageLimit: { resetAtMs: quota.resetAtMs } } : {}),
          ...(quota.quota && r.member.kind !== 'share' ? { quota: quota.quota } : {}),
          ...(model && viewOptions?.reservePercent && (quota.limited
            || (quota.minWindowLeft != null && quota.minWindowLeft <= viewOptions.reservePercent))
            ? { belowReserve: true as const } : {}),
          ...(quota.quota && r.member.kind !== 'share' && fiveHourTightFor({ ...quota, running: count }) ? { fiveHourTight: true as const } : {}),
        };
      })),
      ...(providerContinuity ? { providerContinuity } : {}),
      ...(model ? { model } : {}),
    };
  }
}
