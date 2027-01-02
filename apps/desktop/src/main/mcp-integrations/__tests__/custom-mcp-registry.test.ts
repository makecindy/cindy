import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpProvider } from '@cindy/maker-core';
import type { CustomMcpConfig } from '../../../shared/customMcp.js';
import { detectMcpDuplicates, resolveMcpDuplicateChoices } from '../../maker-host/mcp-duplicate-detection.js';
import type { McpDuplicateChoice } from '../../../shared/customMcp.js';

const storeMock = vi.hoisted(() => ({ listCustomMcpServers: vi.fn(), owner: {} as object | null }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => storeMock.owner }));
vi.mock('../../maker-host/plugins/index.js', () => ({
  createPluginRegistry: () => ({ isEnabled: () => true, getDisabledRuntimePluginIds: () => [] }),
}));

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  return { ...actual, safeStorage: {
    ...actual.safeStorage,
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value, 'utf8'),
    decryptString: (value: Buffer) => value.toString('utf8'),
  } };
});

vi.mock('../../maker-host/custom-mcp-store.desktop.js', async () => {
  const actual = await vi.importActual<typeof import('../../maker-host/custom-mcp-store.desktop.js')>(
    '../../maker-host/custom-mcp-store.desktop.js',
  );
  return {
    ...actual,
    listCustomMcpServers: storeMock.listCustomMcpServers,
  };
});

vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpToken: () => null,
  customMcpOAuthStorage: () => ({ read: () => '', write: vi.fn() }),
}));

import {
  getBuiltinMcpServerNames,
  listRegistrableCustomMcpServers,
  refreshCustomMcpProviders,
  registerCustomMcpArrays,
  resetCustomMcpRegistry,
  ensureCustomMcpProvidersReady,
} from '../custom-mcp-registry.desktop.js';
import { createPiEnvironment } from '../piEnvironment.js';
import { startCodexHttpBridge, withMcpRouteIdentity } from '../codexHttpBridge.desktop.js';
import { createMakerLogger } from '../../maker-host/logger-adapter.js';
import { createCustomMcpRegistry } from '../custom-mcp-registry.js';
import { CustomMcpProvider } from '../custom-mcp-provider.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

function config(id: string): CustomMcpConfig {
  return {
    id,
    name: `custom ${id}`,
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: {},
  };
}

function builtin(name: string): McpProvider {
  return { name, toClaudeSdkConfig: () => ({ type: 'sdk' }) };
}

beforeEach(() => {
  resetCustomMcpRegistry();
  storeMock.owner = {};
  storeMock.listCustomMcpServers.mockReset();
});

