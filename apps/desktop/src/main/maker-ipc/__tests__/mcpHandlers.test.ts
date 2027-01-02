import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, it, expect, vi } from 'vitest';
import type { McpProvider } from '@cindy/maker-core';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { createCustomMcpServer, listCustomMcpServers, listCustomMcpRuntimeGenerations } from '../../maker-host/custom-mcp-store.desktop.js';
import { buildBotMcpCatalog } from '../../maker-host/botMcpCatalog.js';
import {
  getBuiltinMcpServerNames,
  refreshCustomMcpProviders,
  registerCustomMcpArrays,
  resetCustomMcpRegistry,
} from '../../mcp-integrations/custom-mcp-registry.desktop.js';
import type { CustomMcpConfig } from '../../../shared/customMcp.js';
import { MAKER_INVOKE } from '../channels.js';
import { createBotModelRouteReconciler } from '../botModelRouteReconciler.js';
import {
  acceptSessionRuntimeMutation, clearSessionRuntimeControlState, getSessionRuntimeControlSnapshot,
  settlePendingSessionRuntimeMutation,
} from '../sessionRuntimeControl.js';
import { createCustomMcpServerForSetup, createCustomMcpServerFromMain, registerMcpHandlers, type McpHandlerDeps } from '../mcpHandlers.js';
import { refreshCodexMcpEnvironment } from '../codexMcpRefresh.js';
import { DeferredCodexRestartService } from '../deferredCodexRestart.js';
import { CodexCredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch.js';
import { IpcHarness } from './helpers/ipcHarness.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { isCloudManagementInvocation } from '../../host-settings/managementCalls.js';

vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../host-settings/managementCalls.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../host-settings/managementCalls.js')>()),
  isCloudManagementInvocation: vi.fn(() => false),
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

vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomMcpToken: () => null,
  readCustomMcpTokenCommitted: () => null,
  releaseCommittedCustomMcpTokenOverrides: () => {},
  resolvePendingCustomMcpTokens: () => {},
  customMcpOAuthStorage: () => ({ read: () => '', write: vi.fn() }),
}));

const CREATE_SQL = `
  CREATE TABLE custom_mcp_servers (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, transport TEXT NOT NULL, url TEXT NOT NULL,
    headers TEXT NOT NULL DEFAULT '{}',
    stdio TEXT, sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_custom_mcp_servers_sort_order ON custom_mcp_servers (sort_order);
`;

const validConfig: CustomMcpConfig = {
  id: 'mytools',
  name: 'My Tools',
  transport: 'http',
  url: 'https://example.com/mcp',
  headers: {},
};

let raw: Database.Database | null = null;
let client: DbClient | null = null;

function mountDb(): void {
  const dbHandle = new Database(':memory:');
  dbHandle.exec(CREATE_SQL);
  raw = dbHandle;
  client = {
    query: async () => [],
    queryOne: async () => undefined,
    exec: async (sql, params = []) => dbHandle.prepare(sql).run(...params),
    tx: async () => {
      throw new Error('tx not used');
    },
    drizzle: drizzle(dbHandle, { schema }),
    vecAvailable: false,
    dispose: async () => {},
  };
  setCurrentDbClient(client, 'test-user');
}

function makeDeps(over: Partial<McpHandlerDeps> = {}): McpHandlerDeps {
  return {
    listMcpServers: vi.fn(async () => []),
    resolveBotContext: vi.fn(async () => ({ agentKind: 'claude-code' as const })),
    refreshProviders: vi.fn(async () => {}),
    broadcastChanged: vi.fn(() => {}),
    invalidateCodex: vi.fn(async () => {}),
    ...over,
  };
}

afterEach(() => {
  vi.mocked(assertTrustedAppRendererEvent).mockReset();
  vi.mocked(isCloudManagementInvocation).mockReturnValue(false);
  resetCustomMcpRegistry();
  if (client) clearCurrentDbClient(client);
  raw?.close();
  client = null;
  raw = null;
});

