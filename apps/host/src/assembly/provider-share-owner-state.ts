import { providerShareMemberNotes } from '../../../desktop/src/main/device-link/providerShareMemberNotes.js';
import { listProviderShareReshares } from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { currentProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import type { ModelPricingCatalog } from '../../../desktop/src/shared/regionalMoney.js';
import {
  createProviderShareOwnerState,
  type ProviderShareOwnerStateSources,
} from '../agent/wave4/providerShareOwnerStateLocalCore.js';

export const HOST_PROVIDER_SHARE_OWNER_STATE_NOTES = {
  ready: '属主代次 live、同代名单完整且成员结清后才 ready；其余时候 owned 与 shared-provider-ids 回 ready:false，不用空数组表示未知。',
  usage: '分享用量只读生命周期本代最近一次事务提交的实例（ShareOwnerHandle.usage），换代即失效，不另开实例或写者。',
  party: '本人用量按状态钉住当次账号的 party store，读时实例已换即报 PRECONDITION_FAILED；Host 仍无本人记账链（B9）。',
  wiring: '7b 合装时 lifecycle 晚绑定分享命令组合返回的 command.lifecycle，结果展开到同一次组合的 ownerView；限额状态与免打扰只接窄端口。',
} as const;

export interface HostProviderShareOwnerStateDeps {
  lifecycle: ProviderShareOwnerStateSources['lifecycle'];
  activeControllers: ProviderShareOwnerStateSources['activeControllers'];
  memberTokenLimit: ProviderShareOwnerStateSources['memberTokenLimit'];
  approvals: ProviderShareOwnerStateSources['approvals'];
  deviceNames: {
    known(deviceId: string): string | null | undefined;
    lastKnown(): Readonly<Record<string, string>>;
  };
  pricing: { getGatewayModelPricing(): Promise<ModelPricingCatalog | null> };
  memberNotes?: { read(): Record<string, string> };
  reshares?: ProviderShareOwnerStateSources['reshares'];
  partyUsage?: ProviderShareOwnerStateSources['partyUsage'];
}

export function createHostProviderShareOwnerState(deps: HostProviderShareOwnerStateDeps) {
  const notes = deps.memberNotes ?? providerShareMemberNotes;
  const party = deps.partyUsage ?? currentProviderPartyUsageStore;
  const reshares = deps.reshares ?? listProviderShareReshares;
  const state = createProviderShareOwnerState({
    lifecycle: () => deps.lifecycle(),
    partyUsage: () => party(),
    activeControllers: () => deps.activeControllers(),
    memberNotes: () => notes.read(),
    reshares: () => reshares(),
    memberTokenLimit: (providerId, memberId) => deps.memberTokenLimit(providerId, memberId),
    approvals: {
      quietRequestIds: () => deps.approvals.quietRequestIds(),
      watchedRequests: () => deps.approvals.watchedRequests(),
    },
    knownDeviceName: deviceId => deps.deviceNames.known(deviceId),
    lastKnownDeviceNames: () => deps.deviceNames.lastKnown(),
  });
  return {
    share: () => state.share(),
    gatewayPricing: () => deps.pricing.getGatewayModelPricing(),
  };
}
