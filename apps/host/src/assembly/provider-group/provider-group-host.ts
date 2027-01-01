import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createProviderGroupTaskCheck } from '../../agent/send-preflight.js';
import {
  createProviderGroupBindingClear,
  type ProviderGroupBindingClear,
} from '../../agent/wave4/providerGroup/bindingClearCore.js';
import { createHostProviderGroupContinuityHoldHooks } from '../provider-group-continuity-ports.js';
import {
  createHostProviderGroupStore, wireHostProviderGroupOwner, type HostProviderGroupOwner, type HostProviderGroupOwnerServices, type HostProviderGroupOwnerSources, type HostProviderGroupStore,
} from '../provider-group-owner.js';
import { createHostProviderGroupSessionSwitch, type HostProviderGroupSessionSwitchSources } from '../provider-group-session-switch.js';
import { registerHostOwnerLifecycle } from './owner-lifecycle.js';
import type { ProfileModelsServices } from '../wiring/profile-models.js';
import { registerHostProviderGroupOwner } from './provider-group.js';
import type { SharedWiringServices } from '../wiring/services.js';

export const HOST_PROVIDER_GROUP_HOST_NOTES = {
  role: 'Host 分组切换的域装配入口：分组存储与执行枢纽、分组准入与绑定清理端口、续接 hold 钩子、会话切换供给、账号端口、属主构建和属主生命周期都在这里组合。main.ts 只建一次，把输入队列、Codex 运行时、设备链接与运行时选择要的口原样转交，在 Host 服务就绪后调一次 wire；传进来的只有 main.ts 持有的可变运行时句柄。',
  gate: '执行门由调用方经 executionGate 交进来，不传时执行核心按 executionGateCore 的默认关处理；账号事实、池子调度、分组存储与命令读取照常供给。',
  admission: 'isProviderGroupTask 与 assertProviderExecutionSupported 统一读取生产 store.storage（不依赖无写者的只读分组存储）；只有当 store.execution.send.claim 命中活属主执行者时才放行分组任务；任务在其他电脑或分享上时只看它自己的分组绑定，对方的供应商名可能和本机分组重名。未接线、门关着、hold 或失权时一律按 UNSUPPORTED_CAPABILITY 失败关闭。',
  bindingClear: 'runtimeSelectionPorts 把生产 store.storage 的读口和受写权/hold/属主代次保护的 clearProviderGroupBinding 一并交给 runtime-selection；空属主、退役、hold 或失权时拒绝且零写盘。',
  services: 'agentGraph、providerConfig、inputQueue、currentGateway 与 hostLog 从 Host 服务对象按需读，读到的是当时的值；deviceLink、codexRuntime、Fast 设置的通知、远端访问、远端模型访问、用量服务和 runtimeSelection 经 deps 的闭包现读；可用性策略改写也经 deps 取 main.ts 那份接受未指定提供方的实现，因为 Host 服务对象的类型只声明了指定提供方的版本。',
  lifecycle: 'wire 只能调一次。会话切换供给的关闭和分组属主的退役、关闭都登记进 owner-lifecycle，main.ts 仍只在属主退役和 Host 停止两处调通用入口；切换供给先于属主登记，关闭时先同步收掉切换口再关属主，和原先 main.ts 里的先后一致。',
} as const;

type OwnerSources = HostProviderGroupOwnerSources;
export type HostProviderGroupAccountPorts = Pick<OwnerSources, 'pool' | 'accountFacts' | 'accounts'>;

