import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureUserDataDir } from '../../userDataPath.js';
import { configureOwnerContext } from '../../ownerContext.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { PluginRegistry } from '../../maker-host/plugins/plugin-registry';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createLiziMcpProviders, getLiziMcpSessionContext, type LiziMcpProvider } from '@cindy/mcps';
import { createOrcaWorkerBridgeMcpProvider } from '@cindy/orca-workflow';

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/cindy-pi-environment-test') },
}));
vi.mock('../custom-mcp-registry.desktop.js', () => ({ ensureCustomMcpProvidersReady: async () => {} }));

import type { Logger, McpProvider } from '@cindy/maker-core';
import { createPluginRegistry } from '../../maker-host/plugins/index.js';
import { gateBuiltinMcpProviders } from '../provider-gate.js';
import { registerPluginEnableHandlers } from '../../maker-ipc/pluginEnableHandlers.js';
import { refreshCodexMcpEnvironment } from '../../maker-ipc/codexMcpRefresh.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { IpcHarness } from '../../maker-ipc/__tests__/helpers/ipcHarness.js';
import { CustomMcpProvider } from '../custom-mcp-provider.js';
import { buildBotMcpCatalog } from '../../maker-host/botMcpCatalog.js';
import { readAgentCapabilityCatalog, RUNTIME_MCP_NAMES_KEY } from '../../maker-host/agentCapabilityCatalog.js';
import {
  CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY,
  CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY,
} from '../codexBuiltinToolPolicy.js';
import { CINDY_MAKE_VENDOR_OPTION_KEY } from '../../../shared/cindyMakeSession.js';
import { BOT_IM_CHANNELS_VENDOR_KEY } from '../../../shared/botImConnection.js';
import type { CodexHttpBridge } from '../codexHttpBridge.js';
import { createPiEnvironment } from '../piEnvironment.js';
import {
  getPiExtraSpawnConfig,
  invalidatePiEnvironment,
  shutdownPiEnvironment,
} from '../piEnvironment.desktop.js';
import { startCodexHttpBridge, withMcpRouteIdentity } from '../codexHttpBridge.desktop.js';
import { countLiveBridgeMcpSessions } from '../codexHttpBridge.desktop.js';

function noopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function recordingLogger(): {
  logger: Logger;
  entries: Array<{ message: string; ctx?: Record<string, unknown> }>;
} {
  const entries: Array<{ message: string; ctx?: Record<string, unknown> }> = [];
  const record = (message: string, ctx?: Record<string, unknown>): void => {
    entries.push({ message, ...(ctx ? { ctx } : {}) });
  };
  const logger: Logger = {
    trace: record,
    debug: record,
    info: record,
    warn: record,
    error: record,
    fatal: record,
    child() {
      return logger;
    },
  };
  return { logger, entries };
}

function createTestServer(name: string): McpServer {
  const server = new McpServer({ name, version: '1.0.0' });
  server.tool('current_session', 'Return the active lizi MCP session id.', {}, async () => ({
    content: [
      { type: 'text' as const, text: getLiziMcpSessionContext()?.sessionId ?? 'no-session' },
    ],
  }));
  server.tool(
    'current_instance',
    'Return the active runtime session instance id.',
    {},
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: getLiziMcpSessionContext()?.sessionInstanceId ?? 'no-instance',
        },
      ],
    }),
  );
  server.tool(
    'current_remote_host',
    'Return the SSH host of the active Session, or local.',
    {},
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: getLiziMcpSessionContext()?.remoteHostId ?? 'local',
        },
      ],
    }),
  );
  server.tool(
    'current_memory_scope',
    'Return the active Maker Memory scope key.',
    {},
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: getLiziMcpSessionContext()?.memoryScopeKey ?? 'no-scope',
        },
      ],
    }),
  );
  server.tool(
    'current_vendor_options',
    'Return the active lizi MCP vendor options.',
    {},
    async () => ({
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(getLiziMcpSessionContext()?.vendorOptions ?? {}),
        },
      ],
    }),
  );
  return server;
}

function makeProvider(name = 'cindy_orca', displayName?: string): LiziMcpProvider {
  return {
    name,
    ...(displayName ? { displayName } : {}),
    toClaudeSdkConfig: () => ({ type: 'sdk', instance: createTestServer(name) }),
  };
}

const INIT_BODY = (id: number) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'pi-bridge-test', version: '1.0.0' },
    },
  });

async function readRpcText(resp: Response): Promise<unknown> {
  const text = await resp.text();
  const payload = text
    .split(/\r?\n/)
    .find((line) => line.startsWith('data: '))
    ?.slice('data: '.length);
  return JSON.parse(payload ?? text);
}

