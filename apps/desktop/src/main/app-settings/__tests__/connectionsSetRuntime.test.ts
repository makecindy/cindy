import { describe, expect, it, vi } from 'vitest';
import { runtimeCustomProviderId, type CustomProviderConfig, type CustomProviderRuntimeConfig } from '@cindy/model-providers';
import { manageProviderConnection } from '../connections.js';

type Change = Parameters<typeof manageProviderConnection>[0];
type RuntimeInput = Extract<Change, { action: 'setRuntime' }>['runtime'];

const target = {
  baseUrl: 'https://relay.example/v1',
  modelsUrl: 'https://relay.example/v1/models',
  wireProtocol: 'anthropic-messages' as const,
};
const advancedModel = {
  id: 'custom-sonnet',
  name: 'Custom Sonnet',
  nameExplicit: true,
  contextWindow: 200_000,
  reasoning: true,
  thinkingToggle: true,
  route: {
    baseUrl: 'https://relay.example/v1',
    wireProtocol: 'anthropic-messages' as const,
    requestPath: '/tenant/custom-sonnet',
  },
};
const secretHeader = 'synthetic-header-secret';
const secretKey = 'synthetic-api-key';
const storedRuntime: CustomProviderRuntimeConfig = {
  ...target,
  requestPath: '/tenant/v1/messages',
  catalogPresetId: 'minimax-cn',
  supportsDeferredTools: true,
  headers: { 'X-Relay-Auth': secretHeader },
  headersState: 'configured',
  models: [advancedModel, { id: 'custom-haiku', name: 'Custom Haiku', contextWindow: 100_000 }],
};

function setup(runtime: CustomProviderRuntimeConfig = storedRuntime) {
  let stored: CustomProviderConfig = {
    id: 'api-custom-relay',
    name: 'Custom Relay',
    auth: { method: 'apiKey' },
    runtimes: { 'claude-code': structuredClone(runtime) },
  };
  const providerId = runtimeCustomProviderId(stored.id);
  const checkHostChange = vi.fn((): number => 0);
  const requestSecret = vi.fn(async (): Promise<string | null> => secretKey);
  const update = vi.fn(async (
    _old: CustomProviderConfig,
    _keys: unknown,
    guard: () => Promise<void>,
    mutate: (current: CustomProviderConfig) => CustomProviderConfig,
  ) => {
    await guard();
    stored = mutate(stored);
    return { ok: true };
  });
  const api = {
    get: async () => structuredClone(stored),
    checkHostChange,
    update,
  } as unknown as Parameters<typeof manageProviderConnection>[1];
  const run = (change: Change) => manageProviderConnection(change, api, async () => {}, requestSecret);
  return {
    checkHostChange,
    requestSecret,
    update,
    runtime: (agent: 'claude-code' | 'codex' | 'pi' = 'claude-code') => stored.runtimes[agent],
    read: () => run({ action: 'read', providerId }),
    setRuntime: (next: RuntimeInput, agent: 'claude-code' | 'codex' | 'pi' = 'claude-code') =>
      run({ action: 'setRuntime', providerId, agent, runtime: next }),
  };
}

