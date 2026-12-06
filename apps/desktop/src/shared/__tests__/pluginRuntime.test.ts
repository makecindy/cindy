import { describe, expect, it } from 'vitest';
import { runtimePluginDefaultTargets, type InstalledGhost } from '../ghost.js';
import { withRuntimePluginDefaults } from '../pluginRuntime.js';

// 测试价值：派发读到的生效选择。默认生效的纯优化插件排在该节点任务选择之后、失败动作固定原样放行，
// 任务已选同一插件时不重复；选模 / 记忆 / 上下文等提供者节点维持「装上能力本身从不选中提供者」。
// Bug／规则依据：plugin-security-and-authoring.md §5（默认生效必须来自安装确认里的同意）与
// runtime-plugin-settings 的派发读取。现有覆盖缺口：合并逻辑无任何用例。
// 最小失败输入：任务没选任何插件、已装一个同意过的默认生效插件。tier：unit。实测耗时：<1s。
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
    // The task selected the same plugin with its own failure action: the task wins, nothing is duplicated.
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
    // A plugin that only rewrites requests is never added to the tool-result point.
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
    // Upgrading from the old state: a receipt written before the Host knew `defaultOn` carries no consent.
    expect(runtimePluginDefaultTargets([ghost({ approvedRuntimeDefaultOn: undefined })], identity)).toEqual([]);
    expect(runtimePluginDefaultTargets([ghost({ enabled: false })], identity)).toEqual([]);
    expect(runtimePluginDefaultTargets([ghost({ approval: { state: 'legacy-unapproved' } })], identity)).toEqual([]);
    expect(runtimePluginDefaultTargets([ghost({ manifest: { subscribe: { hooks: ['will-model-request'] } } as InstalledGhost['manifest'] })], identity)).toEqual([]);
  });
});
