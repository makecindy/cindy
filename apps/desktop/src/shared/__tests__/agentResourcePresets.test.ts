import { describe, expect, it } from 'vitest';

import {
  UNLIMITED_AGENT_RESOURCES,
  agentResourcePresets,
  balancedAgentResources,
  matchAgentResourcePreset,
} from '../agentResourcePresets';

describe('agentResourcePresets', () => {
  it('sizes balanced to the computer, never below two or above the cap', () => {
    expect([1, 4, 9, 18, 256].map((cores) => balancedAgentResources(cores).maxConcurrentCommands)).toEqual([2, 2, 5, 9, 64]);
  });

  it('uses the limit of the computer being configured, not the one showing the page', () => {
    const presets = agentResourcePresets(balancedAgentResources(32), 8);
    expect(presets.balanced.maxConcurrentCommands).toBe(16);
    expect(matchAgentResourcePreset(balancedAgentResources(32), presets)).toBe('balanced');
  });

  it('falls back to the local size when an older Host still defaults to no limits', () => {
    expect(agentResourcePresets(UNLIMITED_AGENT_RESOURCES, 8).balanced).toEqual(balancedAgentResources(8));
    expect(agentResourcePresets(undefined, 8).balanced).toEqual(balancedAgentResources(8));
  });

  it('recognises each tier and reports anything else as custom', () => {
    const presets = agentResourcePresets(undefined, 8);
    for (const id of ['full', 'balanced', 'background'] as const) expect(matchAgentResourcePreset(presets[id], presets)).toBe(id);
    expect(matchAgentResourcePreset({ ...presets.balanced, maxConcurrentCommands: 7 }, presets)).toBeNull();
  });
});
