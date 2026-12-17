import type { PluginHarness } from '../cindy-brain/pluginHarnesses.js';

export function supportsAccountModels(harness: PluginHarness): boolean {
  return !!harness.accounts?.methods.length && !!harness.models?.length
    && harness.boundByokModels === undefined && !harness.hostModelRouting && harness.availability.state === 'available';
}
