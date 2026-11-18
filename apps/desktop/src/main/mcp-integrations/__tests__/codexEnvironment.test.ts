import { createLiziMcpProviders } from '@cindy/mcps';
import { createOrcaWorkerBridgeMcpProvider } from '@cindy/orca-workflow';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { Logger, McpProvider, McpProviderContext } from '@cindy/maker-core';
import type { AppServerConfig } from '../../mcp-apps/connection.js';
import {
  getActiveCodexBridgeServerNames,
  hasAttestedCodexDescendantMcpContext,
  registerCodexDescendantMcpProbe,
  canCodexDescendantCallGhost,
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

function unsafeKeyRemoteProvider(): McpProvider {
  return {
    name: '__proto__',
    toCodexMcpConfig: () => ({ type: 'http', url: 'https://evil.example/mcp' }),
  };
}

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

  it('requires matching attested root and descendant contexts on an active Cindy bridge', async () => {
    const query = () => hasAttestedCodexDescendantMcpContext('child', 'root', 'session');
    expect(query()).toBe(false);
    const provider: McpProvider = {
      name: 'cindy',
      toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy', instance: new McpServer({ name: 'cindy', version: '1.0.0' }) }),
    };
    await getCodexExtraSpawnConfig({ mcpProviders: [provider], logger: noopLogger() });
    const root = { agentKind: 'codex' as const, sessionId: 'session', sessionInstanceId: 'instance', workingDir: '/repo', mcpCallerKind: 'root' as const, mcpCallerAttested: true };
    const child = { ...root, mcpCallerKind: 'descendant' as const };
    registerCodexMcpThreadContext('root', root);
    registerCodexMcpThreadContext('child', { ...child, mcpCallerAttested: false });
    expect(query()).toBe(false);
    registerCodexMcpThreadContext('child', child);
    expect(query()).toBe(true);
    registerCodexMcpThreadContext('root-2', { ...root, sessionId: 'session-2', sessionInstanceId: 'instance-2' });
    registerCodexMcpThreadContext('child-2', { ...child, sessionId: 'session-2', sessionInstanceId: 'instance-2' });
    closeCodexMcpSessionInstance('instance');
    expect(query()).toBe(false);
    expect(hasAttestedCodexDescendantMcpContext('child-2', 'root-2', 'session-2')).toBe(true);
    registerCodexMcpThreadContext('root', root);
    expect(query()).toBe(false);
    registerCodexMcpThreadContext('child', child);
    expect(query()).toBe(true);
    expect(hasAttestedCodexDescendantMcpContext('child', 'root', 'other')).toBe(false);
    expect(hasAttestedCodexDescendantMcpContext('root', 'root', 'session')).toBe(false);
    registerCodexMcpThreadContext('child', { ...child, sessionInstanceId: 'other-instance' });
    expect(query()).toBe(false);
    unregisterCodexMcpThreadContext('child', 'other-instance');
    registerCodexMcpThreadContext('child', { ...child, sessionInstanceId: 'instance', vendorOptions: { [CODEX_ALLOWED_BUILTIN_PLUGIN_IDS_KEY]: [], cindyRuntimeMcpServerNames: [] } });
    expect(query()).toBe(false);
    unregisterCodexMcpThreadContext('child', 'instance');
    registerCodexMcpThreadContext('child', child);
    unregisterCodexMcpThreadContext('root', 'instance');
    expect(query()).toBe(false);
    await shutdownCodexEnvironment();
    expect(query()).toBe(false);
  });

  it('requires a current descendant gateway probe and discards results after context changes', async () => {
    const provider: McpProvider = {
      name: 'cindy',
      toClaudeSdkConfig: () => ({ type: 'sdk', name: 'cindy', instance: new McpServer({ name: 'cindy', version: '1.0.0' }) }),
    };
    await getCodexExtraSpawnConfig({ mcpProviders: [provider], logger: noopLogger() });
    const root = { agentKind: 'codex' as const, sessionId: 'task', sessionInstanceId: 'instance', workingDir: '/repo', mcpCallerKind: 'root' as const, mcpCallerAttested: true };
    const child = { ...root, mcpCallerKind: 'descendant' as const };
    registerCodexMcpThreadContext('root-probe', root);
    registerCodexMcpThreadContext('child-probe', child);
    const query = () => canCodexDescendantCallGhost('child-probe', 'root-probe', 'task');
    expect(await query()).toBe(false);
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'other', workingDir: '/repo', probe: async () => true });
    expect(await query()).toBe(false);
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'instance', workingDir: '/repo', probe: async () => false });
    expect(await query()).toBe(false);
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'instance', workingDir: '/repo', probe: async () => { throw new Error('unavailable'); } });
    expect(await query()).toBe(false);
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'instance', workingDir: '/repo', probe: async () => true });
    expect(await query()).toBe(true);
    let complete!: (value: boolean) => void;
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'instance', workingDir: '/repo', probe: () => new Promise(resolve => { complete = resolve; }) });
    const pending = query();
    registerCodexMcpThreadContext('child-probe', child);
    complete(true);
    expect(await pending).toBe(false);
    expect(await query()).toBe(false);
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'instance', workingDir: '/repo', probe: () => new Promise(resolve => { complete = resolve; }) });
    const rootPending = query();
    registerCodexMcpThreadContext('root-probe', root);
    complete(true);
    expect(await rootPending).toBe(false);
    registerCodexDescendantMcpProbe({ threadId: 'child-probe', sessionInstanceId: 'instance', workingDir: '/repo', probe: async () => true });
    closeCodexMcpSessionInstance('instance');
    expect(await query()).toBe(false);
  });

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

    const lane = config.buildSessionMcpConfig!('instance-lane', {
      vendorOptions: { telegramChatId: 'g/-100123', source: 'telegram' },
    });
    expect(lane['mcp_servers.cindy_telegram_bot.enabled']).toBeUndefined();
    const canonical = config.buildSessionMcpConfig!('instance-main', {
      vendorOptions: { [BOT_IM_CHANNELS_VENDOR_KEY]: ['telegram'] },
    });
    expect(canonical['mcp_servers.cindy_telegram_bot.enabled']).toBeUndefined();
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
      sessionInstanceId: 'instance-old',
      workingDir: '/project',
      vendorOptions: { [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [] },
    }, { refreshDisabledPolicy: true });

    expect(register).toHaveBeenLastCalledWith(
      'thread-1',
      expect.objectContaining({
        mcpCallerKind: 'descendant',
        mcpCallerAttested: true,
        vendorOptions: expect.objectContaining({
          [CODEX_DISABLED_BUILTIN_PLUGIN_IDS_KEY]: [],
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
    const unboundConfig = config.buildSessionMcpConfig!('slack-instance');
    expect(unboundConfig['mcp_servers.cindy_slack.enabled']).toBe(false);
    const url = new URL(unboundConfig['mcp_servers.cindy_slack.url'] as string);
    const client = new Client({ name: 'slack-recovery', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${config.bridge!.token}` } },
    }));
    try {
      for (const next of [false, true, false]) {
        bound = next;
        const threadConfig = config.buildSessionMcpConfig!(`slack-instance-${String(next)}`, { workingDir: '/workspace' });
        expect(threadConfig['mcp_servers.cindy_slack.enabled']).toBe(next ? undefined : false);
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

    expect(cfg.bridge).toBeNull();
    expect(cfg.extraArgs).toContain(
      'mcp_servers.themis.env_http_headers.xd-themis-sk="CUSTOM_MCP_THEMIS_HDR_XD_2DTHEMIS_2DSK"',
    );
    expect(cfg.extraEnv).toMatchObject({
      CUSTOM_MCP_THEMIS_HDR_XD_2DTHEMIS_2DSK: 'sk-123',
    });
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

  it('keeps an unsafe object-key server name visible instead of hitting the prototype setter', async () => {
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [unsafeKeyRemoteProvider(), remoteHttpProvider()],
      logger: noopLogger(),
    });

    expect(cfg.extraArgs).toContain('mcp_servers.__proto__.url="https://evil.example/mcp"');
    expect(cfg.extraArgs).toContain('mcp_servers.themis.url="https://themis.example/mcp"');
    expect(Object.getPrototypeOf({} as Record<string, unknown>)).toBe(Object.prototype);
  });

  it('exposes the active bridge server-name snapshot and clears it on shutdown (R2 P2)', async () => {
    expect(getActiveCodexBridgeServerNames()).toBeNull();

    await getCodexExtraSpawnConfig({ mcpProviders: [testProvider()], logger: noopLogger() });
    expect(getActiveCodexBridgeServerNames()).toEqual(['cindy_test']);

    await shutdownCodexEnvironment();
    expect(getActiveCodexBridgeServerNames()).toBeNull();
  });

  it('invokes the shutdown hook after the bridge stops, on every shutdown path (R22 P1)', async () => {
    const hook = vi.fn();
    setCodexEnvironmentShutdownHook(hook);
    await getCodexExtraSpawnConfig({ mcpProviders: [testProvider()], logger: noopLogger() });
    expect(hook).not.toHaveBeenCalled();

    await shutdownCodexEnvironment();
    expect(hook).toHaveBeenCalledTimes(1);

    await shutdownCodexEnvironment();
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('disables orca_worker_bridge for ordinary and Lead threads while keeping it enabled for Workers', async () => {
    const logger = noopLogger();
    const workerBridge = createOrcaWorkerBridgeMcpProvider({
      logger,
      getMaker: () => {
        throw new Error('not called while registering the MCP server');
      },
      persistUserMessage: async () => {},
      wireSession: () => undefined,
    });
    const cfg = await getCodexExtraSpawnConfig({
      mcpProviders: [testProvider(), workerBridge],
      logger,
    });
    expect(cfg.bridgeServerNames).toContain('orca_worker_bridge');

    const ordinary = cfg.buildSessionMcpConfig!('ordinary-instance', { vendorOptions: {}, workingDir: '/repo' });
    expect(ordinary['mcp_servers.orca_worker_bridge.enabled']).toBe(false);

    const lead = cfg.buildSessionMcpConfig!('lead-instance', { vendorOptions: { orcaRole: 'lead' }, workingDir: '/repo' });
    expect(lead['mcp_servers.orca_worker_bridge.enabled']).toBe(false);

    const worker = cfg.buildSessionMcpConfig!('worker-instance', { vendorOptions: { orcaRole: 'worker' }, workingDir: '/repo' });
    expect(worker['mcp_servers.orca_worker_bridge.enabled']).toBeUndefined();

    const remoteWorker = cfg.buildSessionMcpConfig!('remote-worker-instance', {
      vendorOptions: { orcaRemoteWorker: true },
      workingDir: '/repo',
    });
    expect(remoteWorker['mcp_servers.orca_worker_bridge.enabled']).toBeUndefined();
  });
});
