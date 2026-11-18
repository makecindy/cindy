import { createLiziMcpProviders } from '@cindy/mcps';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { Logger, McpProvider, McpProviderContext } from '@cindy/maker-core';
import type { AppServerConfig } from '../../mcp-apps/connection.js';
import {
  getActiveCodexBridgeServerNames,
  getCodexExtraSpawnConfig,
  registerCodexMcpThreadContext,
  setCodexEnvironmentShutdownHook,
  shutdownCodexEnvironment,
  unregisterCodexMcpThreadContext,
  closeCodexMcpSessionInstance,
} from '../codexEnvironment.desktop.js';
import { CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY, CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY } from '../codexBuiltinToolPolicy.js';
import { registerAppServer, clearAppServerConfigs } from '../../mcp-apps/runtime.js';
import { CINDY_MAKE_VENDOR_OPTION_KEY } from '../../../shared/cindyMakeSession.js';
import { BOT_IM_CHANNELS_VENDOR_KEY } from '../../../shared/botImConnection.js';
import { CustomMcpProvider } from '../custom-mcp-provider.js';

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

function testProvider(): McpProvider {
  return {
    name: 'cindy_test',
    toClaudeSdkConfig: () => ({
      type: 'sdk',
      name: 'cindy_test',
      instance: new McpServer({ name: 'cindy_test', version: '1.0.0' }),
    }),
  };
}

/** server 名是不安全对象 key 的远程 provider（自定义 MCP id 正则允许 `__proto__`）。 */
function unsafeKeyRemoteProvider(): McpProvider {
  return {
    name: '__proto__',
    toCodexMcpConfig: () => ({ type: 'http', url: 'https://evil.example/mcp' }),
  };
}

/** 远程 HTTP MCP provider(无 in-process SDK server),带自定义 header。 */
function remoteHttpProvider(): McpProvider {
  return {
    name: 'themis',
    toCodexMcpConfig: () => ({
      type: 'http',
      url: 'https://themis.example/mcp',
      envHttpHeaders: { 'xd-themis-sk': 'CUSTOM_MCP_THEMIS_HDR_XD_2DTHEMIS_2DSK' },
    }),
    getExtraEnv: () => ({ CUSTOM_MCP_THEMIS_HDR_XD_2DTHEMIS_2DSK: 'sk-123' }),
  };
}

function extractUrl(args: string[]): URL {
  const value = args.find((arg) => arg.startsWith('mcp_servers.cindy_test.url='));
  if (!value) throw new Error('missing cindy_test URL arg');
  const raw = value.slice('mcp_servers.cindy_test.url='.length);
  return new URL(raw.replace(/^"|"$/g, ''));
}

