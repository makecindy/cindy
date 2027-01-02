import { describe, expect, it, vi } from 'vitest';

import type { AgentKind } from '@cindy/maker-core';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import { ui as discordUi } from '../../discord/uiText';
import { ui as feishuUi } from '../../feishu/uiText';
import {
  checkImRouteAuth,
  checkImRouteAuthDetailed,
  hasAuthForImRoute,
  resolveEffectiveProvider,
  type ImAuthCheckDeps,
} from '../authCheck';

type AuthRow = Parameters<typeof checkImRouteAuth>[0];

function deps(overrides: Partial<ImAuthCheckDeps> = {}): ImAuthCheckDeps {
  return {
    readXdGatewayApiKey: vi.fn(() => null),
    hasCustomProviderKey: vi.fn(() => false),
    getAgentAuthState: vi.fn(async () => ({ authenticated: false })),
    listProviders: vi.fn(async () => []),
    warn: vi.fn(),
    ...overrides,
  };
}

function row(overrides: Partial<AuthRow> = {}): AuthRow {
  return {
    agentKind: 'claude-code',
    model: 'claude-opus-4-7',
    providerId: null,
    ...overrides,
  };
}

function model(id: string): CatalogModel {
  return {
    id,
    name: id,
    contextWindow: 200000,
    efforts: ['high'],
    defaultEffort: 'high',
  };
}

function provider(
  overrides: Partial<ProviderView> & {
    id: string;
    strategy: NonNullable<ProviderView['routing'][AgentKind]>['authStrategy'];
    modelId?: string;
    agentKind?: AgentKind;
  },
): ProviderView {
  const agentKind = overrides.agentKind ?? 'claude-code';
  const modelId = overrides.modelId ?? 'claude-opus-4-7';
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    source: overrides.source ?? 'builtin',
    connected: overrides.connected ?? true,
    agents: overrides.agents ?? [agentKind],
    auth: overrides.auth ?? { method: 'apiKey' },
    routing: {
      [agentKind]: {
        upstream: 'https://example.test',
        authStrategy: overrides.strategy,
      },
      ...overrides.routing,
    },
    models: {
      [agentKind]: [model(modelId)],
      ...overrides.models,
    },
  };
}

