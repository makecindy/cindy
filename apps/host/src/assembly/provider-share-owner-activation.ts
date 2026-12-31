import type { RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  createProviderShareOwnerActivationCore,
  type ActivationShareServiceRun,
} from '../agent/wave4/providerShareOwnerActivationCore.js';
import type {
  OwnerDomainCleanupOptions,
  OwnerDomainDelegationHandle,
  OwnerDomainService,
} from '../agent/wave4/providerShareOwnerDomainCore.js';
import type {
  OwnerInboundJointActiveSession,
  OwnerInboundJointSession,
} from '../agent/wave4/providerShareOwnerInboundJointCore.js';
import {
  createHostShareGuestRuntime,
  type HostShareGuestJournalSources,
  type HostShareGuestRuntime,
  type HostShareGuestRuntimeSources,
} from './provider-share-guest-runtime.js';
import {
  createHostProviderShareOwnerAccess,
  type HostShareOwnerAccessScope,
} from './provider-share-owner-access.js';
import { createHostShareOwnerDomain } from './provider-share-owner-domain.js';
import {
  createHostProviderShareOwnerInbound,
  type HostShareOwnerInboundDeps,
} from './provider-share-owner-inbound.js';
import type { BoundGuests } from './provider-share-wiring.js';

export const HOST_PROVIDER_SHARE_OWNER_ACTIVATION_NOTES = {
  reuse: '通过 owner.compose(wire) 直接复用统一启动入口的同一份 wireHostShares 服务、同一份来宾运行时、单一 B6 用量写者与单一入站端口，对外给出设备链路可复用的 deviceLink 端口组。',
  lifecycle: '启动失败、换号退役、hold 清理与并发重复 close 均由核心统一收口；关闭后或未启动前入站端口自动 fail-closed，普通同账号非分享对端照常可用。',
} as const;

export type HostShareActivationAttribution = unknown;

export interface HostShareActivationHandoverStep {
  confirmRetired(round: { signal: AbortSignal; assertCurrent(): void }): boolean | Promise<boolean>;
  deadline?: Promise<unknown>;
}

export interface HostShareActivationGuestBinding {
  readonly usage: HostShareGuestRuntimeSources['usage'];
  scope: HostShareGuestRuntimeSources['scope'];
  captureWritable: HostShareGuestRuntimeSources['captureWritable'];
  reconcileLinked: HostShareGuestRuntimeSources['reconcileLinked'];
  handover: NonNullable<HostShareGuestRuntimeSources['handover']>;
}

export type HostShareActivationWireSlots<
  TAttribution = HostShareActivationAttribution,
  TBinding = HostShareActivationGuestBinding,
  TExtraSlots extends object = Record<never, never>,
> = TExtraSlots & {
  guests?(attribution: TAttribution, binding: TBinding): BoundGuests;
};

export type HostShareActivationService<
  TActive extends OwnerInboundJointActiveSession = OwnerInboundJointActiveSession,
  THandoverStep = HostShareActivationHandoverStep,
> = OwnerDomainService<TActive, HostShareGuestRuntime, THandoverStep>;

export interface HostProviderShareOwnerActivationDeps<
  TActive extends OwnerInboundJointActiveSession = OwnerInboundJointActiveSession,
  TAttribution = HostShareActivationAttribution,
  TBinding extends HostShareActivationGuestBinding = HostShareActivationGuestBinding,
  TDelegation = unknown,
  TLease = unknown,
  TExtraSlots extends object = Record<never, never>,
  TService = HostShareActivationService<TActive, unknown>,
> {
  readonly inbound: Omit<HostShareOwnerInboundDeps, 'live'>;
  readonly sources: {
    ownerScope(): string;
    ownerDeviceId(): string | null | undefined;
    readonly models: HostShareOwnerAccessScope['models'];
    policyRevision(): number;
    modelAvailable(providerId: string, model: string): boolean;
    buildAccessInput(input: {
      readonly active: TActive;
      readonly lifecycle: Parameters<HostShareGuestRuntimeSources['access']>[0];
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
    }): HostShareOwnerAccessScope | null;
    buildExecutionInput(input: {
      readonly active: TActive;
      readonly attribution: TAttribution;
      readonly binding: TBinding;
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
    }): ReturnType<HostShareGuestRuntimeSources['execution']>;
    buildJournalInput(input: {
      readonly active: TActive;
      readonly attribution: TAttribution;
      readonly binding: TBinding;
      readonly ownerScope: string;
      readonly ownerDeviceId: string;
    }): HostShareGuestJournalSources | null;
    warn(message: string): void;
  };
  createDelegationSession?(input: {
    readonly active: TActive;
    readonly signal: AbortSignal;
    readonly ownerScope: string;
    readonly ownerDeviceId: string;
    isCurrent(): boolean;
  }): OwnerDomainDelegationHandle<TDelegation, TLease> | null;
  wrapGuest?(guest: HostShareGuestRuntime['guest']): HostShareGuestRuntime['guest'];
  readonly slots?: TExtraSlots;
  onServiceStarted?(service: TService): void;
  readonly clock?: HostShareGuestRuntimeSources['clock'];
  readonly cleanup?: OwnerDomainCleanupOptions;
}

