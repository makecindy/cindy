import { describe, expect, it, vi } from 'vitest';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';

const h = vi.hoisted(() => ({
  usage: undefined as GhostHarnessUsage | null | undefined,
  readPoolView: vi.fn(async () => ({ accounts: [] })),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViewsForAdmission: async () => [] }));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({ readPluginHarnessUsage: async () => h.usage }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  listPluginEnginePoolSources: () => null,
  readPluginEnginePoolView: h.readPoolView,
}));

import { desktopPluginGroupPorts } from '../pluginGroupRuntime.desktop.js';
import { pluginGroupUsageState } from '../pluginGroupRoutingFacts.js';

describe('local plugin group quota', () => {
  it('matches legacy Antigravity group labels for reporting engines without an account pool', async () => {
    const now = 1_800_000_000_000;
    const claudeResetsAt = now + 2 * 86_400_000;
    h.usage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · 5h', remainingPercent: 93, resetsAt: now + 3_600_000, windowMinutes: 300 },
        { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeResetsAt, windowMinutes: 10_080 },
      ],
    };
    const engine: PluginEngineView = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      reportsUsage: true,
      models: [
        { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen' },
        { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    };
    const facts = await desktopPluginGroupPorts().readQuota(engine);
    expect(pluginGroupUsageState(facts, 'gemini-4-hydrogen', now)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginGroupUsageState(facts, 'claude-sonnet-4-6', now)).toMatchObject({ limited: true, resetAtMs: claudeResetsAt });
  });

  it('reads pooled plugin engine quota on the foreground status cadence so model restrictions stay fresh for routing', async () => {
    h.readPoolView.mockClear();
    const engine: PluginEngineView = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      reportsUsage: true,
      accounts: { methods: [{ id: 'oauth', label: 'Google', kind: 'browser' }] },
      models: [{ id: 'model-x', displayName: 'Model X' }],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    };
    await desktopPluginGroupPorts().readQuota(engine);
    expect(h.readPoolView).toHaveBeenCalledExactlyOnceWith(engine.providerId);
  });
});
