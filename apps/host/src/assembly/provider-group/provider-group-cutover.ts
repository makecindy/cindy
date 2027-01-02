import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostProviderExecutionCheck, createProviderGroupTaskCheck } from '../../agent/send-preflight.js';
import type { ProviderGroupExecutionGate } from '../../agent/wave4/providerGroup/executionGateCore.js';
import { createHostProviderGroupAccountPorts, type HostProviderGroupAccountPortsDeps } from '../provider-group-account-ports.js';
import type { HostProviderGroupOwner } from '../provider-group-owner.js';
import { hostTaskAccountSwitch } from '../../agent/accountSwitchCore.js';
import { createHostGroupStorage } from '../provider-group-storage.js';
import { createHostFastPolicyResend } from './fast-policy-resend.js';
import { closeHostOwners, retireHostOwners } from './owner-lifecycle.js';
import { createHostProviderGroupRecovery, type HostProviderGroupRecoverySources } from './provider-group-recovery.js';
import { createHostProviderGroupHost, type HostProviderGroupHostDeps, type HostProviderGroupHostServices } from './provider-group-host.js';

export const HOST_PROVIDER_GROUP_CUTOVER_NOTES = {
  role: '分组切换的生产接线，进程启动时建一次。main.ts 把这里给出的存储、准入和各组端口原样转交，在 Host 服务就绪后调一次 start，之后 owner() 一直是同一个属主。',
  on: '合同登记了 provider-group:command，执行门打开：分组的读写、任务执行、换成员和失败恢复都由 Host 负责。桌面看同一份合同，不再写分组数据。',
  off: '传入的合同没有这条通道时，不建分组属主，不绑写者，start 什么也不做，各组端口都是空对象，owner() 恒为 null。',
  gate: '登记通道和打开执行门是两件事：只登记不开门时，分组可读可写，分组任务仍然拒绝执行。',
  order: '退出账号或换账号时，先在任务队列停下之前调 beforeOwnerChange 存好等待中的恢复，设备链路、任务队列和 Agent 都停下之后再 retire 排空分组，最后关数据库；分组属主留着，下次登录接着用。新账号就绪后、计划任务和排队消息启动之前调 ownerReady 恢复等待，并让 Fast 设置开始定时重发。进程关闭时在提交「已退出」之前 close，之后不能再用。',
} as const;

const GROUP_COMMAND = 'provider-group:command';

export interface HostProviderGroupCutoverEvidence {
  readonly entries: readonly { readonly channel: string }[];
  readonly executionGate?: ProviderGroupExecutionGate;
}

export type HostProviderGroupCutoverDeps = Omit<HostProviderGroupHostDeps, 'createAccountPorts' | 'executionGate' | 'recoveryLease' | 'accountSwitch' | 'remoteModelAccess'>
  & Pick<HostProviderGroupAccountPortsDeps, 'remoteModelAccess'>;

const notReady = (): never => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] Provider groups are not ready on this computer'); };

const PRODUCTION: HostProviderGroupCutoverEvidence = { entries: HOST_IPC_ENTRIES, executionGate: { open: () => true } };

export function createHostProviderGroupCutover(
  recoverySources: HostProviderGroupRecoverySources | null,
  evidence: HostProviderGroupCutoverEvidence = PRODUCTION,
) {
  const host = evidence.entries.some(entry => entry.channel === GROUP_COMMAND) ? createHostProviderGroupHost() : null;
  const storage = host?.storage ?? createHostGroupStorage(() => null);
  const sources = { hostProviderBindings: storage.bindings, hostProviderGroups: storage.groups };
  let services: HostProviderGroupHostServices | null = null;
  let owner: HostProviderGroupOwner | null = null;
  const recovery = host && recoverySources
    ? createHostProviderGroupRecovery(recoverySources, { storage, executor: () => owner?.execution() ?? null }) : null;
  const resend = host ? createHostFastPolicyResend({
    groups: storage.groups, open: () => !!owner?.providerGroupCommand(), log: recoverySources?.log,
  }) : null;
  return {
    storage,
    isProviderGroupTask: host?.isProviderGroupTask ?? createProviderGroupTaskCheck(sources),
    assertProviderExecutionSupported: host?.assertProviderExecutionSupported ?? createHostProviderExecutionCheck(sources),
    graphPorts: host ? { providerGroupDevices: host.execution } : {},
    queuePorts: host ? {
      ...recovery?.queuePorts,
      beforeProfileHold() {
        try { recovery?.beforeProfileHold(); }
        finally { host.beforeProfileHold(); }
      },
      ...host.execution.inputPorts,
    } : {},
    selectionPorts: host ? {
      clearProviderGroupBinding: host.clearProviderGroupBinding,
      nativeHistoryRelocation: () => host.execution.nativeHistoryRelocation(),
    } : {},
    linkPorts: host ? { providerGroupRemote: host.remoteHandler } : {},
    hostingPorts: host ? {
      receiveGroupFastPolicy: async (origin: string, command: RemoteAgentFastPolicy) =>
        (owner?.providerGroupCommand()?.receiveFastPolicy ?? notReady())(origin, command),
      async forgetGroupFastPolicy(hostSessionIds: readonly string[]) {
        if (hostSessionIds.length) await (owner?.providerGroupCommand()?.forgetFastPolicy ?? notReady())(hostSessionIds);
      },
    } : {},
    start(given: HostProviderGroupHostServices, deps: HostProviderGroupCutoverDeps): void {
      if (!host) return;
      services = given;
      owner = host.wire(given, {
        ...deps,
        ...(evidence.executionGate ? { executionGate: evidence.executionGate } : {}),
        ...(recovery ? { recoveryLease: recovery.lease, accountSwitch: hostTaskAccountSwitch } : {}),
        createAccountPorts: services => createHostProviderGroupAccountPorts({
          services, remoteProviderAccess: () => deps.remoteProviderAccess(), remoteModelAccess: () => deps.remoteModelAccess(),
        }),
      }).owner;
    },
    owner: () => owner,
    async beforeOwnerChange(): Promise<void> {
      resend?.stop();
      await recovery?.beforeOwnerChange();
    },
    async ownerReady(): Promise<void> {
      if (owner) resend?.start();
      await recovery?.ownerReady();
    },
    async retire(): Promise<void> {
      resend?.stop();
      if (services) await retireHostOwners(services);
    },
    async close(): Promise<void> {
      resend?.stop();
      const closing = services;
      services = null;
      owner = null;
      const errors: unknown[] = [];
      try { await recovery?.close(); } catch (error) { errors.push(error); }
      if (closing) await closeHostOwners(closing, error => { errors.push(error); });
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Provider group shutdown failed');
    },
  };
}

export type HostProviderGroupCutover = ReturnType<typeof createHostProviderGroupCutover>;
