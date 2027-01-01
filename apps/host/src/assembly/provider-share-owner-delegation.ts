import {
  createProviderShareOwnerDelegationCore,
  type OwnerDelegationCoreLike,
  type OwnerDelegationFactoryDeps,
  type OwnerDelegationLeaseLike,
  type OwnerDelegationSessionHandle,
  type OwnerDelegationSessionInput,
  type OwnerDelegationStandbyPort,
} from '../agent/wave4/providerShareOwnerDelegationCore.js';
import type { OwnerInboundJointActiveSession } from '../agent/wave4/providerShareOwnerInboundJointCore.js';

export const HOST_SHARE_OWNER_DELEGATION_NOTES = {
  reuse: '直接复用既有 proof/fence、待命（standby）与授权（control/provider）来源，写操作经 active 单写者校验在 hold 下拒绝落盘，hold 下只读查看租约与内存收紧撤销仍可用，换代/中止后旧租约与旧句柄立即失效并清理队列。',
} as const;

export function createHostShareOwnerDelegationFactory<
  TActive extends OwnerInboundJointActiveSession,
  TDelegation extends OwnerDelegationCoreLike,
  TLease extends OwnerDelegationLeaseLike,
  TStandby extends OwnerDelegationStandbyPort = OwnerDelegationStandbyPort,
>(
  deps: OwnerDelegationFactoryDeps<TActive, TDelegation, TLease, TStandby>,
): (
  input: OwnerDelegationSessionInput<TActive>,
) => OwnerDelegationSessionHandle<TDelegation, TLease, TStandby> | null {
  if (
    !deps?.factories
    || typeof deps.factories.createDelegation !== 'function'
    || typeof deps.factories.createLease !== 'function'
    || !deps.sources
    || typeof deps.sources.policyRevision !== 'function'
    || typeof deps.sources.fence !== 'function'
    || typeof deps.sources.authorization?.control !== 'function'
    || typeof deps.sources.authorization?.provider !== 'function'
    || typeof deps.sources.delegation !== 'function'
    || typeof deps.sources.lease !== 'function'
    || (deps.sources.standby !== undefined && typeof deps.sources.standby !== 'function')
    || (deps.sources.isScopeCurrent !== undefined && typeof deps.sources.isScopeCurrent !== 'function')
    || (deps.sources.assertWritable !== undefined && typeof deps.sources.assertWritable !== 'function')
  ) {
    throw new Error('Host share owner delegation factory requires all factories and sources');
  }
  return createProviderShareOwnerDelegationCore(deps);
}

export type {
  OwnerDelegationAction,
  OwnerDelegationActiveProof,
  OwnerDelegationAuthorizationSource,
  OwnerDelegationCheckInput,
  OwnerDelegationCleanup,
  OwnerDelegationCoreLike,
  OwnerDelegationCoreScope,
  OwnerDelegationDecision,
  OwnerDelegationFactoryDeps,
  OwnerDelegationFastPolicy,
  OwnerDelegationFence,
  OwnerDelegationGuard,
  OwnerDelegationLease,
  OwnerDelegationLeaseCoreScope,
  OwnerDelegationLeaseIdentity,
  OwnerDelegationLeaseLike,
  OwnerDelegationLeaseSource,
  OwnerDelegationOrigin,
  OwnerDelegationProof,
  OwnerDelegationQueueGuard,
  OwnerDelegationRevoke,
  OwnerDelegationSessionHandle,
  OwnerDelegationSessionInput,
  OwnerDelegationSettlement,
  OwnerDelegationStandbyContext,
  OwnerDelegationStandbyPort,
  OwnerDelegationTask,
  OwnerDelegationTransportSource,
} from '../agent/wave4/providerShareOwnerDelegationCore.js';