describe('mcp:custom:* CRUD handlers', () => {
  it('only authorizes from a trusted local renderer and refreshes tools on success', async () => {
    const harness = new IpcHarness();
    const authorizeMcp = vi.fn(async () => {});
    const deps = makeDeps({ authorizeMcp });
    registerMcpHandlers(harness, deps);
    const { id, url, transport } = validConfig;
    const input = { id, url, transport };
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('PERMISSION_DENIED'); });
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_AUTHORIZE, input)).rejects.toThrow('PERMISSION_DENIED');
    expect(authorizeMcp).not.toHaveBeenCalled();
    expect(await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_AUTHORIZE, input)).toBe(true);
    expect(authorizeMcp).toHaveBeenCalledOnce();
    expect(deps.refreshProviders).toHaveBeenCalledOnce();
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });
  it('rejects untrusted duplicate reads and writes before accessing preferences', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listDuplicates: vi.fn(), chooseDuplicate: vi.fn() });
    registerMcpHandlers(harness, deps);
    vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw new Error('[PERMISSION_DENIED]'); });
    await expect(harness.invoke(MAKER_INVOKE.MCP_DUPLICATES_LIST)).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(harness.invoke(MAKER_INVOKE.MCP_DUPLICATES_CHOOSE, { id: 'a'.repeat(64), choice: 'claude' })).rejects.toThrow(/PERMISSION_DENIED/);
    expect(deps.listDuplicates).not.toHaveBeenCalled();
    expect(deps.chooseDuplicate).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });
  it('validates duplicate choices and reports configuration drift without broadcasting success', async () => {
    const harness = new IpcHarness();
    const chooseDuplicate = vi.fn(async () => true);
    const deps = makeDeps({ chooseDuplicate, listDuplicates: async () => ({ connections: [], complete: true }) });
    registerMcpHandlers(harness, deps);
    expect(await harness.invoke(MAKER_INVOKE.MCP_DUPLICATES_LIST)).toEqual({ connections: [], complete: true });
    await expect(harness.invoke(MAKER_INVOKE.MCP_DUPLICATES_CHOOSE, { id: '../config', choice: 'cindy' })).rejects.toThrow(/INVALID_PARAMS/);
    expect(chooseDuplicate).not.toHaveBeenCalled();
    const input = { id: 'a'.repeat(64), choice: 'claude' };
    expect(await harness.invoke(MAKER_INVOKE.MCP_DUPLICATES_CHOOSE, input)).toEqual({ ok: true });
    expect(chooseDuplicate).toHaveBeenCalledWith(input.id, 'claude');
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
    chooseDuplicate.mockResolvedValue(false);
    await expect(harness.invoke(MAKER_INVOKE.MCP_DUPLICATES_CHOOSE, input)).rejects.toThrow(/NOT_FOUND/);
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });
  it('only attaches temporary initialization issues to the settings list', async () => {
    mountDb();
    await createCustomMcpServer(validConfig);
    const harness = new IpcHarness();
    const issue = { category: 'oauth', httpStatus: 401 } as const;
    registerMcpHandlers(harness, makeDeps({ readInitializeIssue: id => id === validConfig.id ? issue : undefined }));
    expect(await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST)).toEqual({
      servers: [{ ...validConfig, initializeIssue: issue }],
    });
    expect(await listCustomMcpServers()).toEqual([validConfig]);
    expect(await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, { agentKind: 'codex' })).toEqual({
      agentKind: 'codex', servers: [{ ...validConfig, available: false }],
    });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)(
    'projects registered MCP availability for %s while preserving the configuration list',
    async (agentKind) => {
      mountDb();
      const configs: CustomMcpConfig[] = [
        validConfig,
        { ...validConfig, id: 'events', transport: 'sse' },
        { ...validConfig, id: 'public-http', url: 'http://example.test/mcp' },
        { ...validConfig, id: 'local-http', url: 'http://localhost:4321/mcp' },
        { ...validConfig, id: 'cindy_memory' },
        { ...validConfig, id: '__proto__' },
        { ...validConfig, id: 'bad-headers', headers: { 'X-Test': 'line\nbreak' } },
      ];
      for (const config of configs) {
        raw!.prepare(`INSERT INTO custom_mcp_servers
          (id, name, transport, url, headers, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)`)
          .run(config.id, config.name, config.transport, config.url, JSON.stringify(config.headers));
      }
      const providers: McpProvider[] = [{ name: 'cindy_memory' }];
      registerCustomMcpArrays(providers);
      await refreshCustomMcpProviders();
      const deps = makeDeps({
        listMcpServers: vi.fn(async (context) => buildBotMcpCatalog({
          ...context, providers, builtinNames: getBuiltinMcpServerNames(),
          customServers: await listCustomMcpRuntimeGenerations(),
        })),
      });
      const harness = new IpcHarness();
      registerMcpHandlers(harness, deps);
      const rawList = await listCustomMcpServers();
      expect(await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST)).toEqual({ servers: rawList });
      expect(deps.listMcpServers).not.toHaveBeenCalled();

      const result = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, { agentKind });
      expect(deps.listMcpServers).toHaveBeenCalledWith({ agentKind });
      expect(result).toEqual({ agentKind, servers: rawList.map((server) => ({
        ...server, available: ['mytools', 'local-http', 'events', 'public-http'].includes(server.id),
      })) });
    },
  );

  it('uses the canonical next-turn route instead of the renderer hint', async () => {
    mountDb();
    const harness = new IpcHarness();
    const chain = [{ harness: 'claude' as const, model: 'claude-x', providerId: null, effort: '', fastMode: false }];
    const deps = makeDeps({ resolveBotContext: vi.fn(async () => ({ agentKind: 'codex' as const })) });
    registerMcpHandlers(harness, deps);
    expect(await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, {
      agentKind: 'claude-code', botSessionId: 'canonical', modelChain: chain,
    })).toEqual({ agentKind: 'codex', servers: [] });
    expect(deps.resolveBotContext).toHaveBeenCalledWith('canonical', chain);
    expect(deps.listMcpServers).toHaveBeenCalledWith({ agentKind: 'codex' });
    expect(deps.refreshProviders).not.toHaveBeenCalled();
  });

  it.each(['acp', 'codex'] as const)('accepts a legacy chain with %s first and returns its skill engine', async (first) => {
    mountDb();
    const ipc = new IpcHarness();
    const acp = { harness: 'acp', model: 'plugin-model', providerId: 'acp-plugin:example:engine', effort: '', fastMode: false };
    const codex = { ...acp, harness: 'codex', providerId: null };
    const chain = first === 'acp' ? [acp, codex] : [codex, acp];
    const deps = makeDeps({ resolveBotContext: vi.fn(async () => ({ agentKind: first })) });
    registerMcpHandlers(ipc, deps);
    expect(await ipc.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, {
      agentKind: 'acp', botSessionId: 'canonical', modelChain: chain,
    })).toEqual(first === 'acp'
      ? { agentKind: 'pi', engineKind: 'acp', servers: [] }
      : { agentKind: 'codex', servers: [] });
    expect(deps.resolveBotContext).toHaveBeenCalledWith('canonical', chain);
    expect(deps.listMcpServers).toHaveBeenCalledWith({ agentKind: first === 'acp' ? 'pi' : 'codex' });
  });

  it('uses local Pi discovery for shared skills when the canonical ACP engine is on another device', async () => {
    mountDb();
    const ipc = new IpcHarness();
    const deps = makeDeps({ resolveBotContext: async () => ({ agentKind: 'acp', agentDeviceId: 'other-computer' }) });
    registerMcpHandlers(ipc, deps);
    expect(await ipc.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, {
      agentKind: 'acp', botSessionId: 'canonical',
      modelChain: [{ harness: 'codex', model: 'saved', providerId: null, effort: '', fastMode: false }],
    })).toEqual({ agentKind: 'pi', servers: [] });
  });

  it('does not fall back to a renderer hint for a missing canonical task', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({ resolveBotContext: vi.fn(async () => null) });
    registerMcpHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, {
      agentKind: 'claude-code', botSessionId: 'other-task',
    })).rejects.toThrow(/NOT_FOUND/);
    expect(deps.listMcpServers).not.toHaveBeenCalled();
  });

  it('keeps the local ACP catalog after a switch settles and the default chain becomes empty', async ({ onTestFinished }) => {
    mountDb();
    const harness = new IpcHarness();
    const sessionId = 'canonical';
    onTestFinished(() => clearSessionRuntimeControlState(sessionId));
    const profile = { agentKind: 'acp', model: 'plugin-model', providerId: 'acp-plugin:example:engine', effort: null, fastMode: false } as const;
    const generation = acceptSessionRuntimeMutation({ sessionId, source: 'agent', profile, deferred: true });
    const apply = vi.fn();
    const reconcile = createBotModelRouteReconciler({
      ownerEpoch: () => 'owner',
      read: async (id) => {
        if (id !== sessionId) return null;
        const { pending, effectiveOverride } = getSessionRuntimeControlSnapshot(id);
        return {
          chain: [], followsCindyDefault: true,
          current: pending ? { ...profile, agentKind: 'pi' } : profile,
          hasRuntimeOverride: !!(pending || effectiveOverride),
          next: pending?.profile ?? effectiveOverride ?? undefined,
        };
      },
      apply,
    });
    const deps = makeDeps({ resolveBotContext: (id, chain) => reconcile.preview(id, chain, 'mcp-catalog') });
    registerMcpHandlers(harness, deps);
    const list = () => harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, { agentKind: 'codex', botSessionId: sessionId });
    const catalog = { agentKind: 'pi', engineKind: 'acp', servers: [] };
    await expect(list()).resolves.toEqual(catalog);
    expect(settlePendingSessionRuntimeMutation(sessionId, generation)).toBe(true);
    expect(getSessionRuntimeControlSnapshot(sessionId)).toMatchObject({ pending: null, effectiveOverride: null });
    await expect(list()).resolves.toEqual(catalog);
    await expect(list()).resolves.toEqual(catalog);
    expect(deps.listMcpServers).toHaveBeenCalledTimes(3);
    expect(deps.listMcpServers).toHaveBeenCalledWith({ agentKind: 'pi' });
    await expect(reconcile.preview(sessionId)).resolves.toBeNull();
    await expect(reconcile(sessionId)).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('evaluates the trusted SSH target for %s capability settings', async (agentKind) => {
    mountDb();
    await createCustomMcpServer(validConfig);
    const providers: McpProvider[] = [];
    registerCustomMcpArrays(providers);
    await refreshCustomMcpProviders();
    const deps = makeDeps({
      resolveBotContext: vi.fn(async () => ({ agentKind, remoteHostId: 'ssh-host' })),
      listMcpServers: vi.fn(async (context) => buildBotMcpCatalog({
        ...context, providers, builtinNames: getBuiltinMcpServerNames(),
        customServers: await listCustomMcpRuntimeGenerations(),
      })),
    });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    const result = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, {
      agentKind: 'claude-code', botSessionId: 'canonical',
    });
    expect(deps.listMcpServers).toHaveBeenCalledWith({ agentKind, remoteHostId: 'ssh-host' });
    expect(result).toEqual({ agentKind, servers: [expect.objectContaining({ id: 'mytools', available: true })] });
  });

  it.each([null, {}, { agentKind: 'unknown' },
    { agentKind: 'codex', modelChain: [] },
    { agentKind: 'codex', botSessionId: 'canonical', modelChain: [{ harness: 'unknown', model: 'x', providerId: null, effort: '', fastMode: false }] },
    { agentKind: 'acp', botSessionId: 'canonical', modelChain: [{ harness: 'acp', model: 'x', providerId: null, effort: '', fastMode: false }] },
  ])('rejects an invalid catalog context: %j', async (context) => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerMcpHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, context)).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.listMcpServers).not.toHaveBeenCalled();
  });

  it('lists empty initially', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerMcpHandlers(harness, makeDeps());
    const res = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST);
    expect(res).toEqual({ servers: [] });
  });

  it('creates a valid server, persists it, refreshes + broadcasts', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerMcpHandlers(harness, deps);

    const res = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    expect(res).toEqual({ ok: true });
    expect(await listCustomMcpServers()).toHaveLength(1);
    expect(deps.refreshProviders).toHaveBeenCalledOnce();
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
    expect(deps.invalidateCodex).toHaveBeenCalledOnce();
  });

  it('rejects native Apps collisions on create and update before side effects', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerMcpHandlers(harness, deps);
    for (const channel of [MAKER_INVOKE.MCP_CUSTOM_CREATE, MAKER_INVOKE.MCP_CUSTOM_UPDATE]) {
      await expect(harness.invoke(channel, { ...validConfig, id: 'codex_apps' })).rejects.toThrow(/reserved/);
    }
    expect(await listCustomMcpServers()).toEqual([]);
    expect(deps.refreshProviders).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
    expect(deps.invalidateCodex).not.toHaveBeenCalled();
  });

  it('a failing invalidateCodex does not fail the CRUD (best-effort)', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      invalidateCodex: vi.fn(async () => {
        throw new Error('busy codex session');
      }),
    });
    registerMcpHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig)).resolves.toEqual({
      ok: true,
    });
    expect(await listCustomMcpServers()).toHaveLength(1);
    expect(deps.invalidateCodex).toHaveBeenCalledOnce();
  });

  it('retains persisted MCP edits during a control RPC and refreshes the latest config before next start', async () => {
    mountDb();
    let rpcBusy = true;
    let bridgeConfig: CustomMcpConfig[] = [];
    const shutdown = vi.fn(async () => { bridgeConfig = await listCustomMcpServers(); });
    const restart = async (refresh: () => Promise<void>) => {
      if (rpcBusy) throw new CodexCredentialModeSwitchBusyError([]);
      await refresh();
    };
    const deferred = new DeferredCodexRestartService({
      hasBusyLocalCodexSession: () => false,
      listLocalCodexSessionIds: () => [],
      restart: (applyRuntime) => restart(async () => {
        if (await applyRuntime()) await shutdown();
      }),
    });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, makeDeps({
      invalidateCodex: async () => {
        await refreshCodexMcpEnvironment({
          restartCodex: restart,
          shutdownCodexEnvironment: shutdown,
          onDeferred: () => deferred.schedule('Custom MCP configuration changed'),
        });
      },
    }));
    try {
      await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
      const updated = { ...validConfig, url: 'https://updated.example.com/mcp' };
      await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, updated);
      expect(await listCustomMcpServers()).toEqual([expect.objectContaining(updated)]);
      await deferred.flushBeforeLocalCodexSessionStart();
      expect(deferred.isPending()).toBe(true);
      expect(shutdown).not.toHaveBeenCalled();
      expect(bridgeConfig).toEqual([]);

      rpcBusy = false;
      await deferred.flushBeforeLocalCodexSessionStart();
      expect(deferred.isPending()).toBe(false);
      expect(shutdown).toHaveBeenCalledOnce();
      expect(bridgeConfig).toEqual([expect.objectContaining(updated)]);
    } finally {
      deferred.clear();
    }
  });

  it('rejects invalid config (bad url) with INVALID_PARAMS and does not write', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerMcpHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, { ...validConfig, url: 'ftp://x' }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(await listCustomMcpServers()).toEqual([]);
    expect(deps.refreshProviders).not.toHaveBeenCalled();
  });

  it('rejects duplicate id with ALREADY_EXISTS', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerMcpHandlers(harness, makeDeps());
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    await expect(
      harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig),
    ).rejects.toThrow(/ALREADY_EXISTS/);
  });

  it('update on missing row rejects NOT_FOUND', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerMcpHandlers(harness, makeDeps());
    await expect(
      harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, { ...validConfig, id: 'ghost' }),
    ).rejects.toThrow(/NOT_FOUND/);
  });

  it('delete is idempotent and broadcasts', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    const res = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DELETE, 'mytools');
    expect(res).toEqual({ ok: true });
    expect(await listCustomMcpServers()).toEqual([]);
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DELETE, 'mytools')).resolves.toEqual({
      ok: true,
    });
  });

  it('rejects empty mcpId on delete', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerMcpHandlers(harness, makeDeps());
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DELETE, '')).rejects.toThrow(
      /INVALID_PARAMS/,
    );
  });
});

