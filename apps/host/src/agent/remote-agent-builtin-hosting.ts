import type { GenerateRemoteText } from '../../../desktop/src/main/utility-model/remoteTextJobs.js';
import { isProviderSharePeer } from '@cindy/device-link';
import type { Maker, StartSessionOptions } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { createOwnerTokenLimit, type OwnerTokenLimitRule } from '../../../desktop/src/main/device-link/providerShareOwnerTokenLimitCore.js';
import {
  requireHostShareReserve,
  resolveEffectiveHostShareReserve,
  resolveEffectiveHostedReservePercent,
  UNKNOWN_RESERVE_HOLD_PERCENT,
} from '../../../desktop/src/main/device-link/providerShareReserveCore.js';
import { hostedProviderOffersModel } from '../../../desktop/src/main/maker-host/guest-provider-route-store.js';
import {
  bindHostedSessionProvider,
  getSessionProvider,
  hasHostedSessionModelAccess,
} from '../../../desktop/src/main/maker-host/session-provider-store.js';
import {
  hostedStartOptions,
  startHostedAfterFastPolicy,
  type HostedContextWindowBudgetResolver,
} from '../../../desktop/src/main/remote-agent/host/hostedStartOptions.js';
import { guestProviderModelIds, resolveSharedProviderId } from '../../../desktop/src/main/remote-agent/host/providerAccess.js';
import type { RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  purgeClaudeHostedSessionArtifacts,
  purgeClaudeHostedTranscripts,
  purgePiHostedSubagentRuns,
} from '../../../desktop/src/main/remote-agent/host/transcripts.js';
import type { PoolReserveHold } from '../../../desktop/src/main/subscription-accounts/poolSchedulingCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import type { HostProviderPartyUsage } from './provider-party-usage.js';

export interface HostRemoteModelAccess {
  allows(providerId: string, model: string): boolean;
  read(providerId: string): OwnerTokenLimitRule & {
    models: readonly string[] | null;
    providerModels: readonly string[] | null;
    memberBudget?: { enabled: boolean; rules: readonly unknown[] } | null;
    memberTokenLimit?: { enabled: boolean } | null;
    shareReservePercent?: number | null;
    shareReservePercentUnreadable?: true;
  };
}

export interface HostBuiltinRemoteHostingPorts {
  textAdmission?: RemoteAgentHostDeps['textAdmission'];
  getOneShot?(): { requestExplicitUtilityText: GenerateRemoteText } | undefined;
  getMaker(): Pick<Maker, 'listAvailableAgents' | 'startHostedAgentSession' | 'forkSdkSession'> | null;
  readProviders(): Promise<readonly ProviderView[]>;
  isRemoteProviderInvocationAllowed(providerId: string): boolean;
  modelAccess(): HostRemoteModelAccess | null;
  partyUsage?: Pick<HostProviderPartyUsage, 'recordDevice' | 'tokenSnapshot'>;
  piAgentHome(): string;
  settleContextWindowBudget?: HostedContextWindowBudgetResolver;
  readInheritedReserve(providerId: string): number;
  requireInheritedReserve?(providerId: string): Promise<number>;
  readBoundSubscriptionBelowReserve(
    providerId: string,
    sessionId: string,
    model: string,
    reservePercent: number,
    nativeSessionId?: string | null,
  ): Promise<PoolReserveHold | false | undefined>;
  readBoundPluginEngineBelowReserve(
    providerId: string,
    sessionId: string,
    model: string | undefined,
    reservePercent: number,
    nativeSessionId?: string | null,
  ): Promise<PoolReserveHold | false | undefined>;
  createFastModePolicy?(
    hostSessionId: string,
    providerId: () => string | null | undefined,
    requireGroupPolicy?: boolean,
  ): StartSessionOptions['fastModePolicy'] | undefined;
  bindLocalGroupFastPolicy?(providerId: string, hostSessionId: string): Promise<void>;
  receiveGroupFastPolicy?: RemoteAgentHostDeps['fastPolicy'];
  forgetGroupFastPolicy?(hostSessionIds: readonly string[]): Promise<void>;
  purge?: {
    claudeTranscripts(hostSessionIds: readonly string[]): Promise<void>;
    claudeArtifacts(nativeIds: readonly string[]): Promise<void>;
    piSubagentRuns(hostSessionIds: readonly string[], agentHome: string): Promise<void>;
  };
}

