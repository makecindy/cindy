import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteHost } from '@cindy/maker-remote-ssh';

import type { CodexHttpBridge } from '../../mcp-integrations/codexHttpBridge.desktop.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
  isFrozenBuiltinPluginAllowed,
} from '../../mcp-integrations/codexBuiltinToolPolicy.js';
import { buildCcRemoteHttpMcpServers, prepareCcRemoteQueryMcp } from '../cc-remote-mcp.js';
import { isBotToolsetAvailableOnTarget } from '../../../shared/botRemoteCapabilities.js';
import { resolveBotAllowedBuiltinPluginIds } from '../plugins/types.js';

function fakeBridge() {
  const registered = new Map<
    string,
    {
      sessionId: string;
      sessionInstanceId?: string;
      agentKind: string;
      vendorOptions: unknown;
    }
  >();
  const bridge = {
    registerSessionCtx: vi.fn(
      (
        sessionId: string,
        ctx: {
          sessionId: string;
          sessionInstanceId?: string;
          agentKind: string;
          vendorOptions: unknown;
        },
      ) => {
        registered.set(sessionId, ctx);
      },
    ),
    unregisterSessionCtx: vi.fn((sessionId: string, expectedCtx?: unknown) => {
      if (expectedCtx !== undefined && registered.get(sessionId) !== expectedCtx) return;
      registered.delete(sessionId);
    }),
  };
  return {
    bridge: bridge as unknown as CodexHttpBridge,
    registered,
    spies: bridge,
  };
}

const HOST = { id: 'host-1' } as unknown as RemoteHost;

describe('prepareCcRemoteQueryMcp', () => {
  it.each(['bridge', 'forward', 'token', 'missing-helper', 'policy', 'instance'] as const)(
    'rejects a Bot query on %s failure, cleans partial injection, and permits retry', async (failure) => {
      const { bridge, registered } = fakeBridge();
      let recovered = false;
      const openQuery = vi.fn();
      const prepare = () => prepareCcRemoteQueryMcp({
        host: HOST, sessionId: 'bot-session', workingDir: '/remote/bot', botSession: true,
        sessionInstanceId: !recovered && failure === 'instance' ? undefined : 'bot-instance',
        makerMemoryEnabled: true,
        vendorOptions: { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]:
          !recovered && failure === 'policy' ? ['memory'] : ['memory', 'xdt_helper'] },
      }, {
        ensureBridgeStarted: async () => !recovered && failure === 'bridge' ? null : {
          port: 38080, bridge,
          serverNames: !recovered && failure === 'missing-helper' ? ['cindy_memory'] : ['cindy_memory', 'cindy_helper'],
        },
        ensureForward: async () => {
          if (!recovered && failure === 'forward') throw new Error('forward unavailable');
          return 47921;
        },
        getBridgeToken: () => !recovered && failure === 'token' ? null : 'remote-test-token',
      });

      await expect(prepare().then(openQuery)).rejects.toThrow();
      expect(openQuery).not.toHaveBeenCalled();
      expect(registered.size).toBe(0);

      recovered = true;
      const injected = await prepare();
      expect(injected.servers.cindy_helper).toBeDefined();
      expect(registered.size).toBe(1);
      injected.cleanup();
      expect(registered.size).toBe(0);
    },
  );

  it.each(['bridge', 'forward'] as const)('keeps optional MCP degradation for ordinary queries (%s)', async (failure) => {
    const { bridge, registered } = fakeBridge();
    const onOptionalInjectionError = vi.fn();
    const injected = await prepareCcRemoteQueryMcp({
      host: HOST, sessionId: 'ordinary', sessionInstanceId: 'ordinary-instance', workingDir: '/remote/project',
      vendorOptions: {},
    }, {
      ensureBridgeStarted: async () => failure === 'bridge' ? null : { port: 38080, bridge, serverNames: ['cindy_orca'] },
      ensureForward: async () => { throw new Error('forward unavailable'); },
      getBridgeToken: () => 'remote-test-token',
      onOptionalInjectionError,
    });
    expect(injected.servers).toEqual({});
    expect(registered.size).toBe(0);
    expect(onOptionalInjectionError).toHaveBeenCalledTimes(failure === 'forward' ? 1 : 0);
  });
});