describe('mcp:custom OAuth disconnect and state', () => {
  it('disconnects OAuth from a trusted renderer without deleting the server configuration', async () => {
    mountDb();
    await createCustomMcpServer(validConfig);
    const before = await listCustomMcpServers();
    const forgetMcpOAuth = vi.fn();
    const deps = makeDeps({ forgetMcpOAuth });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);

    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => {
      throw new Error('PERMISSION_DENIED');
    });
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DISCONNECT, 'mytools')).rejects.toThrow('PERMISSION_DENIED');
    expect(forgetMcpOAuth).not.toHaveBeenCalled();

    for (const bad of [undefined, '', 'UPPER', '../escape', 'a'.repeat(41)]) {
      await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DISCONNECT, bad)).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(forgetMcpOAuth).not.toHaveBeenCalled();

    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DISCONNECT, 'mytools')).resolves.toBe(true);
    expect(forgetMcpOAuth).toHaveBeenCalledExactlyOnceWith('mytools');
    expect(deps.refreshProviders).toHaveBeenCalledOnce();
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
    expect(deps.invalidateCodex).toHaveBeenCalledOnce();
    expect(await listCustomMcpServers()).toEqual(before);
  });

  it('rejects and skips refresh when disconnect cleanup fails', async () => {
    mountDb();
    await createCustomMcpServer(validConfig);
    const deps = makeDeps({
      forgetMcpOAuth: vi.fn(() => {
        throw new Error('storage failed');
      }),
    });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DISCONNECT, 'mytools')).rejects.toThrow('storage failed');
    expect(deps.refreshProviders).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('reports needs_relogin in the custom MCP list', async () => {
    mountDb();
    await createCustomMcpServer(validConfig);
    const harness = new IpcHarness();
    registerMcpHandlers(harness, makeDeps({
      oauthState: (config) => (config.id === 'mytools' ? 'needs_relogin' : undefined),
    }));
    expect(await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST)).toEqual({
      servers: [{ ...validConfig, oauthState: 'needs_relogin' }],
    });
  });

  it('lists unreadable MCP servers without OAuth state, keeps healthy peers available, and supports rename, header recovery, and delete', async () => {
    mountDb();
    await createCustomMcpServer({ ...validConfig, id: 'good_one', name: 'Good One' }, 100);
    await createCustomMcpServer({ ...validConfig, id: 'broken_one', name: 'Broken One' }, 101);
    await createCustomMcpServer({ ...validConfig, id: 'good_two', name: 'Good Two' }, 102);
    const corruptCipher = 'safe-storage:v1:not-json-at-all';
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?').run(corruptCipher, 'broken_one');

    const providers: McpProvider[] = [];
    registerCustomMcpArrays(providers);
    await refreshCustomMcpProviders();

    const harness = new IpcHarness();
    const oauthState = vi.fn((config: CustomMcpConfig) => (config.headers.Authorization ? undefined : 'available' as const));
    registerMcpHandlers(harness, makeDeps({
      oauthState,
      refreshProviders: refreshCustomMcpProviders,
      listMcpServers: vi.fn(async ({ agentKind }) => buildBotMcpCatalog({
        agentKind,
        providers,
        builtinNames: getBuiltinMcpServerNames(),
        customServers: await listCustomMcpRuntimeGenerations(),
      })),
    }));

    const listed = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST) as { servers: Array<CustomMcpConfig & { oauthState?: string }> };
    expect(listed.servers).toEqual([
      { ...validConfig, id: 'good_one', name: 'Good One', oauthState: 'available' },
      { ...validConfig, id: 'broken_one', name: 'Broken One', headers: {}, headersUnreadable: true },
      { ...validConfig, id: 'good_two', name: 'Good Two', oauthState: 'available' },
    ]);
    expect(oauthState).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'broken_one' }));

    const forBot = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST, { agentKind: 'claude-code' }) as { servers: Array<CustomMcpConfig & { available?: boolean }> };
    expect(forBot.servers.map((entry) => ({ id: entry.id, available: entry.available, headersUnreadable: entry.headersUnreadable }))).toEqual([
      { id: 'good_one', available: true, headersUnreadable: undefined },
      { id: 'broken_one', available: false, headersUnreadable: true },
      { id: 'good_two', available: true, headersUnreadable: undefined },
    ]);

    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, {
      ...validConfig,
      id: 'broken_one',
      name: 'Broken Renamed',
      headers: {},
      headersUnreadable: true,
    });
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get('broken_one'))
      .toEqual({ headers: corruptCipher });
    expect(providers.map((p) => p.name)).toEqual(['good_one', 'good_two']);

    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, {
      ...validConfig,
      id: 'broken_one',
      name: 'Broken Recovered',
      headers: { Authorization: 'Bearer invalid-fixed-token' },
    });
    expect(providers.map((p) => p.name)).toEqual(['good_one', 'broken_one', 'good_two']);

    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?').run(corruptCipher, 'broken_one');
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_DELETE, 'broken_one');
    expect((await listCustomMcpServers()).map((entry) => entry.id)).toEqual(['good_one', 'good_two']);
  });
});

