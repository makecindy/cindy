import { createHostProviderGroupContinuityHoldHooks } from '../provider-group-continuity-ports.js';
import {
  createHostProviderGroupStore, wireHostProviderGroupOwner, type HostProviderGroupOwnerServices, type HostProviderGroupOwnerSources,
} from '../provider-group-owner.js';
import { createHostProviderGroupSessionSwitch, type HostProviderGroupSessionSwitchSources } from '../provider-group-session-switch.js';
import { registerHostOwnerLifecycle } from './owner-lifecycle.js';
import type { ProfileModelsServices } from '../wiring/profile-models.js';
import { registerHostProviderGroupOwner } from './provider-group.js';
import type { SharedWiringServices } from '../wiring/services.js';

export const HOST_PROVIDER_GROUP_HOST_NOTES = {
  role: 'Host 分组切换的域装配入口：分组存储与执行枢纽、续接 hold 钩子、会话切换供给、账号端口、属主构建和属主生命周期都在这里组合。main.ts 只建一次，把输入队列、Codex 运行时、设备链接与运行时选择要的口原样转交，在 Host 服务就绪后调一次 wire；传进来的只有 main.ts 持有的可变运行时句柄。',
  gate: '这里不给属主装配执行门，执行核心按 executionGateCore 的默认关处理；账号事实、池子调度、分组存储与命令读取照常供给。打开 G1 时把门交给 hostProviderGroupOwnerSources，改动只在这一处。',
  services: 'agentGraph、providerConfig、inputQueue、currentGateway 与 hostLog 从 Host 服务对象按需读，读到的是当时的值；deviceLink、codexRuntime、远端访问、远端模型访问、用量服务和 runtimeSelection 经 deps 的闭包现读；可用性策略改写也经 deps 取 main.ts 那份接受未指定提供方的实现，因为 Host 服务对象的类型只声明了指定提供方的版本。',
  lifecycle: 'wire 只能调一次。会话切换供给的关闭和分组属主的退役、关闭都登记进 owner-lifecycle，main.ts 仍只在属主退役和 Host 停止两处调通用入口；切换供给先于属主登记，关闭时先同步收掉切换口再关属主，和原先 main.ts 里的先后一致。',
} as const;

type OwnerSources = HostProviderGroupOwnerSources;
export type HostProviderGroupAccountPorts = Pick<OwnerSources, 'pool' | 'accountFacts' | 'accounts'>;

export interface HostProviderGroupHostDeps {
  deviceLink(): ReturnType<OwnerSources['deviceLink']> & ReturnType<OwnerSources['nativeHistoryLink']>;
  codexRuntime: OwnerSources['codexRuntime'];
  remoteProviderAccess(): ReturnType<NonNullable<OwnerSources['remoteProviderAccess']>>;
  remoteModelAccess(): unknown;
  createAccountPorts?(services: HostProviderGroupHostServices): HostProviderGroupAccountPorts;
  hostUsageService: OwnerSources['hostUsageService'];
  readonly companionShadow?: OwnerSources['companionShadow'];
  runtimeSelection: HostProviderGroupSessionSwitchSources['selection'];
  withAvailabilityPolicyMutation: OwnerSources['withAvailabilityPolicyMutation'];
}

export type HostProviderGroupHostServices = HostProviderGroupOwnerServices
  & Pick<SharedWiringServices, 'agentGraph' | 'inputQueue' | 'currentGateway' | 'hostLog'>
  & Pick<ProfileModelsServices, 'providerConfig'>;

export function hostProviderGroupOwnerSources(services: HostProviderGroupHostServices, deps: HostProviderGroupHostDeps, parts: {
  readonly accountPorts: Pick<OwnerSources, 'pool' | 'accountFacts' | 'accounts'>;
  readonly sessionSwitch: Pick<ReturnType<typeof createHostProviderGroupSessionSwitch>, 'prerequisites'>;
  readonly continuityHoldHooks?: OwnerSources['continuityHoldHooks'];
}): OwnerSources {
  return {
    ...parts.accountPorts,
    deviceLink: () => deps.deviceLink(),
    nativeHistoryLink: () => deps.deviceLink(),
    isProfileHeld: () => services.inputQueue.isHeldForDesktop(),
    codexRuntime: () => deps.codexRuntime(),
    isMakerTurnRunning: id => services.agentGraph?.maker.getSession(id)?.isTurnRunning() === true,
    isRemoteProviderInvocationAllowed: id => deps.remoteProviderAccess()?.isRemoteProviderInvocationAllowed(id) === true,
    remoteProviderAccess: () => deps.remoteProviderAccess(),
    ...(parts.continuityHoldHooks ? { continuityHoldHooks: parts.continuityHoldHooks } : {}),
    providerViewsReadOnly: async () => await services.providerConfig?.publicViewsReadOnly(Boolean(services.currentGateway())) ?? [],
    hostUsageService: () => deps.hostUsageService(),
    ...(deps.companionShadow ? { companionShadow: deps.companionShadow } : {}),
    withAvailabilityPolicyMutation: (providerId, work) => deps.withAvailabilityPolicyMutation(providerId, work),
    executionPrerequisites: parts.sessionSwitch.prerequisites(),
  };
}

export function createHostProviderGroupHost() {
  const store = createHostProviderGroupStore();
  const continuityHoldHooks = createHostProviderGroupContinuityHoldHooks();
  let wired = false;
  return {
    storage: store.storage,
    execution: store.execution,
    remoteHandler: store.remote.handler,
    beforeProfileHold: continuityHoldHooks.beforeProfileHold,
    wire(services: HostProviderGroupHostServices, deps: HostProviderGroupHostDeps) {
      if (wired) throw new Error('[PRECONDITION_FAILED] Provider group host is already wired');
      wired = true;
      const sessionSwitch = createHostProviderGroupSessionSwitch({ runtime: () => services.agentGraph, selection: () => deps.runtimeSelection() });
      registerHostOwnerLifecycle(services, { close: async () => sessionSwitch.close() });
      const accountPorts = deps.createAccountPorts?.(services) ?? {};
      const owner = wireHostProviderGroupOwner(services, store, hostProviderGroupOwnerSources(services, deps, { accountPorts, sessionSwitch, continuityHoldHooks }));
      registerHostProviderGroupOwner(services, owner, services.hostLog);
      return { sessionSwitch, owner };
    },
  };
}

export type HostProviderGroupHost = ReturnType<typeof createHostProviderGroupHost>;