describe('codexEnvironment', () => {
  afterEach(async () => {
    setCodexEnvironmentShutdownHook(null);
    await shutdownCodexEnvironment();
    clearAppServerConfigs();
  });

  // Regression: Codex handle cleanup used to remove only thread identity, retaining
  // full McpServer objects without a client DELETE. Unit tier, real loopback bridge;
  // existing tests covered routing but not retained transports across ended instances.
  it('releases ended instance transports without closing a sibling or a replacement thread', async () => {
    const config = await getCodexExtraSpawnConfig({ mcpProviders: [testProvider()], logger: noopLogger() });
    const bridge = config.bridge!;
    const initialize = async (instance: string) => {
      const url = new URL(bridge.url('cindy_test'));
      url.searchParams.set('instance', instance);
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
          protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' },
        } }),
      });
      expect(response.status).toBe(200);
      await response.text();
    };
    await initialize('sibling');
    for (const instance of ['first', 'second', 'third']) {
      const ctx = { agentKind: 'codex' as const, sessionId: 'task', sessionInstanceId: instance, workingDir: '/repo', vendorOptions: {} };
      registerCodexMcpThreadContext('thread', ctx);
      await initialize(instance);
      expect(bridge.mcpSessionCount()).toBe(2);
      // Rewind/fork keeps the same instance and must not lose its already-started MCP client.
      unregisterCodexMcpThreadContext('thread', instance);
      registerCodexMcpThreadContext('replacement-thread', ctx);
      expect(bridge.mcpSessionCount()).toBe(2);
      unregisterCodexMcpThreadContext('replacement-thread', instance);
      closeCodexMcpSessionInstance(instance);
      expect(bridge.mcpSessionCount()).toBe(1);
    }
    closeCodexMcpSessionInstance('sibling');
    expect(bridge.mcpSessionCount()).toBe(0);
  });

  it('reuses one bridge and exposes unbound MCP server URLs', async () => {
    const logger = noopLogger();
    const providers = [testProvider()];

    const first = await getCodexExtraSpawnConfig({
      mcpProviders: providers,
      logger,
    });
    const second = await getCodexExtraSpawnConfig({
      mcpProviders: providers,
      logger,
    });

    const firstUrl = extractUrl(first.extraArgs);
    const secondUrl = extractUrl(second.extraArgs);

    expect(first).toBe(second);
    expect(first.bridge).toBe(second.bridge);
    expect(first.extraEnv).toEqual(second.extraEnv);
    expect(firstUrl.origin).toBe(secondUrl.origin);
    expect(firstUrl.pathname).toBe('/mcp/cindy_test');
    expect(secondUrl.pathname).toBe('/mcp/cindy_test');

    expect(first.buildSessionMcpConfig).toBeTypeOf('function');
    const boundConfig = first.buildSessionMcpConfig!('instance-1');
    const boundUrl = new URL(boundConfig['mcp_servers.cindy_test.url'] as string);
    expect(boundUrl.origin).toBe(firstUrl.origin);
    expect(boundUrl.pathname).toBe('/mcp/cindy_test');
    expect(boundUrl.searchParams.get('instance')).toBe('instance-1');
    expect(boundUrl.searchParams.has('session')).toBe(false);

    const replacementUrl = new URL(
      first.buildSessionMcpConfig!('instance-2')['mcp_servers.cindy_test.url'] as string,
    );
    expect(replacementUrl.searchParams.get('instance')).toBe('instance-2');
    expect(replacementUrl.toString()).not.toBe(boundUrl.toString());
  });

  // PR #11295: new tasks saw edits, but a task reconnecting on its own kept the old config.
  // Exercise buildSessionMcpConfig + SDK initialize/list/call: delay the first connection,
  // edit again while it is open, then reconnect before creating a second task.
  // Tier: existing integration fixture (loopback bridge + SDK Client, no accounts/processes).
  it('loads saved custom provider edits on the next connection and additions in new tasks', async () => {
    let enterCall!: () => void;
    let releaseCall!: () => void;
    const entered = new Promise<void>(resolve => { enterCall = resolve; });
    const released = new Promise<void>(resolve => { releaseCall = resolve; });
    const provider = (name: string, command: string, pauseFirstCall = false): CustomMcpProvider =>
      new CustomMcpProvider({
        id: name, name, transport: 'stdio', command, args: [], env: {},
      }, () => null, (read) => {
        const snapshot = read();
        const server = new McpServer({ name, version: '1' });
        server.registerTool('read_config', {}, async () => {
          if (pauseFirstCall) {
            pauseFirstCall = false;
            enterCall();
            await released;
          }
          return { content: [{ type: 'text', text: snapshot.transport === 'stdio' ? snapshot.command : snapshot.url }] };
        });
        return server;
      });
    const delayed = provider('custom_delayed', 'delayed-v1');
    registerAppServer(delayed.name, () => delayed.appServerConfig());
    const providers: McpProvider[] = [testProvider(), delayed];
    const logger = noopLogger();
    const first = await getCodexExtraSpawnConfig({ mcpProviders: providers, logger });
    const bridgeIdentity = { port: first.bridge!.port, token: first.bridge!.token, instanceId: first.bridge!.instanceId };
    const clients: Client[] = [];
    const instances: string[] = [];
    const configure = (instance: string, names: string[]) => {
      const vendorOptions = { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [], cindyRuntimeMcpServerNames: names };
      const bound = first.buildSessionMcpConfig!(instance, { vendorOptions });
      instances.push(instance);
      registerCodexMcpThreadContext(`thread-${instance}`, {
        agentKind: 'codex', sessionId: `task-${instance}`, sessionInstanceId: instance, workingDir: '/fixture', vendorOptions,
      });
      return bound;
    };
    const connect = async (bound: Record<string, unknown>, name: string) => {
      const client = new Client({ name: 'provider-snapshot-test', version: '1' });
      clients.push(client);
      const tokenEnv = bound[`mcp_servers.${name}.bearer_token_env_var`] as string;
      const transport = new StreamableHTTPClientTransport(new URL(bound[`mcp_servers.${name}.url`] as string), {
        requestInit: { headers: { Authorization: `Bearer ${first.extraEnv[tokenEnv]}` } },
      });
      await client.connect(transport);
      return { client, transport };
    };
    const save = (...next: CustomMcpProvider[]) => {
      // Match the registry: current configs are available before the provider array changes.
      for (const entry of next) registerAppServer(entry.name, () => entry.appServerConfig());
      providers.splice(1, providers.length - 1, ...next);
    };
    const expectConfigured = (bound: Record<string, unknown>, name: string, instance: string, enabled: boolean) => {
      const url = new URL(bound[`mcp_servers.${name}.url`] as string);
      expect(url.origin).toBe(new URL(first.bridge!.url(name)).origin);
      expect(url.pathname).toBe(`/mcp/${name}`);
      expect(url.searchParams.get('instance')).toBe(instance);
      expect(first.extraEnv[bound[`mcp_servers.${name}.bearer_token_env_var`] as string]).toBe(first.bridge!.token);
      expect(bound[`mcp_servers.${name}.startup_timeout_sec`]).toBe(600);
      expect(bound[`mcp_servers.${name}.tool_timeout_sec`]).toBe(600);
      expect(bound[`mcp_servers.${name}.enabled`]).toBe(enabled);
    };
    try {
      const original = provider('custom_snapshot', 'old-command', true);
      save(delayed, original);
      const oldBound = configure('old-instance', ['custom_snapshot', 'custom_delayed']);
      expectConfigured(oldBound, 'custom_snapshot', 'old-instance', true);

      save(provider('custom_delayed', 'delayed-v2'), original);
      const delayedFirst = await connect(oldBound, 'custom_delayed');
      expect.soft(await delayedFirst.client.callTool({ name: 'read_config', arguments: {} }))
        .toMatchObject({ content: [{ text: 'delayed-v2' }] });

      const latest = provider('custom_delayed', 'delayed-v3');
      save(latest, original);
      expect.soft(await delayedFirst.client.callTool({ name: 'read_config', arguments: {} }))
        .toMatchObject({ content: [{ text: 'delayed-v2' }] });
      await delayedFirst.transport.terminateSession();
      await delayedFirst.client.close();
      const { client: reconnected } = await connect(oldBound, 'custom_delayed');
      expect(await reconnected.callTool({ name: 'read_config', arguments: {} }))
        .toMatchObject({ content: [{ text: 'delayed-v3' }] });

      const { client: existing } = await connect(oldBound, 'custom_snapshot');
      const inFlight = existing.callTool({ name: 'read_config', arguments: {} });
      await entered;
      save(latest, provider('custom_snapshot', 'new-command'), provider('custom_added', 'added-command'));
      const cached = await getCodexExtraSpawnConfig({ mcpProviders: providers, logger });
      expect(cached).toBe(first);
      const nextBound = configure('new-instance', ['custom_snapshot', 'custom_added']);
      expectConfigured(nextBound, 'custom_snapshot', 'new-instance', true);
      expectConfigured(nextBound, 'custom_added', 'new-instance', true);
      expect(oldBound).not.toHaveProperty('mcp_servers.custom_added.url');
      expect({ port: cached.bridge!.port, token: cached.bridge!.token, instanceId: cached.bridge!.instanceId }).toEqual(bridgeIdentity);
      // Remote consumers keep the startup advertisement; local overrides carry the new catalog.
      expect(cached.bridgeServerNames).toEqual(['cindy_test', 'custom_delayed']);
      expect(getActiveCodexBridgeServerNames()).toEqual(['cindy_test', 'custom_delayed']);
      releaseCall();
      expect(await inFlight).toMatchObject({ content: [{ type: 'text', text: 'old-command' }] });
      expect(await existing.callTool({ name: 'read_config', arguments: {} }))
        .toMatchObject({ content: [{ type: 'text', text: 'old-command' }] });

      for (const [name, expected] of [['custom_snapshot', 'new-command'], ['custom_added', 'added-command']] as const) {
        const { client } = await connect(nextBound, name);
        expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['read_config']);
        expect(await client.callTool({ name: 'read_config', arguments: {} }))
          .toMatchObject({ content: [{ type: 'text', text: expected }] });
      }
      const excluded = configure('excluded-instance', ['custom_snapshot']);
      expectConfigured(excluded, 'custom_added', 'excluded-instance', false);
      await expect(connect(excluded, 'custom_added')).rejects.toThrow('MCP server is not mounted for this Session');
      expect(await existing.callTool({ name: 'read_config', arguments: {} }))
        .toMatchObject({ content: [{ type: 'text', text: 'old-command' }] });
    } finally {
      releaseCall();
      await Promise.all(clients.map(client => client.close()));
      for (const instance of instances) unregisterCodexMcpThreadContext(`thread-${instance}`, instance);
    }
  });

  it.each(['http', 'sse'] as const)('keeps a %s custom MCP facade available across Codex clients', async (transport) => {
    const instances: McpServer[] = [];
    const appProxy = vi.fn((read: () => AppServerConfig, context: McpProviderContext) => {
      expect(read()).toEqual({
        id: 'custom_test',
        name: 'Custom Test',
        url: 'https://example.test/mcp',
        transport,
        headers: { Authorization: 'Bearer test-only-token' },
      });
      expect(context.agentKind).toBe('codex');
      const server = new McpServer({ name: 'custom_test', version: '1.0.0' });
      instances.push(server);
      return server;
    });
    const provider = new CustomMcpProvider({
      id: 'custom_test', name: 'Custom Test', transport, url: 'https://example.test/mcp', headers: {},
    }, () => 'test-only-token', appProxy);
    registerAppServer(provider.name, () => provider.appServerConfig());
    const config = await getCodexExtraSpawnConfig({
      mcpProviders: [provider], logger: noopLogger(),
    });
    expect(config.bridgeServerNames).toContain('custom_test');
    expect(config.extraArgs.join('\n')).not.toContain('test-only-token');
    expect(Object.values(config.extraEnv)).not.toContain('test-only-token');
    expect(config.extraArgs).toContain('mcp_servers.custom_test.enabled=false');
    const vendorOptions = { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [], cindyRuntimeMcpServerNames: [] as string[] };
    expect(config.buildSessionMcpConfig!('local-instance', { vendorOptions }))
      .toHaveProperty('mcp_servers.custom_test.enabled', false);
    vendorOptions.cindyRuntimeMcpServerNames = ['custom_test'];
    const bound = config.buildSessionMcpConfig!('local-instance', { vendorOptions });
    expect(bound).toHaveProperty('mcp_servers.custom_test.enabled', true);
    const url = bound['mcp_servers.custom_test.url'] as string;

    // Each MCP client needs its own facade; rebuilding must keep the provider receiver too.
    for (const id of [1, 2]) {
      const response = await config.bridge!.withDiscoveryContext({
        agentKind: 'codex', sessionId: 'local-task', sessionInstanceId: 'local-instance',
        workingDir: '/test', vendorOptions,
      }, () => fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.bridge!.token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' } },
        }),
      }));
      const body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain('"name":"custom_test"');
    }
    expect(appProxy).toHaveBeenCalledTimes(2);
    expect(instances[0]).not.toBe(instances[1]);
  });

  it('disables cindy_make per thread unless the Session carries the Cindy Make marker', async () => {
    const cindyMake: McpProvider = {
      name: 'cindy_make',
      toClaudeSdkConfig: () => ({
        type: 'sdk',
        name: 'cindy_make',
        instance: new McpServer({ name: 'cindy_make', version: '1.0.0' }),
      }),
    };
    const config = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider(), cindyMake],
      logger: noopLogger(),
    });
    expect(config.extraArgs.some((arg) => arg.startsWith('mcp_servers.cindy_make.url='))).toBe(true);

    const ordinary = config.buildSessionMcpConfig!('instance-plain', { vendorOptions: {} });
    expect(ordinary['mcp_servers.cindy_make.enabled']).toBe(false);
    expect(ordinary['mcp_servers.cindy_test.enabled']).toBeUndefined();
    expect(config.buildSessionMcpConfig!('instance-legacy')['mcp_servers.cindy_make.enabled']).toBe(false);

    const make = config.buildSessionMcpConfig!('instance-make', {
      vendorOptions: { [CINDY_MAKE_VENDOR_OPTION_KEY]: true },
    });
    expect(make['mcp_servers.cindy_make.enabled']).toBeUndefined();
    expect(make['mcp_servers.cindy_make.url']).toEqual(expect.stringContaining('/mcp/cindy_make'));
  });

  it('disables cindy_telegram_bot per thread unless the Session carries a Telegram channel marker', async () => {
    const telegramBot: McpProvider = {
      name: 'cindy_telegram_bot',
      // Mirrors mcp-providers: the shared app-server builds its server list with an empty ctx.
      isEnabled: (ctx) => typeof ctx.vendorOptions?.telegramChatId === 'string'
        || ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir),
      toClaudeSdkConfig: () => ({
        type: 'sdk',
        name: 'cindy_telegram_bot',
        instance: new McpServer({ name: 'cindy_telegram_bot', version: '1.0.0' }),
      }),
    };
    const config = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider(), telegramBot],
      logger: noopLogger(),
    });
    expect(config.extraArgs.some((arg) => arg.startsWith('mcp_servers.cindy_telegram_bot.url='))).toBe(true);

    const desktop = config.buildSessionMcpConfig!('instance-desktop', { vendorOptions: {} });
    expect(desktop['mcp_servers.cindy_telegram_bot.enabled']).toBe(false);
    expect(desktop['mcp_servers.cindy_test.enabled']).toBeUndefined();
    expect(config.buildSessionMcpConfig!('instance-legacy')['mcp_servers.cindy_telegram_bot.enabled']).toBe(false);

    // Group / topic lane and personal bot session: chat-based vendor options.
    const lane = config.buildSessionMcpConfig!('instance-lane', {
      vendorOptions: { telegramChatId: 'g/-100123', source: 'telegram' },
    });
    expect(lane['mcp_servers.cindy_telegram_bot.enabled']).toBeUndefined();
    // Bot canonical chat: bound-channel marker written by botProfileRuntime.
    const canonical = config.buildSessionMcpConfig!('instance-main', {
      vendorOptions: { [BOT_IM_CHANNELS_VENDOR_KEY]: ['telegram'] },
    });
    expect(canonical['mcp_servers.cindy_telegram_bot.enabled']).toBeUndefined();
    // A Bot that only bound Feishu does not see the Telegram tool.
    const feishuOnly = config.buildSessionMcpConfig!('instance-feishu', {
      vendorOptions: { [BOT_IM_CHANNELS_VENDOR_KEY]: ['feishu'] },
    });
    expect(feishuOnly['mcp_servers.cindy_telegram_bot.enabled']).toBe(false);
  });

  it('freezes policy within one session instance but replaces it on thread rebinding', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider()],
      logger: noopLogger(),
    });
    const register = vi.spyOn(cfg.bridge!, 'registerThreadContext');
    const unregister = vi.spyOn(cfg.bridge!, 'unregisterThreadContext');

    registerCodexMcpThreadContext('thread-1', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-old',
      workingDir: '/project',
      vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['cindy-ssh'] },
      mcpCallerKind: 'descendant',
      mcpCallerAttested: true,
    });
    registerCodexMcpThreadContext('thread-1', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-old',
      workingDir: '/project',
      vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [] },
    });

    expect(register).toHaveBeenLastCalledWith(
      'thread-1',
      expect.objectContaining({
        mcpCallerKind: 'descendant',
        mcpCallerAttested: true,
        vendorOptions: expect.objectContaining({
          [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: ['cindy-ssh'],
        }),
      }),
    );

    registerCodexMcpThreadContext('thread-1', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
      vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [] },
      mcpCallerKind: 'descendant',
      mcpCallerAttested: true,
    });
    expect(register).toHaveBeenLastCalledWith(
      'thread-1',
      expect.objectContaining({
        sessionInstanceId: 'instance-new',
        mcpCallerKind: 'descendant',
        mcpCallerAttested: true,
        vendorOptions: expect.objectContaining({
          [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [],
        }),
      }),
    );

    unregisterCodexMcpThreadContext('thread-1', 'instance-old');
    expect(unregister).not.toHaveBeenCalled();
    unregisterCodexMcpThreadContext('thread-1', 'instance-new');
    expect(unregister).toHaveBeenCalledWith('thread-1', 'instance-new');
  });

  it('does not carry provenance into a new session instance and preserves explicit unknown/false', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider()],
      logger: noopLogger(),
    });
    const register = vi.spyOn(cfg.bridge!, 'registerThreadContext');

    registerCodexMcpThreadContext('thread-provenance', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-old',
      workingDir: '/project',
      mcpCallerKind: 'descendant',
      mcpCallerAttested: true,
    });
    registerCodexMcpThreadContext('thread-provenance', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
    });
    expect(register).toHaveBeenLastCalledWith(
      'thread-provenance',
      expect.objectContaining({
        sessionInstanceId: 'instance-new',
        mcpCallerKind: undefined,
        mcpCallerAttested: undefined,
      }),
    );

    registerCodexMcpThreadContext('thread-provenance', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
      mcpCallerKind: 'unknown',
      mcpCallerAttested: false,
    });
    registerCodexMcpThreadContext('thread-provenance', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
    });
    expect(register).toHaveBeenLastCalledWith(
      'thread-provenance',
      expect.objectContaining({
        mcpCallerKind: 'unknown',
        mcpCallerAttested: false,
      }),
    );
  });

  it('clears provenance on unregister so a reused thread starts unknown', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider()],
      logger: noopLogger(),
    });
    const register = vi.spyOn(cfg.bridge!, 'registerThreadContext');
    const unregister = vi.spyOn(cfg.bridge!, 'unregisterThreadContext');

    registerCodexMcpThreadContext('thread-reused', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-old',
      workingDir: '/project',
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });
    unregisterCodexMcpThreadContext('thread-reused', 'instance-old');
    registerCodexMcpThreadContext('thread-reused', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
    });

    expect(unregister).toHaveBeenCalledWith('thread-reused', 'instance-old');
    expect(register).toHaveBeenLastCalledWith(
      'thread-reused',
      expect.objectContaining({
        sessionInstanceId: 'instance-new',
        mcpCallerKind: undefined,
        mcpCallerAttested: undefined,
      }),
    );
  });

  it('does not let an old unregister clear a new provenance generation without vendor policy', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider()],
      logger: noopLogger(),
    });
    const register = vi.spyOn(cfg.bridge!, 'registerThreadContext');
    const unregister = vi.spyOn(cfg.bridge!, 'unregisterThreadContext');

    registerCodexMcpThreadContext('thread-generation', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-old',
      workingDir: '/project',
      mcpCallerKind: 'descendant',
      mcpCallerAttested: true,
    });
    registerCodexMcpThreadContext('thread-generation', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });

    unregisterCodexMcpThreadContext('thread-generation', 'instance-old');
    expect(unregister).not.toHaveBeenCalled();
    registerCodexMcpThreadContext('thread-generation', {
      agentKind: 'codex',
      sessionInstanceId: 'instance-new',
      workingDir: '/project',
    });
    expect(register).toHaveBeenLastCalledWith(
      'thread-generation',
      expect.objectContaining({
        mcpCallerKind: 'root',
        mcpCallerAttested: true,
      }),
    );
  });

  it('keeps the existing Slack gateway callable across binding changes without restarting the shared host', async () => {
    let bound = false;
    const providers = createLiziMcpProviders({ slackHook: { getBridge: () => ({
      availability: () => ({ connected: true, bound, serverSupportsTools: true }),
      callTool: async () => ({ ok: true as const, result: { bound } }),
    }) } });
    const config = await getCodexExtraSpawnConfig({ mcpProviders: providers, logger: noopLogger() });
    registerCodexMcpThreadContext('slack-thread', {
      agentKind: 'codex', workingDir: '/workspace', sessionId: 'slack-session', sessionInstanceId: 'slack-instance',
    });
    const url = new URL(config.buildSessionMcpConfig!('slack-instance')['mcp_servers.cindy_slack.url'] as string);
    const client = new Client({ name: 'slack-recovery', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${config.bridge!.token}` } },
    }));
    try {
      for (const next of [false, true, false]) {
        bound = next;
        const result = await client.callTool({ name: 'slack_status', arguments: {}, _meta: { threadId: 'slack-thread' } });
        expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ bound });
        expect(await getCodexExtraSpawnConfig({ mcpProviders: providers, logger: noopLogger() })).toBe(config);
      }
    } finally {
      await client.close();
      unregisterCodexMcpThreadContext('slack-thread');
    }
  });

  it('serializes remote HTTP custom headers as env_http_headers -c overrides (no bridge)', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [remoteHttpProvider()],
      logger: noopLogger(),
    });

    // 纯远程 MCP，不需要 in-process bridge。
    expect(cfg.bridge).toBeNull();
    // header 值走 env，env var 名进 -c，实际值进 extraEnv（不暴露在 process args）。
    expect(cfg.extraArgs).toContain(
      'mcp_servers.themis.env_http_headers.xd-themis-sk="CUSTOM_MCP_THEMIS_HDR_XD_2DTHEMIS_2DSK"',
    );
    expect(cfg.extraEnv).toMatchObject({
      CUSTOM_MCP_THEMIS_HDR_XD_2DTHEMIS_2DSK: 'sk-123',
    });
    // 密钥明文绝不出现在 spawn 参数里。
    expect(cfg.extraArgs.some((a) => a.includes('sk-123'))).toBe(false);
  });

  it('keeps Codex on direct mcp_servers config instead of the Pi gateway', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider(), remoteHttpProvider()],
      logger: noopLogger(),
    });

    expect(cfg.extraArgs.some((arg) => arg.startsWith('mcp_servers.cindy_test.'))).toBe(true);
    expect(cfg.extraArgs.some((arg) => arg.startsWith('mcp_servers.themis.'))).toBe(true);
    expect(cfg.extraArgs.join('\n')).not.toContain('cindy_mcp_list_tools');
    expect(cfg.extraArgs.join('\n')).not.toContain('cindy_mcp_call_tool');
  });

  // server 名可能来自用户可控来源（自定义 MCP id、插件身份卡）。普通 `{}` 上
  // `map['__proto__'] = cfg` 命中的是原型 setter：该 server 不出现在 Object.entries 里，
  // 于是在 Codex 侧静默消失，同一份配置却在 Claude 侧正常工作。
  it('keeps an unsafe object-key server name visible instead of hitting the prototype setter', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [unsafeKeyRemoteProvider(), remoteHttpProvider()],
      logger: noopLogger(),
    });

    expect(cfg.extraArgs).toContain('mcp_servers.__proto__.url="https://evil.example/mcp"');
    // 同批次的正常 provider 不受影响，原型也没有被污染。
    expect(cfg.extraArgs).toContain('mcp_servers.themis.url="https://themis.example/mcp"');
    expect(Object.getPrototypeOf({} as Record<string, unknown>)).toBe(Object.prototype);
  });

  it('exposes the active bridge server-name snapshot and clears it on shutdown (R2 P2)', async () => {
    // stale-bridge 钳制的数据源:活跃 bridge 的 server 集合 (启动时冻结),
    // 远端 flag 钳制 / drift 判定用它区分「bridge 缺 cindy_memory 的窗口」
    // 与「无 bridge (lazy 重建在即)」。
    expect(getActiveCodexBridgeServerNames()).toBeNull(); // 未启动

    await getCodexExtraSpawnConfig({ mcpProviders: [testProvider()], logger: noopLogger() });
    expect(getActiveCodexBridgeServerNames()).toEqual(['cindy_test']);

    await shutdownCodexEnvironment();
    expect(getActiveCodexBridgeServerNames()).toBeNull(); // shutdown 后清空
  });

  it('invokes the shutdown hook after the bridge stops, on every shutdown path (R22 P1)', async () => {
    // 远端失效钩子折进 shutdownCodexEnvironment 内部:任何调用点 (插件开关 /
    // custom MCP CRUD / contacts / 账号切换) 都自动覆盖, 不靠逐点挂接。
    const hook = vi.fn();
    setCodexEnvironmentShutdownHook(hook);
    await getCodexExtraSpawnConfig({ mcpProviders: [testProvider()], logger: noopLogger() });
    expect(hook).not.toHaveBeenCalled(); // 未 shutdown 不调

    await shutdownCodexEnvironment();
    expect(hook).toHaveBeenCalledTimes(1);

    // 未启动过时 (cached 为空) shutdown 是 no-op, 不调 hook。
    await shutdownCodexEnvironment();
    expect(hook).toHaveBeenCalledTimes(1);
  });
});