describe('MCP token update ownership', () => {
  it('applies token mutations inside the update before refresh and after validation', async () => {
    mountDb();
    const order: string[] = [];
    const mutation = {
      write: vi.fn((token: string) => { order.push(`write:${token}`); return { commit: () => {}, release: () => {}, rollback: () => {} }; }),
      remove: vi.fn(() => { order.push('remove'); return { commit: () => {}, release: () => {}, rollback: () => {} }; }),
    };
    const deps = makeDeps({
      captureMcpTokenMutation: vi.fn(() => mutation),
      refreshProviders: vi.fn(async () => { order.push('refresh'); }),
    });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    order.length = 0;
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, { ...validConfig, name: 'Renamed' }, { clearToken: true });
    expect(deps.captureMcpTokenMutation).toHaveBeenCalledWith(validConfig.id, expect.any(String));
    expect(order).toEqual(['remove', 'refresh']);
    order.length = 0;
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, { ...validConfig, name: 'Again' }, { token: ' new-token ' });
    expect(mutation.write).toHaveBeenCalledWith('new-token');
    expect(order).toEqual(['write:new-token', 'refresh']);
  });

  it('rejects invalid or unauthorized token updates before writing the configuration', async () => {
    mountDb();
    const deps = makeDeps({ captureMcpTokenMutation: vi.fn(() => null) });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    vi.mocked(deps.refreshProviders).mockClear();
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE,
      { ...validConfig, name: 'Changed' }, { clearToken: true })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(deps.refreshProviders).not.toHaveBeenCalled();
    expect((await listCustomMcpServers())[0]?.name).toBe('My Tools');
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE,
      { ...validConfig, name: 'Changed' }, { token: 42 })).rejects.toThrow(/INVALID_PARAMS/);
  });

  it('requires a trusted renderer for token updates and forbids tokens on stdio rows', async () => {
    mountDb();
    const mutation = {
      write: vi.fn(() => ({ commit: () => {}, release: () => {}, rollback: () => {} })),
      remove: vi.fn(() => ({ commit: () => {}, release: () => {}, rollback: () => {} })),
    };
    const deps = makeDeps({ captureMcpTokenMutation: vi.fn(() => mutation) });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    const stdio = {
      ...validConfig, id: 'local', transport: 'stdio' as const, url: '',
      stdio: { command: 'node', args: [], env: {} },
    };
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, stdio);
    vi.mocked(assertTrustedAppRendererEvent).mockImplementationOnce(() => { throw new Error('PERMISSION_DENIED'); });
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE,
      { ...validConfig, name: 'Changed' }, { clearToken: true })).rejects.toThrow('PERMISSION_DENIED');
    expect(mutation.remove).not.toHaveBeenCalled();
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE,
      { ...stdio, name: 'Changed' }, { token: 'stdio-token' })).rejects.toThrow(/INVALID_PARAMS/);
    expect(mutation.write).not.toHaveBeenCalled();
    expect((await listCustomMcpServers()).find(entry => entry.id === stdio.id)?.name).toBe('My Tools');
  });

  it('aborts the configuration update when the token mutation fails', async () => {
    mountDb();
    const deps = makeDeps({
      captureMcpTokenMutation: vi.fn(() => ({ write: () => null, remove: () => null })),
      refreshProviders: vi.fn(async () => {}),
    });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    vi.mocked(deps.refreshProviders).mockClear();
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE,
      { ...validConfig, name: 'Changed' }, { clearToken: true })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(deps.refreshProviders).not.toHaveBeenCalled();
    expect((await listCustomMcpServers())[0]?.name).toBe('My Tools');
  });

  it('blocks config-only updates while token promotion is pending', async () => {
    mountDb();
    const mutation = {
      write: vi.fn(() => ({ commit: () => {}, release: () => {}, rollback: () => {} })),
      remove: vi.fn(() => ({ commit: () => {}, release: () => {}, rollback: () => {} })),
    };
    const hasPendingMcpToken = vi.fn(() => true);
    const deps = makeDeps({ captureMcpTokenMutation: vi.fn(() => mutation), hasPendingMcpToken });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, { ...validConfig, name: 'Header only' }))
      .rejects.toThrow(/PRECONDITION_FAILED/);
    expect((await listCustomMcpServers())[0]?.name).toBe('My Tools');
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, { ...validConfig, name: 'Token update' }, { token: 'new-token' });
    expect(mutation.write).toHaveBeenCalledWith('new-token');
    expect((await listCustomMcpServers())[0]?.name).toBe('Token update');
  });

  it('restores the previous token when the database write fails after token mutation', async () => {
    mountDb();
    const rollback = vi.fn();
    const commit = vi.fn();
    const deps = makeDeps({
      captureMcpTokenMutation: vi.fn(() => ({
        write: () => ({ commit, release: () => {}, rollback }),
        remove: () => ({ commit, release: () => {}, rollback }),
      })),
      refreshProviders: vi.fn(async () => {}),
    });
    const harness = new IpcHarness();
    registerMcpHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, validConfig);
    vi.mocked(deps.refreshProviders).mockClear();
    raw!.exec("CREATE TRIGGER reject_mcp_update BEFORE UPDATE ON custom_mcp_servers BEGIN SELECT RAISE(ABORT, 'update rejected'); END;");
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE,
      { ...validConfig, name: 'Changed' }, { clearToken: true })).rejects.toThrow('update rejected');
    expect(rollback).toHaveBeenCalledOnce();
    expect(deps.refreshProviders).not.toHaveBeenCalled();
  });
});

