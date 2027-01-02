import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpAgent, type AcpLineTransport, type AcpTransportClosed } from '@cindy/maker-core';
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
  });

  it('clears the cached catalog when a capability report explicitly lists zero models', () => {
    const listener = vi.fn();
    const observe = cache.observePluginHarnessCapabilities(KEY);
    observe({ availableModels: offered });
    cache.onPluginHarnessModelsChanged(listener);
    observe({ availableModels: [] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
  });

  it('keeps the cached catalog and persisted file when a capability report omits models', () => {
    const expected = [
      { id: '["deepseek-official","deepseek-v4-flash"]', displayName: 'deepseek-v4-flash' },
      { id: 'v4-pro', displayName: 'DeepSeek-V4-Pro', description: 'Stronger agentic coding', group: 'DeepSeek' },
    ];
    const observe = cache.observePluginHarnessCapabilities(KEY);
    observe({ availableModels: offered });
    const listener = vi.fn();
    cache.onPluginHarnessModelsChanged(listener);
    observe({ availableModels: [], availableModelsOmitted: true });
    expect(listener).not.toHaveBeenCalled();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);
    const file = path.join(h.root, 'owners', 'owner-a', 'plugin-engine-models.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).harnesses[KEY]).toEqual(expected);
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

  it('keeps the speeds last seen for a model while a report marks them unknown', () => {
    const flash = { id: 'flash', displayName: 'Flash' };
    const pro = { id: 'pro', displayName: 'Pro' };
    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: [], speeds: ['standard', 'ultrafast'] },
      { ...pro, efforts: [], speedsUnknown: true },
    ]);
    cache.rememberPluginHarnessModels(KEY, [
      { ...flash, efforts: [], speedsUnknown: true },
      { ...pro, efforts: [], speeds: ['standard', 'fast'] },
    ]);
    const learned = [
      { ...flash, speeds: ['standard', 'ultrafast'] },
      { ...pro, speeds: ['standard', 'fast'] },
    ];
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(learned);
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(learned);
    cache.rememberPluginHarnessModels(KEY, [{ ...flash, efforts: [] }, { ...pro, efforts: [], speedsUnknown: true }]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([flash, { ...pro, speeds: ['standard', 'fast'] }]);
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

  it('preserves cached defaultEffort on defaultEffortUnknown while updating efforts and strips it when dropped', () => {
    cache.rememberPluginHarnessModels(KEY, [
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'high'], defaultEffort: 'low', defaultEffortUnknown: true },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'high'] },
    ]);

    cache.rememberPluginHarnessModels(KEY, [
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    ]);

    cache.rememberPluginHarnessModels(KEY, [
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'high'], defaultEffort: 'low', defaultEffortUnknown: true },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'high'], defaultEffort: 'high' },
    ]);

    cache.rememberPluginHarnessModels(KEY, [
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'medium'], defaultEffort: null, defaultEffortUnknown: true },
    ]);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([
      { id: 'v4-flash', displayName: 'V4 Flash', efforts: ['low', 'medium'] },
    ]);
  });

  it('never clobbers cached defaultEffort when an ACP session overrides effort at startup, mid-session, on model switch, or on resume', async () => {
    const createTransport = (defaults: Record<string, string>, resumedEffort: string): AcpLineTransport => {
      const lineListeners = new Set<(line: string) => void>();
      const closeListeners = new Set<(info: AcpTransportClosed) => void>();
      let model = 'v4-flash';
      let effort = defaults[model] ?? 'high';
      let overridden = false;
      const snapshot = () => [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: model,
          options: [
            { value: 'v4-flash', name: 'V4 Flash' },
            { value: 'v4-pro', name: 'V4 Pro' },
          ],
        },
        {
          id: 'reasoning_effort',
          name: 'Reasoning',
          category: 'thought_level',
          type: 'select',
          currentValue: effort,
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ];
      const send = (payload: Record<string, unknown>) => {
        const line = JSON.stringify(payload);
        for (const listener of [...lineListeners]) listener(line);
      };
      return {
        write(line) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (msg.id === undefined || !msg.method) return;
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
              return;
            }
            if (msg.method === 'session/new') {
              model = 'v4-flash';
              effort = defaults[model] ?? 'high';
              overridden = false;
              send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1', configOptions: snapshot() } });
              return;
            }
            if (msg.method === 'session/resume') {
              model = 'v4-flash';
              effort = resumedEffort;
              overridden = true;
              send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: snapshot() } });
              return;
            }
            if (msg.method === 'session/set_config_option') {
              const configId = msg.params?.configId;
              const value = msg.params?.value;
              if (configId === 'model' && typeof value === 'string') {
                model = value;
                if (!overridden) effort = defaults[model] ?? effort;
              } else if (configId === 'reasoning_effort' && typeof value === 'string') {
                effort = value;
                overridden = true;
              }
              send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: snapshot() } });
            }
          });
        },
        onLine(listener) {
          lineListeners.add(listener);
          return () => lineListeners.delete(listener);
        },
        onClose(listener) {
          closeListeners.add(listener);
          return () => closeListeners.delete(listener);
        },
        async close() {
          for (const listener of [...closeListeners]) listener({ reason: 'closed-by-client' });
        },
      };
    };

    const defaults = { 'v4-flash': 'high', 'v4-pro': 'medium' };
    const engine = new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {},
      binaryPath: '',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } },
      clientInfo: { name: 'cindy', version: 'test' },
      onSessionCapabilities: (harnessKey, capabilities) => {
        cache.rememberPluginHarnessModels(harnessKey, capabilities.availableModels);
      },
      endpoints: { connect: async () => createTransport(defaults, 'low') },
    });

    const first = await engine.startSession({
      workingDir: '/repo',
      model: 'v4-flash',
      effort: 'low',
      providerId: `acp-plugin:${KEY}`,
    });
    expect(first.getEffort?.()).toBe('low');
    expect(cache.getCachedPluginHarnessModels(KEY).find((m) => m.id === 'v4-flash')).toEqual({
      id: 'v4-flash',
      displayName: 'V4 Flash',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });

    await first.setEffort?.('medium');
    expect(first.getEffort?.()).toBe('medium');
    expect(cache.getCachedPluginHarnessModels(KEY).find((m) => m.id === 'v4-flash')?.defaultEffort).toBe('high');

    await first.setModel?.('v4-pro');
    expect(first.getEffort?.()).toBe('medium');
    expect(cache.getCachedPluginHarnessModels(KEY).find((m) => m.id === 'v4-pro')).toEqual({
      id: 'v4-pro',
      displayName: 'V4 Pro',
      efforts: ['low', 'medium', 'high'],
    });
    await first.close();

    const resumed = await engine.startSession({
      workingDir: '/repo',
      model: 'v4-flash',
      resumeSessionId: 'sess-old',
      providerId: `acp-plugin:${KEY}`,
    });
    expect(resumed.getEffort?.()).toBe('low');
    expect(cache.getCachedPluginHarnessModels(KEY).find((m) => m.id === 'v4-flash')?.defaultEffort).toBe('high');
    await resumed.close();

    const freshPro = await engine.startSession({
      workingDir: '/repo',
      model: 'v4-pro',
      effort: 'low',
      providerId: `acp-plugin:${KEY}`,
    });
    expect(freshPro.getEffort?.()).toBe('low');
    expect(cache.getCachedPluginHarnessModels(KEY).find((m) => m.id === 'v4-pro')?.defaultEffort).toBe('medium');
    await freshPro.close();
  });

  it('keeps the cached catalog across a session resume that omits the model options', async () => {
    const configOptions = [
      {
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'v4-flash',
        options: [{ value: 'v4-flash', name: 'V4 Flash' }, { value: 'v4-pro', name: 'V4 Pro' }],
      },
    ];
    const createTransport = (): AcpLineTransport => {
      const lineListeners = new Set<(line: string) => void>();
      const closeListeners = new Set<(info: AcpTransportClosed) => void>();
      const send = (payload: Record<string, unknown>) => {
        const line = JSON.stringify(payload);
        for (const listener of [...lineListeners]) listener(line);
      };
      return {
        write(line) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.id === undefined || !msg.method) return;
          queueMicrotask(() => {
            if (msg.method === 'initialize') {
              send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
              return;
            }
            if (msg.method === 'session/new') {
              send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-1', configOptions } });
              return;
            }
            if (msg.method === 'session/resume') {
              send({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
          });
        },
        onLine(listener) {
          lineListeners.add(listener);
          return () => lineListeners.delete(listener);
        },
        onClose(listener) {
          closeListeners.add(listener);
          return () => closeListeners.delete(listener);
        },
        async close() {
          for (const listener of [...closeListeners]) listener({ reason: 'closed-by-client' });
        },
      };
    };
    const engine = new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {},
      binaryPath: '',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return this; } },
      clientInfo: { name: 'cindy', version: 'test' },
      onSessionCapabilities: (harnessKey, capabilities) => {
        cache.observePluginHarnessCapabilities(harnessKey)(capabilities);
      },
      endpoints: { connect: async () => createTransport() },
    });
    const expected = [
      { id: 'v4-flash', displayName: 'V4 Flash' },
      { id: 'v4-pro', displayName: 'V4 Pro' },
    ];
    const first = await engine.startSession({ workingDir: '/repo', model: 'v4-flash', providerId: `acp-plugin:${KEY}` });
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);
    await first.close();

    const resumed = await engine.startSession({ workingDir: '/repo', model: 'v4-flash', resumeSessionId: 'sess-old', providerId: `acp-plugin:${KEY}` });
    expect(resumed.negotiatedCapabilities?.availableModelsOmitted).toBe(true);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);
    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual(expected);
    await resumed.close();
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
    for (let i = 0; i < 88; i += 1) {
      preseeded[`_ns__local__big:h|acct-${i}|d`] = largeCatalog;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, harnesses: preseeded }));
    expect(fs.statSync(file).size).toBeLessThan(16 * 1024 * 1024);

    cache.resetPluginHarnessModelCacheForTests();
    for (let i = 88; i < 92; i += 1) {
      cache.rememberPluginHarnessModels(`_ns__local__big:h|acct-${i}|d`, largeCatalog);
    }
    expect(fs.statSync(file).size).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-0|d')).toEqual([]);
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-91|d')).toHaveLength(200);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels('_ns__local__big:h|acct-91|d')).toHaveLength(200);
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

  it('propagates cold-cache read errors on uninstall cleanup and reloads cleanly once readable', () => {
    const otherKey = '_ns__local__other-acp:other';
    cache.rememberPluginHarnessModels(`${KEY}|acct-1|d1`, offered);
    cache.rememberPluginHarnessModels(`${otherKey}|acct-1|d1`, offered.slice(0, 1));
    cache.rememberPluginHarnessResumeSupport(KEY, true);
    cache.rememberPluginHarnessResumeSupport(otherKey, true);

    cache.resetPluginHarnessModelCacheForTests();
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    try {
      expect(() => cache.forgetPluginModelCacheOfPlugin('_ns__local__dsh-acp')).toThrow('EACCES');
    } finally {
      spy.mockRestore();
    }

    cache.forgetPluginModelCacheOfPlugin('_ns__local__dsh-acp');
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toEqual([]);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${KEY}`)).toBeNull();
    expect(cache.getCachedPluginHarnessModels(`${otherKey}|acct-1|d1`)).toHaveLength(1);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${otherKey}`)).toBe(true);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toEqual([]);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${KEY}`)).toBeNull();
    expect(cache.getCachedPluginHarnessModels(`${otherKey}|acct-1|d1`)).toHaveLength(1);
    expect(cache.getPluginEngineResumeSupport(`acp-plugin:${otherKey}`)).toBe(true);
  });

  it('keeps batch account model cleanup atomic on write EACCES so retry and reload stay consistent', () => {
    cache.rememberPluginHarnessModels(`${KEY}|acct-1|d1`, offered);
    cache.rememberPluginHarnessModels(`${KEY}|acct-2|d2`, offered.slice(1));
    const listener = vi.fn();
    const off = cache.onPluginHarnessModelsChanged(listener);
    const spy = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    try {
      expect(() => cache.forgetPluginAccountsModels([`${KEY}|acct-1`])).toThrow('EACCES');
    } finally {
      spy.mockRestore();
    }
    expect(listener).not.toHaveBeenCalled();
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toHaveLength(2);

    cache.forgetPluginAccountsModels([`${KEY}|acct-1`]);
    off();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toEqual([]);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-2|d2`)).toHaveLength(1);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-1|d1`)).toEqual([]);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-2|d2`)).toHaveLength(1);
  });

  it('preserves bare engine catalog during account pruning and keeps catalogs observed during a transient read error', () => {
    cache.rememberPluginHarnessModels(KEY, offered.slice(0, 1));
    cache.rememberPluginHarnessModels(`${KEY}|acct-stale|d1`, offered);
    cache.rememberPluginHarnessModels(`${KEY}|acct-live|d2`, offered.slice(1));

    expect(cache.prunePluginEngineAccountModels(KEY, new Set(['acct-live']))).toBe(true);
    expect(cache.getCachedPluginHarnessModels(KEY)).toHaveLength(1);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-stale|d1`)).toEqual([]);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-live|d2`)).toHaveLength(1);

    cache.resetPluginHarnessModelCacheForTests();
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    try {
      expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
      cache.rememberPluginHarnessModels(`${KEY}|acct-new|d3`, offered);
      cache.rememberPluginHarnessModels(KEY, []);
      expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-new|d3`)).toHaveLength(2);
    } finally {
      readSpy.mockRestore();
    }

    expect(cache.prunePluginEngineAccountModels(KEY, new Set(['acct-live', 'acct-new']))).toBe(false);
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-live|d2`)).toHaveLength(1);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-new|d3`)).toHaveLength(2);

    cache.resetPluginHarnessModelCacheForTests();
    expect(cache.getCachedPluginHarnessModels(KEY)).toEqual([]);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-new|d3`)).toHaveLength(2);
    expect(cache.getCachedPluginHarnessModels(`${KEY}|acct-live|d2`)).toHaveLength(1);
  });
});
