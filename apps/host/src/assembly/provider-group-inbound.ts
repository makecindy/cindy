import { createLogger } from '../../../desktop/src/main/logger.js';
import { executeProviderGroupCommand, type ProviderGroupCommandDeps } from '../../../desktop/src/main/provider-group/ipcCore.js';
import {
  createProviderGroupInbound, PROVIDER_GROUP_INBOUND_NOTES, type ProviderGroupInboundLink, type ProviderGroupInboundManagement,
  type ProviderGroupInboundSources,
} from '../agent/wave4/providerGroup/inboundCore.js';
import {
  createProviderGroupInboundFastPolicy, type ProviderGroupInboundFastPolicyPorts,
} from '../agent/wave4/providerGroup/inboundFastPolicyCore.js';
import type { createProviderGroupAccountActions } from '../agent/wave4/providerGroup/accountActions.js';
import type { createProviderGroupConfigWrites } from '../agent/wave4/providerGroup/configWrites.js';

export const HOST_PROVIDER_GROUP_INBOUND_NOTES = {
  dormant: '休眠装配：没有生产模块加载，不登记处理器。D7 在 Host device-link 装配里把 handler 交给 setProviderGroupRemoteHandler，并传入真实的同账号判定、连接存活探针和写权端口。',
  single: PROVIDER_GROUP_INBOUND_NOTES.writes,
  nativeOnly: '本包不触碰 provider-group:command 的 nativeOnly，窗口路径仍拒绝 Device Link 上下文。',
} as const;

type ReadDeps = Pick<ProviderGroupCommandDeps, 'router' | 'directory' | 'readGroup' | 'listGroups' | 'listLocalAccounts' | 'localDeviceId'
  | 'ownerKey' | 'reshare' | 'fastPolicyPending' | 'sessionGroup' | 'rebalanceSuggestion' | 'accountResult'>;

export function createProviderGroupInboundManagement(ports: {
  writes: Pick<ReturnType<typeof createProviderGroupConfigWrites>, 'captureLinked'>;
  reads: ReadDeps;
}): ProviderGroupInboundManagement {
  const refuse = (): never => { throw new Error('[PRECONDITION_FAILED] Linked management reads cannot write'); };
  const deps = {
    ...ports.reads, mergeLocalAccounts: refuse, migrateLocalAccounts: refuse, allowsRepairWrites: () => false,
    writeGroup: refuse, pruneBindings: refuse, changed: refuse, rebalanceDecision: refuse, rebalancePreference: refuse, remoteView: refuse,
  } as ProviderGroupCommandDeps;
  return {
    async read(link: ProviderGroupInboundLink, command) {
      link.assertCurrent();
      const result = await executeProviderGroupCommand(deps, command);
      link.assertCurrent();
      return result;
    },
    write: (link, command) => ports.writes.captureLinked(link)(command),
  };
}

export interface HostProviderGroupInboundDeps extends Omit<ProviderGroupInboundSources, 'management' | 'warn' | 'executeRebalance'> {
  readonly writes: Pick<ReturnType<typeof createProviderGroupConfigWrites>, 'captureLinked'>;
  readonly accounts: Pick<ReturnType<typeof createProviderGroupAccountActions>, 'executeLinked'>;
  readonly reads: ReadDeps;
  readonly fastPolicy?: ProviderGroupInboundFastPolicyPorts;
}

const log = createLogger('provider-group:inbound');

export function createHostProviderGroupInbound(deps: HostProviderGroupInboundDeps) {
  const { writes, accounts, reads, fastPolicy, ...sources } = deps;
  const bindFastPolicy = sources.bindFastPolicy ?? (fastPolicy ? createProviderGroupInboundFastPolicy(fastPolicy).bind : undefined);
  return createProviderGroupInbound({
    ...sources,
    ...(bindFastPolicy ? { bindFastPolicy } : {}),
    management: createProviderGroupInboundManagement({ writes, reads }),
    executeRebalance: (link, command) => accounts.executeLinked(link, command),
    warn: (code, detail) => log.warn(code, detail),
  });
}