describe('setRuntime', () => {
  it('keeps runtime and model settings when only a model name changes', async () => {
    const connection = setup();
    expect(await connection.setRuntime({
      ...target,
      models: [{ id: 'custom-sonnet', name: 'Renamed' }, { id: 'custom-haiku' }],
    })).toMatchObject({ saved: true });

    expect(connection.runtime()).toEqual({
      ...storedRuntime,
      models: [{ ...advancedModel, name: 'Renamed' }, storedRuntime.models[1]],
    });
    expect(connection.requestSecret).not.toHaveBeenCalled();
    expect(connection.checkHostChange).toHaveBeenCalledWith(expect.anything(), expect.anything(), false);
  });

  it('keeps settings of retained models while removing and adding others', async () => {
    const connection = setup();
    await connection.setRuntime({
      ...target,
      models: [{ id: 'custom-sonnet' }, { id: 'new-model' }, { id: 'named-model', name: 'Named' }],
    });

    expect(connection.runtime()?.models).toEqual([
      advancedModel,
      { id: 'new-model', name: 'new-model' },
      { id: 'named-model', name: 'Named', nameExplicit: true },
    ]);
  });

  it('keeps omitted and undefined fields but applies explicit values', async () => {
    const connection = setup({ ...storedRuntime, imageApi: 'openai-images', supportsImageGeneration: true });
    await connection.setRuntime({
      ...target,
      imageApi: undefined,
      supportsImageGeneration: false,
      models: [{ id: 'custom-sonnet', name: undefined, mode: 'chat' }],
    });

    expect(connection.runtime()).toMatchObject({
      imageApi: 'openai-images',
      supportsImageGeneration: false,
      models: [{ ...advancedModel, mode: 'chat' }],
    });
  });

  it('clears declared media APIs only when they are explicitly null', async () => {
    const connection = setup({ ...storedRuntime, imageApi: 'openai-images', videoApi: 'openai-videos' });
    await connection.setRuntime({ ...target, imageApi: null, models: [{ id: 'custom-sonnet' }] });
    expect(connection.runtime()).not.toHaveProperty('imageApi');
    expect(connection.runtime()).toMatchObject({ videoApi: 'openai-videos', requestPath: storedRuntime.requestPath });

    await connection.setRuntime({ ...target, videoApi: null, models: [{ id: 'custom-sonnet' }] });
    expect(connection.runtime()).not.toHaveProperty('videoApi');
    expect(connection.requestSecret).not.toHaveBeenCalled();
  });

  it('keeps settings when the Agent sends back the address it just read', async () => {
    const connection = setup({ ...storedRuntime, baseUrl: 'https://Relay.example', modelsUrl: 'https://relay.example:443/models' });
    const read = await connection.read() as { runtimes: Record<string, { baseUrl: string; modelsUrl: string }> };
    const { baseUrl, modelsUrl } = read.runtimes['claude-code'];
    expect(baseUrl).toBe('https://relay.example/');
    await connection.setRuntime({ ...target, baseUrl, modelsUrl, models: [{ id: 'custom-sonnet' }] });

    expect(connection.runtime()).toEqual({
      ...storedRuntime, baseUrl: 'https://Relay.example', modelsUrl: 'https://relay.example:443/models', models: [advancedModel],
    });
    expect(connection.requestSecret).not.toHaveBeenCalled();
  });

  it('treats an implicit stored protocol as the engine default', async () => {
    const legacy = { ...storedRuntime };
    delete legacy.wireProtocol;
    const connection = setup(legacy);
    await connection.setRuntime({ ...target, models: [{ id: 'custom-sonnet' }] });

    expect(connection.runtime()).toEqual({ ...legacy, models: [advancedModel] });
  });

  it.each([
    ['baseUrl', { ...target, baseUrl: 'https://other.example/v1' }, true],
    ['path trailing slash', { ...target, baseUrl: `${target.baseUrl}/` }, true],
    ['path case', { ...target, baseUrl: 'https://relay.example/V1' }, true],
    ['modelsUrl', { ...target, modelsUrl: 'https://other.example/models' }, true],
    ['omitted modelsUrl', { baseUrl: target.baseUrl, wireProtocol: target.wireProtocol }, true],
    ['wireProtocol', { ...target, wireProtocol: 'openai-chat' as const }, false],
  ])('replaces the whole runtime when %s changes', async (_field, next, needsKey) => {
    const connection = setup();
    expect(await connection.setRuntime({ ...next, models: [{ id: 'custom-sonnet' }] }))
      .toMatchObject({ saved: true });

    expect(connection.runtime()).toEqual({ ...next, models: [{ id: 'custom-sonnet', name: 'custom-sonnet' }] });
    expect(connection.requestSecret).toHaveBeenCalledTimes(needsKey ? 1 : 0);
  });

  it('adds a missing runtime without copying settings from another engine', async () => {
    const connection = setup();
    const added = { baseUrl: target.baseUrl, wireProtocol: 'openai-chat' as const };
    await connection.setRuntime({ ...added, models: [{ id: 'custom-sonnet' }] }, 'pi');

    expect(connection.runtime('pi')).toEqual({ ...added, models: [{ id: 'custom-sonnet', name: 'custom-sonnet' }] });
    expect(connection.runtime()).toEqual(storedRuntime);
    expect(connection.requestSecret).toHaveBeenCalledTimes(1);
  });

  it('stops before requesting a key or saving when the host is busy', async () => {
    const connection = setup();
    connection.checkHostChange.mockReturnValue(2);
    expect(await connection.setRuntime({ ...target, baseUrl: 'https://other.example/v1', models: [] }))
      .toMatchObject({ saved: false, busyCount: 2 });
    expect(connection.requestSecret).not.toHaveBeenCalled();
    expect(connection.update).not.toHaveBeenCalled();
  });

  it('never returns headers or keys to the Agent', async () => {
    const connection = setup();
    const merged = await connection.setRuntime({ ...target, models: [{ id: 'custom-sonnet' }] });
    expect(connection.runtime()?.headers).toEqual(storedRuntime.headers);
    const read = await connection.read();
    const moved = await connection.setRuntime({ ...target, baseUrl: 'https://other.example/v1', models: [] });
    expect(connection.requestSecret).toHaveBeenCalledTimes(1);

    expect(merged).toEqual({ ok: true, saved: true, providerId: expect.any(String), verified: false });
    expect(moved).toEqual(merged);
    const output = JSON.stringify([merged, read, moved]);
    expect(output).not.toContain(secretHeader);
    expect(output).not.toContain(secretKey);
    expect(output).not.toMatch(/headers/i);
  });
});
