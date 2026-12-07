/**
 * 供应商组命令(provider-group:command)的 Host 只读绑定。只回答 Host 自己能读到的本机资料：组列表、任务归组、
 * 账号目录与账号详情；换号提议在 Host 上固定为「不提议」。其余动作(写、远端查看、候选列表、未知动作)一律
 * 拒绝，读路径不顺带修复或迁移任何资料。
 *
 * 生产装配暂不登记这一条：窗口的读写须在 6d 之后的同一个切换包里一起切到 Host(组写入 6c 同样只在测试里装配)，
 * 否则窗口读 Host、写桌面，两边各有一份缓存，读到的可能不是刚写下的。
 */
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

/** Host 能只读回答的动作；路由按这张表把它们当读，其余动作(含未知动作)一律按写处理。 */
export const PROVIDER_GROUP_HOST_READ_ACTIONS = [
  'list', 'session-group', 'rebalance-suggestion', 'account-list', 'account-detail',
] as const;

/**
 * 窗口调用 provider-group:command 的合同。还不在 HOST_IPC_FAMILIES 里：读写须在同一个切换包里一起切换，
 * 届时连同写动作一起移入共享登记表。
 */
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
  /** 组设置仓库的原始读取(createProviderGroupStore)；可见组投影在这里统一接上，装配方不用各自记得。 */
  groups: Pick<ReturnType<typeof createProviderGroupStore>, 'listProviderGroups' | 'readProviderGroup'>;
  readProviderGroupBinding(sessionId: string): { providerId: string; memberKey: string; groupDeviceId?: string | null } | null;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null>;
  /** 本机供应商的公开视图，只读(不刷新、不迁移凭证)。 */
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

/** Host 的命令依赖：读走 Host 的组与绑定文件；任何会落盘的端口都拒绝，读路径也不顺带修复。 */
export function createProviderGroupHostReadDeps(deps: ProviderGroupHostReadDeps): ProviderGroupCommandDeps {
  // 与桌面 store.ts 同一个可见组投影：已迁入账号池的本机账号组不带本机账号，只有本机成员时整组不显示。
  const groups = createProviderGroupStoreView({
    listProviderGroups: () => deps.groups.listProviderGroups(),
    readProviderGroup: providerId => deps.groups.readProviderGroup(providerId),
    writeProviderGroup: unsupported,
  });
  const locator: ProviderGroupMemberLocator = {
    // 另一台电脑上的实际供应商要经设备互联去问，Host 还没有这条读通道；桌面问不到时也按 null 处理。
    async resolveImplicitProvider(agentKind: AgentKind, model: string, agentDeviceId?: string) {
      if (agentDeviceId) return null;
      return effectiveSourceIdForModel(await deps.listProviderViews(), null, model, agentKind);
    },
    localDeviceId: deps.localDeviceId,
  };
  return {
    listLocalAccounts: deps.listProviderViews,
    // 桌面带着合并端口时，账号目录会读规范化的 API Key 组员；Host 给一个拒绝的端口，读出的目录与桌面一致。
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
    // 换号提议要现读各台电脑的配额，Host 还没有；不提议与桌面读不到配额时一致。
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