describe('MCP setup creation receipt', () => {
  it.each([
    ['false', 'ok', 'failed', null],
    ['throw', 'ok', 'failed', null],
    ['saved', 'known', 'saved', 'PERMISSION_DENIED'],
    ['saved', 'unknown', 'saved', 'INTERNAL'],
    ['false', 'known', 'failed', 'PERMISSION_DENIED'],
    ['none', 'ok', 'not-requested', null],
  ] as const)('separates token %s and refresh %s without disclosing exceptions', async (tokenMode, refreshMode, tokenResult, refreshError) => {
    mountDb();
    const writer = vi.fn(() => {
      if (tokenMode === 'throw') throw new Error('fake-secret writer exception');
      return tokenMode === 'saved';
    });
    const deps = makeDeps({
      storeMcpToken: writer,
      refreshProviders: vi.fn(async () => {
        if (refreshMode === 'known') throw Object.assign(new Error('fake-secret refresh'), { code: 'PERMISSION_DENIED' });
        if (refreshMode === 'unknown') throw new Error('fake-secret unknown refresh');
      }),
    });
    registerMcpHandlers(new IpcHarness(), deps);
    const receipt = await createCustomMcpServerForSetup(validConfig, tokenMode === 'none' ? null : 'fake-token');
    expect(receipt).toEqual({ configurationSaved: true, token: tokenResult, refreshError });
    expect(JSON.stringify(receipt)).not.toContain('fake-secret');
    expect(await listCustomMcpServers()).toHaveLength(1);
    expect(writer).toHaveBeenCalledTimes(tokenMode === 'none' ? 0 : 1);
    expect(deps.refreshProviders).toHaveBeenCalledOnce();
  });

  it('rejects configuration failures before writing a token or reporting saved', async () => {
    mountDb();
    const deps = makeDeps({ storeMcpToken: vi.fn(() => true) });
    registerMcpHandlers(new IpcHarness(), deps);
    await expect(createCustomMcpServerForSetup({ ...validConfig, url: 'ftp://invalid' }, 'fake-token')).rejects.toThrow(/INVALID_PARAMS/);
    raw!.exec("CREATE TRIGGER reject_mcp_insert BEFORE INSERT ON custom_mcp_servers BEGIN SELECT RAISE(ABORT, 'fake insert failure'); END;");
    await expect(createCustomMcpServerForSetup(validConfig, 'fake-token')).rejects.toThrow('fake insert failure');
    expect(await listCustomMcpServers()).toEqual([]);
    expect(deps.storeMcpToken).not.toHaveBeenCalled();
    expect(deps.refreshProviders).not.toHaveBeenCalled();
  });

  it('keeps the legacy Main void and public IPC ok contracts and public refresh rejection', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerMcpHandlers(harness, deps);
    await expect(createCustomMcpServerFromMain(validConfig, null)).resolves.toBeUndefined();
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, { ...validConfig, id: 'public-copy' })).resolves.toEqual({ ok: true });
    vi.mocked(deps.refreshProviders).mockRejectedValueOnce(new Error('fake public refresh failure'));
    await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, { ...validConfig, id: 'public-failure' })).rejects.toThrow('fake public refresh failure');
    expect(await listCustomMcpServers()).toHaveLength(3);
  });
});