export interface HostProviderGroupHostDeps {
  deviceLink(): ReturnType<OwnerSources['deviceLink']> & ReturnType<OwnerSources['nativeHistoryLink']>;
  codexRuntime: OwnerSources['codexRuntime'];
  fastPolicies: OwnerSources['fastPolicies'];
  remoteProviderAccess(): ReturnType<NonNullable<OwnerSources['remoteProviderAccess']>>;
  remoteModelAccess(): unknown;
  createAccountPorts?(services: HostProviderGroupHostServices): HostProviderGroupAccountPorts;
  hostUsageService: OwnerSources['hostUsageService'];
  partyUsage?: OwnerSources['partyUsage'];
  readonly companionShadow?: OwnerSources['companionShadow'];
  readonly shareApprovals?: OwnerSources['shareApprovals'];
  shareExecution?: OwnerSources['shareExecution'];
  readonly executionGate?: OwnerSources['executionGate'];
  readonly recoveryLease?: OwnerSources['recoveryLease'];
  goal?: OwnerSources['goal'];
  runtimeSelection: HostProviderGroupSessionSwitchSources['selection'];
  withAvailabilityPolicyMutation: OwnerSources['withAvailabilityPolicyMutation'];
}

export type HostProviderGroupHostServices = HostProviderGroupOwnerServices
  & Pick<SharedWiringServices, 'agentGraph' | 'inputQueue' | 'currentGateway' | 'hostLog'>
  & Pick<ProfileModelsServices, 'providerConfig'>;

export interface HostProviderGroupRuntimeSelectionGuard {
  owner(): Pick<HostProviderGroupOwner, 'providerGroup'> | null;
  isProfileHeld(): boolean;
  assertWritable(): void;
}

export function createHostProviderGroupExecutionAdmission(store: Pick<HostProviderGroupStore, 'storage' | 'execution'>) {
  const isProviderGroupTask = createProviderGroupTaskCheck({
    hostProviderBindings: store.storage.bindings,
    hostProviderGroups: store.storage.groups,
  });
  const assertProviderExecutionSupported = (id: string, providerId?: string | null, nativeId?: string | null, agentDeviceId?: string | null): void => {
    const grouped = agentDeviceId
      ? store.storage.bindings.readProviderGroupBinding(id) !== null
      : isProviderGroupTask(id, providerId, nativeId);
    if (grouped && !store.execution.send.claim(id, { providerId, sdkSessionId: nativeId, agentDeviceId })) {
      throw new Error('[UNSUPPORTED_CAPABILITY] Host does not yet support provider groups');
    }
  };
  return { isProviderGroupTask, assertProviderExecutionSupported };
}

export function createHostProviderGroupRuntimeSelectionPorts(
  store: Pick<HostProviderGroupStore, 'storage'>,
  guard: HostProviderGroupRuntimeSelectionGuard,
): {
  readProviderGroupBinding: (sessionId: string) => ReturnType<HostProviderGroupStore['storage']['bindings']['readProviderGroupBinding']>;
  readProviderGroup: (providerId: string) => ReturnType<HostProviderGroupStore['storage']['groups']['readProviderGroup']>;
  clearProviderGroupBinding: ProviderGroupBindingClear;
} {
  const clearProviderGroupBinding = createProviderGroupBindingClear({
    readBinding: sessionId => store.storage.bindings.readProviderGroupBinding(sessionId),
    readRemoteBinding: sessionId => store.storage.bindings.listRemoteProviderGroupBindings()[sessionId] ?? null,
    writeBinding: (sessionId, binding, now, assertWritable, expectedLocal) =>
      store.storage.bindings.writeProviderGroupBinding(sessionId, binding, now, assertWritable, expectedLocal),
    writer: () => (guard.owner()?.providerGroup() ? store.storage.writer() : null),
    withWriter: task => store.storage.withWriter(task),
    isProfileHeld: () => guard.isProfileHeld(),
    assertWritable: () => {
      if (!guard.owner()?.providerGroup()) throwIpcError('PRECONDITION_FAILED', 'Provider group owner unavailable');
      guard.assertWritable();
    },
  });
  return {
    readProviderGroupBinding: sessionId => store.storage.bindings.readProviderGroupBinding(sessionId),
    readProviderGroup: providerId => store.storage.groups.readProviderGroup(providerId),
    clearProviderGroupBinding,
  };
}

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
    fastPolicies: () => deps.fastPolicies(),
    isMakerTurnRunning: id => services.agentGraph?.maker.getSession(id)?.isTurnRunning() === true,
    isRemoteProviderInvocationAllowed: id => deps.remoteProviderAccess()?.isRemoteProviderInvocationAllowed(id) === true,
    remoteProviderAccess: () => deps.remoteProviderAccess(),
    ...(parts.continuityHoldHooks ? { continuityHoldHooks: parts.continuityHoldHooks } : {}),
    providerViewsReadOnly: async () => await services.providerConfig?.publicViewsReadOnly(Boolean(services.currentGateway())) ?? [],
    hostUsageService: () => deps.hostUsageService(),
    ...(deps.partyUsage ? { partyUsage: deps.partyUsage } : {}),
    ...(deps.companionShadow ? { companionShadow: deps.companionShadow } : {}),
    ...(deps.shareApprovals ? { shareApprovals: deps.shareApprovals } : {}),
    ...(deps.shareExecution ? { shareExecution: deps.shareExecution } : {}),
    ...(deps.executionGate ? { executionGate: deps.executionGate } : {}),
    ...(deps.recoveryLease ? { recoveryLease: deps.recoveryLease } : {}),
    ...(deps.goal ? { goal: deps.goal } : {}),
    withAvailabilityPolicyMutation: (providerId, work) => deps.withAvailabilityPolicyMutation(providerId, work),
    executionPrerequisites: parts.sessionSwitch.prerequisites(),
  };
}

