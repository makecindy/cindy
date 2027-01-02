import type { AgentKind } from '@cindy/maker-core';
import type { ProviderShareGroupState } from '@cindy/device-link';

import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { reshareKeyForGuest, type RelayRunFailure } from '../remote-agent/host/groupRelay.js';
import type { GroupRelayLoad, GroupRelayMember, GroupRelayPlan, RemoteAgentGroupRelayDeps } from '../remote-agent/host/runHost.js';
import type { RemoteAgentInvoke, RemoteAgentPoller } from '../remote-agent/controller/runClient.js';
import { RemoteAgentRunClient } from '../remote-agent/controller/runClient.js';
import { isRemoteRunLimitError } from '../remote-agent/controller/connectionPool.js';
import { readSharedGroupStatus } from './sharedStatus.js';
import { PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS } from './remoteHandler.js';
import { providerGroupImageModelId, PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from './router.js';
import { decideProviderGroupFailure, describeProviderGroupFailure, providerGroupFailureSignals } from './failurePolicy.js';
import type { ProviderGroupOwnerScope } from './runtime.js';

export const PROVIDER_GROUP_GUEST_INCAPABLE_MS = 10 * 60_000;

export interface ProviderGroupGuestRelayDeps {
  bindFastPolicy?: RemoteAgentGroupRelayDeps['bindFastPolicy'];
  scope(): ProviderGroupOwnerScope;
  readGroup(providerId: string): ProviderGroupConfig | null;
  connect(agentDeviceId: string): { invoke: RemoteAgentInvoke; poller: RemoteAgentPoller };
  readResetAt?(failure: RelayRunFailure): number | null;
  readLocalReservePercent(providerId: string): number;
  reshareAllows?(agentDeviceId: string, reshareKey: string | undefined): boolean;
  noteReshareDenied?(agentDeviceId: string, reshareKey: string): void;
  reshareNeedsUpdate?(agentDeviceId: string): boolean;
  now(): number;
  log: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function planGroupReplacement(
  relay: RemoteAgentGroupRelayDeps | undefined,
  input: Pick<Parameters<RemoteAgentGroupRelayDeps['plan']>[0], 'kind' | 'providerId' | 'model' | 'exclude' | 'reserve'>,
  { controller, isCurrent, sameDevice, beforeOtherMembers }: {
    controller: string; isCurrent(): boolean;
    sameDevice?: { member: GroupRelayMember; canSwitchAccount(): Promise<boolean> };
    beforeOtherMembers?(): boolean;
  },
): Promise<GroupRelayPlan | null> {
  if (!relay || !isCurrent()) return null;
  const reshareKey = reshareKeyForGuest(controller);
  const keepIfCurrent = (candidate: GroupRelayPlan | null, matches = true): boolean => {
    let keep = false;
    try {
      keep = matches && isCurrent();
      return keep;
    } finally {
      if (!keep && (candidate?.kind === 'member' || candidate?.kind === 'local')) candidate.load?.release();
    }
  };
  if (sameDevice) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const available = await Promise.race([
      sameDevice.canSwitchAccount().catch(() => false),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 2_000); }),
    ]).finally(() => clearTimeout(timer));
    if (!isCurrent()) return null;
    if (available) {
      const candidate = await relay.plan({ ...input, exclude: new Set(), onlyMember: sameDevice.member.memberKey, reshareKey }).catch(() => null);
      if (keepIfCurrent(candidate, candidate?.kind === 'member' && sameRelayMember(candidate, sameDevice.member))) return candidate;
    }
  }
  if (!isCurrent() || beforeOtherMembers?.() === false) return null;
  const candidate = await relay.plan({ ...input, reshareKey }).catch(() => null);
  return keepIfCurrent(candidate) ? candidate : null;
}

export function sameRelayMember(left: GroupRelayMember | null, right: GroupRelayMember): boolean {
  return left?.memberKey === right.memberKey && left.agentDeviceId === right.agentDeviceId
    && left.providerId === right.providerId && left.sameAccount === right.sameAccount;
}

