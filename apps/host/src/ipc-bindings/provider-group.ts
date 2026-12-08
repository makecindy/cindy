import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { effectiveSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';
import {
  executeProviderGroupCommand,
  parseProviderGroupCommand,
  type ProviderGroupCommandDeps,
} from '../../../desktop/src/main/provider-group/ipcCore.js';
import { hostProviderGroupView, type HostProviderGroupRuntime, type HostProviderGroupStore } from '../agent/provider-group-runtime.js';
import {
  localGroupMemberKey,
  readProviderGroupSessionGroup,
  remoteGroupMemberKey,
  type ProviderGroupMemberLocator,
  type ProviderGroupSessionRow,
} from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { ProviderGroupConfig, ProviderGroupLocalCommand, ProviderGroupView } from '../../../desktop/src/shared/providerGroup.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostReplyScopeClaim } from '../assembly/context.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import type { HostIpcBinding } from './index.js';

export const PROVIDER_GROUP_COMMAND_CHANNEL = 'provider-group:command';

export const PROVIDER_GROUP_HOST_READ_ACTIONS = [
  'list', 'session-group', 'rebalance-suggestion', 'account-list', 'account-detail', 'get', 'candidates', 'remote-view',
] as const;

export const PROVIDER_GROUP_COMMAND_IPC: HostIpcEntry = {
  channel: PROVIDER_GROUP_COMMAND_CHANNEL,
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  readActions: PROVIDER_GROUP_HOST_READ_ACTIONS,
  sender: 'trusted-app-renderer',
  params: [{ type: 'json' }],
  result: { type: 'json' },
};

export const PROVIDER_GROUP_REPLY_SCOPE: HostReplyScopeClaim = {
  family: 'provider-group',
  replyChannels: [PROVIDER_GROUP_COMMAND_CHANNEL],
  replyScope: ctx => {
    const runtime = ctx.providerGroup();
    return captureReplyIdentity(ctx.providerGroup, ...(runtime?.replySources ?? []));
  },
};

export interface ProviderGroupHostReadDeps {
  groups: HostProviderGroupStore;
  readProviderGroupBinding(sessionId: string): { providerId: string; memberKey: string; groupDeviceId?: string | null } | null;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null>;
  listProviderViews(): Promise<ProviderView[]>;
  localDeviceId(): string | null;
  ownerKey(): string;
  runtime: Pick<HostProviderGroupRuntime, 'router' | 'directory' | 'remoteClient' | 'knowsReceivedShares' | 'captureRemoteAccess'>;
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot change provider groups yet');
}

function sharesUnknown(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot read shared computers in provider groups yet');
}

const hasShareMember = (config: ProviderGroupConfig | null | undefined) => config?.members.some(member => member.kind === 'share') === true;

function isHostReadAction(action: unknown): action is (typeof PROVIDER_GROUP_HOST_READ_ACTIONS)[number] {
  return typeof action === 'string' && (PROVIDER_GROUP_HOST_READ_ACTIONS as readonly string[]).includes(action);
}

export function createProviderGroupHostReadDeps(deps: ProviderGroupHostReadDeps): ProviderGroupCommandDeps {
  const { runtime } = deps;
  const groups = hostProviderGroupView(deps.groups);
  const refuseShares = (view: ProviderGroupView) => {
    if (!runtime.knowsReceivedShares && hasShareMember(view.config)) sharesUnknown();
    return view;
  };
  const locator: ProviderGroupMemberLocator = {
    async resolveImplicitProvider(agentKind: AgentKind, model: string, agentDeviceId?: string) {
      if (agentDeviceId) return null;
      return effectiveSourceIdForModel(await deps.listProviderViews(), null, model, agentKind);
    },
    localDeviceId: deps.localDeviceId,
  };
  return {
    listLocalAccounts: deps.listProviderViews,
    mergeLocalAccounts: unsupported,
    migrateLocalAccounts: unsupported,
    allowsRepairWrites: () => false,
    router: {
      ...runtime.router,
      view: async (providerId, options) => {
        if (!runtime.knowsReceivedShares && hasShareMember(groups.readProviderGroup(providerId))) sharesUnknown();
        return refuseShares(await runtime.router.view(providerId, options));
      },
    },
    directory: {
      ...runtime.directory,
      listCandidates: (providerId, config) => runtime.knowsReceivedShares
        ? runtime.directory.listCandidates(providerId, config) : sharesUnknown(),
    },
    readGroup: groups.readProviderGroup,
    writeGroup: unsupported,
    pruneBindings: unsupported,
    ownerKey: deps.ownerKey,
    remoteView: async (deviceId, providerId, display) =>
      refuseShares(await runtime.remoteClient().view(deviceId, providerId, { includeGuestSupport: true, display })),
    localDeviceId: deps.localDeviceId,
    listGroups: groups.listProviderGroups,
    sessionGroup: sessionId => readProviderGroupSessionGroup({
      readBinding: deps.readProviderGroupBinding,
      readSessionRow: deps.readSessionRow,
      sourceFor: groupDeviceId => groupDeviceId
        ? { memberKeyOf: (providerId, row) => remoteGroupMemberKey(locator, groupDeviceId, providerId, row) }
        : { memberKeyOf: (providerId, row) => localGroupMemberKey(locator, providerId, row) },
    }, sessionId),
    rebalanceSuggestion: async () => null,
    rebalanceDecision: unsupported,
    rebalancePreference: unsupported,
    changed: unsupported,
  };
}

export function providerGroupReadBindings(deps: ProviderGroupHostReadDeps): Record<string, HostIpcBinding> {
  const commandDeps = createProviderGroupHostReadDeps(deps);
  return {
    [PROVIDER_GROUP_COMMAND_CHANNEL]: async ([raw], ctx) => {
      const action = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { action?: unknown }).action : undefined;
      if (!isHostReadAction(action)) unsupported();
      const command = parseProviderGroupCommand(raw) as ProviderGroupLocalCommand;
      if (command.action !== 'remote-view') return executeProviderGroupCommand(commandDeps, command);
      const current = deps.runtime.captureRemoteAccess(command.deviceId);
      const assertAccess = () => {
        if (!current()) throwIpcError('PRECONDITION_FAILED', 'ACCESS_REVOKED: remote provider group access changed during the read');
      };
      ctx?.checkBeforeReply?.(async () => assertAccess);
      const result = await executeProviderGroupCommand({
        ...commandDeps,
        remoteView: async (...args) => {
          let view: ProviderGroupView;
          try {
            view = await commandDeps.remoteView(...args);
          } catch (error) {
            assertAccess();
            throw error;
          }
          assertAccess();
          return view;
        },
      }, command);
      assertAccess();
      return result;
    },
  };
}
