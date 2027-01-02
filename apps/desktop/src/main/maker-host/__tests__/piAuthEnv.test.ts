import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ gatewayKey: 'REAL-GATEWAY-KEY' as string | null }));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => '/tmp/cindy-pi-auth-test',
  },
}));

vi.mock('../auth-adapters.js', () => ({
  readClaudeApiKey: () => h.gatewayKey,
  desktopCodexAuthAdapter: { getState: async () => ({ authenticated: false }) },
  desktopClaudeAuthAdapter: { ensureSharedGlobalSkills: async () => undefined },
}));
vi.mock('../custom-provider-header-secrets.js', () => ({
  listCustomProvidersWithSecureHeaders: async () => [
    {
      id: 'ollama-local',
      name: 'Local Ollama',
      auth: { method: 'none' },
      runtimes: { pi: { baseUrl: 'http://127.0.0.1:11434/v1', models: [{ id: 'qwen' }] } },
    },
    {
      id: 'my-vllm',
      name: 'My vLLM',
      auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl: 'https://vllm.example/v1', models: [{ id: 'model' }] } },
    },
  ],
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpTokenCommitted: () => null,
  releaseCommittedCustomMcpTokenOverrides: () => {},
  resolvePendingCustomMcpTokens: () => {},
  migrateInstalledGhostSecretAliases: vi.fn(() => true),
  readCustomProviderKey: (id: string) => (id === 'my-vllm' ? 'BYOM-KEY' : null),
}));

import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { setActiveCatalog } from '../active-catalog.js';
import { desktopPiAuthAdapter } from '../pi-host.js';

const PI_API_KEY_ENV = 'CINDY_PI_API_KEY';
const PLACEHOLDER = 'cindy-pi-provider-auth-placeholder';

describe('DesktopPiAuthAdapter.getAuthEnv', () => {
  beforeEach(() => {
    h.gatewayKey = 'REAL-GATEWAY-KEY';
  });

  it('writes the gateway placeholder only for shared cindy OAuth routes', async () => {
    const env = await desktopPiAuthAdapter.getAuthEnv({ providerId: 'openai' });
    expect(env[PI_API_KEY_ENV]).toBe(PLACEHOLDER);
  });

  it('refuses the Claude subscription for Pi sessions (it only runs inside Claude Code)', async () => {
    await expect(desktopPiAuthAdapter.getState({ providerId: 'anthropic' })).resolves.toEqual({
      authenticated: false, errorReason: 'anthropic_oauth_unavailable',
    });
  });

  it('preserves the gateway key for xAI sessions and falls back when no gateway exists', async () => {
    expect((await desktopPiAuthAdapter.getAuthEnv({ providerId: 'xai' }))[PI_API_KEY_ENV])
      .toBe('REAL-GATEWAY-KEY');
    h.gatewayKey = null;
    expect((await desktopPiAuthAdapter.getAuthEnv({ providerId: 'xai' }))[PI_API_KEY_ENV])
      .toBe(PLACEHOLDER);
  });

  it('gives BYOM / custom provider ids the real gateway key (no gateway-block poisoning)', async () => {
    for (const providerId of ['my-vllm', 'ollama-local', 'some_custom']) {
      const env = await desktopPiAuthAdapter.getAuthEnv({ providerId });
      expect(env[PI_API_KEY_ENV]).toBe('REAL-GATEWAY-KEY');
    }
  });

  it('gives the gateway key when no providerId / xd', async () => {
    expect((await desktopPiAuthAdapter.getAuthEnv())[PI_API_KEY_ENV]).toBe('REAL-GATEWAY-KEY');
    expect((await desktopPiAuthAdapter.getAuthEnv({ providerId: 'xd' }))[PI_API_KEY_ENV]).toBe('REAL-GATEWAY-KEY');
  });

  it('authenticates created OpenAI subscription pool providers via nativeSubscriptionAccount and uses placeholder env', async () => {
    const openai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'openai')!;
    const poolId = 'openai-sub-12345678';
    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        { ...openai, id: poolId, name: 'Work Codex', subscriptionPool: 'openai' },
      ],
    });
    try {
      const env = await desktopPiAuthAdapter.getAuthEnv({ providerId: poolId });
      expect(env[PI_API_KEY_ENV]).toBe(PLACEHOLDER);

      const readState = vi.fn(async () => ({ authenticated: true, identity: 'work@example.com', authSource: 'oauth' as const }));
      await expect(desktopPiAuthAdapter.getState({
        providerId: poolId,
        nativeSubscriptionAccount: { id: 'pool:openai:first', configDir: '/tmp/first', readState, assertCurrent: () => {} },
      })).resolves.toMatchObject({ authenticated: true, identity: 'work@example.com' });
      expect(readState).toHaveBeenCalledOnce();

      await expect(desktopPiAuthAdapter.getState({ providerId: poolId })).resolves.toEqual({
        authenticated: false,
        errorReason: 'openai_oauth_unavailable',
      });
    } finally {
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('authenticates keyless and keyed native providers independently of Cindy auth', async () => {
    expect(await desktopPiAuthAdapter.getState({ providerId: 'ollama-local' })).toMatchObject({
      authenticated: true,
      identity: 'Local Ollama',
    });
    expect(await desktopPiAuthAdapter.getState({ providerId: 'my-vllm' })).toMatchObject({
      authenticated: true,
      identity: 'My vLLM',
    });
  });
});
