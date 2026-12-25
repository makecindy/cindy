import { describe, expect, it, vi } from 'vitest';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { readPluginHarnessUsage } from '../../cindy-brain/pluginHarnesses.js';
import { pluginGroupUsageState } from '../pluginGroupRoutingFacts.js';

vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({ readPluginHarnessUsage: vi.fn() }));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViewsForAdmission: vi.fn(async () => []) }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  listPluginEnginePoolSources: vi.fn(() => null),
  readPluginEnginePoolView: vi.fn(),
}));

import { desktopPluginGroupPorts } from '../pluginGroupRuntime.desktop.js';

const engine: PluginEngineView = {
  key: 'antigravity:agy',
  providerId: 'acp-plugin:antigravity:agy',
  ghostId: 'antigravity',
  harnessId: 'agy',
  name: 'Antigravity',
  availability: { state: 'available' },
  reportsUsage: true,
  models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' }],
  permissionModes: [],
  defaultPermissionMode: 'ask',
  remoteUse: { supported: true, enabled: true },
};

describe('local single-account Antigravity provider group quota', () => {
  it('matches legacy group labels for an engine without an account pool', async () => {
    const now = 1_800_000_000_000;
    const resetsAt = now + 86_400_000;
    vi.mocked(readPluginHarnessUsage).mockResolvedValue({
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt, windowMinutes: 10_080 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080 },
      ],
    });
    const facts = await desktopPluginGroupPorts().readQuota(engine);
    expect(pluginGroupUsageState(facts, 'gemini-4-neon', now)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginGroupUsageState(facts, 'claude-sonnet-4-6', now)).toMatchObject({ limited: true, resetAtMs: resetsAt });
  });
});
