import type { ProviderView } from '@cindy/model-providers';

export function modelManagementState(
  provider: Pick<ProviderView, 'connected' | 'suspended' | 'availableMediaModelIds'>,
  model: {
    ids: readonly string[];
    capability: boolean;
    savedSelected: boolean;
    disabled: boolean;
    paymentRequired: boolean;
  },
) {
  const ready =
    !provider.suspended &&
    !model.disabled &&
    !model.paymentRequired &&
    (model.capability
      ? model.ids.some((id) => provider.availableMediaModelIds?.includes(id))
      : provider.connected);
  return {
    ready,
    selected: ready && model.savedSelected,
    hidden: ready && !model.savedSelected,
    canSelect: ready,
  };
}
