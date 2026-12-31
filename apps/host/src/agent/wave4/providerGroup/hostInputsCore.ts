import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { AgentKind } from '@cindy/maker-core';
import { REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { PROVIDER_GROUP_IPC } from '../../../../../desktop/src/shared/providerGroup.js';
import type { HostProviderGroupCommandSources } from '../../../assembly/provider-group-command.js';
import type { HostUsageService } from '../../usage-service.js';
import type { HostProviderGroupRuntimeDeps } from '../../provider-group-runtime.js';
import type { HostOpenAiAccountCredentials, HostOpenAiAccountSourcesOptions } from './openAiAccountSourcesCore.js';
import {
  createProviderGroupLocalLoad, createProviderGroupRebalanceEligibility, type ProviderGroupEligibilitySources, type ProviderGroupLocalLoadSources,
} from './ownerLoadCore.js';
import type { ProviderGroupHostQuotaSources } from './quotaRefreshCore.js';
import type { ProviderGroupRebalanceSessionPatch, ProviderGroupRebalanceSessionPorts } from './rebalanceCore.js';

type Command = Pick<HostProviderGroupCommandSources,
  'reads' | 'captureDocument' | 'publish' | 'tapBroadcast' | 'invokeRemoteAgent' | 'selfDeviceId' | 'notifyFastPolicyChanged'>;
type Runtime = Omit<HostProviderGroupRuntimeDeps,
  'ownerKey' | 'isBoundaryPending' | 'deviceLink' | 'groups' | 'listBindings' | 'receivedShares' | 'shareDirectory' | 'scheduling'>;
type Reply = Awaited<ReturnType<Command['invokeRemoteAgent']>>;
type HubEvent =
  | { type: 'plugin_push'; channel: string; payload: unknown; ownerStamp: HostIpcOwnerStamp }
  | { type: 'session_changed'; sessionId: string; patch: ProviderGroupRebalanceSessionPatch; ownerStamp: HostIpcOwnerStamp };

export interface ProviderGroupInputLink {
  getSelfDeviceId(): string | null;
  invokeRemoteAgent(peer: string, channel: string, args: unknown[], options?: { beforeDispatch?: () => void }): Promise<unknown>;
  remoteAgentTurnRunningProviders(): readonly string[];
}

export interface ProviderGroupOwnerServices {
  readonly usage: Pick<HostUsageService, 'readClaudeSubscription' | 'readAccount' | 'readCodexRateLimits'> | null;
  readonly providerConfig: { readKey(providerId: string, agent: AgentKind): string | null } | null;
  readonly codexRuntime: { readonly fastPolicies: { notifySubscriptionFastPolicyChanged(): Promise<void> } } | null;
  readonly confirmations: { readonly captureDocument: Command['captureDocument'] } | null;
  readonly agentGraph: {
    readonly maker: {
      getSession(sessionId: string): { isTurnRunning(): boolean } | null | undefined;
      listActiveSessions(): readonly { readonly id: string; isTurnRunning(): boolean }[];
    };
  } | null;
}

export interface ProviderGroupHostInputSources {
  owner(): ProviderGroupOwnerServices;
  readonly runtime: Pick<Runtime,
    'listLocalProviders' | 'pluginGroups' | 'localDeviceName' | 'localAppVersion' | 'deviceLinkEndpoint' | 'readSubscriptionPoolUsage'>;
  readProviderGroupBinding: Command['reads']['readProviderGroupBinding'];
  readSessionRow: Command['reads']['readSessionRow'];
  readPoolView: ProviderGroupHostQuotaSources['readPoolView'];
  readLocalLoadRoutes: ProviderGroupLocalLoadSources['readSessionRoutes'];
  readonly eligibility: Omit<ProviderGroupEligibilitySources, 'ownerKey'>;
  ownerKey(): string;
  currentDeviceId(): string | null;
  credentials(authorize: () => void): HostOpenAiAccountCredentials | null;
  isQueuedTurnRunning(sessionId: string): boolean;
  captureBroadcastScope(): () => boolean;
  publish(event: HubEvent): void;
  tapBroadcast: Command['tapBroadcast'];
}

export interface ProviderGroupInputOwner {
  live(): boolean;
  readonly stamp: HostIpcOwnerStamp;
  readonly link: ProviderGroupInputLink | null;
  moves?(): boolean;
}

export interface ProviderGroupOwnerInputs {
  readonly runtime: Runtime;
  readonly command: Command;
  readonly accounts: HostOpenAiAccountSourcesOptions;
  readonly session: ProviderGroupRebalanceSessionPorts;
  readonly quota: ProviderGroupHostQuotaSources;
}

export interface ProviderGroupHostInputs {
  generation(): readonly unknown[];
  open(owner: ProviderGroupInputOwner): ProviderGroupOwnerInputs;
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider group owner retired');
}

export function createProviderGroupHostInputs(sources: ProviderGroupHostInputSources): ProviderGroupHostInputs {
  return {
    generation() {
      const owner = sources.owner();
      return [owner.usage, owner.providerConfig, owner.codexRuntime, owner.confirmations, owner.agentGraph];
    },
    open({ live, stamp, link, moves }) {
      const owner = sources.owner();
      const check = () => { if (!live()) retired(); };
      const need = <T>(value: T | null, what: string): T => {
        check();
        return value ?? throwIpcError('PRECONDITION_FAILED', `${what} unavailable`);
      };
      const settled = async <T>(work: () => Promise<T>): Promise<T> => {
        const value = await work();
        check();
        return value;
      };
      const usage = () => need(owner.usage, 'Host usage service');
      const selfDeviceId = () => link?.getSelfDeviceId() ?? sources.currentDeviceId();
      const readCodexRateLimits = (providerId: string) => settled(() => usage().readCodexRateLimits(providerId));
      const localLoad = createProviderGroupLocalLoad({
        listTurnRunningSessions: () => owner.agentGraph?.maker.listActiveSessions().filter(session => session.isTurnRunning()).map(session => session.id) ?? [],
        readSessionRoutes: sources.readLocalLoadRoutes,
        hostRunningProviders: () => link?.remoteAgentTurnRunningProviders() ?? [],
        listLocalProviders: sources.runtime.listLocalProviders,
      }, check);
      return {
        runtime: {
          ...sources.runtime,
          usage: {
            claude: providerId => settled(() => usage().readClaudeSubscription(providerId)),
            codex: providerId => settled(() => usage().readAccount('codex', providerId)),
            codexRateLimits: readCodexRateLimits,
            localLoad,
          },
        },
        command: {
          reads: {
            readProviderGroupBinding: sources.readProviderGroupBinding,
            readSessionRow: sessionId => settled(() => { check(); return sources.readSessionRow(sessionId); }),
            listProviderViews: sources.runtime.listLocalProviders,
            localDeviceId: selfDeviceId,
            ownerKey: sources.ownerKey,
          },
          captureDocument: (context, readOwner, lease) =>
            live() ? owner.confirmations?.captureDocument(context, readOwner, lease) ?? null : null,
          publish: (channel, payload, ownerStamp) => sources.publish({ type: 'plugin_push', channel, payload, ownerStamp }),
          tapBroadcast: sources.tapBroadcast,
          invokeRemoteAgent: async (device, request) =>
            await need(link, 'Device link').invokeRemoteAgent(device, REMOTE_AGENT_CHANNEL, [request], { beforeDispatch: check }) as Reply,
          selfDeviceId,
          async notifyFastPolicyChanged() {
            check();
            await owner.codexRuntime?.fastPolicies.notifySubscriptionFastPolicyChanged();
          },
        },
        accounts: {
          credentials: () => (live() ? sources.credentials(check) : null),
          readKey: (providerId, agent) => need(owner.providerConfig, 'Provider settings').readKey(providerId, agent),
          changed(providerId) {
            if (!live()) return;
            sources.publish({ type: 'plugin_push', channel: PROVIDER_GROUP_IPC.CHANGED, payload: { providerId }, ownerStamp: stamp });
            sources.tapBroadcast(PROVIDER_GROUP_IPC.CHANGED, {}, stamp);
          },
        },
        session: {
          isTurnRunning: sessionId => owner.agentGraph?.maker.getSession(sessionId)?.isTurnRunning() === true
            || sources.isQueuedTurnRunning(sessionId),
          isEligible: createProviderGroupRebalanceEligibility({ ...sources.eligibility, ownerKey: sources.ownerKey }, live),
          movesSessions: () => live() && moves?.() === true,
          captureSessionPatch() {
            const current = sources.captureBroadcastScope();
            return (sessionId, patch) => {
              if (live() && current()) sources.publish({ type: 'session_changed', sessionId, patch, ownerStamp: stamp });
            };
          },
        },
        quota: {
          readCodexRateLimits,
          readPoolView: sources.readPoolView,
        },
      };
    },
  };
}