export function createProviderGroupGuestRelay(deps: ProviderGroupGuestRelayDeps): RemoteAgentGroupRelayDeps & {
  sharedStatus(providerId: string, guestController?: string): Promise<ProviderShareGroupState[] | null>;
} {
  const incapable = new Map<string, number>();
  const full = new Map<string, { providerId: string; until: number; isCurrent(): boolean; read?: Promise<boolean | undefined> }>();

  async function capacityBlocked(agentDeviceId: string): Promise<boolean> {
    const entry = full.get(agentDeviceId);
    if (!entry) return false;
    if (!entry.isCurrent()) { full.delete(agentDeviceId); return false; }
    const read = entry.read ??= RemoteAgentRunClient.caps(deps.connect(agentDeviceId).invoke)
      .then(caps => caps.runCapacityAvailable).catch(() => undefined)
      .finally(() => { if (entry.read === read) entry.read = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let available: boolean | undefined;
    try {
      available = await Promise.race([read, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 1_500);
      })]);
    } finally { clearTimeout(timer); }
    if (full.get(agentDeviceId) !== entry) return full.has(agentDeviceId);
    if (available === true || !entry.isCurrent() || (available === undefined && deps.now() >= entry.until)) {
      full.delete(agentDeviceId);
      return false;
    }
    if (available === false) entry.until = deps.now() + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
    return true;
  }

  function isIncapable(agentDeviceId: string): boolean {
    const until = incapable.get(agentDeviceId);
    if (until === undefined) return false;
    if (until <= deps.now()) {
      incapable.delete(agentDeviceId);
      return false;
    }
    return true;
  }

  function reshareBlocked(member: ProviderGroupConfig['members'][number], reshareKey: string | undefined): boolean {
    if (member.kind !== 'share' || !member.agentDeviceId || !deps.reshareAllows) return false;
    return !deps.reshareAllows(member.agentDeviceId, reshareKey);
  }

  return {
    ...(deps.bindFastPolicy ? { bindFastPolicy: deps.bindFastPolicy } : {}),
    sharedStatus: (providerId, guestController) => {
      const reshareKey = guestController ? reshareKeyForGuest(guestController) : undefined;
      return readSharedGroupStatus({
        scope: deps.scope,
        readGroup: deps.readGroup,
        isIncapable,
        readCaps: (member) => RemoteAgentRunClient.caps(deps.connect(member.agentDeviceId!).invoke),
        reshareState: (member) => {
          if (!reshareBlocked(member, reshareKey)) return null;
          return member.agentDeviceId && deps.reshareNeedsUpdate?.(member.agentDeviceId) ? 'needs-update' : 'unavailable';
        },
      }, providerId);
    },

    noteReshareDenied: (agentDeviceId, reshareKey) => deps.noteReshareDenied?.(agentDeviceId, reshareKey),

    async plan({ kind, model, providerId, capability, exclude, reserve, reshareKey, direct, onlyMember }) {
      const config = deps.readGroup(providerId);
      if (!config) return null;
      const scope = deps.scope();
      for (const [deviceId, entry] of full) {
        if (!entry.isCurrent() || !deps.readGroup(entry.providerId)?.members.some(member => member.agentDeviceId === deviceId)) {
          full.delete(deviceId);
        }
      }
      const skip = new Set(exclude);
      if (onlyMember) for (const member of config.members) if (member.key !== onlyMember) skip.add(member.key);
      let capacitySkipped = false;
      for (const member of config.members) {
        if (member.kind === 'device' && member.agentDeviceId && isIncapable(member.agentDeviceId)) skip.add(member.key);
        if (reshareBlocked(member, reshareKey)) skip.add(member.key);
      }
      if (!direct && capability !== 'image.generate') await Promise.all(config.members
        .filter(member => member.agentDeviceId && !member.paused && !skip.has(member.key))
        .map(async member => {
          if (await capacityBlocked(member.agentDeviceId!)) { skip.add(member.key); capacitySkipped = true; }
        }));
      if (!scope.isCurrent()) return { kind: 'unavailable' };
      let load: GroupRelayLoad | undefined;
      let settlePick: ((accepted: boolean) => void) | undefined;
      const localReserve = deps.readLocalReservePercent(providerId);
      const pick = await scope.router.pick({
        providerId,
        agentKind: kind as AgentKind,
        model,
        ...(capability ? { capability } : {}),
        ...(localReserve > 0 ? { localReservePercent: localReserve } : {}),
        exclude: skip,
        ...(exclude.size > 0 ? { fresh: true } : {}),
        ...(direct ? {
          reservePick(member, settle) {
            if (!reserve || member.kind !== 'device' || !member.agentDeviceId) return settle(false);
            load = scope.externalLoad.trackRelay(providerId, member.key);
            settlePick = settle;
          },
        } : reserve ? { onPicked: (memberKey: string) => { load = scope.externalLoad.trackRelay(providerId, memberKey); } } : {}),
      });
      if (!scope.isCurrent()) {
        settlePick?.(false);
        load?.release();
        return { kind: 'unavailable' };
      }
      if (pick.kind === 'none') return null;
      if (pick.kind === 'unavailable') {
        const { full, usageLimit, cooling } = pick;
        return {
          kind: 'unavailable',
          ...(full || capacitySkipped
            ? { full: true as const }
            : usageLimit
              ? { usageLimit }
              : cooling
                ? { cooling }
                : {}),
        };
      }
      const { member } = pick;
      if (member.kind === 'local' || !member.agentDeviceId) return { kind: 'local', ...(load ? { load } : {}) };
      const view = capability ? pick.resolved.find(row => row.member.key === member.key)?.view : undefined;
      const imageModelId = view ? providerGroupImageModelId(view, providerId, model) : undefined;
      return {
        kind: 'member',
        memberKey: member.key,
        agentDeviceId: member.agentDeviceId,
        providerId: member.providerId,
        sameAccount: member.kind === 'device',
        ...(settlePick ? { settlePick } : {}),
        ...(imageModelId ? { imageModelId } : {}),
        ...(load ? { load } : {}),
      };
    },

    connect: (agentDeviceId) => deps.connect(agentDeviceId),

    isSwitchMemberCurrent(providerId, member, reshareKey) {
      const config = deps.readGroup(providerId);
      const kind = member.agentDeviceId ? (member.sameAccount ? 'device' : 'share') : 'local';
      return config?.autoSwitch === true && config.members.some(current => current.kind === kind
        && current.key === member.memberKey && !current.paused && !reshareBlocked(current, reshareKey)
        && current.agentDeviceId === (member.agentDeviceId || null) && current.providerId === member.providerId);
    },

    isMemberAllowed(providerId, memberKey) {
      const config = deps.readGroup(providerId);
      if (!config) return memberKey === 'local';
      return config.members.some((m) => m.key === memberKey && !m.paused);
    },

    noteStartFailure(providerId, member: GroupRelayMember, error, model) {
      const config = deps.readGroup(providerId);
      if (!config) return false;
      const inGroup = config.members.some((m) => m.key === member.memberKey);
      const message = errorText(error);
      if (inGroup && isRemoteRunLimitError(error)) {
        full.set(member.agentDeviceId, { providerId, until: deps.now() + PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
          isCurrent: deps.scope().isCurrent });
      }
      if (member.sameAccount && /REMOTE_AGENT_PEER_TOO_OLD|REMOTE_AGENT_UNSUPPORTED/.test(message)) {
        if (inGroup) incapable.set(member.agentDeviceId, deps.now() + PROVIDER_GROUP_GUEST_INCAPABLE_MS);
        return config.autoSwitch;
      }
      const signals = providerGroupFailureSignals(error);
      const decision = decideProviderGroupFailure(signals, 'start');
      deps.log.info?.('provider group: failure decision', {
        phase: 'start',
        relay: true,
        member: member.memberKey,
        ...(inGroup ? {} : { inGroup: false }),
        ...describeProviderGroupFailure(signals, decision),
      });
      if (decision.action !== 'switch') return false;
      if (inGroup && decision.cool) {
        const now = deps.now();
        const scopedModel = decision.cause === 'usage-limit' || decision.cause === 'overload' ? model : undefined;
        deps.scope().router.markCooling(
          providerId,
          member.memberKey,
          now + (decision.cause === 'usage-limit' && model ? PROVIDER_GROUP_DEFAULT_COOLDOWN_MS : PROVIDER_GROUP_FAILURE_COOLDOWN_MS),
          scopedModel,
          decision.cause,
        );
      }
      return config.autoSwitch;
    },

    noteRunFailure(providerId, member: GroupRelayMember, failure, model) {
      const config = deps.readGroup(providerId);
      if (!config) return false;
      const current = config.members.find((m) => m.key === member.memberKey);
      const inGroupActive = !!current && !current.paused;
      const decision = decideProviderGroupFailure(failure, 'run');
      deps.log.info?.('provider group: failure decision', {
        phase: 'run',
        relay: true,
        member: member.memberKey,
        ...(inGroupActive ? {} : { memberActive: false }),
        ...describeProviderGroupFailure(failure, decision),
      });
      if (decision.action !== 'switch') return false;
      if (inGroupActive && decision.cool) {
        const now = deps.now();
        const resetAt = decision.cause === 'usage-limit' ? deps.readResetAt?.(failure) ?? null : null;
        const until = decision.cause === 'usage-limit'
          ? (resetAt !== null && resetAt > now
              ? Math.min(resetAt, now + PROVIDER_GROUP_MAX_REMOTE_COOLDOWN_MS)
              : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS)
          : now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
        const scopedModel = decision.cause === 'usage-limit' || decision.cause === 'overload' ? model : undefined;
        deps.scope().router.markCooling(providerId, member.memberKey,
          scopedModel ? until : Math.min(until, now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS), scopedModel, decision.cause);
      }
      return config.autoSwitch;
    },

    trackRun: (providerId, memberKey) => deps.scope().externalLoad.trackRelay(providerId, memberKey),

    async forget(agentDeviceId, relay) {
      await deps.connect(agentDeviceId).invoke([{ op: 'forget', relay }]);
    },
  };
}
