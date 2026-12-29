import type { ProviderGroupSessionSwitch } from '../agent/wave4/providerGroup/relocateSourceCore.js';
import { createProviderGroupSessionSwitchSupply } from '../agent/wave4/providerGroup/sessionSwitchSupplyCore.js';
import type { HostProviderGroupExecutionPrerequisites } from './provider-group-execution.js';

export const HOST_PROVIDER_GROUP_SESSION_SWITCH_NOTES = {
  role: '§11 第 16 条的 sessionSwitch 供给（休眠装配）：runtime-selection 的 providerGroupSessionSwitch 经 sessionSwitchSupplyCore 钉在当前 Maker 运行时上，交给属主装配的 executionPrerequisites。不改属主、执行枢纽、运行时和 runtime-selection。',
  sources: 'runtime 必须和分组 inputs 的 owner().agentGraph 同一个来源（main.ts 里是 hostWiringServices.agentGraph），这样运行时就绪、换代都落在 bundle 身份里，bundle 重开时 openExecution 重读供给。selection 是 main.ts 里常驻的 runtimeSelection，切换口本身不随属主变。',
  dormant: 'prerequisites() 只替换 sessionSwitch，acquireAccount 默认仍是 null：没有账号分配时 bundle 没有执行核心，切换口不会被调到，接上也不开启 G1。属主装配接了 D3 的账号分配时 acquireAccount 由分配器覆盖，sessionSwitch 原样保留。',
  close: 'close 让之后的 bundle 不再拿到切换口，并 abort 在途切换的 signal；已提交的不回滚。属主关闭时枢纽自己的 lifetime 也会 abort 在途切换，所以 close 只在 Host 退出时调一次即可。',
} as const;

export interface HostProviderGroupSessionSwitchSources {
  runtime(): object | null;
  selection(): { readonly providerGroupSessionSwitch: ProviderGroupSessionSwitch } | null;
}

type OwnerPrerequisites = Omit<HostProviderGroupExecutionPrerequisites, 'deviceAuthorization'>;

export function createHostProviderGroupSessionSwitch(sources: HostProviderGroupSessionSwitchSources) {
  const supply = createProviderGroupSessionSwitchSupply({
    runtime: () => sources.runtime(),
    sessionSwitch: () => sources.selection()?.providerGroupSessionSwitch ?? null,
  });
  return {
    sessionSwitch: supply.sessionSwitch,
    prerequisites(base: Pick<OwnerPrerequisites, 'acquireAccount'> = { acquireAccount: () => null }): OwnerPrerequisites {
      return { acquireAccount: () => base.acquireAccount(), sessionSwitch: () => supply.sessionSwitch() };
    },
    close: supply.close,
  };
}

export type HostProviderGroupSessionSwitch = ReturnType<typeof createHostProviderGroupSessionSwitch>;
