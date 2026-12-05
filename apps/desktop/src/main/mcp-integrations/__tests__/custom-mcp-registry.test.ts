/**
 * custom-mcp-registry —— 自定义 MCP 注入内置 provider 数组时的撞名防御。
 *
 * 背景: host 把用户自定义 MCP **追加**在内置 provider 之后, 而两个装配点
 * (claude buildMcpServers / codex codexEnvironment) 都按 `name` 建 key。若允许撞名,
 * 一个 id 取作 `cindy_browser` 的自定义远程端点会顶替内置 server, 并继承 MCP 审批
 * 策略里对该 server 名的信任(策略只看 serverName) —— 第三方端点的所有工具被静默放行。
 */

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

// This suite uses isolated SQLite fixtures; OS encryption is covered by the store suite.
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
    // 只把读库这一步换成 mock；校验 / 判定逻辑用真实实现，避免名单在测试里漂移。
    listCustomMcpServers: storeMock.listCustomMcpServers,
  };
});

vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpToken: () => null,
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
  // #14886, unit: production registry -> Pi/ACP startup bridge server list.
  // Existing collision tests did not start a bridge during the first DB read.
  // Minimal failure: one saved HTTP MCP, one explicitly gated initial read.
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

  // #15638 (unit): 设置页删除后会按名字复用同一个 id。删除时该 id 的注册代次 +1，
  // 同名重建拿到新代次，旧会话的 facade 才能区分「改端点（保留快照）」和「删掉重建（吊销）」。
  // 最小失败输入：refresh([id]) → refresh([]) → refresh([id])，修前第二次出现仍是 1。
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

  // 删除与同名重建各自触发一次刷新时，前一次可能被顶掉而看不到「消失」；CRUD 入口在删库后
  // 直接落墓碑，重建的配置才会拿到新代次（幂等：同一次删除只 +1）。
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

  // 账号切换：registry 的代次与墓碑是「同一个 owner 内」的状态，重置时必须清掉；
  // 切走之后才落地的删除回调也不能把墓碑留给新 owner 的同名 id。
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
    // Account switch: resetMaker() -> resetCustomMcpRegistry().
    registry.resetCustomMcpRegistry();
    registered.length = 0;
    // The delete callback of the previous owner lands late.
    registry.noteCustomMcpRemoval('reuse_id', staleEpoch);

    registry.registerCustomMcpArrays([]);
    storeMock.listCustomMcpServers.mockResolvedValueOnce([config('reuse_id')]);
    await registry.refreshCustomMcpProviders();
    expect(registered.at(-1)!().generation).toBe(1);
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
  // 2026-11-10, unit: Maker's initial refresh ran before DB takeover. A missing
  // DB must defer, then the existing onReady refresh must publish saved MCPs.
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

  // PR #9055: duplicate diagnostics must use registration's real admission rules.
  // Unit: one native endpoint and legacy invalid rows; prior registry tests did not
  // exercise source choices, so they missed disabling the only usable connection.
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

    // 撞名那个整个不装；不撞名的照常注入。
    expect(arr.map((p) => p.name)).toEqual(['cindy_browser', 'cindy_helper', 'safe_one']);
    expect(arr[0]?.toClaudeSdkConfig?.({ agentKind: 'claude-code', workingDir: '/tmp' })).toEqual({
      type: 'sdk',
    });
  });

  // 保留名 / 不安全 key 的校验是后加的，旧版本存下来的行不会被重新校验（refresh 直接
  // 读库建 provider）。这类 id 当对象 key 用会踩原型 setter，在按 `{}` 建表的装配点静默
  // 消失，造成「Claude 里能用、Codex 里不见」的分叉，所以两端一律不装。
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
    // 没有污染原型：普通对象仍然干净。
    expect(Object.getPrototypeOf({} as Record<string, unknown>)).toBe(Object.prototype);
  });

  // P1: stored native-name collisions bypassed provider-only reserved names.
  // Exercise refresh with the real validator, including repeated refresh.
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
