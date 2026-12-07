import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { effectiveSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';
import {
  executeProviderGroupCommand,
  parseProviderGroupCommand,
  type ProviderGroupCommandDeps,
} from '../../../desktop/src/main/provider-group/ipcCore.js';
import type { ProviderGroupDirectory } from '../../../desktop/src/main/provider-group/directory.js';
import type { ProviderGroupRouter } from '../../../desktop/src/main/provider-group/router.js';
import type { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';
import { createProviderGroupStoreView } from '../../../desktop/src/main/provider-group/storeViewCore.js';
import {
  localGroupMemberKey,
  readProviderGroupSessionGroup,
  remoteGroupMemberKey,
  type ProviderGroupMemberLocator,
  type ProviderGroupSessionRow,
} from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { ProviderGroupLocalCommand } from '../../../desktop/src/shared/providerGroup.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding } from './index.js';

export const PROVIDER_GROUP_COMMAND_CHANNEL = 'provider-group:command';

export const PROVIDER_GROUP_HOST_READ_ACTIONS = [
  'list', 'session-group', 'rebalance-suggestion', 'account-list', 'account-detail',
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

export interface ProviderGroupHostReadDeps {
  groups: Pick<ReturnType<typeof createProviderGroupStore>, 'listProviderGroups' | 'readProviderGroup'>;
  readProviderGroupBinding(sessionId: string): { providerId: string; memberKey: string; groupDeviceId?: string | null } | null;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null>;
  listProviderViews(): Promise<ProviderView[]>;
  localDeviceId(): string | null;
  ownerKey(): string;
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Host cannot change provider groups yet');
}

const refusingRouter = { view: unsupported } as unknown as ProviderGroupRouter;
const refusingDirectory = { listCandidates: unsupported } as unknown as ProviderGroupDirectory;

function isHostReadAction(action: unknown): action is (typeof PROVIDER_GROUP_HOST_READ_ACTIONS)[number] {
  return typeof action === 'string' && (PROVIDER_GROUP_HOST_READ_ACTIONS as readonly string[]).includes(action);
}

export function createProviderGroupHostReadDeps(deps: ProviderGroupHostReadDeps): ProviderGroupCommandDeps {
  const groups = createProviderGroupStoreView({
    listProviderGroups: () => deps.groups.listProviderGroups(),
    readProviderGroup: providerId => deps.groups.readProviderGroup(providerId),
    writeProviderGroup: unsupported,
  });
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
    router: refusingRouter,
    directory: refusingDirectory,
    readGroup: groups.readProviderGroup,
    writeGroup: unsupported,
    pruneBindings: unsupported,
    ownerKey: deps.ownerKey,
    remoteView: unsupported,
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
    [PROVIDER_GROUP_COMMAND_CHANNEL]: async ([raw]) => {
      const action = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { action?: unknown }).action : undefined;
      if (!isHostReadAction(action)) unsupported();
      return executeProviderGroupCommand(commandDeps, parseProviderGroupCommand(raw) as ProviderGroupLocalCommand);
    },
  };
}