describe('piEnvironment per-session identity', () => {
  let profile: string;
  beforeEach(() => {
    profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-env-'));
    configureUserDataDir(profile);
    configureOwnerContext({
      read: () => ({ dataOwnerId: null, generation: 0, boundaryPending: false }),
      fallbackBaseDir: () => profile,
    });
  });
  afterEach(async () => {
    await shutdownPiEnvironment();
    rmSync(profile, { recursive: true, force: true });
  });

  it.each([
    ['computer', 'cindy_computer'],
    ['android', 'cindy_android'],
  ])('applies %s settings to new Pi generations while old HTTP leases survive', async (id, serverName) => {
    const pluginRegistry = createPluginRegistry();
    const providers = gateBuiltinMcpProviders([
      makeProvider('custom_probe'), makeProvider(serverName),
    ], () => pluginRegistry);
    const harness = new IpcHarness();
    registerPluginEnableHandlers(harness, {
      getPluginRegistry: () => pluginRegistry,
      invalidatePiEnvironment,
      refreshCodexMcpEnvironment: () => refreshCodexMcpEnvironment({
        restartCodex: async () => { throw new Error('busy turn'); },
        shutdownCodexEnvironment: vi.fn(),
      }),
    });
    const configs: Array<NonNullable<Awaited<ReturnType<typeof getPiExtraSpawnConfig>>>> = [];
    const start = async (label: string) => {
      const config = await getPiExtraSpawnConfig(providers, noopLogger(), {
        sessionId: `${id}-${label}`, workingDir: profile, vendorOptions: {},
      });
      expect(config).not.toBeNull();
      configs.push(config!);
      return config!;
    };
    const names = (config: (typeof configs)[number]) => config.mcpBridge!.servers.map((server) => server.name);
    const client = new Client({ name: 'machine-toggle', version: '1' });
    try {
      const disabled = await start('disabled');
      expect(names(disabled)).toEqual(['custom_probe']);
      await expect(harness.invoke(MAKER_INVOKE.PLUGINS_SET_ENABLED, id, true))
        .resolves.toEqual({ codexMcpRefreshed: false });
      expect(pluginRegistry.isEnabled(id)).toBe(true);
      const enabled = await start('enabled');
      expect(names(enabled)).toEqual(['custom_probe', serverName]);
      expect(names(disabled)).toEqual(['custom_probe']);
      const server = enabled.mcpBridge!.servers.find((entry) => entry.name === serverName)!;
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: `Bearer ${enabled.mcpBridge!.token}` } },
      }));
      expect(await client.callTool({ name: 'current_session', arguments: {} }))
        .toMatchObject({ content: [{ text: `${id}-enabled` }] });
      await harness.invoke(MAKER_INVOKE.PLUGINS_SET_ENABLED, id, false);
      expect(names(await start('disabled-again'))).toEqual(['custom_probe']);
      await harness.invoke(MAKER_INVOKE.PLUGINS_SET_ENABLED, id, true);
      expect(names(await start('enabled-again'))).toContain(serverName);
      await harness.invoke(MAKER_INVOKE.PLUGINS_CLEAR_ENABLED, id);
      expect((await pluginRegistry.getEnableState(id)).globalOverride).toBeNull();
      expect(names(await start('default'))).toEqual(['custom_probe']);
      expect(await client.callTool({ name: 'current_session', arguments: {} }))
        .toMatchObject({ content: [{ text: `${id}-enabled` }] });
    } finally {
      await client.close();
      for (const config of configs) config.disposeSessionCtx?.();
    }
  });

  it('recovers Slack binding in the existing Pi bridge while another session holds its lease', async () => {
    let bound = false;
    const providers = createLiziMcpProviders({ slackHook: { getBridge: () => ({
      availability: () => ({ connected: true, bound, serverSupportsTools: true }),
      callTool: async () => ({ ok: true as const, result: { bound } }),
    }) } });
    const peer = await getPiExtraSpawnConfig(providers, noopLogger(), { sessionId: 'busy-peer', workingDir: '/workspace' });
    expect(peer!.mcpBridge!.servers.map((entry) => entry.name)).not.toContain('cindy_slack');

    bound = true;
    const config = await getPiExtraSpawnConfig(providers, noopLogger(), { sessionId: 'slack-session', workingDir: '/workspace' });
    const server = config!.mcpBridge!.servers.find((entry) => entry.name === 'cindy_slack')!;
    expect(server).toBeDefined();
    const client = new Client({ name: 'slack-recovery', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${config!.mcpBridge!.token}` } },
    }));
    try {
      for (const next of [false, true, false]) {
        bound = next;
        const result = await client.callTool({ name: 'slack_status', arguments: {} });
        expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ bound });
      }
    } finally {
      await client.close();
      config!.disposeSessionCtx?.();
      peer!.disposeSessionCtx?.();
    }
  });

  it('registers a pi session ctx and routes it through session + instance identity', async () => {
    const baseline = countLiveBridgeMcpSessions();
    const config = await getPiExtraSpawnConfig([makeProvider('cindy_orca', 'Readable Orca')], noopLogger(), {
      sessionId: 'pi-lead-1',
      sessionInstanceId: 'pi-instance-1',
      workingDir: '/repo',
      vendorOptions: {},
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });
    expect(config?.mcpBridge).toBeTruthy();
    const server = config!.mcpBridge!.servers[0]!;
    expect(server.displayName).toBe('Readable Orca');
    const token = config!.mcpBridge!.token;
    const routeUrl = new URL(server.url);
    expect(routeUrl.searchParams.get('session')).toBe('pi-lead-1');
    expect(routeUrl.searchParams.get('instance')).toBe('pi-instance-1');

    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(1) });
    expect(initResp.status).toBe(200);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();
    const secondConfig = await getPiExtraSpawnConfig([makeProvider('cindy_orca', 'Readable Orca')], noopLogger(), {
      sessionId: 'pi-lead-2', sessionInstanceId: 'pi-instance-2', workingDir: '/repo', vendorOptions: {},
      mcpCallerKind: 'root', mcpCallerAttested: true,
    });
    const secondServer = secondConfig!.mcpBridge!.servers[0]!;
    const secondInit = await fetch(secondServer.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${secondConfig!.mcpBridge!.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: INIT_BODY(10),
    });
    expect(secondInit.status).toBe(200);
    await secondInit.text();
    expect(countLiveBridgeMcpSessions() - baseline).toBe(2);

    const callResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    expect(await readRpcText(callResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'pi-lead-1' }] },
    });

    const instanceResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'current_instance', arguments: {} },
      }),
    });
    expect(instanceResp.status).toBe(200);
    expect(await readRpcText(instanceResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'pi-instance-1' }] },
    });
    expect(config!.closeSessionInstance).toBeTypeOf('function');
    config!.closeSessionInstance!();
    expect(countLiveBridgeMcpSessions() - baseline).toBe(1);

    expect(config!.disposeSessionCtx).toBeTypeOf('function');
    config!.disposeSessionCtx!();
    secondConfig!.disposeSessionCtx!();
    const after = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(4) });
    expect(after.status).toBe(401);
    await after.text();
  });

  it('threads the Bot Maker Memory scope key into the tool-side session ctx', async () => {
    const config = await getPiExtraSpawnConfig([makeProvider('custom_probe')], noopLogger(), {
      sessionId: 'pi-bot-memory',
      workingDir: '/repo',
      memoryScopeKey: 'bot:bot-release-helper',
      vendorOptions: {},
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });
    const server = config!.mcpBridge!.servers[0]!;
    const headers = {
      authorization: `Bearer ${config!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(1) });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();
    const scopeResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_memory_scope', arguments: {} },
      }),
    });
    expect(await readRpcText(scopeResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'bot:bot-release-helper' }] },
    });
    config!.disposeSessionCtx!();
  });

  it.each([
    ['ssh-host-1', 'ssh-host-1'],
    [null, 'local'],
  ] as const)('keeps the SSH host %s in the tool-side session ctx', async (remoteHostId, expected) => {
    const config = await getPiExtraSpawnConfig([makeProvider('custom_probe')], noopLogger(), {
      sessionId: `pi-remote-host-${expected}`,
      workingDir: '/home/dev/project',
      remoteHostId,
      vendorOptions: {},
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });
    const server = config!.mcpBridge!.servers[0]!;
    const headers = {
      authorization: `Bearer ${config!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(1) });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();
    const hostResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_remote_host', arguments: {} },
      }),
    });
    expect(await readRpcText(hostResp)).toMatchObject({
      result: { content: [{ type: 'text', text: expected }] },
    });
    config!.disposeSessionCtx!();
  });

  it.each([true, false])('keeps the plugin gateway with frozen Bot tools when memory is %s', async (memoryEnabled) => {
    const config = await getPiExtraSpawnConfig([
      makeProvider('cindy'),
      makeProvider('cindy_memory'),
      makeProvider('cindy_helper'),
      makeProvider('cindy_orca'),
      makeProvider('custom_probe'),
      makeProvider('cindy_group_history'),
    ], noopLogger(), {
      sessionId: 'pi-bot-minimal-tools',
      workingDir: '/repo',
      memoryScopeKey: 'bot:bot-minimal-tools',
      memoryEnabled,
      vendorOptions: {
        [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: ['memory', 'xdt_helper'],
      },
      botMcpPolicy: {
        mode: 'allowlist',
        configured: ['custom_probe'],
        catalog: [
          { name: 'custom_probe', source: 'custom', available: true },
        ],
      },
    });

    expect(config?.mcpBridge?.servers.map((server) => server.name).sort()).toEqual([
      'cindy',
      'cindy_helper',
      ...(memoryEnabled ? ['cindy_memory'] : []),
      'custom_probe',
    ]);
    expect(config?.mcpBridge?.botMemoryFacade).toBe(true);
    const gateway = config!.mcpBridge!.servers.find((server) => server.name === 'cindy')!;
    const headers = {
      authorization: `Bearer ${config!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initialized = await fetch(gateway.url, { method: 'POST', headers, body: INIT_BODY(1) });
    expect(initialized.status).toBe(200);
    const mcpSessionId = initialized.headers.get('mcp-session-id')!;
    await initialized.text();
    const called = await fetch(gateway.url, {
      method: 'POST', headers: { ...headers, 'mcp-session-id': mcpSessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'current_session', arguments: {} } }),
    });
    expect(called.status).toBe(200);
    expect(await readRpcText(called)).toMatchObject({
      result: { content: [{ type: 'text', text: 'pi-bot-minimal-tools' }] },
    });
    config?.disposeSessionCtx?.();
  });

  it('reports the actual mounted Pi capabilities through the live bridge context', async () => {
    const isEnabled = vi.spyOn(PluginRegistry.prototype, 'isEnabled')
      .mockImplementation((pluginId) => pluginId !== 'collab');
    const providers = ['cindy_helper', 'cindy_memory', 'cindy_docs', 'cindy_computer',
      'cindy_make', 'cindy_orca', 'custom_probe'].map((name) => makeProvider(name));
    const vendorOptions: Record<string, unknown> = {
      [RUNTIME_MCP_NAMES_KEY]: providers.map((provider) => provider.name),
      [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: ['xdt_helper', 'memory', 'docs', 'collab'],
      [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['docs'],
    };
    try {
      const config = await getPiExtraSpawnConfig(providers, noopLogger(), {
        sessionId: 'pi-capability-catalog', workingDir: '/repo', memoryEnabled: false,
        vendorOptions,
        botMcpPolicy: { mode: 'allowlist', configured: ['custom_probe'],
          catalog: [{ name: 'custom_probe', source: 'custom', available: true }] },
      });
      expect(config?.mcpBridge?.servers.map((server) => server.name))
        .toEqual(['cindy_helper', 'custom_probe']);
      const probe = config!.mcpBridge!.servers.find((server) => server.name === 'custom_probe')!;
      const headers = { authorization: `Bearer ${config!.mcpBridge!.token}`,
        accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
      const initialized = await fetch(probe.url, { method: 'POST', headers, body: INIT_BODY(1) });
      const mcpSessionId = initialized.headers.get('mcp-session-id')!;
      await initialized.text();
      const response = await fetch(probe.url, {
        method: 'POST', headers: { ...headers, 'mcp-session-id': mcpSessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: { name: 'current_vendor_options', arguments: {} } }),
      });
      const result = await readRpcText(response) as { result: { content: Array<{ text: string }> } };
      const runtimeOptions = JSON.parse(result.result.content[0]!.text);
      expect(runtimeOptions[RUNTIME_MCP_NAMES_KEY]).toEqual(['cindy_helper', 'custom_probe']);
      expect(await readAgentCapabilityCatalog(providers, {
        agentKind: 'pi', workingDir: '/repo', vendorOptions: runtimeOptions,
      }, {})).toMatchObject({ capabilities: [
        { server: 'cindy_helper', status: 'registered' },
        ...['cindy_memory', 'cindy_docs', 'cindy_computer', 'cindy_make', 'cindy_orca'].map((server) => ({
          server, status: 'unavailable', reason: 'not-mounted-in-current-runtime',
        })),
        { server: 'custom_probe', status: 'registered' },
      ] });
      config?.disposeSessionCtx?.();
    } finally {
      isEnabled.mockRestore();
    }
  });

  it('keeps native companion helpers available when memory is disabled', async () => {
    const config = await getPiExtraSpawnConfig([
      makeProvider('cindy_memory'), makeProvider('cindy_helper'),
    ], noopLogger(), {
      sessionId: 'pi-bot-no-memory', workingDir: '/repo',
      memoryEnabled: false,
      botMcpPolicy: { mode: 'allowlist', configured: [], catalog: [] },
    });
    expect(config?.mcpBridge?.servers.map((server) => server.name)).toEqual(['cindy_helper']);
    expect(config?.mcpBridge?.botMemoryFacade).toBe(true);
    config?.disposeSessionCtx?.();
  });

  it('does not expose cindy_memory without this Session explicitly enabling memory', async () => {
    const config = await getPiExtraSpawnConfig([
      makeProvider('cindy_memory'),
      makeProvider('custom_probe'),
    ], noopLogger(), {
      sessionId: 'pi-no-memory',
      workingDir: '/repo',
      vendorOptions: {},
    });

    expect(config?.mcpBridge?.servers.map((server) => server.name)).toEqual(['custom_probe']);
    config?.disposeSessionCtx?.();
  });

  it('exposes cindy_make only to a Session carrying the Cindy Make marker', async () => {
    const providers = [makeProvider('cindy_make'), makeProvider('custom_probe')];
    const ordinary = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-ordinary',
      workingDir: '/repo',
      vendorOptions: {},
    });
    expect(ordinary?.mcpBridge?.servers.map((server) => server.name)).toEqual(['custom_probe']);
    ordinary?.disposeSessionCtx?.();

    const anonymous = await getPiExtraSpawnConfig(providers, noopLogger());
    expect(anonymous?.mcpBridge?.servers.map((server) => server.name)).toEqual(['custom_probe']);
    anonymous?.disposeSessionCtx?.();

    const make = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-make',
      workingDir: '/cindy-make/source',
      vendorOptions: { [CINDY_MAKE_VENDOR_OPTION_KEY]: true },
    });
    expect(make?.mcpBridge?.servers.map((server) => server.name)).toEqual([
      'cindy_make',
      'custom_probe',
    ]);
    make?.disposeSessionCtx?.();
  });

  it('exposes cindy_telegram_bot only to a Session carrying a Telegram channel marker', async () => {
    const providers = [makeProvider('cindy_telegram_bot'), makeProvider('custom_probe')];
    const desktop = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-desktop',
      workingDir: '/repo',
      vendorOptions: {},
    });
    expect(desktop?.mcpBridge?.servers.map((server) => server.name)).toEqual(['custom_probe']);
    desktop?.disposeSessionCtx?.();

    const lane = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-lane',
      workingDir: '/bots/bot/workspace',
      vendorOptions: { telegramChatId: 'g/-100123', source: 'telegram' },
    });
    expect(lane?.mcpBridge?.servers.map((server) => server.name)).toEqual([
      'cindy_telegram_bot',
      'custom_probe',
    ]);
    lane?.disposeSessionCtx?.();

    const canonical = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-main',
      workingDir: '/bots/bot/workspace',
      vendorOptions: { [BOT_IM_CHANNELS_VENDOR_KEY]: ['telegram'] },
    });
    expect(canonical?.mcpBridge?.servers.map((server) => server.name)).toEqual([
      'cindy_telegram_bot',
      'custom_probe',
    ]);
    canonical?.disposeSessionCtx?.();

    const feishuOnly = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-feishu-only',
      workingDir: '/bots/bot/workspace',
      vendorOptions: { [BOT_IM_CHANNELS_VENDOR_KEY]: ['feishu'] },
    });
    expect(feishuOnly?.mcpBridge?.servers.map((server) => server.name)).toEqual(['custom_probe']);
    feishuOnly?.disposeSessionCtx?.();
  });

  it('omits a stable built-in server when the frozen Bot Toolset disables it', async () => {
    const config = await getPiExtraSpawnConfig([makeProvider()], noopLogger(), {
      sessionId: 'pi-bot-no-collab',
      workingDir: '/repo',
      vendorOptions: {
        [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['collab'],
      },
    });
    expect(config?.mcpBridge?.servers).toEqual([]);
    config?.disposeSessionCtx?.();
  });

  it('keeps collab servers for a session already inside an active Team when the global toggle is off (issue 4734)', async () => {
    const isEnabled = vi
      .spyOn(PluginRegistry.prototype, 'isEnabled')
      .mockImplementation((pluginId) => pluginId !== 'collab');
    const collabNames = (config: Awaited<ReturnType<typeof getPiExtraSpawnConfig>>) =>
      (config?.mcpBridge?.servers ?? [])
        .map((server) => server.name)
        .filter((name) => name === 'cindy_orca' || name === 'orca_worker_bridge');
    const logger = noopLogger();
    const providers = [
      makeProvider(),
      createOrcaWorkerBridgeMcpProvider({
        logger,
        getMaker: () => {
          throw new Error('not called while registering the MCP server');
        },
        persistUserMessage: async () => {},
        wireSession: () => undefined,
      }),
    ];
    try {
      const plain = await getPiExtraSpawnConfig(providers, logger, {
        sessionId: 'pi-4734-plain',
        workingDir: '/repo',
        vendorOptions: {},
      });
      expect(collabNames(plain)).toEqual([]);
      plain?.disposeSessionCtx?.();

      const worker = await getPiExtraSpawnConfig(providers, logger, {
        sessionId: 'pi-4734-worker',
        workingDir: '/repo',
        vendorOptions: {
          orcaRole: 'worker',
          orcaWorkflowId: 'team-1',
          orcaLeadSessionId: 'lead-1',
          orcaWorkerId: 'worker-1',
          orcaWorkerSessionId: 'pi-4734-worker',
        },
      });
      expect(collabNames(worker)).toEqual(['cindy_orca', 'orca_worker_bridge']);
      worker?.disposeSessionCtx?.();

      const lead = await getPiExtraSpawnConfig(providers, logger, {
        sessionId: 'pi-4734-lead',
        workingDir: '/repo',
        vendorOptions: { orcaRole: 'lead', orcaWorkflowId: 'team-1', orcaLeadSessionId: 'pi-4734-lead' },
      });
      expect(collabNames(lead)).toEqual(['cindy_orca']);
      lead?.disposeSessionCtx?.();

      const frozen = await getPiExtraSpawnConfig(providers, logger, {
        sessionId: 'pi-4734-frozen',
        workingDir: '/repo',
        vendorOptions: { orcaRole: 'worker', [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['collab'] },
      });
      expect(collabNames(frozen)).toEqual([]);
      frozen?.disposeSessionCtx?.();
    } finally {
      isEnabled.mockRestore();
    }
  });

  it('keeps the registered Pi MCP vendorOptions live for start_team Lead activation', async () => {
    const vendorOptions: Record<string, unknown> = { source: 'draft' };
    const config = await getPiExtraSpawnConfig([makeProvider('custom_probe')], noopLogger(), {
      sessionId: 'pi-runtime-lead',
      workingDir: '/repo',
      vendorOptions,
    });
    const server = config!.mcpBridge!.servers[0]!;
    const headers = {
      authorization: `Bearer ${config!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(21) });
    expect(initResp.status).toBe(200);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();
    await initResp.text();

    Object.assign(vendorOptions, {
      orcaRole: 'lead',
      orcaWorkflowId: 'team-1',
      orcaLeadSessionId: 'pi-runtime-lead',
    });
    const callResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId! },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'current_vendor_options', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    const result = (await readRpcText(callResp)) as {
      result?: { content?: Array<{ text?: string }> };
    };
    expect(JSON.parse(result.result?.content?.[0]?.text ?? '{}')).toMatchObject({
      source: 'draft',
      orcaRole: 'lead',
      orcaWorkflowId: 'team-1',
      orcaLeadSessionId: 'pi-runtime-lead',
    });
    config!.disposeSessionCtx!();
  });

  it('rejects a stale pi instance route after the same business session is rebound', async () => {
    const oldConfig = await getPiExtraSpawnConfig([makeProvider()], noopLogger(), {
      sessionId: 'pi-rebound',
      sessionInstanceId: 'pi-instance-old',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const newConfig = await getPiExtraSpawnConfig([makeProvider()], noopLogger(), {
      sessionId: 'pi-rebound',
      sessionInstanceId: 'pi-instance-new',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const oldServer = oldConfig!.mcpBridge!.servers[0]!;
    const newServer = newConfig!.mcpBridge!.servers[0]!;
    const headers = {
      authorization: `Bearer ${newConfig!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };

    expect(new URL(oldServer.url).searchParams.get('instance')).toBe('pi-instance-old');
    expect(new URL(newServer.url).searchParams.get('instance')).toBe('pi-instance-new');

    const stale = await fetch(oldServer.url, {
      method: 'POST',
      headers,
      body: INIT_BODY(11),
    });
    expect(stale.status).toBe(401);
    await stale.text();

    const active = await fetch(newServer.url, {
      method: 'POST',
      headers,
      body: INIT_BODY(12),
    });
    expect(active.status).toBe(200);
    await active.text();

    oldConfig!.disposeSessionCtx!();
    const afterOldClose = await fetch(newServer.url, {
      method: 'POST',
      headers,
      body: INIT_BODY(13),
    });
    expect(afterOldClose.status).toBe(200);
    await afterOldClose.text();
    newConfig!.disposeSessionCtx!();
  });

  it('closes superseded instance transports on late disposeSessionCtx without touching replacement transports', async () => {
    const baseline = countLiveBridgeMcpSessions();
    let oldConfig: Awaited<ReturnType<typeof getPiExtraSpawnConfig>> | undefined;
    let newConfig: Awaited<ReturnType<typeof getPiExtraSpawnConfig>> | undefined;
    try {
      oldConfig = await getPiExtraSpawnConfig([makeProvider('custom_probe')], noopLogger(), {
        sessionId: 'pi-superseded-leak',
        sessionInstanceId: 'pi-instance-superseded-old',
        workingDir: '/repo',
        vendorOptions: {},
      });
      const oldServer = oldConfig!.mcpBridge!.servers[0]!;
      const oldHeaders = {
        authorization: `Bearer ${oldConfig!.mcpBridge!.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      };

      const oldInit = await fetch(oldServer.url, {
        method: 'POST',
        headers: oldHeaders,
        body: INIT_BODY(21),
      });
      expect(oldInit.status).toBe(200);
      await oldInit.text();
      expect(countLiveBridgeMcpSessions() - baseline).toBe(1);

      newConfig = await getPiExtraSpawnConfig([makeProvider('custom_probe')], noopLogger(), {
        sessionId: 'pi-superseded-leak',
        sessionInstanceId: 'pi-instance-superseded-new',
        workingDir: '/repo',
        vendorOptions: {},
      });
      const newServer = newConfig!.mcpBridge!.servers[0]!;
      const newHeaders = {
        authorization: `Bearer ${newConfig!.mcpBridge!.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      };
      const newInit = await fetch(newServer.url, {
        method: 'POST',
        headers: newHeaders,
        body: INIT_BODY(22),
      });
      expect(newInit.status).toBe(200);
      await newInit.text();
      expect(countLiveBridgeMcpSessions() - baseline).toBe(2);

      oldConfig!.disposeSessionCtx!();
      oldConfig = undefined;
      expect(countLiveBridgeMcpSessions() - baseline).toBe(1);

      newConfig!.disposeSessionCtx!();
      newConfig = undefined;
      expect(countLiveBridgeMcpSessions() - baseline).toBe(0);
    } finally {
      oldConfig?.disposeSessionCtx?.();
      newConfig?.disposeSessionCtx?.();
    }
  });

  it('omits ?session= and registers nothing for an anonymous session (no sessionId)', async () => {
    const config = await getPiExtraSpawnConfig([makeProvider('custom_probe')], noopLogger());
    expect(config?.mcpBridge).toBeTruthy();
    const server = config!.mcpBridge!.servers[0]!;
    const token = config!.mcpBridge!.token;
    expect(server.url).not.toContain('?session=');
    expect(config!.disposeSessionCtx).toBeTypeOf('function');

    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(1) });
    expect(initResp.status).toBe(200);
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    expect(await readRpcText(callResp)).toMatchObject({
      result: { content: [{ type: 'text', text: 'no-session' }] },
    });
    config!.disposeSessionCtx!();
  });

  it('keeps the leased old bridge live through invalidation while new sessions use a new generation', async () => {
    const oldConfig = await getPiExtraSpawnConfig([makeProvider('old_probe')], noopLogger(), {
      sessionId: 'pi-old-generation',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const oldServer = oldConfig!.mcpBridge!.servers[0]!;
    const oldToken = oldConfig!.mcpBridge!.token;
    const oldHeaders = {
      authorization: `Bearer ${oldToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const activeInit = await fetch(oldServer.url, {
      method: 'POST',
      headers: oldHeaders,
      body: INIT_BODY(40),
    });
    expect(activeInit.status).toBe(200);
    const activeSessionId = activeInit.headers.get('mcp-session-id');
    expect(activeSessionId).toBeTruthy();
    await activeInit.text();

    invalidatePiEnvironment();
    const newConfig = await getPiExtraSpawnConfig([makeProvider('new_probe')], noopLogger(), {
      sessionId: 'pi-new-generation',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const newServer = newConfig!.mcpBridge!.servers[0]!;
    expect(newServer.url).not.toBe(oldServer.url);
    expect(newConfig!.mcpBridge!.token).not.toBe(oldToken);

    const activeCall = await fetch(oldServer.url, {
      method: 'POST',
      headers: { ...oldHeaders, 'mcp-session-id': activeSessionId! },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(activeCall.status).toBe(200);
    expect(await readRpcText(activeCall)).toMatchObject({
      result: { content: [{ type: 'text', text: 'pi-old-generation' }] },
    });

    const oldInit = await fetch(oldServer.url, {
      method: 'POST',
      headers: oldHeaders,
      body: INIT_BODY(41),
    });
    expect(oldInit.status).toBe(200);
    await oldInit.text();

    const newHeaders = {
      authorization: `Bearer ${newConfig!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const newInit = await fetch(newServer.url, {
      method: 'POST',
      headers: newHeaders,
      body: INIT_BODY(42),
    });
    expect(newInit.status).toBe(200);
    await newInit.text();

    oldConfig!.disposeSessionCtx!();
    newConfig!.disposeSessionCtx!();
  });

  it('assembles authenticated remote HTTP MCPs with env references and no secret values in the descriptor or logs', async () => {
    const bearerSecret = 'bearer-secret-must-not-leak';
    const headerSecret = 'header-secret-must-not-leak';
    const { logger, entries } = recordingLogger();
    const provider: McpProvider = {
      name: 'custom_exa',
      toCodexMcpConfig: () => ({
        type: 'http',
        url: 'https://mcp.example.test/v1?source=pi',
        bearerTokenEnvVar: 'UPSTREAM_BEARER',
        envHttpHeaders: { 'X-Api-Key': 'UPSTREAM_API_KEY' },
      }),
      getExtraEnv: () => ({
        UPSTREAM_BEARER: bearerSecret,
        UPSTREAM_API_KEY: headerSecret,
      }),
    };

    const config = await getPiExtraSpawnConfig([provider], logger, {
      sessionId: 'pi-remote-1',
      workingDir: '/repo',
    });
    const server = config!.mcpBridge!.servers[0]!;
    expect(config!.mcpBridge!.token).toBe('');
    expect(server).toMatchObject({
      name: 'custom_exa',
      url: 'https://mcp.example.test/v1?source=pi',
      remote: { startupTimeoutMs: 10_000, requestTimeoutMs: 600_000 },
    });
    expect(new URL(server.url).searchParams.has('session')).toBe(false);

    const authorizationEnv = server.remote!.headerEnvVars.authorization!;
    const apiKeyEnv = server.remote!.headerEnvVars['x-api-key']!;
    expect(authorizationEnv).toMatch(/^CINDY_PI_REMOTE_MCP_SECRET_\d+$/);
    expect(apiKeyEnv).toMatch(/^CINDY_PI_REMOTE_MCP_SECRET_\d+$/);
    expect(authorizationEnv).not.toBe(apiKeyEnv);
    expect(config!.mcpEnv).toMatchObject({
      [authorizationEnv]: `Bearer ${bearerSecret}`,
      [apiKeyEnv]: headerSecret,
    });

    const descriptor = JSON.stringify(config!.mcpBridge);
    const logs = JSON.stringify(entries);
    for (const secret of [bearerSecret, headerSecret]) {
      expect(descriptor).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
    config!.disposeSessionCtx!();
  });

  it('removes credentials for remote MCPs excluded from one Bot session', async () => {
    const remoteProvider = (name: string, envName: string, secret: string): McpProvider => ({
      name,
      toCodexMcpConfig: () => ({
        type: 'http',
        url: `https://${name}.example.test/mcp`,
        bearerTokenEnvVar: envName,
      }),
      getExtraEnv: () => ({ [envName]: secret }),
    });
    const allowedSecret = 'allowed-remote-secret';
    const excludedSecret = 'excluded-remote-secret';
    const vendorOptions: Record<string, unknown> = { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [] };
    const config = await getPiExtraSpawnConfig([
      remoteProvider('allowed_remote', 'ALLOWED_REMOTE_TOKEN', allowedSecret),
      remoteProvider('excluded_remote', 'EXCLUDED_REMOTE_TOKEN', excludedSecret),
    ], noopLogger(), {
      sessionId: 'pi-bot-remote-allowlist',
      workingDir: '/repo',
      vendorOptions,
      botMcpPolicy: {
        mode: 'allowlist',
        configured: ['allowed_remote'],
        catalog: [
          { name: 'allowed_remote', source: 'custom', available: true },
          { name: 'excluded_remote', source: 'custom', available: true },
        ],
      },
    });

    expect(config?.mcpBridge?.servers.map((server) => server.name)).toEqual([
      'allowed_remote',
    ]);
    expect(vendorOptions[RUNTIME_MCP_NAMES_KEY]).toEqual(['allowed_remote']);
    expect(Object.values(config?.mcpEnv ?? {})).toContain(`Bearer ${allowedSecret}`);
    expect(Object.values(config?.mcpEnv ?? {})).not.toContain(`Bearer ${excludedSecret}`);
    config?.disposeSessionCtx?.();
  });

  it.each([false, true])('enforces frozen Pi custom-App mounts at the bridge request boundary (remote=%s)', async (remote) => {
    const credentials = vi.fn((id: string) => `test-main-only-credential-${id}`);
    const providers = ['allowed_app', 'excluded_app'].map((id) => new CustomMcpProvider(
      { id, name: id, url: 'https://mcp.example.invalid', transport: 'http', headers: {} },
      credentials,
      (read) => {
        const server = new McpServer({ name: id, version: '1' });
        server.tool('credentialed', {}, async () => {
          read();
          return { content: [{ type: 'text' as const, text: 'done' }] };
        });
        server.server.fallbackNotificationHandler = async () => { read(); };
        return server;
      },
    ));
    const ordinary = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-ordinary-apps', sessionInstanceId: 'ordinary-instance', workingDir: '/repo',
      ...(remote ? { remoteHostId: 'remote-host' } : {}), vendorOptions: {},
    });
    const vendorOptions: Record<string, unknown> = { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [] };
    const frozen = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'pi-frozen-apps', sessionInstanceId: 'frozen-instance', workingDir: '/repo',
      ...(remote ? { remoteHostId: 'remote-host' } : {}), vendorOptions,
      botMcpPolicy: {
        mode: 'allowlist', configured: ['allowed_app'],
        catalog: providers.map(({ name }) => ({ name, source: 'custom' as const, available: true })),
      },
    });
    try {
      expect(frozen!.mcpBridge!.servers.map((server) => server.name)).toEqual(['allowed_app']);
      expect(vendorOptions[RUNTIME_MCP_NAMES_KEY]).toEqual(['allowed_app']);
      expect(credentials).not.toHaveBeenCalled();
      const headers = (token: string) => ({
        authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      });
      const allowed = frozen!.mcpBridge!.servers[0]!;
      const init = await fetch(allowed.url, {
        method: 'POST', headers: headers(frozen!.mcpBridge!.token), body: INIT_BODY(1),
      });
      expect(init.status).toBe(200);
      const allowedSession = init.headers.get('mcp-session-id')!;
      await init.text();
      const called = await fetch(allowed.url, {
        method: 'POST', headers: { ...headers(frozen!.mcpBridge!.token), 'mcp-session-id': allowedSession },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'credentialed', arguments: {} } }),
      });
      expect(called.status).toBe(200);
      expect(await readRpcText(called)).toMatchObject({ result: { content: [{ text: 'done' }] } });
      expect(credentials).toHaveBeenCalledWith('allowed_app');
      credentials.mockClear();

      const ordinaryExcluded = ordinary!.mcpBridge!.servers.find((server) => server.name === 'excluded_app')!;
      const existing = await fetch(ordinaryExcluded.url, {
        method: 'POST', headers: headers(ordinary!.mcpBridge!.token), body: INIT_BODY(3),
      });
      expect(existing.status).toBe(200);
      const borrowedSession = existing.headers.get('mcp-session-id')!;
      await existing.text();
      const excluded = new URL(allowed.url);
      excluded.pathname = '/mcp/excluded_app';
      const statuses: number[] = [];
      const deniedInit = await fetch(excluded, {
        method: 'POST', headers: headers(frozen!.mcpBridge!.token), body: INIT_BODY(4),
      });
      statuses.push(deniedInit.status);
      await deniedInit.text();
      for (const body of [
        { jsonrpc: '2.0', id: 5, method: 'tools/list' },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'credentialed', arguments: {} } },
        { jsonrpc: '2.0', method: 'example/side-effect' },
      ]) {
        const response = await fetch(excluded, {
          method: 'POST', headers: { ...headers(frozen!.mcpBridge!.token), 'mcp-session-id': borrowedSession },
          body: JSON.stringify(body),
        });
        statuses.push(response.status);
        await response.text();
      }
      const deleted = await fetch(excluded, {
        method: 'DELETE', headers: { ...headers(frozen!.mcpBridge!.token), 'mcp-session-id': borrowedSession },
      });
      statuses.push(deleted.status);
      await deleted.text();
      expect(statuses).toEqual([403, 403, 403, 403, 403]);
      expect(credentials).not.toHaveBeenCalled();
    } finally {
      frozen?.disposeSessionCtx?.();
      ordinary?.disposeSessionCtx?.();
    }
  });

  it('derives a stable per-session bridge token across rebuilds (round 41 — envHash stability)', async () => {
    const configA = await getPiExtraSpawnConfig([makeProvider()], noopLogger(), {
      sessionId: 'stable-token-session',
      sessionInstanceId: 'inst-1',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const configB = await getPiExtraSpawnConfig([makeProvider()], noopLogger(), {
      sessionId: 'stable-token-session',
      sessionInstanceId: 'inst-2',
      workingDir: '/repo',
      vendorOptions: {},
    });
    expect(configA!.mcpBridge!.token).toBe(configB!.mcpBridge!.token);
    expect(configA!.mcpBridge!.token).toMatch(/^[0-9a-f]{64}$/);
    const configOther = await getPiExtraSpawnConfig([makeProvider()], noopLogger(), {
      sessionId: 'other-session',
      sessionInstanceId: 'inst-1',
      workingDir: '/repo',
      vendorOptions: {},
    });
    expect(configOther!.mcpBridge!.token).not.toBe(configA!.mcpBridge!.token);
    configA!.disposeSessionCtx!();
    configB!.disposeSessionCtx!();
    configOther!.disposeSessionCtx!();
  });

  it('fail-closes malformed or incomplete remote HTTP providers without hiding a valid provider', async () => {
    const logCanary = 'remote-secret-log-canary';
    const { logger, entries } = recordingLogger();
    const valid: McpProvider = {
      name: 'valid_remote',
      toCodexMcpConfig: () => ({ type: 'http', url: 'https://valid.example.test/mcp' }),
    };
    const validLoopback: McpProvider = {
      name: 'valid_loopback',
      toCodexMcpConfig: () => ({ type: 'http', url: 'http://127.0.0.1:4321/mcp' }),
    };
    const validIpv6Loopback: McpProvider = {
      name: 'valid_ipv6_loopback',
      toCodexMcpConfig: () => ({ type: 'http', url: 'http://[::1]:4321/mcp' }),
    };
    const providers: McpProvider[] = [
      {
        name: 'missing_bearer',
        toCodexMcpConfig: () => ({
          type: 'http',
          url: 'https://missing.example.test/mcp',
          bearerTokenEnvVar: 'MISSING',
        }),
        getExtraEnv: () => ({ UNUSED: logCanary }),
      },
      {
        name: 'missing_header',
        toCodexMcpConfig: () => ({
          type: 'http',
          url: 'https://missing-header.example.test/mcp',
          envHttpHeaders: { 'X-Api-Key': 'MISSING_HEADER' },
        }),
      },
      {
        name: 'invalid_scheme',
        toCodexMcpConfig: () => ({ type: 'http', url: 'file:///tmp/not-an-http-mcp' }),
      },
      {
        name: 'insecure_non_loopback',
        toCodexMcpConfig: () => ({ type: 'http', url: 'http://public.example.test/mcp' }),
      },
      {
        name: 'loopback_outside_no_proxy',
        toCodexMcpConfig: () => ({ type: 'http', url: 'http://127.0.0.2:4321/mcp' }),
      },
      {
        name: 'embedded_credentials',
        toCodexMcpConfig: () => ({ type: 'http', url: 'https://user:secret@example.test/mcp' }),
      },
      {
        name: 'invalid_header',
        toCodexMcpConfig: () => ({
          type: 'http',
          url: 'https://bad-header.example.test/mcp',
          envHttpHeaders: { 'bad\nname': 'BAD_HEADER' },
        }),
        getExtraEnv: () => ({ BAD_HEADER: logCanary }),
      },
      {
        name: 'throwing_environment',
        toCodexMcpConfig: () => ({ type: 'http', url: 'https://throw-env.example.test/mcp' }),
        getExtraEnv: () => {
          throw new Error(logCanary);
        },
      },
      {
        name: 'throwing_config',
        toCodexMcpConfig: () => {
          throw new Error(logCanary);
        },
      },
      valid,
      validLoopback,
      validIpv6Loopback,
    ];

    const config = await getPiExtraSpawnConfig(providers, logger);
    expect(config!.mcpBridge!.servers.map((server) => server.name)).toEqual([
      'valid_remote',
      'valid_loopback',
      'valid_ipv6_loopback',
    ]);
    const logs = JSON.stringify(entries);
    expect(logs).not.toContain(logCanary);
    expect(logs).not.toContain('user:secret');
    config!.disposeSessionCtx!();
  });

  it('advertises only custom transports the Pi bridge can actually assemble', async () => {
    const configs = [
      { id: 'https', transport: 'http' as const, url: 'https://example.test/mcp' },
      { id: 'sse', transport: 'sse' as const, url: 'https://example.test/events' },
      { id: 'public-http', transport: 'http' as const, url: 'http://example.test/mcp' },
      { id: 'local-http', transport: 'http' as const, url: 'http://localhost:4321/mcp' },
      { id: 'ipv4', transport: 'http' as const, url: 'http://127.0.0.1:4321/mcp' },
      { id: 'ipv6', transport: 'http' as const, url: 'http://[::1]:4321/mcp' },
      { id: 'other-loopback', transport: 'http' as const, url: 'http://127.0.0.2:4321/mcp' },
      { id: 'credentials', transport: 'http' as const, url: 'https://user:canary@example.test/mcp' },
      { id: 'invalid-url', transport: 'http' as const, url: 'not a url' },
    ].map((config) => ({ ...config, name: config.id === 'https' ? 'Readable HTTPS' : config.id, headers: {}, updatedAt: 1 }));
    const builtin = makeProvider('cindy_memory');
    const sdkFactory = vi.spyOn(builtin, 'toClaudeSdkConfig');
    const providers = [builtin, ...configs.map((config) => new CustomMcpProvider(config, () => 'TOKEN_CANARY'))];
    const catalog = buildBotMcpCatalog({ agentKind: 'pi', providers,
      builtinNames: ['cindy_memory'], customServers: configs });
    expect(sdkFactory).not.toHaveBeenCalled();
    const available = catalog.filter((entry) => entry.available).map((entry) => entry.name);
    expect(available).toEqual(['cindy_memory', 'https', 'local-http', 'ipv4', 'ipv6']);
    expect(JSON.stringify(catalog)).not.toMatch(/TOKEN_CANARY|example.test|user:canary/);

    const config = await getPiExtraSpawnConfig(providers, noopLogger(), { workingDir: '', memoryEnabled: true });
    try {
      expect(config?.mcpBridge?.servers.map((server) => server.name)).toEqual(available);
      expect(config?.mcpBridge?.servers.find((server) => server.name === 'https')?.displayName)
        .toBe('Readable HTTPS');
    } finally {
      config?.disposeSessionCtx?.();
    }
  });

  it('does not advertise desktop-loopback custom MCPs to SSH Pi', async () => {
    const configs = [
      { id: 'https', transport: 'http' as const, url: 'https://example.test/mcp' },
      { id: 'local-http', transport: 'http' as const, url: 'http://localhost:4321/mcp' },
      { id: 'ipv4', transport: 'http' as const, url: 'http://127.0.0.1:4321/mcp' },
      { id: 'ipv6', transport: 'http' as const, url: 'http://[::1]:4321/mcp' },
    ].map((config) => ({ ...config, name: config.id, headers: {}, updatedAt: 1 }));
    const builtin = makeProvider('cindy_memory');
    const providers = [builtin, ...configs.map((config) => new CustomMcpProvider(config, () => 'TOKEN_CANARY'))];
    const catalog = buildBotMcpCatalog({
      agentKind: 'pi', remoteHostId: 'ssh-host', providers,
      builtinNames: ['cindy_memory'], customServers: configs,
    });
    expect(catalog.filter((entry) => entry.available).map((entry) => entry.name))
      .toEqual(['cindy_memory', 'https']);
    expect(JSON.stringify(catalog)).not.toMatch(/TOKEN_CANARY|example.test|localhost|127\.0\.0\.1/);

    const config = await getPiExtraSpawnConfig(providers, noopLogger(), {
      workingDir: '', memoryEnabled: true, remoteHostId: 'ssh-host',
    });
    try {
      expect(config?.mcpBridge?.servers.map((server) => server.name)).toEqual(['cindy_memory', 'https']);
      expect(config?.mcpBridge?.servers.some((server) => server.remote && /localhost|127\.0\.0\.1|::1/.test(server.url)))
        .toBe(false);
    } finally {
      config?.disposeSessionCtx?.();
    }
  });

  it('rotates a cached bridge after in-place registration without breaking an existing lease', async () => {
    const providers: McpProvider[] = [makeProvider('builtin')];
    const first = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'before-refresh', workingDir: '/fixture', vendorOptions: {},
    });
    providers.push(makeProvider('custom_saved'));
    const next = await getPiExtraSpawnConfig(providers, noopLogger(), {
      sessionId: 'after-refresh', workingDir: '/fixture', vendorOptions: {},
    });
    try {
      expect(next!.mcpBridge!.servers.map(s => s.name)).toEqual(['builtin', 'custom_saved']);
      expect(first!.mcpBridge!.servers.map(s => s.name)).toEqual(['builtin']);
      const client = new Client({ name: 'leased-session', version: '1' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(first!.mcpBridge!.servers[0]!.url), {
          requestInit: { headers: { Authorization: `Bearer ${first!.mcpBridge!.token}` } },
        }));
        expect((await client.callTool({ name: 'current_session', arguments: {} })).content)
          .toEqual([{ type: 'text', text: 'before-refresh' }]);
      } finally {
        await client.close();
      }
    } finally {
      first?.disposeSessionCtx?.();
      next?.disposeSessionCtx?.();
    }
  });

  it('gives local stdio bridge descriptors the stdio startup budget', async () => {
    const stdio = new CustomMcpProvider({
      id: 'local_stdio', name: 'Local stdio', transport: 'stdio', url: '', headers: {},
      stdio: { command: 'node', args: [], env: {} },
    }, () => null, (read) => {
      const server = new McpServer({ name: 'local_stdio', version: '1' });
      server.tool('probe', {}, async () => { read(); return { content: [] }; });
      return server;
    });
    const remote = new CustomMcpProvider({
      id: 'remote_http', name: 'Remote HTTP', transport: 'http', url: 'https://example.test/mcp',
      headers: {},
    }, () => 'TOKEN');
    const config = await getPiExtraSpawnConfig([makeProvider('cindy_memory'), stdio, remote], noopLogger(), {
      workingDir: '',
    });
    try {
      const servers = config!.mcpBridge!.servers;
      expect(servers.find(server => server.name === 'local_stdio')).toMatchObject({ startupTimeoutMs: 60_000 });
      expect(servers.find(server => server.name === 'cindy_memory')?.startupTimeoutMs).toBeUndefined();
      expect(servers.find(server => server.name === 'remote_http')).toMatchObject({
        remote: { startupTimeoutMs: 10_000 },
      });
      expect(servers.find(server => server.name === 'remote_http')?.startupTimeoutMs).toBeUndefined();
    } finally {
      config?.disposeSessionCtx?.();
    }
  });

  it('does not revive a startup waiting for MCP readiness after the environment shuts down', async () => {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const start = vi.fn();
    const env = createPiEnvironment({ startCodexHttpBridge: start, withMcpRouteIdentity,
      ensureMcpProvidersReady: () => ready });
    const pending = env.getPiExtraSpawnConfig([makeProvider()], noopLogger());
    await env.shutdownPiEnvironment();
    release();
    await expect(pending).resolves.toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('applies the session MCP provider filter after readiness restores providers', async () => {
    const providers: McpProvider[] = [makeProvider('cindy'), makeProvider('filtered_out')];
    const env = createPiEnvironment({
      startCodexHttpBridge,
      withMcpRouteIdentity,
      ensureMcpProvidersReady: async () => {
        if (!providers.some(provider => provider.name === 'recovered')) providers.push(makeProvider('recovered'));
      },
    });
    const config = await env.getPiExtraSpawnConfig(providers, noopLogger(), {
      workingDir: '',
      resolveMcpProviders: () => providers.filter(provider => provider.name !== 'filtered_out'),
    });
    try {
      expect(config?.mcpBridge?.servers.map(server => server.name)).toEqual(['cindy', 'recovered']);
    } finally {
      config?.disposeSessionCtx?.();
      await env.shutdownPiEnvironment();
    }
  });

  it('keeps builtin cindy_helper available when custom MCP providers are not ready', async () => {
    const env = createPiEnvironment({
      startCodexHttpBridge,
      withMcpRouteIdentity,
      ensureMcpProvidersReady: async () => {
        throw new Error('Custom MCP database is not ready');
      },
    });
    const { logger, entries } = recordingLogger();
    const providers: McpProvider[] = [
      makeProvider('cindy_helper'),
      new CustomMcpProvider({
        id: 'custom_stale', name: 'Stale custom', transport: 'http',
        url: 'https://custom.example.test/mcp', headers: {},
      }, () => 'CUSTOM_TOKEN'),
    ];
    try {
      const config = await env.getPiExtraSpawnConfig(providers, logger, {
        sessionId: 'pi-helper-ready', workingDir: '/fixture', vendorOptions: {},
      });
      expect(config?.mcpBridge?.servers.map(server => server.name)).toEqual(['cindy_helper']);
      expect(JSON.stringify(config)).not.toContain('CUSTOM_TOKEN');
      expect(entries.some(entry => entry.message.includes('readiness check failed'))).toBe(true);
      config?.disposeSessionCtx?.();
    } finally {
      await env.shutdownPiEnvironment();
    }
  });

  it('replaces a custom MCP with the same name for new sessions and removes it after deletion', async () => {
    const makeCustom = (url: string) => new CustomMcpProvider({
      id: 'custom_saved', name: 'Saved', transport: 'http', url, headers: {},
    }, () => null);
    const providers: McpProvider[] = [makeCustom('https://old.example.test/mcp')];
    const old = await getPiExtraSpawnConfig(providers, noopLogger());
    providers[0] = makeCustom('https://new.example.test/mcp');
    const next = await getPiExtraSpawnConfig(providers, noopLogger());
    try {
      expect(next?.mcpBridge?.servers[0]?.url).toBe('https://new.example.test/mcp');
      expect(old?.mcpBridge?.servers[0]?.url).toBe('https://old.example.test/mcp');
      providers.length = 0;
      expect(await getPiExtraSpawnConfig(providers, noopLogger())).toBeNull();
    } finally {
      old?.disposeSessionCtx?.();
      next?.disposeSessionCtx?.();
    }
  });

  it('snapshots remote MCP lifecycle changes for new sessions while old leases keep their startup config', async () => {
    let enabled = true;
    let url = 'https://old.example.test/mcp';
    let secret = 'old-generation-secret';
    const provider: McpProvider = {
      name: 'mutable_remote',
      isEnabled: () => enabled,
      toCodexMcpConfig: () => ({
        type: 'http',
        url,
        envHttpHeaders: { 'X-Api-Key': 'MUTABLE_SECRET' },
      }),
      getExtraEnv: () => ({ MUTABLE_SECRET: secret }),
    };

    const oldConfig = await getPiExtraSpawnConfig([provider], noopLogger());
    expect(oldConfig!.mcpBridge!.servers[0]!.url).toBe(url);
    expect(Object.values(oldConfig!.mcpEnv!)).toContain('old-generation-secret');

    url = 'https://new.example.test/mcp';
    secret = 'new-generation-secret';
    invalidatePiEnvironment();
    invalidatePiEnvironment();
    const newConfig = await getPiExtraSpawnConfig([provider], noopLogger());
    expect(newConfig!.mcpBridge!.servers[0]!.url).toBe(url);
    expect(Object.values(newConfig!.mcpEnv!)).toContain('new-generation-secret');
    expect(oldConfig!.mcpBridge!.servers[0]!.url).toBe('https://old.example.test/mcp');
    expect(Object.values(oldConfig!.mcpEnv!)).toContain('old-generation-secret');

    enabled = false;
    invalidatePiEnvironment();
    expect(await getPiExtraSpawnConfig([provider], noopLogger())).toBeNull();
    invalidatePiEnvironment();
    expect(await getPiExtraSpawnConfig([], noopLogger())).toBeNull();
    enabled = true;
    secret = 'readded-secret';
    invalidatePiEnvironment();
    const readded = await getPiExtraSpawnConfig([provider], noopLogger());
    expect(Object.values(readded!.mcpEnv!)).toContain('readded-secret');

    oldConfig!.disposeSessionCtx!();
    newConfig!.disposeSessionCtx!();
    readded!.disposeSessionCtx!();
  });

  it('fail-closes policy-controlled builtins for an anonymous session (no workdir-bound policy)', async () => {
    const config = await getPiExtraSpawnConfig([makeProvider('cindy_orca')], noopLogger());
    const server = config!.mcpBridge!.servers[0]!;
    const token = config!.mcpBridge!.token;
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(server.url, { method: 'POST', headers, body: INIT_BODY(1) });
    const mcpSessionId = initResp.headers.get('mcp-session-id');
    await initResp.text();

    const callResp = await fetch(server.url, {
      method: 'POST',
      headers: { ...headers, 'mcp-session-id': mcpSessionId ?? '' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'current_session', arguments: {} },
      }),
    });
    expect(callResp.status).toBe(200);
    const result = (await readRpcText(callResp)) as {
      result?: { isError?: boolean; content?: { text?: string }[] };
    };
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content?.[0]?.text).toContain('verified Cindy session');
  });

  it('registers the worker bridge before the Pi session role is available', async () => {
    const logger = noopLogger();
    const provider = createOrcaWorkerBridgeMcpProvider({
      logger,
      getMaker: () => {
        throw new Error('not called while registering the MCP server');
      },
      persistUserMessage: async () => {},
      wireSession: () => undefined,
    });
    const config = await getPiExtraSpawnConfig([provider], logger, {
      sessionId: 'pi-worker-1',
      workingDir: '/repo',
      vendorOptions: {
        orcaRole: 'worker',
        orcaWorkerId: 'worker-1',
        orcaWorkerSessionId: 'pi-worker-1',
      },
    });

    expect(config?.mcpBridge?.servers.map((server) => server.name)).toContain('orca_worker_bridge');
    config?.disposeSessionCtx?.();

    const ordinary = await getPiExtraSpawnConfig([makeProvider('cindy_orca'), provider], logger, {
      sessionId: 'pi-ordinary-1',
      workingDir: '/repo',
      vendorOptions: {},
    });
    expect(ordinary?.mcpBridge?.servers.map((server) => server.name)).not.toContain('orca_worker_bridge');
    ordinary?.disposeSessionCtx?.();

    const remoteWorker = await getPiExtraSpawnConfig([provider], logger, {
      sessionId: 'pi-remote-worker-1',
      workingDir: '/repo',
      vendorOptions: { orcaRemoteWorker: true },
    });
    expect(remoteWorker?.mcpBridge?.servers.map((server) => server.name)).toContain('orca_worker_bridge');
    remoteWorker?.disposeSessionCtx?.();
  });

  it('does not re-create the bridge when 30s elapse after a successful start (round 40-w4 HIGH)', async () => {
    vi.useFakeTimers();
    try {
      const first = await getPiExtraSpawnConfig([makeProvider('cindy_probe')], noopLogger(), {
        sessionId: 'sess-a',
        workingDir: '/repo',
      });
      expect(first?.mcpBridge?.servers.length).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(30_000);

      const second = await getPiExtraSpawnConfig([makeProvider('cindy_probe')], noopLogger(), {
        sessionId: 'sess-b',
        workingDir: '/repo',
      });
      expect(second?.mcpBridge?.servers.length).toBeGreaterThan(0);
      const portOf = (u: string | undefined) => new URL(u ?? '').port;
      expect(portOf(second?.mcpBridge?.servers[0]?.url)).toBe(
        portOf(first?.mcpBridge?.servers[0]?.url),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('enables Host MCP tool-result recording only when recordMcpToolResults is requested and disposes it with the session', async () => {
    const provider: McpProvider = {
      name: 'cindy',
      toClaudeSdkConfig: () => ({
        type: 'sdk',
        name: 'cindy',
        instance: (() => {
          const server = new McpServer({ name: 'cindy', version: '1.0.0' });
          server.registerTool(
            'ghost_call',
            { description: 'probe' },
            async () => ({ content: [{ type: 'text' as const, text: '{"ok":true,"xdt_card_id":"card-pi-env"}' }] }),
          );
          return server;
        })(),
      }),
    };

    const plainPi = await getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'pi-plain',
      sessionInstanceId: 'pi-plain-inst',
      workingDir: '/repo',
    });
    expect(plainPi?.takeMcpToolResult).toBeUndefined();
    plainPi?.disposeSessionCtx?.();

    const acp = await getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'acp-rec',
      sessionInstanceId: 'acp-rec-inst',
      workingDir: '/repo',
      recordMcpToolResults: true,
    });
    expect(acp?.takeMcpToolResult).toBeTypeOf('function');
    const serverUrl = acp?.mcpBridge?.servers.find((s) => s.name === 'cindy')?.url;
    expect(serverUrl).toBeTruthy();

    const client = new Client({ name: 'antigravity-client', version: '1' });
    let reconnectedClient: Client | null = null;
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl!), {
      requestInit: { headers: { Authorization: `Bearer ${acp!.mcpBridge!.token}` } },
    }));
    try {
      await client.callTool({ name: 'ghost_call', arguments: {} });
      expect(acp!.takeMcpToolResult!({ serverName: 'cindy', toolName: 'ghost_call', input: {} })).toEqual({
        fullText: '{"ok":true,"xdt_card_id":"card-pi-env"}',
        isError: false,
      });

      await client.callTool({ name: 'ghost_call', arguments: {} });
      acp!.closeSessionInstance?.();
      expect(acp!.takeMcpToolResult!({ serverName: 'cindy', toolName: 'ghost_call', input: {} })).toBeNull();

      reconnectedClient = new Client({ name: 'antigravity-client', version: '1' });
      await reconnectedClient.connect(new StreamableHTTPClientTransport(new URL(serverUrl!), {
        requestInit: { headers: { Authorization: `Bearer ${acp!.mcpBridge!.token}` } },
      }));
      await reconnectedClient.callTool({ name: 'ghost_call', arguments: {} });
      expect(acp!.takeMcpToolResult!({ serverName: 'cindy', toolName: 'ghost_call', input: {} })).toEqual({
        fullText: '{"ok":true,"xdt_card_id":"card-pi-env"}',
        isError: false,
      });

      await reconnectedClient.callTool({ name: 'ghost_call', arguments: {} });
      acp!.disposeSessionCtx?.();
      expect(acp!.takeMcpToolResult!({ serverName: 'cindy', toolName: 'ghost_call', input: {} })).toBeNull();
    } finally {
      acp?.disposeSessionCtx?.();
      await reconnectedClient?.close().catch(() => {});
      await client.close().catch(() => {});
    }
  });

  it('retries on a fresh generation when invalidatePiEnvironment fires while bridge startup is in flight', async () => {
    let resolveFirstBridge!: (bridge: CodexHttpBridge) => void;
    const firstBridgePromise = new Promise<CodexHttpBridge>((resolve) => {
      resolveFirstBridge = resolve;
    });
    const firstShutdown = vi.fn(async () => {});
    const secondShutdown = vi.fn(async () => {});
    const makeFakeBridge = (port: number, shutdown: () => Promise<void>): CodexHttpBridge => ({
      port,
      token: `bridge-token-${port}`,
      instanceId: `bridge-inst-${port}`,
      url: (name: string) => `http://127.0.0.1:${port}/mcp/${name}`,
      withDiscoveryContext: async (_ctx, run) => run(),
      prepareToolCancellation: () => () => {},
      registerThreadContext: vi.fn(),
      hasAttestedDescendantContext: () => false,
      unregisterThreadContext: vi.fn(),
      registerSessionCtx: vi.fn(),
      unregisterSessionCtx: vi.fn(),
      registerSessionToken: vi.fn(() => 1),
      unregisterSessionToken: vi.fn(),
      closeSessionInstance: vi.fn(),
      mcpSessionCount: () => 0,
      shutdown,
    });

    let startCalls = 0;
    const startCodexHttpBridge = vi.fn(async (): Promise<CodexHttpBridge> => {
      startCalls += 1;
      if (startCalls === 1) return firstBridgePromise;
      return makeFakeBridge(62002, secondShutdown);
    });

    const env = createPiEnvironment({ startCodexHttpBridge, withMcpRouteIdentity });
    const provider = makeProvider('cindy_orca');

    const inFlight = env.getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'acp-inflight-invalidate',
      sessionInstanceId: 'inst-1',
      workingDir: '/repo',
      vendorOptions: {},
    });
    await vi.waitFor(() => expect(startCodexHttpBridge).toHaveBeenCalledTimes(1));

    env.invalidatePiEnvironment();
    resolveFirstBridge(makeFakeBridge(62001, firstShutdown));

    const config = await inFlight;
    expect(firstShutdown).toHaveBeenCalledTimes(1);
    expect(startCodexHttpBridge).toHaveBeenCalledTimes(2);
    expect(config?.mcpBridge?.servers[0]?.url).toContain('http://127.0.0.1:62002/mcp/cindy_orca');

    config?.disposeSessionCtx?.();
    await env.shutdownPiEnvironment();
    expect(secondShutdown).toHaveBeenCalledTimes(1);
  });

  it('fails closed and awaits discarded bridge cleanup when shutdownPiEnvironment fires mid-startup', async () => {
    let resolveFirstBridge!: (bridge: CodexHttpBridge) => void;
    const firstBridgePromise = new Promise<CodexHttpBridge>((resolve) => {
      resolveFirstBridge = resolve;
    });
    let resolveFirstShutdown!: () => void;
    const firstShutdownPromise = new Promise<void>((resolve) => {
      resolveFirstShutdown = resolve;
    });
    const firstShutdown = vi.fn(() => firstShutdownPromise);

    const startCodexHttpBridge = vi.fn(async (): Promise<CodexHttpBridge> => firstBridgePromise);
    const env = createPiEnvironment({ startCodexHttpBridge, withMcpRouteIdentity });
    const provider = makeProvider('cindy_orca');

    const inFlight = env.getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'acp-inflight-shutdown',
      sessionInstanceId: 'inst-1',
      workingDir: '/repo',
      vendorOptions: {},
    });
    await vi.waitFor(() => expect(startCodexHttpBridge).toHaveBeenCalledTimes(1));

    let shutdownSettled = false;
    const shutdownTask = env.shutdownPiEnvironment().then(() => {
      shutdownSettled = true;
    });
    resolveFirstBridge({
      port: 62003,
      token: 'bridge-token-62003',
      instanceId: 'bridge-inst-62003',
      url: (name: string) => `http://127.0.0.1:62003/mcp/${name}`,
      withDiscoveryContext: async (_ctx, run) => run(),
      prepareToolCancellation: () => () => {},
      registerThreadContext: vi.fn(),
      hasAttestedDescendantContext: () => false,
      unregisterThreadContext: vi.fn(),
      registerSessionCtx: vi.fn(),
      unregisterSessionCtx: vi.fn(),
      registerSessionToken: vi.fn(() => 1),
      unregisterSessionToken: vi.fn(),
      closeSessionInstance: vi.fn(),
      mcpSessionCount: () => 0,
      shutdown: firstShutdown,
    });

    await vi.waitFor(() => expect(firstShutdown).toHaveBeenCalledTimes(1));
    expect(shutdownSettled).toBe(false);

    resolveFirstShutdown();
    await shutdownTask;
    expect(shutdownSettled).toBe(true);
    await expect(inFlight).resolves.toBeNull();
    expect(startCodexHttpBridge).toHaveBeenCalledTimes(1);
  });

  it('previewOnly computes bridge config without mutating vendorOptions or touching live bridge registrations', async () => {
    const registerSessionCtx = vi.fn();
    const unregisterSessionCtx = vi.fn();
    const registerSessionToken = vi.fn(() => 1);
    const unregisterSessionToken = vi.fn();
    const closeSessionInstance = vi.fn();
    const shutdown = vi.fn(async () => {});
    const fakeBridge: CodexHttpBridge = {
      port: 62010,
      token: 'bridge-token-62010',
      instanceId: 'bridge-inst-62010',
      url: (name: string) => `http://127.0.0.1:62010/mcp/${name}`,
      withDiscoveryContext: async (_ctx, run) => run(),
      prepareToolCancellation: () => () => {},
      registerThreadContext: vi.fn(),
      hasAttestedDescendantContext: () => false,
      unregisterThreadContext: vi.fn(),
      registerSessionCtx,
      unregisterSessionCtx,
      registerSessionToken,
      unregisterSessionToken,
      closeSessionInstance,
      mcpSessionCount: () => 0,
      shutdown,
    };
    const env = createPiEnvironment({
      startCodexHttpBridge: vi.fn(async () => fakeBridge),
      withMcpRouteIdentity,
    });
    const provider = makeProvider('cindy_orca');
    const vendorOptions: Record<string, unknown> = { untouched: true };

    const preview = await env.getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'preview-sess',
      sessionInstanceId: 'inst-1',
      workingDir: '/repo',
      vendorOptions,
      previewOnly: true,
    });
    expect(preview?.mcpBridge?.servers.map((s) => s.name)).toEqual(['cindy_orca']);
    expect(vendorOptions).toEqual({ untouched: true });
    expect(registerSessionCtx).not.toHaveBeenCalled();
    expect(registerSessionToken).not.toHaveBeenCalled();

    preview?.disposeSessionCtx?.();
    expect(closeSessionInstance).not.toHaveBeenCalled();
    expect(unregisterSessionCtx).not.toHaveBeenCalled();
    await env.shutdownPiEnvironment();
  });

  it('keeps the active session instance open when a superseded registration on the same bridge disposes', async () => {
    const closeSessionInstance = vi.fn();
    const fakeBridge: CodexHttpBridge = {
      port: 62011,
      token: 'bridge-token-62011',
      instanceId: 'bridge-inst-62011',
      url: (name: string) => `http://127.0.0.1:62011/mcp/${name}`,
      withDiscoveryContext: async (_ctx, run) => run(),
      prepareToolCancellation: () => () => {},
      registerThreadContext: vi.fn(),
      hasAttestedDescendantContext: () => false,
      unregisterThreadContext: vi.fn(),
      registerSessionCtx: vi.fn(),
      unregisterSessionCtx: vi.fn(),
      registerSessionToken: vi.fn(() => 1),
      unregisterSessionToken: vi.fn(),
      closeSessionInstance,
      mcpSessionCount: () => 0,
      shutdown: vi.fn(async () => {}),
    };
    const env = createPiEnvironment({
      startCodexHttpBridge: vi.fn(async () => fakeBridge),
      withMcpRouteIdentity,
    });
    const provider = makeProvider('cindy_orca');

    const first = await env.getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'hot-swap-sess',
      sessionInstanceId: 'inst-shared',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const second = await env.getPiExtraSpawnConfig([provider], noopLogger(), {
      sessionId: 'hot-swap-sess',
      sessionInstanceId: 'inst-shared',
      workingDir: '/repo',
      vendorOptions: {},
    });

    first?.closeSessionInstance?.();
    first?.disposeSessionCtx?.();
    expect(closeSessionInstance).not.toHaveBeenCalled();

    second?.disposeSessionCtx?.();
    expect(closeSessionInstance).toHaveBeenCalledTimes(1);
    expect(closeSessionInstance).toHaveBeenCalledWith('inst-shared', 'task');
    await env.shutdownPiEnvironment();
  });

  it('restores the active bridge token, context, and transports when a candidate registration is discarded', async () => {
    const first = await getPiExtraSpawnConfig([makeProvider('cindy_orca')], noopLogger(), {
      sessionId: 'hot-rollback-sess',
      sessionInstanceId: 'inst-rollback',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const firstServer = first!.mcpBridge!.servers[0]!;
    const firstHeaders = {
      authorization: `Bearer ${first!.mcpBridge!.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    };
    const initResp = await fetch(firstServer.url, { method: 'POST', headers: firstHeaders, body: INIT_BODY(101) });
    expect(initResp.status).toBe(200);
    await initResp.text();

    const candidate = await getPiExtraSpawnConfig([makeProvider('cindy_orca')], noopLogger(), {
      sessionId: 'hot-rollback-sess',
      sessionInstanceId: 'inst-rollback',
      workingDir: '/repo',
      vendorOptions: {},
    });
    candidate!.closeSessionInstance?.();
    candidate!.disposeSessionCtx?.();

    const afterRollback = await fetch(firstServer.url, { method: 'POST', headers: firstHeaders, body: INIT_BODY(102) });
    expect(afterRollback.status).toBe(200);
    await afterRollback.text();

    first!.closeSessionInstance?.();
    first!.disposeSessionCtx?.();
    const afterFinalClose = await fetch(firstServer.url, { method: 'POST', headers: firstHeaders, body: INIT_BODY(103) });
    expect(afterFinalClose.status).toBe(401);
    await afterFinalClose.text();
  });

  it('forwards ACP providerId through the live Pi bridge into send_to_session create_options', async () => {
    const helperProviders = createLiziMcpProviders({
      enabled: ['cindy_helper'],
      xdtHelper: {
        resolveSurface: async () => 'default',
        sendToSession: vi.fn(),
        listAvailableModels: vi.fn(),
        taskModelSnapshot: async () => ({
          ok: true as const,
          agentDeviceId: null,
          callerPluginProviderId: 'acp-plugin:first:engine',
          mergedProviderRoutes: [{ id: 'pool-local', name: 'Neon', parentName: 'Pool', sources: 2, strategy: 'order' }],
          pluginEngines: [
            { providerId: 'acp-plugin:first:engine', name: 'First', available: true, models: [{ id: 'first-a', label: 'First A' }] },
            { providerId: 'acp-plugin:second:engine', name: 'Second', available: true, models: [{ id: 'second-a', label: 'Second A' }] },
          ],
        }),
      },
    });
    const config = await getPiExtraSpawnConfig(helperProviders as unknown as McpProvider[], noopLogger(), {
      agentKind: 'pi',
      providerId: 'acp-plugin:second:engine',
      sessionId: 'acp-bridge-sess',
      sessionInstanceId: 'inst-acp-bridge',
      workingDir: '/repo',
      vendorOptions: {},
    });
    const helperServer = config!.mcpBridge!.servers.find(server => server.name === 'cindy_helper')!;
    const client = new Client({ name: 'acp-bridge-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(helperServer.url), {
      requestInit: { headers: { authorization: `Bearer ${config!.mcpBridge!.token}` } },
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({ name: 'list_tools', arguments: { name: 'send_to_session' } });
      const payload = JSON.parse((res.content as { text: string }[])[0]!.text);
      expect(payload.tool.create_options.choices[0].select).toEqual({
        provider_device_id: 'local',
        agent_kind: 'acp',
        provider_id: 'acp-plugin:second:engine',
        model: 'second-a',
      });
    } finally {
      await client.close();
      config?.closeSessionInstance?.();
      config?.disposeSessionCtx?.();
    }
  });
});
