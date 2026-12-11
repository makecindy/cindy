import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestTransformCtx, RoutingDecision } from '@cindy/anthropic-compat-proxy';

const routeMocks = vi.hoisted(() => ({
  resolveSessionRouteDecision: vi.fn<() => RoutingDecision | null>(() => null),
}));

vi.mock('../logger-adapter', () => ({
  createMakerLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    child: vi.fn(function self() { return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: self }; }),
  }),
  desktopMakerLogger: {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    child: vi.fn(() => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
  },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../runtime-configs', () => ({
  claudeUpstreamEndpoint: () => 'https://gateway.example.com',
}));
vi.mock('../silent-encrypted-retry-store', () => ({
  readSilentEncryptedRetrySettings: () => ({ enabled: false }),
}));
vi.mock('../claude-fast-mode-log', () => ({
  createClaudeFastModeRequestTransform: () => () => null,
  createClaudeFastModeResponseObserver: () => () => undefined,
}));
vi.mock('../provider-route', () => ({
  resolvePendingSessionRouteDecision: vi.fn(() => null),
  resolveSessionRouteDecision: routeMocks.resolveSessionRouteDecision,
  gatewayDefaultRouteDecision: vi.fn((_agent: string, gatewayKey: string | null) =>
    gatewayKey ? { headerOverride: { 'x-api-key': gatewayKey } } : null),
  resolveImplicitLocalBridgeRouteResolution: vi.fn(async () => ({ kind: 'none' })),
  resolveImplicitProviderOAuthRouteDecision: vi.fn(() => null),
}));

import {
  createModelRoutingTransform,
  setClaudeProxyGatewayKeyReader,
  setClaudeProxySessionIdResolver,
} from '../anthropic-compat-proxy-host';
import {
  getClaudeSessionBackgroundActivity,
  noteClaudeSessionTurnState,
  recordClaudeApiActivity,
  resetClaudeBackgroundActivityForTests,
} from '../claude-session-background-activity';
import { setSessionProvider, clearSessionProvider } from '../session-provider-store';
import {
  readClaudeSessionRoute,
  takeClaudeRequestRoute,
  resetClaudeSessionRouteRegistryForTest,
} from '../claude-session-route-registry';

const SESSION_HEADER = { 'x-claude-code-session-id': 'sdk-abc' };

function ctxWith(headers: Record<string, string>, reqId = 1): RequestTransformCtx {
  return { reqId, method: 'POST', url: '/v1/messages', headers };
}

describe('claude session route observation (routing transform ② 段)', () => {
  let gatewayKey: string | null = null;

  beforeEach(() => {
    resetClaudeSessionRouteRegistryForTest();
    gatewayKey = null;
    routeMocks.resolveSessionRouteDecision.mockReset();
    routeMocks.resolveSessionRouteDecision.mockReturnValue(null);
    setClaudeProxyGatewayKeyReader(() => gatewayKey);
    setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-abc' ? 'sess-1' : null));
  });

  afterEach(() => {
    clearSessionProvider('sess-1');
  });

  it('records gateway for x-api-key (gateway-spawn) passthrough even when the live key is gone', async () => {
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, 'x-api-key': 'sk-frozen' }),
    );
    expect(decision).toBeNull();
    expect(readClaudeSessionRoute('sess-1')).toBe('gateway');
    expect(takeClaudeRequestRoute(1)).toEqual({ sessionId: 'sess-1', route: 'gateway' });
  });

  it('records gateway for oauth-spawn requests swapped onto the gateway key', async () => {
    gatewayKey = 'sk-live';
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(decision).toEqual({ headerOverride: { 'x-api-key': 'sk-live' } });
    expect(readClaudeSessionRoute('sess-1')).toBe('gateway');
  });

  it('refuses no-credential anthropic requests locally instead of relaying them, and records nothing', async () => {
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(decision).toEqual({ localHandler: expect.any(Function) });
    expect(readClaudeSessionRoute('sess-1')).toBeNull();
  });

  it('records exact routes for explicitly selected XD and Anthropic providers', async () => {
    setSessionProvider('sess-1', 'xd');
    routeMocks.resolveSessionRouteDecision.mockReturnValueOnce({
      headerOverride: { 'x-api-key': 'sk-gw' },
    });
    expect(
      await createModelRoutingTransform()(
        { model: 'claude-opus-4-8[1m]' },
        { ...ctxWith(SESSION_HEADER), reqId: 21 } as never,
      ),
    ).toEqual({ headerOverride: { 'x-api-key': 'sk-gw' } });
    expect(takeClaudeRequestRoute(21)).toEqual({ sessionId: 'sess-1', route: 'gateway' });

    setSessionProvider('sess-1', 'anthropic');
    routeMocks.resolveSessionRouteDecision.mockClear();
    expect(
      await createModelRoutingTransform()(
        { model: 'claude-opus-4-8[1m]' },
        { ...ctxWith(SESSION_HEADER), reqId: 22 } as never,
      ),
    ).toEqual({ localHandler: expect.any(Function) });
    expect(routeMocks.resolveSessionRouteDecision).not.toHaveBeenCalled();
    expect(takeClaudeRequestRoute(22)).toBeNull();
  });

  it('records gateway for an explicitly selected XD passthrough with a frozen child key', async () => {
    setSessionProvider('sess-1', 'xd');
    const decision = await createModelRoutingTransform()(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, 'x-api-key': 'sk-frozen' }, 23),
    );
    expect(decision).toBeNull();
    expect(takeClaudeRequestRoute(23)).toEqual({ sessionId: 'sess-1', route: 'gateway' });
  });

  it('does not record ambiguous no-key non-anthropic passthroughs', async () => {
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(
      transform(
        { model: 'gpt-5.5[1m]' },
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    expect(decision).toBeNull();
    expect(readClaudeSessionRoute('sess-1')).toBeNull();
  });

  it('routes but does not record when the request has no session header', async () => {
    gatewayKey = 'sk-live';
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(decision).toEqual({ headerOverride: { 'x-api-key': 'sk-live' } });
    expect(readClaudeSessionRoute('sess-1')).toBeNull();
  });

  it('corrects the recorded route when credentials change between requests', async () => {
    const transform = createModelRoutingTransform();
    await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(readClaudeSessionRoute('sess-1')).toBeNull();
    gatewayKey = 'sk-live';
    await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(readClaudeSessionRoute('sess-1')).toBe('gateway');
  });

  it('count_tokens 探测不经请求侧记录点亮后台活动;真实采样仍点亮(#8671)', async () => {
    resetClaudeBackgroundActivityForTests();
    vi.useFakeTimers();
    try {
      noteClaudeSessionTurnState('sess-1', true);
      recordClaudeApiActivity('sdk-abc', 'sess-1');
      noteClaudeSessionTurnState('sess-1', false);
      const transform = createModelRoutingTransform();
      vi.advanceTimersByTime(2_600);
      await transform(
        { model: 'claude-opus-4-8[1m]' },
        { ...ctxWith(SESSION_HEADER, 31), url: '/v1/messages/count_tokens?beta=true' },
      );
      expect(getClaudeSessionBackgroundActivity('sess-1')).toBe(false);
      await transform(
        { model: 'claude-opus-4-8[1m]' },
        { ...ctxWith(SESSION_HEADER, 32), url: '/v1/messages' },
      );
      expect(getClaudeSessionBackgroundActivity('sess-1')).toBe(true);
    } finally {
      resetClaudeBackgroundActivityForTests();
      vi.useRealTimers();
    }
  });
});
