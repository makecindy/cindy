import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ root: '', owner: 'owner-a', lifetime: 0 }));
vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => h.lifetime,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', h.owner, ...parts),
}));

import * as cache from '../pluginEngineModelCache.js';
const KEY = '_ns__local__dsh-acp:dsh';
const offered = [
  { id: '["deepseek-official","deepseek-v4-flash"]', displayName: 'deepseek-v4-flash', contextWindow: 0, efforts: [] },
  { id: 'v4-pro', displayName: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding', group: 'DeepSeek' },
];

beforeEach(() => {
  h.root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-models-'));
  h.owner = 'owner-a';
  h.lifetime = 0;
  cache.resetPluginHarnessModelCacheForTests();
});
afterEach(() => fs.rmSync(h.root, { recursive: true, force: true }));

describe('plugin engine model list', () => {
  it('does not share live observations across owners or account providers', () => {
    const provider = `acp-plugin:${KEY}`;
    const old = cache.observePluginEngineModelDetails(provider);
    const sample = { modelId: 'v4-pro', contextWindow: 64000, imageInput: false };
    old(sample);
    expect(cache.getReportedPluginEngineModelDetails(provider)).toEqual([sample]);
    expect(cache.getReportedPluginEngineModelDetails(`${provider}~00000001`)).toEqual([]);
    h.lifetime += 1;
    old({ ...sample, contextWindow: 128000 });
    expect(cache.getReportedPluginEngineModelDetails(provider)).toEqual([]);
  });

  it('survives a restart, keeps only display fields and stays per account', () => {
    cache.rememberPluginHarnessModels(KEY, offered);
    const expected = [
      { id: '["deepseek-official","deepseek-v4-flash"]', displayName: 'deepseek-v4-flash' },
      { id: 'v4-pro', displayName: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding', group: 'DeepSeek' },
    ];
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);

    h.owner = 'owner-b';
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
    h.owner = 'owner-a';
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);
    expect(fs.existsSync(path.join(h.root, 'owners', 'owner-b', 'plugin-engine-models.json'))).toBe(false);
  });

  it('reads an unreadable file as empty and replaces it with the next report', () => {
    const file = path.join(h.root, 'owners', 'owner-a', 'plugin-engine-models.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
    cache.rememberPluginHarnessModels(KEY, offered.slice(1));
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).harnesses[KEY]).toEqual([
      { id: 'v4-pro', displayName: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding', group: 'DeepSeek' },
    ]);
  });

  it('keeps complete model IDs and omits oversized IDs from the persisted picker list', () => {
    const prefix = 'x'.repeat(255);
    const models = [
      { id: prefix + 'a', displayName: 'First model' },
      { id: prefix + 'b', displayName: 'Second model' },
    ];
    cache.rememberPluginHarnessModels(KEY, [
      ...models,
      { id: prefix + 'ab', displayName: 'Oversized model' },
    ]);
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(models);
  });

  it('notifies only when an engine’s list actually changes', () => {
    const listener = vi.fn();
    cache.onPluginHarnessModelsChanged(listener);
    cache.rememberPluginHarnessModels(KEY, offered);
    cache.rememberPluginHarnessModels(KEY, offered);
    expect(listener).toHaveBeenCalledTimes(1);
    cache.rememberPluginHarnessModels(KEY, []);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
  });

  it('keeps the levels last seen for a model while a report marks them unknown', () => {
    const flash = { id: 'flash', displayName: 'Flash' };
    const pro = { id: 'pro', displayName: 'Pro' };
    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: ['high', 'low', 'max'] },
      { ...pro, efforts: [], effortsUnknown: true },
    ]);
    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: [], effortsUnknown: true },
      { ...pro, efforts: ['low', 'high'] },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { ...flash, efforts: ['low', 'high', 'max'] },
      { ...pro, efforts: ['low', 'high'] },
    ]);
    cache.rememberPluginHarnessModels(KEY, [{ ...flash, efforts: [] }, { ...pro, efforts: [], effortsUnknown: true }]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([flash, { ...pro, efforts: ['low', 'high'] }]);
  });

  it('persists validated defaultEffort across restarts and loads legacy cache files without defaultEffort', () => {
    cache.rememberPluginHarnessModels(KEY, [
      { id: 'v4-pro', displayName: 'V4 Pro', efforts: ['max', 'low', 'high'], defaultEffort: 'high' },
      { id: 'v4-invalid-default', displayName: 'Invalid Default', efforts: ['low', 'high'], defaultEffort: 'medium' },
      { id: 'v4-unknown-default', displayName: 'Unknown Default', efforts: ['low', 'high'], defaultEffort: 'turbo' },
      { id: 'v4-orphan-default', displayName: 'Orphan Default', efforts: [], defaultEffort: 'high' },
      { id: 'v4-null-default', displayName: 'Null Default', efforts: ['low', 'medium'], defaultEffort: null },
    ]);
    const expected = [
      { id: 'v4-pro', displayName: 'V4 Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
      { id: 'v4-invalid-default', displayName: 'Invalid Default', efforts: ['low', 'high'] },
      { id: 'v4-unknown-default', displayName: 'Unknown Default', efforts: ['low', 'high'] },
      { id: 'v4-orphan-default', displayName: 'Orphan Default' },
      { id: 'v4-null-default', displayName: 'Null Default', efforts: ['low', 'medium'] },
    ];
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);

    const file = path.join(h.root, 'owners', 'owner-a', 'plugin-engine-models.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      harnesses: {
        [KEY]: [
          { id: 'legacy-model', displayName: 'Legacy Model', efforts: ['low', 'high'] },
          { id: 'corrupt-default', displayName: 'Corrupt Default', efforts: ['low', 'high'], defaultEffort: 'max' },
        ],
      },
    }));
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { id: 'legacy-model', displayName: 'Legacy Model', efforts: ['low', 'high'] },
      { id: 'corrupt-default', displayName: 'Corrupt Default', efforts: ['low', 'high'] },
    ]);
  });

  it('preserves defaultEffort while unknown, updates on change, and clears when explicitly known without it', () => {
    const listener = vi.fn();
    cache.onPluginHarnessModelsChanged(listener);
    const flash = { id: 'flash', displayName: 'Flash' };
    const pro = { id: 'pro', displayName: 'Pro' };

    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { ...pro, efforts: [], defaultEffort: null, effortsUnknown: true },
    ]);
    expect(listener).toHaveBeenCalledTimes(1);

    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: [], defaultEffort: null, effortsUnknown: true },
      { ...pro, efforts: ['low', 'high'], defaultEffort: 'high' },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { ...flash, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { ...pro, efforts: ['low', 'high'], defaultEffort: 'high' },
    ]);
    expect(listener).toHaveBeenCalledTimes(2);

    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { ...pro, efforts: [], defaultEffort: null, effortsUnknown: true },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { ...flash, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { ...pro, efforts: ['low', 'high'], defaultEffort: 'high' },
    ]);
    expect(listener).toHaveBeenCalledTimes(3);

    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: ['low', 'medium', 'high'], defaultEffort: null },
      { ...pro, efforts: [], defaultEffort: null },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { ...flash, efforts: ['low', 'medium', 'high'] },
      pro,
    ]);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  it('persists per-harness ACP resume support across restarts, isolates owners, and normalizes account/host-routed IDs', () => {
    const provider = `acp-plugin:${KEY}`;
    expect(cache.getPluginEngineResumeSupport(provider)).toBeNull();

    cache.rememberPluginHarnessResumeSupport(KEY, false);
    expect(cache.getPluginEngineResumeSupport(provider)).toBe(false);
    expect(cache.getPluginEngineResumeSupport(`${provider}~00000001`)).toBe(false);
    expect(cache.getPluginEngineResumeSupport(`${provider}@xd`)).toBe(false);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getPluginEngineResumeSupport(provider)).toBe(false);

    cache.rememberPluginHarnessResumeSupport(KEY, true);
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getPluginEngineResumeSupport(provider)).toBe(true);

    h.owner = 'owner-b';
    expect(cache.getPluginEngineResumeSupport(provider)).toBeNull();
    h.owner = 'owner-a';
    expect(cache.getPluginEngineResumeSupport(provider)).toBe(true);
  });
});