it('lets the cloud-management adapter read the catalog without a renderer sender', async () => {
  mountDb();
  const harness = new IpcHarness();
  const deps = makeDeps();
  registerMcpHandlers(harness, deps);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
  vi.mocked(isCloudManagementInvocation).mockReturnValue(true);
  await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST)).resolves.toMatchObject({ servers: [] });
  vi.mocked(isCloudManagementInvocation).mockReturnValue(false);
  await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST)).rejects.toThrow('PERMISSION_DENIED');
});

it('leaves local stdio rows out of the cloud-management catalog', async () => {
  mountDb();
  const harness = new IpcHarness();
  const deps = makeDeps();
  registerMcpHandlers(harness, deps);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => {});
  await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, { ...validConfig, id: 'local-command', transport: 'stdio', url: '',
    stdio: { command: 'node', args: [], env: {} } });
  await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, { ...validConfig, id: 'remote-endpoint' });

  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
  vi.mocked(isCloudManagementInvocation).mockReturnValue(true);
  const cloud = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST) as {
    servers: Array<{ id: string; url: string }>;
  };
  expect(cloud.servers.map((server) => server.id)).toEqual(['remote-endpoint']);
  for (const server of cloud.servers) expect(() => new URL(server.url)).not.toThrow();

  vi.mocked(isCloudManagementInvocation).mockReturnValue(false);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => {});
  const local = await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST) as { servers: Array<{ id: string }> };
  expect(local.servers.map((server) => server.id).sort())
    .toEqual(['local-command', 'remote-endpoint']);
});