export type HostBuiltinRemoteHosting = Required<Pick<RemoteAgentHostDeps,
  | 'isAgentAvailable'
  | 'startHosted'
  | 'forkHosted'
  | 'providerAccess'
  | 'bindOwnerProviderRoute'
  | 'ownerModelAllowed'
  | 'readHostedSessionProvider'
  | 'purgeHostedTranscripts'
>> & Pick<RemoteAgentHostDeps, 'fastPolicy' | 'settleContextWindowBudget' | 'checkHostedReserve' | 'recordOwnerUsage' | 'getTextGenerator' | 'textAdmission' | 'textReservePercent'>;

const DEFAULT_PURGE: NonNullable<HostBuiltinRemoteHostingPorts['purge']> = {
  claudeTranscripts: ids => purgeClaudeHostedTranscripts(ids),
  claudeArtifacts: ids => purgeClaudeHostedSessionArtifacts(ids),
  piSubagentRuns: (ids, agentHome) => purgePiHostedSubagentRuns(ids, agentHome),
};

export function createHostBuiltinRemoteHosting(ports: HostBuiltinRemoteHostingPorts): HostBuiltinRemoteHosting {
  const purge = ports.purge ?? DEFAULT_PURGE;
  const maker = () => {
    const current = ports.getMaker();
    if (!current) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Agent runtime is unavailable');
    return current;
  };
  const providerOpenTo = (controller: string, providerId: string): boolean =>
    !isProviderSharePeer(controller) && ports.isRemoteProviderInvocationAllowed(providerId);
  const hostReserveFor = (providerId: string) => {
    const inherited = ports.readInheritedReserve(providerId);
    let hostReserve = inherited;
    try {
      const rule = ports.modelAccess()?.read(providerId);
      if (rule && !rule.shareReservePercentUnreadable) {
        hostReserve = resolveEffectiveHostShareReserve(rule.shareReservePercent, inherited);
      }
    } catch {
      hostReserve = inherited;
    }
    return hostReserve;
  };
  const modelAllowed = (providerId: string, model: string): boolean => {
    try { return ports.modelAccess()?.allows(providerId, model) === true; }
    catch { return false; }
  };
  const unreadable = () => throwIpcError('PRECONDITION_FAILED', 'Provider usage could not be read');
  const ownerTokenLimit = createOwnerTokenLimit({
    readRule: providerId => ports.modelAccess()?.read(providerId) ?? unreadable(),
    readUsage(providerId) {
      try { return ports.partyUsage!.tokenSnapshot(providerId); } catch { return unreadable(); }
    },
  });
  return {
    ...(ports.receiveGroupFastPolicy ? { fastPolicy: ports.receiveGroupFastPolicy } : {}),
    textAdmission: ports.textAdmission,
    ...(ports.partyUsage ? { recordOwnerUsage: ports.partyUsage.recordDevice } : {}),
    getTextGenerator: () => ports.textAdmission ? ports.getOneShot?.()?.requestExplicitUtilityText : undefined,
    isAgentAvailable: kind => {
      try { return ports.getMaker()?.listAvailableAgents().includes(kind) === true; }
      catch { return false; }
    },
    async startHosted(input) {
      if (input.guest) throw new Error('[REMOTE_AGENT_UNSUPPORTED] Shared-provider guests cannot start tasks on this computer yet');
      if (input.groupProviderId && !ports.bindLocalGroupFastPolicy) {
        throw new Error('[REMOTE_AGENT_UNSUPPORTED] Provider groups are not available on this computer');
      }
      maker();
      return startHostedAfterFastPolicy(
        input,
        async (providerId, hostSessionId) => {
          input.assertStartupCurrent?.();
          await ports.bindLocalGroupFastPolicy!(providerId, hostSessionId);
        },
        () => {
          const fastModePolicy = ports.createFastModePolicy?.(
            input.hostSessionId,
            () => getSessionProvider(input.hostSessionId) ?? input.options.providerId,
            input.requireGroupFastPolicy,
          );
          if (input.requireGroupFastPolicy && !fastModePolicy) {
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] Subscription Fast policy is not ready');
          }
          return maker().startHostedAgentSession(input.kind, {
            ...hostedStartOptions(input),
            ...(input.options.contextWindowBudget !== undefined ? { contextWindowBudget: input.options.contextWindowBudget } : {}),
            ...(fastModePolicy ? { fastModePolicy } : {}),
          });
        },
      );
    },
    forkHosted: async (kind, options) => maker().forkSdkSession(kind, options),
    ...(ports.settleContextWindowBudget ? { settleContextWindowBudget: ports.settleContextWindowBudget } : {}),
    readHostedSessionProvider: hostSessionId => getSessionProvider(hostSessionId),
    bindOwnerProviderRoute: (hostSessionId, providerId, allowsModel) =>
      bindHostedSessionProvider(hostSessionId, providerId, allowsModel),
    ownerModelAllowed: (hostSessionId, providerId, kind, model) => hasHostedSessionModelAccess(hostSessionId)
      && hostedProviderOffersModel(hostSessionId, providerId, kind, model),
    textReservePercent: providerId => resolveEffectiveHostedReservePercent({
      hostReserve: hostReserveFor(providerId), guest: false,
    }),
    providerAccess: {
      async models(kind, providerId, controller) {
        if (!providerOpenTo(controller, providerId)) return [];
        const views = await ports.readProviders();
        return guestProviderModelIds(views, providerId, kind)
          .filter(model => providerOpenTo(controller, providerId) && modelAllowed(providerId, model));
      },
      restricted(providerId, controller) {
        if (isProviderSharePeer(controller)) return true;
        try {
          const rule = ports.modelAccess()?.read(providerId);
          if (!rule) return true;
          return rule.models !== null || rule.providerModels !== null
            || !!(rule.memberBudget?.enabled && rule.memberBudget.rules.length)
            || !!rule.memberTokenLimit?.enabled;
        } catch { return true; }
      },
      async resolve(kind, model, providerId, controller, _sessionId, context) {
        if (isProviderSharePeer(controller)) return null;
        const views = await ports.readProviders();
        return resolveSharedProviderId(
          views,
          id => providerOpenTo(controller, id) && modelAllowed(id, model),
          kind,
          model,
          providerId,
          { ...context, quotaAllows: ownerTokenLimit.allows, assertQuota: ownerTokenLimit.assertAllowed },
        );
      },
      isAllowed(providerId, controller, model, _sessionId, purpose) {
        if (!providerOpenTo(controller, providerId) || !modelAllowed(providerId, model ?? '')) return false;
        if (purpose !== 'text-result') ownerTokenLimit.assertAllowed(providerId);
        return true;
      },
    },
    async purgeHostedTranscripts(hostSessionIds, nativeIds) {
      await purge.claudeTranscripts(hostSessionIds);
      await purge.claudeArtifacts(nativeIds);
      await purge.piSubagentRuns(hostSessionIds, ports.piAgentHome());
      await ports.forgetGroupFastPolicy?.(hostSessionIds);
    },
    async checkHostedReserve({ trust, providerId, hostSessionId, model, nativeSessionId, controllerReservePercent }) {
      let effectiveReserve: number | undefined;
      let settingFailure: { error: unknown } | undefined;
      try {
        effectiveReserve = resolveEffectiveHostedReservePercent({
          hostReserve: await requireHostShareReserve(
            ports.modelAccess()?.read(providerId),
            () => (ports.requireInheritedReserve ?? ports.readInheritedReserve)(providerId),
          ),
          controllerReserve: controllerReservePercent,
          guest: trust === 'guest',
        });
      } catch (error) {
        settingFailure = { error };
        effectiveReserve = UNKNOWN_RESERVE_HOLD_PERCENT;
      }
      if (!effectiveReserve) return 'ok';
      const readReserveHold = pluginEngineKeyFromProviderId(providerId)
        ? ports.readBoundPluginEngineBelowReserve : ports.readBoundSubscriptionBelowReserve;
      const hold = await readReserveHold(providerId, hostSessionId, model, effectiveReserve, nativeSessionId);
      if (!hold) return 'ok';
      if (settingFailure) throw settingFailure.error;
      return hold === 'quotaUnreadable' ? 'quota-unreadable' : 'below-reserve';
    },
  };
}
