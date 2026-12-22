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
  it('discards pending standalone reports when the owner changes', () => {
    const observe = cache.observePluginHarnessModels(KEY);
    observe(offered);
    h.owner = 'owner-b';
    h.lifetime += 1;
    observe(offered.slice(1));
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
  });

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

  it('persists more than 32 per-account catalogs across restarts and evicts oldest entries symmetrically', () => {
    for (let engine = 0; engine < 2; engine += 1) {
      for (let account = 0; account < 20; account += 1) {
        const key = `_ns__local__engine-${engine}:h|acct-${account}|digest-${account}`;
        cache.rememberPluginHarnessModels(key, [{ id: `m-${engine}-${account}`, displayName: `Model ${engine}-${account}` }]);
      }
    }
    cache.resetPluginHarnessModelCacheForTests();
    for (let engine = 0; engine < 2; engine += 1) {
      for (let account = 0; account < 20; account += 1) {
        const key = `_ns__local__engine-${engine}:h|acct-${account}|digest-${account}`;
        expect(cache.getCachedPluginHarnessModels(key)).toEqual([
          { id: `m-${engine}-${account}`, displayName: `Model ${engine}-${account}` },
        ]);
      }
    }

    const file = path.join(h.root, 'owners', 'owner-a', 'plugin-engine-models.json');
    const oversized: Record<string, Array<{ id: string; displayName: string }>> = {};
    for (let i = 0; i < cache.MAX_MODEL_CATALOGS + 5; i += 1) {
      oversized[`_ns__local__bulk:h|acct-${i}|d`] = [{ id: `model-${i}`, displayName: `Model ${i}` }];
    }
    fs.writeFileSync(file, JSON.stringify({ version: 1, harnesses: oversized }));
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels('_ns__local__bulk:h|acct-0|d')).toEqual([]);
    expect(cache.getCachedPluginHarnessModels('_ns__local__bulk:h|acct-4|d')).toEqual([]);
    expect(cache.getCachedPluginHarnessModels('_ns__local__bulk:h|acct-5|d')).toEqual([
      { id: 'model-5', displayName: 'Model 5' },
    ]);
    expect(cache.getCachedPluginHarnessModels(`_ns__local__bulk:h|acct-${cache.MAX_MODEL_CATALOGS + 4}|d`)).toEqual([
      { id: `model-${cache.MAX_MODEL_CATALOGS + 4}`, displayName: `Model ${cache.MAX_MODEL_CATALOGS + 4}` },
    ]);

    const listener = vi.fn();
    cache.onPluginHarnessModelsChanged(listener);
    cache.rememberPluginHarnessModels('_ns__local__bulk:h|acct-5|d', [{ id: 'model-5', displayName: 'Model 5' }]);
    expect(listener).not.toHaveBeenCalled();
    cache.rememberPluginHarnessModels('_ns__local__bulk:h|acct-new|d', [{ id: 'model-new', displayName: 'Model New' }]);
    expect(cache.getCachedPluginHarnessModels('_ns__local__bulk:h|acct-5|d')).toEqual([
      { id: 'model-5', displayName: 'Model 5' },
    ]);
    expect(cache.getCachedPluginHarnessModels('_ns__local__bulk:h|acct-6|d')).toEqual([]);
  });

  it('retains more than 32 separate account provider handoff windows and cleans plugin cache on uninstall', () => {
    for (let i = 0; i < 40; i += 1) {
      const suffix = i.toString(16).padStart(8, '0');
      cache.observePluginEngineContextWindow(`acp-plugin:${KEY}~${suffix}`)('v4-pro', 64_000 + i);
    }
    expect(cache.getPluginEngineHandoffWindow(`acp-plugin:${KEY}~00000000`, 'v4-pro')).toBe(64_000);
    expect(cache.getPluginEngineHandoffWindow(`acp-plugin:${KEY}~00000027`, 'v4-pro')).toBe(64_039);

    const otherKey = '_ns__local__other-acp:other';
    cache.rememberPluginHarnessModels(KEY, offered);
    cache.rememberPluginHarnessModels(`${KEY}|acct-1|digest-1`, offered.slice(1));
    cache.rememberPluginHarnessModels(`${otherKey}|acct-1|digest-1`, offered.slice(0, 1));
    cache.rememberPluginHarnessResumeSupport(KEY, true);
    cache.rememberPluginHarnessResumeSupport(otherKey, true);

    cache.forgetPluginModelCacheOfPlugin('_ns__local__dsh-acp');
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|digest-1`)).toEqual([]);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${KEY}`)).toBeNull();
    expect(cache.getPluginEngineHandoffWindow(`acp-plugin:${KEY}~00000000`, 'v4-pro')).toBeNull();
    expect(cache.getCachedPluginHarnessModels(`${otherKey}|acct-1|digest-1`)).toHaveLength(1);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${otherKey}`)).toBe(true);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|digest-1`)).toEqual([]);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${KEY}`)).toBeNull();
    expect(cache.getCachedPluginHarnessModels(`${otherKey}|acct-1|digest-1`)).toHaveLength(1);

    h.owner = 'owner-empty';
    cache.forgetPluginModelCacheOfPlugin('_ns__local__dsh-acp');
    expect(fs.existsSync(path.join(h.root, 'owners', 'owner-empty', 'plugin-engine-models.json'))).toBe(false);
  });

  it('bounds serialized cache size on save so oversized catalogs evict oldest entries and remain reloadable', () => {
    const bigDescription = 'd'.repeat(200);
    const bigGroup = 'g'.repeat(200);
    const largeCatalog = Array.from({ length: 200 }, (_, idx) => ({
      id: `${'m'.repeat(240)}-${idx}`,
      displayName: 'n'.repeat(200),
      description: bigDescription,
      group: bigGroup,
      efforts: ['low', 'medium', 'high', 'max'],
    }));
    const file = path.join(h.root, 'owners', 'owner-a', 'plugin-engine-models.json');
    const preseeded: Record<string, typeof largeCatalog> = {};
    for (let i = 0; i < 85; i += 1) {
      preseeded[`_ns__local__big:h|acct-${i}|d`] = largeCatalog;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, harnesses: preseeded }));
    expect(fs.statSync(file).size).toBeLessThan(16 * 1024 * 1024);

    cache.resetPluginHarnessModelCacheForTests();
    for (let i = 85; i < 100; i += 1) {
      cache.rememberPluginHarnessModels(`_ns__local__big:h|acct-${i}|d`, largeCatalog);
    }
    expect(fs.statSync(file).size).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-0|d')).toEqual([]);
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-99|d')).toHaveLength(200);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-99|d')).toHaveLength(200);
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-0|d')).toEqual([]);
  });

  it('propagates uninstall cache persistence failures and keeps entries retryable', () => {
    cache.rememberPluginHarnessModels(`${KEY}|acct-1|d1`, offered);
    const file = path.join(h.root, 'owners', 'owner-a', 'plugin-engine-models.json');
    const dir = path.dirname(file);
    const spy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      const error = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      throw error;
    });
    try {
      expect(() => cache.forgetPluginModelCacheOfPlugin('_ns__local__dsh-acp')).toThrow('EACCES');
    } finally {
      spy.mockRestore();
    }
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toHaveLength(2);
    expect(fs.existsSync(dir)).toBe(true);

    cache.forgetPluginModelCacheOfPlugin('_ns__local__dsh-acp');
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toEqual([]);
  });
});