export function createHostProviderGroupHost() {
  const store = createHostProviderGroupStore();
  const continuityHoldHooks = createHostProviderGroupContinuityHoldHooks();
  const admission = createHostProviderGroupExecutionAdmission(store);
  let wired = false;
  let activeServices: HostProviderGroupHostServices | null = null;
  let activeOwner: HostProviderGroupOwner | null = null;
  const runtimeSelectionPorts = createHostProviderGroupRuntimeSelectionPorts(store, {
    owner: () => activeOwner,
    isProfileHeld: () => (activeServices ? activeServices.inputQueue.isHeldForDesktop() : true),
    assertWritable: () => {
      if (!activeServices) throwIpcError('PRECONDITION_FAILED', 'Provider group owner unavailable');
      activeServices.taskWriteAdmission.assertWritable();
    },
  });
  return {
    storage: store.storage,
    execution: store.execution,
    isProviderGroupTask: admission.isProviderGroupTask,
    assertProviderExecutionSupported: admission.assertProviderExecutionSupported,
    clearProviderGroupBinding: runtimeSelectionPorts.clearProviderGroupBinding,
    runtimeSelectionPorts,
    remoteHandler: store.remote.handler,
    beforeProfileHold: continuityHoldHooks.beforeProfileHold,
    wire(services: HostProviderGroupHostServices, deps: HostProviderGroupHostDeps) {
      if (wired) throw new Error('[PRECONDITION_FAILED] Provider group host is already wired');
      wired = true;
      const sessionSwitch = createHostProviderGroupSessionSwitch({ runtime: () => services.agentGraph, selection: () => deps.runtimeSelection() });
      registerHostOwnerLifecycle(services, {
        close: async () => {
          activeOwner = null;
          activeServices = null;
          sessionSwitch.close();
        },
      });
      const accountPorts = deps.createAccountPorts?.(services) ?? {};
      const owner = wireHostProviderGroupOwner(services, store, hostProviderGroupOwnerSources(services, deps, { accountPorts, sessionSwitch, continuityHoldHooks }));
      activeServices = services;
      activeOwner = owner;
      registerHostProviderGroupOwner(services, owner, services.hostLog);
      return { sessionSwitch, owner };
    },
  };
}

export type HostProviderGroupHost = ReturnType<typeof createHostProviderGroupHost>;
