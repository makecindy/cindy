import { describe, expect, it } from 'vitest';

import { shouldReadLocalAnthropicPool } from '../modelSelectorPoolAttribution';

const localNewTask = {
  hasConnectedLocalAnthropic: true,
  hasVisibleLocalAnthropicModel: true,
  localAnthropicGroupPresent: false,
  deviceId: null,
  taskStarted: false,
  mixedCatalog: false,
  sshProviderFilterActive: false,
};

describe('local Anthropic pool attribution read gate', () => {
  it('reads the pool for a visible local new-task source', () => {
    expect(shouldReadLocalAnthropicPool(localNewTask)).toBe(true);
  });

  it.each([
    ['SSH filters the local Anthropic provider', { sshProviderFilterActive: true }],
    ['SSH or a provider override supplies a mixed catalog', { mixedCatalog: true }],
    ['the local source is already represented by a provider group', { localAnthropicGroupPresent: true }],
    ['all Anthropic models are hidden', { hasVisibleLocalAnthropicModel: false }],
    ['the local Anthropic provider is unavailable', { hasConnectedLocalAnthropic: false }],
  ])('skips a pool read when %s', (_reason, patch) => {
    expect(shouldReadLocalAnthropicPool({ ...localNewTask, ...patch })).toBe(false);
  });
});
