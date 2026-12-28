import {
  createProviderShareOwnerDomainCore,
  type OwnerDomainDeps,
  type OwnerDomainInboundControl,
  type OwnerDomainService,
  type ProviderShareOwnerDomain,
} from '../agent/wave4/providerShareOwnerDomainCore.js';
import type {
  OwnerInboundJointActiveSession,
  OwnerInboundJointGuests,
} from '../agent/wave4/providerShareOwnerInboundJointCore.js';

export const HOST_SHARE_OWNER_DOMAIN_NOTES = {
  dormant: 'B14b 属主接收合装的独立休眠域装配：仅导出工厂，不注册生产 IPC 通道、不改 main.ts 与生产 device-link.ts、不修改 D5 跨区执行链与 D8 建链核心。',
  composition: '在同一作用域内把 inputs.guests、按 active 会话缓存的 access/execution/journal、按 active 生命周期中止清理的 delegation/lease、单一 usage 写者与入站准入装在一起，切换单注入具体工厂即可直连。',
} as const;

export function createHostShareOwnerDomain<
  TActive extends OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests,
  TAttribution,
  TBinding,
  TService extends OwnerDomainService<TActive, TGuests, THandoverStep>,
  THandoverStep,
  TAccessLifecycle,
  TAccessInput,
  TExecutionInput,
  TJournalInput,
  TDelegation,
  TLease,
  TInbound extends OwnerDomainInboundControl,
>(
  deps: OwnerDomainDeps<
    TActive,
    TGuests,
    TAttribution,
    TBinding,
    TService,
    THandoverStep,
    TAccessLifecycle,
    TAccessInput,
    TExecutionInput,
    TJournalInput,
    TDelegation,
    TLease,
    TInbound
  >,
): ProviderShareOwnerDomain<TActive, TGuests, TService, THandoverStep, TDelegation, TLease, TInbound> {
  if (
    !deps?.factories
    || typeof deps.factories.wireShares !== 'function'
    || typeof deps.factories.createGuestRuntime !== 'function'
    || typeof deps.factories.createOwnerAccess !== 'function'
    || typeof deps.factories.createInbound !== 'function'
    || (deps.factories.createDelegationSession !== undefined && typeof deps.factories.createDelegationSession !== 'function')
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
  ) {
    throw new Error('Host share owner domain assembly requires all factories and sources');
  }
  return createProviderShareOwnerDomainCore(deps);
}