describe('refreshCustomMcpProviders', () => {
  it('waits for the initial custom MCP read before freezing the first ACP bridge', async () => {
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: () => {}, resetAppServers: () => {}, clearAppServerConfigs: () => {},
    });
    const providers: McpProvider[] = [];
    registry.registerCustomMcpArrays(providers);
    let release!: (rows: CustomMcpConfig[]) => void;
    storeMock.listCustomMcpServers.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const refresh = registry.refreshCustomMcpProviders();
    const env = createPiEnvironment({ startCodexHttpBridge, withMcpRouteIdentity,
      ensureMcpProvidersReady: registry.ensureCustomMcpProvidersReady });
    let settled = false;
    const startup = env.getPiExtraSpawnConfig(providers, createMakerLogger('test'), {
      sessionId: 'initial-custom-mcp', workingDir: '/fixture', vendorOptions: {},
    }).then(value => { settled = true; return value; });
    try {
      await Promise.resolve();
      expect(settled).toBe(false);
      release([config('saved_http')]);
      await refresh;
      const first = await startup;
      const next = await env.getPiExtraSpawnConfig(providers, createMakerLogger('test'));
      try {
        expect(first?.mcpBridge?.servers.map(server => server.name)).toEqual(['saved_http']);
        expect(next?.mcpBridge?.servers.map(server => server.name)).toEqual(['saved_http']);
        expect(storeMock.listCustomMcpServers).toHaveBeenCalledTimes(1);
      } finally {
        first?.disposeSessionCtx?.();
        next?.disposeSessionCtx?.();
      }
    } finally {
      release([]);
      await startup.catch(() => {});
      await env.shutdownPiEnvironment();
    }
  });

  it('bumps the registration generation when a deleted custom MCP is recreated under the same id', async () => {
    const registered: Array<() => { generation?: number }> = [];
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: (_id, read) => { registered.push(read as () => { generation?: number }); },
      resetAppServers: () => {},
      clearAppServerConfigs: () => { registered.length = 0; },
    });
    registry.registerCustomMcpArrays([]);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(1);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([]);
    await registry.refreshCustomMcpProviders();
    expect(registered).toHaveLength(0);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(2);
  });

  it('bumps the generation from the delete boundary even when the recreate refresh wins', async () => {
    const registered: Array<() => { generation?: number }> = [];
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: (_id, read) => { registered.push(read as () => { generation?: number }); },
      resetAppServers: () => {},
      clearAppServerConfigs: () => { registered.length = 0; },
    });
    registry.registerCustomMcpArrays([]);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(1);
    registry.noteCustomMcpRemoval('reuse_id');
    registry.noteCustomMcpRemoval('reuse_id');
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(2);
  });

  it('drops generation state on reset and ignores removals from the previous account', async () => {
    const registered: Array<() => { generation?: number }> = [];
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: (_id, read) => { registered.push(read as () => { generation?: number }); },
      resetAppServers: () => {},
      clearAppServerConfigs: () => { registered.length = 0; },
    });
    registry.registerCustomMcpArrays([]);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(1);

    const staleEpoch = registry.customMcpRegistryEpoch();
    registry.noteCustomMcpRemoval('reuse_id');
    registry.resetCustomMcpRegistry();
    registered.length = 0;
    registry.noteCustomMcpRemoval('reuse_id', staleEpoch);

    registry.registerCustomMcpArrays([]);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(1);
  });

  it('resolves the edited endpoint for facades a stale provider still creates', async () => {
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => 'LIVE_TOKEN',
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: () => {},
      resetAppServers: () => {},
      clearAppServerConfigs: () => {},
    });
    const providers: McpProvider[] = [];
    registry.registerCustomMcpArrays(providers);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('endpoint')]);
    await registry.refreshCustomMcpProviders();
    const stale = providers[0] as CustomMcpProvider;
    expect(stale.appServerConfig()).toMatchObject({
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer LIVE_TOKEN' },
    });

    storeMock.listCustomMcpServers.mockResolvedValueOnce([{
      ...config('endpoint'),
      url: 'https://moved.example.com/mcp',
      headers: { 'X-Api': 'next' },
    }]);
    await registry.refreshCustomMcpProviders();

    expect(providers).toHaveLength(1);
    expect(providers[0]).not.toBe(stale);
    expect(stale.appServerConfig()).toMatchObject({
      url: 'https://moved.example.com/mcp',
      headers: { 'X-Api': 'next', Authorization: 'Bearer LIVE_TOKEN' },
    });
  });

  it('carries the live generation into facades a stale provider still creates', async () => {
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: () => {},
      resetAppServers: () => {},
      clearAppServerConfigs: () => {},
    });
    const providers: McpProvider[] = [];
    registry.registerCustomMcpArrays(providers);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reused')]);
    await registry.refreshCustomMcpProviders();
    const stale = providers[0] as CustomMcpProvider;
    expect(stale.appServerConfig().generation).toBe(1);

    storeMock.listCustomMcpServers.mockResolvedValueOnce([]);
    await registry.refreshCustomMcpProviders();
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reused')]);
    await registry.refreshCustomMcpProviders();

    expect(stale.appServerConfig().generation).toBe(2);
  });

  it('refuses to build facades for a registration that was deleted', async () => {
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: () => {},
      resetAppServers: () => {},
      clearAppServerConfigs: () => {},
    });
    const providers: McpProvider[] = [];
    registry.registerCustomMcpArrays(providers);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('gone')]);
    await registry.refreshCustomMcpProviders();
    const stale = providers[0] as CustomMcpProvider;

    registry.noteCustomMcpRemoval('gone');

    expect(providers).toHaveLength(0);
    expect(() => stale.appServerConfig()).toThrow('MCP_APP_SERVER_REMOVED');
  });

  it('drops a deleted provider from registered arrays when the following refresh fails', async () => {
    const registry = createCustomMcpRegistry({
      listCustomMcpServers: storeMock.listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer: () => {},
      resetAppServers: () => {},
      clearAppServerConfigs: () => {},
    });
    const providers: McpProvider[] = [builtin('builtin_one')];
    registry.registerCustomMcpArrays(providers);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('dropped'), config('kept')]);
    await registry.refreshCustomMcpProviders();
    const dropped = providers.find((item) => item.name === 'dropped') as CustomMcpProvider;

    registry.noteCustomMcpRemoval('dropped');
    storeMock.listCustomMcpServers.mockRejectedValueOnce(new Error('headers could not be decrypted'));
    await registry.refreshCustomMcpProviders();

    expect(providers.map((item) => item.name)).toEqual(['builtin_one', 'kept']);
    expect(() => dropped.appServerConfig()).toThrow('MCP_APP_SERVER_REMOVED');
  });

  it('rejects an unread registry and retries on the next explicit startup', async () => {
    registerCustomMcpArrays([]);
    storeMock.listCustomMcpServers.mockRejectedValueOnce(new Error('read failed'));
    await expect(ensureCustomMcpProvidersReady()).rejects.toThrow('could not be loaded');
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('retry_saved')]);
    await expect(ensureCustomMcpProvidersReady()).resolves.toBeUndefined();
    expect(storeMock.listCustomMcpServers).toHaveBeenCalledTimes(2);
  });

  it('joins the latest refresh without letting a superseded read overwrite it', async () => {
    const providers: McpProvider[] = [];
    registerCustomMcpArrays(providers);
    let release!: (rows: CustomMcpConfig[]) => void;
    storeMock.listCustomMcpServers.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const startup = ensureCustomMcpProvidersReady();
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('new_saved')]);
    await refreshCustomMcpProviders();
    release([config('old_saved')]);
    await startup;
    expect(providers.map(provider => provider.name)).toEqual(['new_saved']);
  });

  it('does not mark a missing database ready and accepts a successfully empty registry', async () => {
    storeMock.owner = null;
    await expect(ensureCustomMcpProvidersReady()).rejects.toThrow('database is not ready');
    expect(storeMock.listCustomMcpServers).not.toHaveBeenCalled();
    storeMock.owner = {};
    storeMock.listCustomMcpServers.mockResolvedValue([]);
    await Promise.all([ensureCustomMcpProvidersReady(), ensureCustomMcpProvidersReady()]);
    await ensureCustomMcpProvidersReady();
    expect(storeMock.listCustomMcpServers).toHaveBeenCalledTimes(1);
  });

  it.each(['owner', 'registry'] as const)('rejects a startup whose %s changes during the initial read', async boundary => {
    const providers: McpProvider[] = [];
    registerCustomMcpArrays(providers);
    let release!: (rows: CustomMcpConfig[]) => void;
    storeMock.listCustomMcpServers.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = ensureCustomMcpProvidersReady();
    const rejected = expect(pending).rejects.toThrow('owner changed');
    if (boundary === 'owner') storeMock.owner = {};
    else resetCustomMcpRegistry();
    release([config('stale')]);
    await rejected;
    expect(providers).toEqual([]);
    registerCustomMcpArrays(providers);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('current')]);
    await ensureCustomMcpProvidersReady();
    expect(providers.map(provider => provider.name)).toEqual(['current']);
  });
  it('defers before DB readiness and publishes saved providers when onReady refreshes', async () => {
    const arr: McpProvider[] = [builtin('built_in')];
    registerCustomMcpArrays(arr);
    storeMock.owner = null;
    storeMock.listCustomMcpServers.mockResolvedValue([config('saved')]);
    await refreshCustomMcpProviders();
    expect(storeMock.listCustomMcpServers).not.toHaveBeenCalled();
    expect(arr.map(p => p.name)).toEqual(['built_in']);
    storeMock.owner = {};
    await refreshCustomMcpProviders();
    await refreshCustomMcpProviders();
    expect(arr.map(p => p.name)).toEqual(['built_in', 'saved']);
  });

  it('discards a slow DB read from a replaced owner instead of publishing it into the new registry', async () => {
    const arr: McpProvider[] = [builtin('built_in')];
    registerCustomMcpArrays(arr);
    let release!: (rows: CustomMcpConfig[]) => void;
    storeMock.listCustomMcpServers.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const refresh = refreshCustomMcpProviders();
    storeMock.owner = {};
    release([config('old_owner')]);
    await refresh;
    expect(arr.map(p => p.name)).toEqual(['built_in']);
  });

  it('only offers registrable persisted connections as duplicate sources', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    const saved = [config('safe_one'), config('__proto__'), config('codex_apps'),
      config('cindy_browser'), { ...config('bad_header'), headers: { 'X-Test': 'line\nbreak' } }];
    storeMock.listCustomMcpServers.mockResolvedValue(saved);
    await refreshCustomMcpProviders();
    const report = await detectMcpDuplicates({
      home: '/fixture', listCustom: listRegistrableCustomMcpServers, builtinNames: getBuiltinMcpServerNames,
      readJson: async () => ({ mcpServers: { native_tools: { type: 'http', url: saved[0]!.url } } }),
      workspaceSettingsFiles: async () => [], readToken: () => null, readChoices: () => ({}),
    }, { env: {} });
    expect(report.connections.map(pair => pair.cindyId)).toEqual(['safe_one']);
    expect(arr.map(provider => provider.name)).toEqual(['cindy_browser', 'safe_one']);
    expect(saved).toHaveLength(5);
  });

  it.each(['cindy', 'claude'] as const)('does not apply the saved %s choice after a custom ID becomes reserved', async choice => {
    const arr: McpProvider[] = [];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([config('mytools')]);
    await refreshCustomMcpProviders();
    const choices: Record<string, McpDuplicateChoice> = {};
    const deps = {
      home: '/fixture', listCustom: listRegistrableCustomMcpServers, builtinNames: getBuiltinMcpServerNames,
      readJson: async () => ({ mcpServers: { native_tools: { type: 'http', url: config('mytools').url } } }),
      workspaceSettingsFiles: async () => [], readToken: () => null, readChoices: () => choices,
    };
    const original = await detectMcpDuplicates(deps, { env: {} });
    choices[original.connections[0]!.id] = choice;
    const selected = resolveMcpDuplicateChoices(await detectMcpDuplicates(deps, { env: {} }));
    expect(selected).toEqual(choice === 'cindy'
      ? { skipHostServers: [], denyNativeServers: ['native_tools'] }
      : { skipHostServers: ['mytools'], denyNativeServers: [] });
    registerCustomMcpArrays([builtin('mytools')]);
    await refreshCustomMcpProviders();
    const changed = await detectMcpDuplicates(deps, { env: {} });
    expect(changed.connections).toEqual([]);
    expect(resolveMcpDuplicateChoices(changed)).toEqual({ skipHostServers: [], denyNativeServers: [] });
  });
  it('appends custom providers that do not collide', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([config('mytools')]);

    await refreshCustomMcpProviders();

    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'mytools']);
  });

  it('refreshes every registered agent array with one duplicate-free custom provider batch', async () => {
    const claude: McpProvider[] = [builtin('cindy_browser')];
    const codex: McpProvider[] = [builtin('cindy_browser')];
    const pi: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(claude, codex, pi);
    storeMock.listCustomMcpServers.mockResolvedValue([config('one'), config('two')]);

    await refreshCustomMcpProviders();
    await refreshCustomMcpProviders();

    for (const arr of [claude, codex, pi]) {
      expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'one', 'two']);
    }
  });

  it('skips a custom MCP whose id collides with a builtin server name', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser'), builtin('cindy_helper')];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([
      config('cindy_browser'),
      config('safe_one'),
    ]);

    await refreshCustomMcpProviders();

    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'cindy_helper', 'safe_one']);
    expect(arr[0]?.toClaudeSdkConfig?.({ agentKind: 'claude-code', workingDir: '/tmp' })).toEqual({
      type: 'sdk',
    });
  });

  it('quarantines persisted ids that are unsafe as object keys', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([
      config('__proto__'),
      config('constructor'),
      config('prototype'),
      config('safe_one'),
    ]);

    await refreshCustomMcpProviders();

    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'safe_one']);
    expect(Object.getPrototypeOf({} as Record<string, unknown>)).toBe(Object.prototype);
  });

  it('quarantines a persisted native Apps collision without mutating stored configs', async () => {
    const arr: McpProvider[] = [];
    registerCustomMcpArrays(arr);
    const saved = [config('codex_apps'), config('safe_one')];
    storeMock.listCustomMcpServers.mockResolvedValue(saved);
    await refreshCustomMcpProviders();
    await refreshCustomMcpProviders();
    expect(arr.map((p) => p.name)).toEqual(['safe_one']);
    expect(saved.map((entry) => entry.id)).toEqual(['codex_apps', 'safe_one']);
  });

  it('quarantines persisted configs with invalid custom headers', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([
      { ...config('bad_header'), headers: { 'X-Feishu-Name': '中文' } },
      config('safe_one'),
    ]);

    await refreshCustomMcpProviders();

    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'safe_one']);
  });

  it('skips custom MCP servers with unreadable headers while registering healthy peers', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    const broken: CustomMcpConfig = { ...config('broken_headers'), headers: {}, headersUnreadable: true };
    storeMock.listCustomMcpServers.mockResolvedValue([
      config('healthy_one'),
      broken,
      config('healthy_two'),
    ]);

    await refreshCustomMcpProviders();
    await expect(ensureCustomMcpProvidersReady()).resolves.toBeUndefined();

    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one', 'healthy_two']);
    expect((await listRegistrableCustomMcpServers()).map((entry) => entry.id)).toEqual([
      'healthy_one',
      'healthy_two',
    ]);
    expect(() => new CustomMcpProvider(broken, () => null)).toThrow('Custom MCP header credentials are unreadable');
  });

  it('still allows ids that merely resemble a builtin name', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([config('cindy_browser_x')]);

    await refreshCustomMcpProviders();

    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'cindy_browser_x']);
  });

  it('re-evaluates collisions on every refresh instead of leaking old custom providers', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);

    storeMock.listCustomMcpServers.mockResolvedValue([config('mytools')]);
    await refreshCustomMcpProviders();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'mytools']);

    storeMock.listCustomMcpServers.mockResolvedValue([config('cindy_browser')]);
    await refreshCustomMcpProviders();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser']);
  });

  it('retries isolated unreadable MCP servers on readiness boundaries once header storage recovers while keeping healthy providers', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registerCustomMcpArrays(arr);
    const healthy = config('healthy_one');
    const unreadable = { ...config('transient_one'), headersUnreadable: true };
    const recovered = { ...config('transient_one'), headers: { Authorization: 'Bearer invalid-recovered-token' } };

    storeMock.listCustomMcpServers
      .mockResolvedValueOnce([healthy, unreadable])
      .mockResolvedValueOnce([healthy, unreadable])
      .mockResolvedValueOnce([healthy, recovered]);

    await ensureCustomMcpProvidersReady();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one']);

    await ensureCustomMcpProvidersReady();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one']);

    await ensureCustomMcpProvidersReady();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one', 'transient_one']);

    await ensureCustomMcpProvidersReady();
    expect(storeMock.listCustomMcpServers).toHaveBeenCalledTimes(3);
  });

  it('preserves healthy CustomMcpProvider instances and app-server configs across unreadable-header readiness retries', async () => {
    const clearAppServerConfigs = vi.fn();
    const registerAppServer = vi.fn();
    const resetAppServers = vi.fn();
    const healthy = { ...config('healthy_one'), headers: { 'X-Tenant': 'acme' } };
    const unreadable = { ...config('stuck_one'), headersUnreadable: true };
    const recovered = { ...config('stuck_one'), headers: { Authorization: 'Bearer invalid-recovered' } };
    const listCustomMcpServers = vi.fn<() => Promise<CustomMcpConfig[]>>()
      .mockResolvedValueOnce([healthy, unreadable])
      .mockResolvedValueOnce([healthy, unreadable])
      .mockResolvedValueOnce([healthy, recovered])
      .mockResolvedValueOnce([healthy, recovered]);
    const registry = createCustomMcpRegistry({
      listCustomMcpServers,
      readCustomMcpToken: () => null,
      createAppServerProxy: () => new McpServer({ name: 'saved-http-facade', version: '1' }),
      registerAppServer,
      resetAppServers,
      clearAppServerConfigs,
    });
    const arr: McpProvider[] = [builtin('cindy_browser')];
    registry.registerCustomMcpArrays(arr);

    await registry.ensureCustomMcpProvidersReady();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one']);
    const initialHealthyInstance = arr[1];
    expect(clearAppServerConfigs).toHaveBeenCalledTimes(1);

    await registry.ensureCustomMcpProvidersReady();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one']);
    expect(arr[1]).toBe(initialHealthyInstance);
    expect(clearAppServerConfigs).toHaveBeenCalledTimes(1);

    await registry.ensureCustomMcpProvidersReady();
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'healthy_one', 'stuck_one']);
    expect(arr[1]).toBe(initialHealthyInstance);
    expect(clearAppServerConfigs).toHaveBeenCalledTimes(2);

    await registry.refreshCustomMcpProviders();
    expect(arr[1]).not.toBe(initialHealthyInstance);
    expect(clearAppServerConfigs).toHaveBeenCalledTimes(3);
  });
});

describe('getBuiltinMcpServerNames', () => {
  it('reports builtin names only, so reserved ids track provider changes automatically', async () => {
    const arr: McpProvider[] = [builtin('cindy_browser'), builtin('cindy_ssh')];
    registerCustomMcpArrays(arr);
    storeMock.listCustomMcpServers.mockResolvedValue([config('mytools')]);
    await refreshCustomMcpProviders();

    expect(getBuiltinMcpServerNames().sort()).toEqual(['cindy_browser', 'cindy_ssh']);
  });

  it('returns nothing when no provider array is registered', () => {
    expect(getBuiltinMcpServerNames()).toEqual([]);
  });
});