it('does not hand decrypted local command credentials to an untrusted sender', async () => {
  mountDb();
  const harness = new IpcHarness();
  const deps = makeDeps();
  registerMcpHandlers(harness, deps);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => {});
  await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, { ...validConfig, id: 'secret-local', transport: 'stdio', url: '',
    stdio: { command: 'node', args: ['--token', 'sk-live-123'], env: { API_KEY: 'sk-live-123' } } });
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
  await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_LIST)).rejects.toThrow('PERMISSION_DENIED');
});

it('requires a trusted Desktop form for local command creation and updates', async () => {
  mountDb();
  const harness = new IpcHarness();
  const deps = makeDeps();
  registerMcpHandlers(harness, deps);
  const config = { ...validConfig, transport: 'stdio', url: '',
    stdio: { command: 'node', args: [], env: {} } };
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
  await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, config)).rejects.toThrow('PERMISSION_DENIED');
  expect(await listCustomMcpServers()).toEqual([]);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => {});
  await harness.invoke(MAKER_INVOKE.MCP_CUSTOM_CREATE, config);
  expect(await listCustomMcpServers()).toEqual([config]);
  vi.mocked(assertTrustedAppRendererEvent).mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
  await expect(harness.invoke(MAKER_INVOKE.MCP_CUSTOM_UPDATE, { ...config, name: 'changed' })).rejects.toThrow('PERMISSION_DENIED');
  expect(await listCustomMcpServers()).toEqual([config]);
});
