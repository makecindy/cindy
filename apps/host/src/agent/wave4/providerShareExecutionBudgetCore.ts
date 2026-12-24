import { createMemberBudgetService } from '../../../../desktop/src/main/device-link/providerShareBudgetService.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { OwnerAccessLifecycle } from './providerShareOwnerAccessCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export interface ShareBudgetSources {
  models: Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'allows'>;
  usage: Pick<ProviderShareUsageStore, 'memberTokenSnapshot'>;
  modelAvailable(providerId: string, model: string): boolean;
}

export function createShareExecutionBudget(
  shares: () => NonNullable<ReturnType<OwnerAccessLifecycle['loaded']>>,
  inputs: ShareBudgetSources,
) {
  const { usage, models } = inputs;
  const readWindow = (providerId: string, memberId: string, days: 7 | 30) => {
    const ids = shares().filter(share => share.providerId === providerId &&
      share.members.some(member => member.memberId === memberId)).map(share => share.shareId);
    if (!ids.length) throwIpcError('PERMISSION_DENIED', 'Share member unavailable');
    return usage.memberTokenSnapshot(new Set(ids), providerId, memberId, Date.now(), days);
  };
  return createMemberBudgetService({
    readPolicy: (provider, member) => models.read(provider, member).memberBudget,
    readTokenLimit: (provider, member) => models.read(provider, member).memberTokenLimit,
    readUsage: (provider, member) => readWindow(provider, member, 7),
    readUsage30d: (provider, member) => readWindow(provider, member, 30),
    modelAvailable: (provider, member, model) =>
      inputs.modelAvailable(provider, model) && models.allows(provider, model, member),
  });
}
