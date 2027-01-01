import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../preferences.js', () => ({ manageAppPreferences: vi.fn() }));

import { configureModelSettingsActions, manageAppModels } from '../models.js';

const rediscover = vi.fn();
const fetch = vi.fn();
const update = vi.fn();
const visibility = vi.fn();
const connection = {
  id: 'relay', name: 'Relay', auth: { method: 'apiKey' as const },
  runtimes: { codex: { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses' as const, models: [{ id: 'old', name: 'Old' }] } },
};
let stored: unknown;
const refresh = (providerId: string) => manageAppModels(
  { operation: 'provider', change: { action: 'rediscover', providerId } }, async () => {}) as Promise<Record<string, unknown>>;

beforeEach(() => {
  for (const mock of [rediscover, fetch, update, visibility]) mock.mockReset();
  stored = connection;
  configureModelSettingsActions({
    owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    list: async () => ({ providers: [{ id: 'relay', name: 'Relay', models: {} }], modelVisibilityOverrides: {} }),
    readContextLimits: () => ({}), rediscover, visibility,
    connections: { get: async () => stored, fetch, update },
  } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
});

describe('refreshing the models of a saved connection', () => {
  it('fetches and saves the list for an API connection instead of reporting success without work', async () => {
    fetch.mockResolvedValue({ ok: true, models: [{ id: 'new', name: 'New' }] });
    update.mockImplementation(async (config, _keys, _guard, next) => {
      expect(next(config).runtimes.codex.models.map((model: { id: string }) => model.id).sort()).toEqual(['new', 'old']);
      return { ok: true };
    });
    expect(await refresh('relay')).not.toHaveProperty('ok', false);
    expect(fetch).toHaveBeenCalledWith(connection, 'codex');
    expect(update).toHaveBeenCalledOnce();
    expect(rediscover).not.toHaveBeenCalled();
  });

  it('reports the agent whose list could not be fetched', async () => {
    fetch.mockResolvedValue({ ok: false, code: 'AUTH_INVALID', status: 401 });
    expect(await refresh('relay')).toMatchObject({ ok: false, errorCode: 'MODEL_DISCOVERY_FAILED',
      connections: [{ agent: 'codex', ok: false, errorCode: 'AUTH_INVALID', status: 401 }] });
    expect(update).not.toHaveBeenCalled();
  });

  it('does not call an unknown provider refreshed', async () => {
    stored = null;
    rediscover.mockResolvedValueOnce({ ok: false, unsupported: true });
    expect(await refresh('relya')).toMatchObject({ ok: false, errorCode: 'MODEL_DISCOVERY_UNSUPPORTED' });
  });

  it('sends a native subscription account through its own discovery', async () => {
    stored = { ...connection, auth: { method: 'oauth', native: 'xai' } };
    rediscover.mockResolvedValueOnce({ ok: false, failure: { kind: 'unauthorized' } });
    expect(await refresh('xai-extra')).toMatchObject({ ok: false, errorCode: 'MODEL_DISCOVERY_FAILED', failure: { kind: 'unauthorized' } });
    rediscover.mockResolvedValueOnce({ ok: true });
    expect(await refresh('xai-extra')).not.toHaveProperty('ok', false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('hiding a provider', () => {
  const hide = (providerId: string) => manageAppModels(
    { operation: 'provider', change: { action: 'visibility', providerId, disabled: true } }, async () => {}) as Promise<Record<string, unknown>>;

  it('does not save or confirm a provider that does not exist', async () => {
    expect(await hide('relya')).toMatchObject({ ok: false, errorCode: 'PROVIDER_NOT_FOUND' });
    expect(visibility).not.toHaveBeenCalled();
    expect(await hide('relay')).not.toHaveProperty('ok', false);
    expect(visibility).toHaveBeenCalledExactlyOnceWith({ providerId: 'relay', kind: 'provider', disabled: true });
  });
});