export function createHostProviderShareOwnerActivation<
  TActive extends OwnerInboundJointActiveSession = OwnerInboundJointActiveSession,
  TAttribution = HostShareActivationAttribution,
  TBinding extends HostShareActivationGuestBinding = HostShareActivationGuestBinding,
  THandoverStep = HostShareActivationHandoverStep,
  TDelegation = unknown,
  TLease = unknown,
  TExtraSlots extends object = Record<never, never>,
  TService = HostShareActivationService<TActive, unknown>,
>(
  deps: HostProviderShareOwnerActivationDeps<
    TActive,
    TAttribution,
    TBinding,
    TDelegation,
    TLease,
    TExtraSlots,
    TService
  >,
) {
  if (
    !deps?.inbound
    || !deps.sources
    || typeof deps.sources.ownerScope !== 'function'
    || typeof deps.sources.ownerDeviceId !== 'function'
    || typeof deps.sources.models?.read !== 'function'
    || typeof deps.sources.models?.allows !== 'function'
    || typeof deps.sources.policyRevision !== 'function'
    || typeof deps.sources.modelAvailable !== 'function'
    || typeof deps.sources.buildAccessInput !== 'function'
    || typeof deps.sources.buildExecutionInput !== 'function'
    || typeof deps.sources.buildJournalInput !== 'function'
    || typeof deps.sources.warn !== 'function'
    || (deps.createDelegationSession !== undefined && typeof deps.createDelegationSession !== 'function')
    || (deps.wrapGuest !== undefined && typeof deps.wrapGuest !== 'function')
    || (deps.onServiceStarted !== undefined && typeof deps.onServiceStarted !== 'function')
  ) {
    throw new Error('Host provider share owner activation assembly requires all inbound and owner sources');
  }

  type WireSlots = HostShareActivationWireSlots<TAttribution, TBinding, TExtraSlots>;
  type CoreService = OwnerDomainService<TActive, HostShareGuestRuntime, THandoverStep>;

  const core = createProviderShareOwnerActivationCore<
    TActive,
    HostShareGuestRuntime,
    CoreService,
    THandoverStep,
    TDelegation,
    TLease,
    ReturnType<typeof createHostProviderShareOwnerInbound>,
    WireSlots
  >({
    createInbound: (live: () => OwnerInboundJointSession | null) =>
      createHostProviderShareOwnerInbound({ ...deps.inbound, live }),
    createDomain: ({ wire, inbound }) =>
      createHostShareOwnerDomain({
        factories: {
          wireShares: guests => wire({
            ...(deps.slots as TExtraSlots),
            guests,
          } as WireSlots),
          createGuestRuntime: ({ binding, runHost, access, execution, journal, warn }: {
            readonly attribution: TAttribution;
            readonly binding: TBinding;
            runHost(): RemoteAgentHost | null;
            access: HostShareGuestRuntimeSources['access'];
            execution: HostShareGuestRuntimeSources['execution'];
            journal: HostShareGuestRuntimeSources['journal'];
            warn: HostShareGuestRuntimeSources['warn'];
          }) => {
            const runtime = createHostShareGuestRuntime({
              scope: binding.scope,
              usage: binding.usage,
              captureWritable: binding.captureWritable,
              reconcileLinked: binding.reconcileLinked,
              handover: binding.handover,
              runHost,
              access,
              execution,
              journal,
              ...(deps.clock ? { clock: deps.clock } : {}),
              warn,
            });
            return deps.wrapGuest ? { ...runtime, guest: deps.wrapGuest(runtime.guest) } : runtime;
          },
          createOwnerAccess: (live: () => HostShareOwnerAccessScope | null) =>
            createHostProviderShareOwnerAccess(live),
          ...(deps.createDelegationSession ? { createDelegationSession: deps.createDelegationSession } : {}),
          createInbound: () => inbound,
        },
        sources: deps.sources,
        cleanup: deps.cleanup,
      }),
    ...(deps.onServiceStarted
      ? { onServiceStarted: service => deps.onServiceStarted!(service as unknown as TService) }
      : {}),
  });

  const deviceLink = Object.freeze({
    providerShareAccess: core.inbound.providerShareAccess,
    isControllerAuthorized: core.inbound.isControllerAuthorized,
    dispatchDelegationPorts: core.inbound.dispatchDelegationPorts,
    delegationPortHoldClasses: core.inbound.delegationPortHoldClasses,
    remoteAgentHostDeps: core.inbound.remoteAgentHostDeps,
    createRemoteAgentHandler: core.inbound.createRemoteAgentHandler,
  });

  function compose<TComposeService extends OwnerDomainService<TActive, BoundGuests, THandoverStep>>(
    wire: (slots?: WireSlots) => TComposeService,
  ): ActivationShareServiceRun<NonNullable<ReturnType<TComposeService['current']>>> {
    return core.compose(slots => wire(slots) as unknown as CoreService) as ActivationShareServiceRun<
      NonNullable<ReturnType<TComposeService['current']>>
    >;
  }

  return {
    compose,
    inbound: core.inbound,
    deviceLink,
    attachRunHost: core.attachRunHost,
    active: core.active,
    currentDelegation: core.currentDelegation,
    syncAccess: core.syncAccess,
    syncGeneration: core.syncGeneration,
    cleanupState: core.cleanupState,
    handover: core.handover,
    close: core.close,
  };
}

export type HostProviderShareOwnerActivation = ReturnType<typeof createHostProviderShareOwnerActivation>;
