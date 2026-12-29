import type { Provider } from '@cindy/model-providers';
import type { PluginModelPriceOverrideSource } from '../../../desktop/src/main/cindy-brain/modelPricesSlot.js';
import { readModelPriceOverridesSnapshot } from '../../../desktop/src/main/usage/modelPriceOverrideStore.js';

let selectableProviders: () => readonly Provider[] | undefined = () => undefined;

export function bindHostPriceProviders(source: () => readonly Provider[] | undefined): void {
  selectableProviders = source;
}

export const hostModelPriceOverrides: PluginModelPriceOverrideSource = {
  read: readModelPriceOverridesSnapshot,
  displayProvider: id => selectableProviders()?.find(provider => provider.id === id),
};