describe('checkImRouteAuth', () => {
  it('checks the shared provider without requiring this computer to have its credentials', async () => {
    const remote = provider({ id: 'openai', strategy: 'oauth-passthrough' });
    const d = deps({ checkRemoteRoute: vi.fn(async () => ({ provider: remote })) });
    await expect(checkImRouteAuthDetailed(row({ providerId: 'openai', agentDeviceId: 'share:a' }), undefined, d))
      .resolves.toMatchObject({ ok: true, providerId: 'openai', providerLabel: 'openai' });
    expect(d.listProviders).not.toHaveBeenCalled();
    expect(d.getAgentAuthState).not.toHaveBeenCalled();
  });
  it('does not use a local credential when the sharing is unavailable', async () => {
    const d = deps({ readXdGatewayApiKey: () => 'local-key', checkRemoteRoute: vi.fn(async () => { throw new Error('paused'); }) });
    await expect(checkImRouteAuth(row({ providerId: 'xd', agentDeviceId: 'share:a' }), undefined, d))
      .resolves.toMatchObject({ ok: false, missing: 'provider-disconnected' });
    expect(d.listProviders).not.toHaveBeenCalled();
  });
  it.each([
    ['DEVICE_OFFLINE', 'target device offline', '[REMOTE_AGENT_OFFLINE]'],
    ['TIMEOUT', 'invoke timed out', '[REMOTE_AGENT_TIMEOUT]'],
    ['ACCESS_REVOKED', 'access revoked', '[REMOTE_AGENT_ACCESS_DENIED]'],
    ['CHANNEL_NOT_ALLOWED', 'channel denied', '[REMOTE_AGENT_PEER_TOO_OLD]'],
  ] as const)('normalizes coded device-link %s catalog failures into %s remoteError', async (code, message, prefix) => {
    const raw = Object.assign(new Error(message), { code });
    const d = deps({ checkRemoteRoute: vi.fn(async () => { throw raw; }) });
    const result = await checkImRouteAuthDetailed(row({ providerId: 'anthropic', agentDeviceId: 'peer-mac-mini' }), undefined, d);
    expect(result.ok).toBe(false);
    expect(result.remoteError).toBeInstanceOf(Error);
    expect((result.remoteError as Error).message).toContain(prefix);
  });
  it('preserves local control errors and omits remoteError when no remote checker is wired', async () => {
    const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const abortResult = await checkImRouteAuthDetailed(
      row({ providerId: 'anthropic', agentDeviceId: 'peer-mac-mini' }),
      undefined,
      deps({ checkRemoteRoute: vi.fn(async () => { throw aborted; }) }),
    );
    expect(abortResult.remoteError).toBe(aborted);

    const closed = Object.assign(new Error('session closed'), { code: 'SESSION_CLOSED' });
    const closedResult = await checkImRouteAuthDetailed(
      row({ providerId: 'anthropic', agentDeviceId: 'peer-mac-mini' }),
      undefined,
      deps({ checkRemoteRoute: vi.fn(async () => { throw closed; }) }),
    );
    expect(closedResult.remoteError).toBe(closed);

    const unwired = await checkImRouteAuthDetailed(
      row({ providerId: 'anthropic', agentDeviceId: 'peer-mac-mini' }),
      undefined,
      deps(),
    );
    expect(unwired).toMatchObject({ ok: false, missing: 'provider-disconnected' });
    expect(unwired.remoteError).toBeUndefined();
  });
  it.each([
    ['Discord', discordUi],
    ['Feishu', feishuUi],
  ])('does not recommend /new for an attached %s session', (_channel, ui) => {
    const message = ui.agent.authMissing?.({
      agentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'custom-openai',
      providerLabel: 'My OpenAI',
      missing: 'provider-key',
      attached: true,
    });

    expect(message).toContain('Settings');
    expect(message).not.toContain('/new');
  });

  it('uses the selected user-provider route for codex/ models without an XD gateway key', async () => {
    const providerSnapshot = [
      provider({
        id: 'custom-litellm',
        source: 'user',
        strategy: 'api-key-header',
        agentKind: 'codex',
        modelId: 'codex/foo',
        routing: {
          codex: {
            upstream: 'https://litellm.example.test',
            authStrategy: 'api-key-header',
            headerOverride: { authorization: 'Bearer configured-by-provider' },
          },
        },
        models: { codex: [model('codex/foo')] },
      }),
    ];

    await expect(
      checkImRouteAuth(
        row({ agentKind: 'codex', model: 'codex/foo', providerId: 'custom-litellm' }),
        providerSnapshot,
        deps(),
      ),
    ).resolves.toEqual({ ok: true, missing: null });
  });

  it('reports gateway-key for an implicit codex/ route without an XD gateway key', async () => {
    const providerSnapshot = [
      provider({ id: 'xd', strategy: 'gateway-key', agentKind: 'codex', modelId: 'codex/foo' }),
    ];

    await expect(
      checkImRouteAuth(row({ agentKind: 'codex', model: 'codex/foo' }), providerSnapshot, deps()),
    ).resolves.toEqual({ ok: false, missing: 'gateway-key' });
  });

  it('reports gateway-key when a gateway route has no XD key', async () => {
    const providerSnapshot = [provider({ id: 'xd', strategy: 'gateway-key' })];

    await expect(checkImRouteAuth(row(), providerSnapshot, deps())).resolves.toEqual({
      ok: false,
      missing: 'gateway-key',
    });
  });

  it('keeps the persisted provider context for an explainable failure', async () => {
    const providerSnapshot = [
      provider({ id: 'custom-anthropic', name: '我的 Anthropic', strategy: 'api-key-header' }),
    ];

    await expect(
      checkImRouteAuthDetailed(row({ providerId: 'custom-anthropic' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: false,
      missing: 'provider-key',
      providerId: 'custom-anthropic',
      providerLabel: '我的 Anthropic',
    });
  });

  it('reports provider-disconnected when an oauth provider is not connected', async () => {
    const providerSnapshot = [
      provider({ id: 'anthropic', strategy: 'oauth-passthrough', connected: false }),
    ];

    await expect(
      checkImRouteAuth(row({ providerId: 'anthropic' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: false,
      missing: 'provider-disconnected',
    });
  });

  it('passes provider-oauth-header routes when the provider is connected', async () => {
    const providerSnapshot = [
      provider({ id: 'xai', strategy: 'provider-oauth-header', connected: true }),
    ];

    await expect(
      checkImRouteAuth(row({ providerId: 'xai' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: true,
      missing: null,
    });
  });

  it('passes oauth-token routes when the provider is connected（回归：无 XD key/agent OAuth 环境不误判未鉴权）', async () => {
    const providerSnapshot = [
      provider({
        id: 'acme',
        source: 'user',
        strategy: 'oauth-token',
        connected: true,
        modelId: 'acme-1',
      }),
    ];

    await expect(
      checkImRouteAuth(row({ providerId: 'acme', model: 'acme-1' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: true,
      missing: null,
    });
  });

  it('reports provider-disconnected for oauth-token routes when the provider is not connected', async () => {
    const providerSnapshot = [
      provider({
        id: 'acme',
        source: 'user',
        strategy: 'oauth-token',
        connected: false,
        modelId: 'acme-1',
      }),
    ];

    await expect(
      checkImRouteAuth(row({ providerId: 'acme', model: 'acme-1' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: false,
      missing: 'provider-disconnected',
    });
  });

  it('allows an explicitly connected no-auth proxy without API key material', async () => {
    const providerSnapshot = [
      provider({ id: 'local-proxy', strategy: 'none', connected: true }),
    ];

    await expect(
      checkImRouteAuth(row({ providerId: 'local-proxy' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: true,
      missing: null,
    });
  });

  it('reports provider-key when an api-key provider is connected without key material', async () => {
    const providerSnapshot = [
      provider({ id: 'custom-anthropic', strategy: 'api-key-header', connected: true }),
    ];

    await expect(
      checkImRouteAuth(row({ providerId: 'custom-anthropic' }), providerSnapshot, deps()),
    ).resolves.toEqual({
      ok: false,
      missing: 'provider-key',
    });
  });

  it('reports agent-oauth for claude models without XD key or authenticated agent OAuth', async () => {
    await expect(checkImRouteAuth(row(), [], deps())).resolves.toEqual({
      ok: false,
      missing: 'agent-oauth',
    });
  });

  it('passes claude models without XD key when agent OAuth is authenticated', async () => {
    await expect(
      checkImRouteAuth(
        row(),
        [],
        deps({ getAgentAuthState: vi.fn(async () => ({ authenticated: true })) }),
      ),
    ).resolves.toEqual({
      ok: true,
      missing: null,
    });
  });

  it('passes gateway-key routes when XD key is present', async () => {
    const providerSnapshot = [provider({ id: 'xd', strategy: 'gateway-key' })];
    const authDeps = deps({ readXdGatewayApiKey: vi.fn(() => 'xd-key') });

    await expect(checkImRouteAuth(row(), providerSnapshot, authDeps)).resolves.toEqual({
      ok: true,
      missing: null,
    });
    await expect(hasAuthForImRoute(row(), providerSnapshot, authDeps)).resolves.toBe(true);
  });

  it('passes valid plugin engine (acp) routes locally and remotely, and rejects missing engine identity', async () => {
    const validLocal = row({
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__agy-acp:agy',
      model: 'gemini-4-neon',
    });
    const validRemote = { ...validLocal, agentDeviceId: 'mini' };
    const invalid = row({ agentKind: 'acp', providerId: null, model: 'gemini-4-neon' });

    await expect(checkImRouteAuth(validLocal, [], deps())).resolves.toEqual({ ok: true, missing: null });
    await expect(checkImRouteAuth(validRemote, [], deps())).resolves.toEqual({ ok: true, missing: null });
    await expect(checkImRouteAuth(invalid, [], deps())).resolves.toEqual({
      ok: false,
      missing: 'provider-disconnected',
    });
  });
});

describe('plugin-engine routes', () => {
  it('passes without consulting Cindy providers or agent logins', async () => {
    const d = deps({
      readXdGatewayApiKey: () => null,
      listProviders: vi.fn(async () => []),
      getAgentAuthState: vi.fn(async () => ({ authenticated: false })),
    });
    const acp = { agentKind: 'acp' as const, model: 'gemini-3-pro', providerId: 'acp-plugin:agy:agy' };
    await expect(checkImRouteAuth(acp, undefined, d)).resolves.toEqual({ ok: true, missing: null });
    await expect(checkImRouteAuthDetailed(acp, undefined, d)).resolves.toMatchObject({
      ok: true, providerId: 'acp-plugin:agy:agy',
    });
    expect(d.listProviders).not.toHaveBeenCalled();
    expect(d.getAgentAuthState).not.toHaveBeenCalled();
  });
});

describe('resolveEffectiveProvider', () => {
  it('rejects an explicit providerId whose copy of the model is non-chat, even though the id exists there', () => {
    const nonChat = provider({
      id: 'xd',
      strategy: 'gateway-key',
      models: { 'claude-code': [{ ...model('shared-id'), efforts: [] as const, defaultEffort: null, mode: 'image_generation' }] },
    });
    const chat = provider({
      id: 'openai',
      strategy: 'oauth-passthrough',
      models: { 'claude-code': [{ ...model('shared-id'), efforts: [] as const, defaultEffort: null, mode: 'chat' }] },
    });

    expect(
      resolveEffectiveProvider(
        row({ model: 'shared-id', providerId: 'xd' }),
        [nonChat, chat],
      ),
    ).toEqual({ kind: 'explicit-invalid' });
  });

  it('falls back to the chat-eligible source when no explicit providerId is given, skipping a non-chat copy of the same id', () => {
    const nonChat = provider({
      id: 'xd',
      strategy: 'gateway-key',
      models: { 'claude-code': [{ ...model('shared-id'), efforts: [] as const, defaultEffort: null, mode: 'image_generation' }] },
    });
    const chat = provider({
      id: 'openai',
      strategy: 'oauth-passthrough',
      models: { 'claude-code': [{ ...model('shared-id'), efforts: [] as const, defaultEffort: null, mode: 'chat' }] },
    });

    const resolution = resolveEffectiveProvider(
      row({ model: 'shared-id', providerId: null }),
      [nonChat, chat],
    );
    expect(resolution.kind).toBe('provider');
    expect(resolution.kind === 'provider' ? resolution.provider.id : null).toBe('openai');
  });

  it('rejects custom providers whose headerOverrideState is unknown even when an API key is readable', async () => {
    const broken = provider({
      id: 'broken-custom',
      source: 'user',
      strategy: 'api-key-header',
      routing: {
        'claude-code': {
          upstream: 'https://broken.example.invalid/v1',
          authStrategy: 'api-key-header',
          headerOverrideState: 'unknown',
        },
      },
    });
    const d = deps({
      hasCustomProviderKey: vi.fn(() => true),
      listProviders: vi.fn(async () => [broken]),
    });
    await expect(checkImRouteAuth(row({ providerId: 'broken-custom' }), [broken], d)).resolves.toMatchObject({
      ok: false,
      missing: 'provider-key',
    });
  });
});