describe('buildCcRemoteHttpMcpServers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([true, false])('injects the helper for an identified remote task (bot=%s)', async (botSession) => {
    const { bridge, registered } = fakeBridge();
    const allowed = resolveBotAllowedBuiltinPluginIds([{
      id: 'xdt_helper',
      available: isBotToolsetAvailableOnTarget({
        agentKind: 'claude-code', remoteHostId: HOST.id, toolsetId: 'xdt_helper',
      }),
    }], []);
    const { servers, cleanup } = await buildCcRemoteHttpMcpServers({
      host: HOST, sessionId: 'bot-session', sessionInstanceId: 'bot-instance', workingDir: '/remote/bot', botSession,
      vendorOptions: { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: allowed },
    }, {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_helper', 'cindy_orca'], bridge }),
      ensureForward: async () => 47921, getBridgeToken: () => 'remote-test-token', isCollabEnabled: () => false,
    });
    expect(Object.keys(servers)).toEqual(['cindy_helper']);
    expect(servers.cindy_helper).toEqual({ type: 'http', url: 'http://127.0.0.1:47921/mcp/cindy_helper?session=bot-session&instance=bot-instance', headers: { Authorization: 'Bearer remote-test-token' } });
    expect(registered.get('bot-session')).toMatchObject({ sessionInstanceId: 'bot-instance', remoteHostId: 'host-1' });
    cleanup();
    expect(registered.size).toBe(0);
  });

  it('returns empty when the bridge is unavailable', async () => {
    const { servers, cleanup } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => null,
        ensureForward: vi.fn(async () => 47921),
      },
    );
    expect(servers).toEqual({});
    expect(() => cleanup()).not.toThrow();
  });

  it('returns empty when collab is globally disabled even though the bridge still lists cindy_orca (R20 P2)', async () => {
    const { bridge, registered } = fakeBridge();
    const { servers, cleanup } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => false,
      },
    );
    expect(servers).toEqual({});
    expect(registered.size).toBe(0);
    expect(() => cleanup()).not.toThrow();
  });

  it('does not inject collaboration when the frozen Bot Toolset disables it', async () => {
    const { bridge, registered } = fakeBridge();
    const { servers, fingerprint } = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'bot-no-collab',
        workingDir: '/remote/repo',
        vendorOptions: {
          [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['collab'],
        },
      },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => true,
      },
    );
    expect(servers).toEqual({});
    expect(fingerprint).toBe('disabled');
    expect(registered.size).toBe(0);
  });

  it('registers the Bot Maker Memory scope key on the remote session ctx', async () => {
    const { bridge, registered } = fakeBridge();
    await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'bot-remote-1',
        workingDir: '/remote/repo',
        makerMemoryEnabled: true,
        makerMemoryScopeKey: 'bot:bot-release-helper',
      },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge', 'cindy_memory'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => true,
      },
    );
    expect(registered.get('bot-remote-1')).toMatchObject({
      memoryScopeKey: 'bot:bot-release-helper',
    });
  });

  it('flags needsFreshStart when the bridge token is unavailable (R21 P2)', async () => {
    const { bridge } = fakeBridge();
    const { servers, needsFreshStart } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => null,
      },
    );
    expect(servers).toEqual({});
    expect(needsFreshStart).toBe(true);
  });

  it('does not flag needsFreshStart when the token is available', async () => {
    const { bridge } = fakeBridge();
    const { needsFreshStart } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
      },
    );
    expect(needsFreshStart).toBeFalsy();
  });

  it('unregisters the stale session ctx when collab is disabled (R26 P2: no leftover auth route)', async () => {
    const { bridge, registered } = fakeBridge();
    registered.set('s-disable', {
      sessionId: 's-disable',
      agentKind: 'claude-code',
      vendorOptions: {},
    });
    const { servers, fingerprint } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's-disable', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => false,
      },
    );
    expect(servers).toEqual({});
    expect(fingerprint).toBe('disabled');
    expect(registered.has('s-disable')).toBe(false);
  });

  it('returns a generation fingerprint on successful injection, and the disabled constant when gated off (R23 P2)', async () => {
    const { bridge } = fakeBridge();
    const injected = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
      },
    );
    expect(typeof injected.fingerprint).toBe('string');
    expect(injected.fingerprint!.length).toBeGreaterThan(0);

    const gated = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's2', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => false,
      },
    );
    expect(gated.servers).toEqual({});
    expect(gated.fingerprint).toBe('disabled');
  });

  it('returns no fingerprint when the bridge token is unavailable (drift stays idle)', async () => {
    const { bridge } = fakeBridge();
    const { fingerprint, needsFreshStart } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => null,
      },
    );
    expect(fingerprint).toBeUndefined();
    expect(needsFreshStart).toBe(true);
  });

  it('injects only whitelisted servers with persistent token and instance-bound routing', async () => {
    const { bridge, registered } = fakeBridge();
    const { servers } = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 's1',
        sessionInstanceId: 'instance-1',
        workingDir: '/remote/repo',
      },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge', 'cindy_memory', 'cindy_ssh'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        synthesizeVendorOptions: async () => ({ orcaRole: 'lead', orcaLeadSessionId: 's1' }),
      },
    );

    expect(Object.keys(servers).sort()).toEqual(['cindy_orca', 'orca_worker_bridge']);
    expect(servers.cindy_orca).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:47921/mcp/cindy_orca?session=s1&instance=instance-1',
      headers: { Authorization: 'Bearer persistent-test-token' },
    });
    expect(registered.get('s1')).toMatchObject({
      sessionId: 's1',
      sessionInstanceId: 'instance-1',
      agentKind: 'claude-code',
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
      vendorOptions: { orcaRole: 'lead', orcaLeadSessionId: 's1' },
    });
  });

  it('cleanup unregisters the session ctx', async () => {
    const { bridge, spies } = fakeBridge();
    const { cleanup } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'tok',
        synthesizeVendorOptions: async () => ({}),
      },
    );
    cleanup();
    expect(spies.unregisterSessionCtx).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 's1' }),
    );
  });

  it('cleanup closes the session instance when supported by the bridge', async () => {
    const { bridge, spies } = fakeBridge();
    const closeSessionInstance = vi.fn();
    const bridgeWithClose = Object.assign(bridge, { closeSessionInstance });
    const { cleanup } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', sessionInstanceId: 'inst-42', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge: bridgeWithClose }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'tok',
        synthesizeVendorOptions: async () => ({}),
      },
    );
    cleanup();
    expect(spies.unregisterSessionCtx).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sessionId: 's1', sessionInstanceId: 'inst-42' }),
    );
    expect(closeSessionInstance).toHaveBeenCalledWith('inst-42', 'task');
  });

  it('re-registering the same session overwrites instead of accumulating (resume/rebuild)', async () => {
    const { bridge, spies, registered } = fakeBridge();
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
      ensureForward: vi.fn(async () => 47921),
      getBridgeToken: async () => 'tok',
      synthesizeVendorOptions: async () => ({ orcaRole: 'lead' as const }),
    };
    await buildCcRemoteHttpMcpServers({ host: HOST, sessionId: 's1', workingDir: '/a' }, deps);
    await buildCcRemoteHttpMcpServers({ host: HOST, sessionId: 's1', workingDir: '/b' }, deps);
    expect(spies.registerSessionCtx).toHaveBeenCalledTimes(2);
    expect(registered.size).toBe(1);
    expect(registered.get('s1')).toMatchObject({ sessionId: 's1' });
  });

  it('a stale cleanup from the previous query does not delete the rebuilt ctx', async () => {
    const { bridge, registered } = fakeBridge();
    const deps = {
      ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
      ensureForward: vi.fn(async () => 47921),
      getBridgeToken: async () => 'tok',
      synthesizeVendorOptions: async () => ({}),
    };
    const first = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/a' },
      deps,
    );
    await buildCcRemoteHttpMcpServers({ host: HOST, sessionId: 's1', workingDir: '/b' }, deps);
    first.cleanup();
    expect(registered.has('s1')).toBe(true);
  });

  it('prefers the session vendorOptions over the DB synthesize (worker bootstrap race)', async () => {
    const { bridge, registered } = fakeBridge();
    const synthesize = vi.fn(async () => ({}));
    const workerVendorOptions = {
      orcaRole: 'worker',
      orcaWorkflowId: 'team-1',
      orcaLeadSessionId: 'lead-1',
      orcaWorkerId: 'w-1',
      orcaWorkerSessionId: 's1',
    };
    await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 's1',
        workingDir: '/remote/repo',
        vendorOptions: workerVendorOptions,
      },
      {
        ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'tok',
        synthesizeVendorOptions: synthesize,
      },
    );
    expect(registered.get('s1')).toMatchObject({ vendorOptions: workerVendorOptions });
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('falls back to the DB synthesize when session vendorOptions is absent', async () => {
    const { bridge, registered } = fakeBridge();
    await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'tok',
        synthesizeVendorOptions: async () => ({ orcaRole: 'lead', orcaLeadSessionId: 's1' }),
      },
    );
    expect(registered.get('s1')).toMatchObject({
      vendorOptions: { orcaRole: 'lead', orcaLeadSessionId: 's1' },
    });
  });

  it('returns empty without registering when the bridge token is unavailable', async () => {
    const { bridge, registered } = fakeBridge();
    const { servers, cleanup } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => null,
        synthesizeVendorOptions: async () => ({}),
      },
    );
    expect(servers).toEqual({});
    expect(registered.size).toBe(0);
    expect(() => cleanup()).not.toThrow();
  });

  it('leaves no registered ctx when a pre-register step fails', async () => {
    const { bridge, registered } = fakeBridge();
    await expect(
      buildCcRemoteHttpMcpServers(
        { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
        {
          ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_orca'], bridge }),
          ensureForward: vi.fn(async () => 47921),
          getBridgeToken: async () => 'tok',
          synthesizeVendorOptions: async () => {
            throw new Error('db exploded');
          },
        },
      ),
    ).rejects.toThrow('db exploded');
    expect(registered.size).toBe(0);
  });

  it('returns empty when no whitelisted server is on the bridge (collab disabled)', async () => {
    const { bridge } = fakeBridge();
    const ensureForward = vi.fn(async () => 47921);
    const { servers } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      {
        ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_memory'], bridge }),
        ensureForward,
      },
    );
    expect(servers).toEqual({});
    expect(ensureForward).not.toHaveBeenCalled();
  });

  it('injects cindy_memory alongside collab servers when the session Maker Memory flag is on, with remoteHostId in ctx', async () => {
    const { bridge, registered } = fakeBridge();
    const { servers } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo', makerMemoryEnabled: true },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge', 'cindy_memory', 'cindy_ssh'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        synthesizeVendorOptions: async () => ({}),
      },
    );
    expect(Object.keys(servers).sort()).toEqual([
      'cindy_memory',
      'cindy_orca',
      'orca_worker_bridge',
    ]);
    expect(servers.cindy_memory).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:47921/mcp/cindy_memory?session=s1',
      headers: { Authorization: 'Bearer persistent-test-token' },
    });
    expect(registered.get('s1')).toMatchObject({
      remoteHostId: 'host-1',
      workingDir: '/remote/repo',
    });
  });

  it('injects only cindy_memory when collab is disabled but the session Maker Memory flag is on', async () => {
    const { bridge } = fakeBridge();
    const { servers } = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo', makerMemoryEnabled: true },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge', 'cindy_memory'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => false,
        synthesizeVendorOptions: async () => ({}),
      },
    );
    expect(Object.keys(servers)).toEqual(['cindy_memory']);
  });

  it('memory flag flips change the generation fingerprint (server set is part of the generation)', async () => {
    const { bridge } = fakeBridge();
    const deps = {
      ensureBridgeStarted: async () => ({
        port: 38080,
        serverNames: ['cindy_orca', 'orca_worker_bridge', 'cindy_memory'],
        bridge,
      }),
      ensureForward: vi.fn(async () => 47921),
      getBridgeToken: async () => 'persistent-test-token',
      synthesizeVendorOptions: async () => ({}),
    };
    const withMemory = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo', makerMemoryEnabled: true },
      deps,
    );
    const withoutMemory = await buildCcRemoteHttpMcpServers(
      { host: HOST, sessionId: 's1', workingDir: '/remote/repo' },
      deps,
    );
    expect(withMemory.fingerprint).toBeDefined();
    expect(withoutMemory.fingerprint).toBeDefined();
    expect(withMemory.fingerprint).not.toBe(withoutMemory.fingerprint);
  });

  it('changes the generation fingerprint when the Session instance changes', async () => {
    const { bridge } = fakeBridge();
    const deps = {
      ensureBridgeStarted: async () => ({
        port: 38080,
        serverNames: ['cindy_orca'],
        bridge,
      }),
      ensureForward: vi.fn(async () => 47921),
      getBridgeToken: async () => 'persistent-test-token',
      synthesizeVendorOptions: async () => ({}),
    };
    const first = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'same-business-session',
        sessionInstanceId: 'instance-old',
        workingDir: '/remote/repo',
      },
      deps,
    );
    const replacement = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'same-business-session',
        sessionInstanceId: 'instance-new',
        workingDir: '/remote/repo',
      },
      deps,
    );

    expect(first.fingerprint).toBeDefined();
    expect(replacement.fingerprint).toBeDefined();
    expect(first.fingerprint).not.toBe(replacement.fingerprint);
  });
  it('does not advertise collab when the Bot toolset allowlist omits it', async () => {
    const { bridge, registered } = fakeBridge();
    const vendorOptions = {
      [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: ['memory'],
    };
    expect(isFrozenBuiltinPluginAllowed(vendorOptions, 'collab')).toBe(false);

    const { servers, fingerprint } = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'bot-allowlist-no-collab',
        workingDir: '/remote/repo',
        vendorOptions,
      },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => true,
      },
    );

    expect(servers).toEqual({});
    expect(fingerprint).toBe('disabled');
    expect(registered.size).toBe(0);
  });

  it('still advertises collab when the allowlist contains it', async () => {
    const { bridge } = fakeBridge();
    const vendorOptions = {
      [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: ['memory', 'collab'],
    };
    expect(isFrozenBuiltinPluginAllowed(vendorOptions, 'collab')).toBe(true);

    const { servers } = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'bot-allowlist-with-collab',
        workingDir: '/remote/repo',
        vendorOptions,
      },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => true,
      },
    );

    expect(Object.keys(servers).sort()).toEqual(['cindy_orca', 'orca_worker_bridge']);
  });

  it('keeps the disabled-only behaviour byte-for-byte when no allowlist is present', async () => {
    const { bridge } = fakeBridge();
    const vendorOptions = { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['browser'] };
    expect(isFrozenBuiltinPluginAllowed(vendorOptions, 'collab')).toBe(true);

    const { servers } = await buildCcRemoteHttpMcpServers(
      {
        host: HOST,
        sessionId: 'plain-remote',
        workingDir: '/remote/repo',
        vendorOptions,
      },
      {
        ensureBridgeStarted: async () => ({
          port: 38080,
          serverNames: ['cindy_orca', 'orca_worker_bridge'],
          bridge,
        }),
        ensureForward: vi.fn(async () => 47921),
        getBridgeToken: async () => 'persistent-test-token',
        isCollabEnabled: () => true,
      },
    );

    expect(Object.keys(servers).sort()).toEqual(['cindy_orca', 'orca_worker_bridge']);
  });
});
