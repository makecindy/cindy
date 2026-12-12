import { describe, expect, it } from 'vitest';
import { runtimePluginDefaultTargets, type InstalledGhost } from '../ghost.js';
import { withRuntimePluginDefaults } from '../pluginRuntime.js';

describe('runtime plugin defaults (pure optimisation plugins)', () => {
  const fold = { pluginId: 'ns:fold', points: ['will-model-request', 'did-tool-result'] };

  it('appends a consented default plugin after the task picks and forces pass-through on failure', () => {
    expect(withRuntimePluginDefaults(undefined, [fold])).toEqual({
      'will-model-request': [{ pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
      'did-tool-result': [{ pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
    });
    const picked = { 'will-model-request': [{ pluginId: 'ns:other', onFailure: 'skip' as const }] };
    expect(withRuntimePluginDefaults(picked, [fold])).toEqual({
      'will-model-request': [{ pluginId: 'ns:other', onFailure: 'skip' }, { pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
      'did-tool-result': [{ pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
    });
    const same = { 'will-model-request': [{ pluginId: 'ns:fold', onFailure: 'skip' as const }] };
    expect(withRuntimePluginDefaults(same, [fold])).toEqual({
      'will-model-request': [{ pluginId: 'ns:fold', onFailure: 'skip' }],
      'did-tool-result': [{ pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
    });
  });

  it('leaves provider points and tasks without defaults untouched', () => {
    const picked = { 'will-start-turn': [{ pluginId: 'ns:other', onFailure: 'skip' as const }] };
    expect(withRuntimePluginDefaults(picked, [fold])).toEqual({
      ...picked,
      'will-model-request': [{ pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
      'did-tool-result': [{ pluginId: 'ns:fold', onFailure: 'skip-optimization' }],
    });
    expect(withRuntimePluginDefaults(picked, [])).toBe(picked);
    expect(withRuntimePluginDefaults(undefined, [])).toBeUndefined();
    expect(withRuntimePluginDefaults(undefined, [{ pluginId: 'ns:req', points: ['will-model-request'] }]))
      .toEqual({ 'will-model-request': [{ pluginId: 'ns:req', onFailure: 'skip-optimization' }] });
  });

  it('offers a plugin as a default only when enabled, approved, declaring it and consented', () => {
    const ghost = (patch: Partial<InstalledGhost>): InstalledGhost => ({
      enabled: true, approval: { state: 'approved' }, approvedRuntimeDefaultOn: true,
      manifest: { subscribe: { defaultOn: true, hooks: ['will-model-request', 'did-tool-result'] } },
      ...patch,
    } as unknown as InstalledGhost);
    const identity = (item: InstalledGhost) => `ns:${(item as { name?: string }).name ?? 'fold'}`;
    expect(runtimePluginDefaultTargets([ghost({})], identity)).toEqual([{ pluginId: 'ns:fold', points: ['will-model-request', 'did-tool-result'] }]);
    expect(runtimePluginDefaultTargets([ghost({ approvedRuntimeDefaultOn: undefined })], identity)).toEqual([]);
    expect(runtimePluginDefaultTargets([ghost({ enabled: false })], identity)).toEqual([]);
    expect(runtimePluginDefaultTargets([ghost({ approval: { state: 'legacy-unapproved' } })], identity)).toEqual([]);
    expect(runtimePluginDefaultTargets([ghost({ manifest: { subscribe: { hooks: ['will-model-request'] } } as InstalledGhost['manifest'] })], identity)).toEqual([]);
  });
});
