import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";

import { createXdtHelperMcpServer } from "../lizi_xdtHelperMcpServer.js";
import { appProviderChange } from "../xdt-helper/app_models.js";
import type { LiziMcpSessionContext } from '../types.js';

const TARGET_SESSION_ID = "11111111-1111-4111-8111-111111111111";

it('discovers private topics through MCP only for an authorized buddy input', async () => {
  const run = vi.fn(async () => ({ ok: true as const, rootSessionId: 'canonical', threads: [] }));
  const canUse = vi.fn(async () => true);
  const server = createXdtHelperMcpServer({
    resolveSurface: async () => 'bot-main',
    botDmThreads: { run, canUse },
  }, { agentKind: 'codex', workingDir: '/fixture', sessionId: 'private', sessionInstanceId: 'turn' });
  const client = new Client({ name: 'private-topics', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const discover = async () => parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
    const call = async (name: string, args: object) =>
      parsePayload(await client.callTool({ name: 'call_tool', arguments: { name, args } }));
    expect(await discover()).toMatchObject({ tools: expect.arrayContaining([
      expect.objectContaining({ name: 'ensure_dm_thread' }), expect.objectContaining({ name: 'list_dm_threads' }),
    ]) });
    expect(await call('ensure_dm_thread', { summary: 'Plan', idempotency_key: 'one', bot_id: 'foreign' }))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(run).not.toHaveBeenCalled();
    expect(await call('list_dm_threads', {})).toMatchObject({ ok: true, root_session_id: 'canonical', threads: [] });
    canUse.mockResolvedValue(false);
    expect(JSON.stringify(await discover())).not.toContain('list_dm_threads');
    expect(await call('list_dm_threads', {})).toMatchObject({ ok: false });
    expect(run).toHaveBeenCalledTimes(1);
  } finally { await client.close(); await server.close(); }
});

it('discovers local workspace relocation and validates its caller and action arguments', async () => {
  const run = vi.fn(async () => ({ phase: 'pending', scope: 'local' }));
  const context: LiziMcpSessionContext = { agentKind: 'codex', workingDir: '/project', sessionId: 'task', sessionInstanceId: 'instance' };
  const server = createXdtHelperMcpServer({ workspaceMigration: { run }, resolveSurface: async () => 'default' },
    { agentKind: 'codex', workingDir: '/project', getSessionContext: () => context });
  const client = new Client({ name: 'workspace-migration', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const discovery = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '工作区迁移' } }));
    expect(discovery).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ key: 'teammates.management' })]) });
    expect(parsePayload(await server.hostTools.call('teammate_workspace_migration', { action: 'request', teammate_id: 'buddy', target_directory: '/data/buddy' })))
      .toMatchObject({ ok: true, phase: 'pending' });
    expect(run).toHaveBeenLastCalledWith({ action: 'request', teammateId: 'buddy', target: '/data/buddy', callerSessionId: 'task', callerSessionInstanceId: 'instance' }, undefined);
    expect(parsePayload(await server.hostTools.call('teammate_workspace_migration', { action: 'status', teammate_id: 'buddy', target_directory: '/unexpected' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    context.remoteHostId = 'ssh';
    expect(parsePayload(await server.hostTools.call('teammate_workspace_migration', { action: 'status', teammate_id: 'buddy' }))).toMatchObject({ ok: false });
    expect(run).toHaveBeenCalledOnce();
  } finally { await client.close(); await server.close(); }
});

it('exposes native catalogs on demand and rejects process MCP configuration', async () => {
  const call = vi.fn(async () => ({ ok: true as const, engine: 'pi', result: ['read'] }));
  const server = createXdtHelperMcpServer({ sessionToolCatalog: { call } }, {
    agentKind: 'pi', workingDir: '', hostCaller: { kind: 'plugin', pluginId: 'catalog', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  try {
    expect(call).not.toHaveBeenCalled();
    expect(server.hostTools.describe('get_session_tool_catalog')).toMatchObject({ category: 'control' });
    expect(parsePayload(await server.hostTools.call('get_session_tool_catalog', { method: 'getActiveTools' })))
      .toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });
    for (const config of [{ url: 'http://localhost/mcp', command: 'node' }, { url: 'file:///fixture/server' }]) {
      expect(parsePayload(await server.hostTools.call('set_session_tool_catalog', {
        session_id: 'target', method: 'registerMcpServer', args: ['external', config],
      }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(call).not.toHaveBeenCalled();
    expect(parsePayload(await server.hostTools.call('set_session_tool_catalog', {
      session_id: 'target', method: 'setActiveTools', args: [['read']],
    }))).toMatchObject({ ok: true, engine: 'pi', result: ['read'] });
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ hostCaller: expect.objectContaining({ pluginId: 'catalog' }) }),
      { sessionId: 'target', method: 'setActiveTools', args: [['read']] });
  } finally { await server.close(); }
});

it('keeps raw account reads and provider management unavailable to plugins without a Session', async () => {
  const models = vi.fn(async () => ({ providers: [] }));
  const server = createXdtHelperMcpServer({ modelSettings: { call: models } }, {
    agentKind: 'codex', workingDir: '', hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  try {
    expect(parsePayload(await server.hostTools.call('list_model_providers', {})))
      .toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
    expect(parsePayload(await server.hostTools.call('configure_model_provider', {
      change: { action: 'subscriptionAccounts', providerId: 'anthropic', command: { action: 'read' } },
    }))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
    for (const action of ['login', 'configure', 'remove']) {
      expect(parsePayload(await server.hostTools.call('configure_model_provider', {
        change: { action: 'subscriptionAccounts', providerId: 'anthropic', command: { action, accountId: 'a' } },
      }))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
    }
    expect(parsePayload(await server.hostTools.call('configure_model_provider', {
      change: { action: 'rename', providerId: 'anthropic', name: 'renamed' },
    }))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
    expect(models).not.toHaveBeenCalled();
  } finally { await server.close(); }
});

it('reads the provider catalog compactly for an Agent and unchanged for plugin code', async () => {
  const models = vi.fn(async (_input: Record<string, unknown>) => ({ scope: 'local', providers: [] }));
  const task = { agentKind: 'codex' as const, workingDir: '/fixture', sessionId: 'task' };
  const agent = createXdtHelperMcpServer({ modelSettings: { call: models } }, task);
  const plugin = createXdtHelperMcpServer({ modelSettings: { call: models } },
    { ...task, hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 } });
  try {
    await agent.hostTools.call('list_model_providers', { providerId: 'relay', agent: 'pi', query: 'gpt', offset: 60, limit: 20 });
    expect(models).toHaveBeenLastCalledWith(
      { operation: 'list', providerId: 'relay', agent: 'pi', query: 'gpt', offset: 60, limit: 20, callerSessionId: 'task' });
    await plugin.hostTools.call('list_model_providers', { providerId: 'relay' });
    expect(models).toHaveBeenLastCalledWith({ operation: 'list', providerId: 'relay', callerSessionId: 'task', catalog: 'full' });
    await plugin.hostTools.call('configure_model_provider', { change: { action: 'rename', providerId: 'relay', name: 'Relay' } });
    expect(models).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'provider', catalog: 'full' }));
    await agent.hostTools.call('configure_model_provider', { change: { action: 'rename', providerId: 'relay', name: 'Relay' } });
    expect(models.mock.lastCall![0]).not.toHaveProperty('catalog');
  } finally { await agent.close(); await plugin.close(); }
});

it('exposes original usage history and provider group views through the shared registry', async () => {
  const history = { providerId: 'anthropic', todayKey: '2026-11-16', coverageStart: '2026-11-15',
    self: { lastUsedAt: null, days: [] }, relays: [], members: [{ shareId: 's', memberId: 'm', lastUsedAt: 1, days: [
      { day: '2026-11-16', model: 'model-a', inputTokens: 3, outputTokens: 2, cacheCreateTokens: 4, cacheReadTokens: 5 },
    ] }] };
  const group = { providerId: 'anthropic', config: null, members: [] };
  const call = vi.fn(async (input: { action: string }) => input.action === 'usage-history' ? history : group);
  const server = createXdtHelperMcpServer({ providerReads: { call } }, {
    agentKind: 'codex', workingDir: '', hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  const client = new Client({ name: 'provider-read-discovery', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
    expect(overview).toMatchObject({ categories: expect.arrayContaining([
      expect.objectContaining({ name: 'usage', description: expect.stringContaining('device') }),
    ]) });
    const detail = parsePayload(await client.callTool({ name: 'list_tools', arguments: { key: 'models.provider-state' } }));
    expect(detail).toMatchObject({ control: expect.objectContaining({ summary: expect.stringContaining('device') }) });
    expect(server.hostTools.describe('get_provider_usage_history')).toMatchObject({ category: 'usage' });
    expect(parsePayload(await server.hostTools.call('get_provider_usage_history', { providerId: 'anthropic', device: 'computer' })))
      .toEqual({ ok: true, ...history });
    expect(call).toHaveBeenLastCalledWith({ action: 'usage-history', providerId: 'anthropic', device: 'computer', callerSessionId: undefined });
    expect(parsePayload(await server.hostTools.call('get_provider_group', { providerId: 'anthropic' }))).toEqual({ ok: true, ...group });
    expect(parsePayload(await server.hostTools.call('get_provider_usage_history', { providerId: 'anthropic', groupBy: 'day' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(call).toHaveBeenCalledTimes(2);
  } finally { await client.close(); await server.close(); }
});

it('offers provider share member tools to plugins without a Session and validates writes', async () => {
  const call = vi.fn(async () => ({ members: [{ memberId: 'member', status: 'paused' }] }));
  const server = createXdtHelperMcpServer({ providerSharing: { call } }, {
    agentKind: 'codex', workingDir: '',
    hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  const client = new Client({ name: 'provider-sharing-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    expect(server.hostTools.describe('list_provider_share_members')).toMatchObject({ category: 'settings' });
    expect(parsePayload(await server.hostTools.call('list_provider_share_members', {})))
      .toMatchObject({ ok: true, members: [{ memberId: 'member' }] });
    expect(call).toHaveBeenLastCalledWith({ action: 'members', callerSessionId: undefined });
    expect(parsePayload(await server.hostTools.call('set_provider_share_member_status', {
      device: 'other-computer', memberId: 'member', status: 'pause',
    }))).toMatchObject({ ok: true });
    expect(call).toHaveBeenLastCalledWith({ callerSessionId: undefined, action: 'status', device: 'other-computer',
      memberId: 'member', status: 'pause' });
    expect(parsePayload(await server.hostTools.call('set_provider_share_member_status', {
      memberId: 'member', status: 'remove',
    }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(parsePayload(await server.hostTools.call('set_provider_share_model_access', {
      providerId: 'anthropic', memberId: 'member', models: ['model-a'], ownerId: 'someone-else',
    }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(call).toHaveBeenCalledTimes(2);
    const found = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '供应商分享成员' } }));
    expect(JSON.stringify(found)).toContain('models.provider-sharing');
  } finally { await client.close(); await server.close(); }
});

it('offers native package transfer to Agents and plugins through the same registry', async () => {
  const sessionShare = {
    export: vi.fn(async () => ({ ok: true as const, status: 'ok', attachment_ref: 'handoff:00000000-0000-4000-8000-000000000000' })),
    import: vi.fn(async () => ({ ok: true as const, status: 'imported', session_id: 'imported' })),
  };
  const plugin = { agentKind: 'codex' as const, workingDir: '',
    hostCaller: { kind: 'plugin' as const, pluginId: 'p', dataOwnerId: 'owner', ownerGeneration: 1 } };
  const server = createXdtHelperMcpServer({ sessionShare } as Parameters<typeof createXdtHelperMcpServer>[0], plugin);
  expect(server.hostTools.describe('export_session')).toMatchObject({ category: 'history' });
  expect(server.hostTools.describe('import_session')).toMatchObject({ category: 'control' });
  expect(parsePayload(await server.hostTools.call('export_session', { session_id: 'local::target' })))
    .toMatchObject({ ok: true, attachment_ref: expect.stringMatching(/^handoff:/) });
  expect(sessionShare.export).toHaveBeenCalledWith({ sessionId: 'target', excludeMedia: false }, plugin);
  expect(parsePayload(await server.hostTools.call('import_session', { attachment_ref: 'handoff:00000000-0000-4000-8000-000000000000' })))
    .toMatchObject({ ok: true, session_id: 'imported' });
  expect(parsePayload(await server.hostTools.call('export_session', { session_id: 'target', output_path: '/private/export.cshare' })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(parsePayload(await server.hostTools.call('import_session', { file_path: '/private/import.cshare' })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(parsePayload(await server.hostTools.call('export_session', { session_id: 'other::task' })))
    .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  expect(sessionShare.export).toHaveBeenCalledOnce();
  expect(sessionShare.import).toHaveBeenCalledOnce();
  await server.close();

  const agent = { agentKind: 'codex' as const, workingDir: '/workspace', sessionId: 'caller' };
  const native = createXdtHelperMcpServer({ sessionShare } as Parameters<typeof createXdtHelperMcpServer>[0], agent);
  expect(parsePayload(await native.hostTools.call('import_session', { file_path: 'task.cshare' })))
    .toMatchObject({ ok: true, session_id: 'imported' });
  expect(sessionShare.import).toHaveBeenLastCalledWith(expect.objectContaining({ filePath: 'task.cshare', overwrite: false }), agent);
  await native.close();
});

it('denies native package export outside the existing history scope before file I/O', async () => {
  const sessionShare = { export: vi.fn(), import: vi.fn() };
  const history = { resolveSessionScope: async () => ({ ok: true as const, sessionIds: ['allowed'] }),
    listWorkdirs: vi.fn(), listSessions: vi.fn(), getMessages: vi.fn(), searchChatHistory: vi.fn() };
  const server = createXdtHelperMcpServer({ sessionShare, history } as Parameters<typeof createXdtHelperMcpServer>[0],
    { agentKind: 'codex', workingDir: '', sessionId: 'caller' });
  expect(parsePayload(await server.hostTools.call('export_session', { session_id: 'denied' })))
    .toMatchObject({ ok: false, errorCode: 'HISTORY_SCOPE_DENIED' });
  expect(sessionShare.export).not.toHaveBeenCalled();
  await server.close();
});

it('discovers Host services through the common validated registry', async () => {
  const list = vi.fn(() => ({ scope: 'local', services: [{ group: 'scheduler', available: false }] }));
  const server = createXdtHelperMcpServer({ hostServices: { list } }, { agentKind: 'codex', workingDir: '' });
  try {
    expect(server.hostTools.describe('host_services')).toMatchObject({ category: 'discovery' });
    expect(server.hostTools.describe('host_devices')).toBeUndefined();
    expect(parsePayload(await server.hostTools.call('host_services', {}))).toMatchObject({ ok: true, services: [{ available: false }] });
    expect(parsePayload(await server.hostTools.call('host_services', { pluginId: 'someone-else' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(list).toHaveBeenCalledOnce();
  } finally { await server.close(); }
});

it('discovers same-account Host devices under discovery with caller and error guards', async () => {
  const listDevices = vi.fn(async () => ({
    devices: [
      { deviceId: 'local', deviceName: 'MacBook', local: true, online: true, available: true },
      { deviceId: 'studio-1', deviceName: 'Studio', local: false, online: false, available: false, unavailableReason: 'REMOTE_DEVICE_OFFLINE' as const },
    ],
    crossDeviceAvailable: true,
    stale: true,
    partial: true,
  }));
  const hostCaller = { kind: 'plugin' as const, pluginId: 'board', dataOwnerId: 'owner', ownerGeneration: 1 };
  const pluginServer = createXdtHelperMcpServer(
    { hostServices: { list: () => ({ scope: 'local', services: [] }), listDevices } },
    { agentKind: 'codex', workingDir: '', hostCaller },
  );
  try {
    expect(pluginServer.hostTools.describe('host_devices')).toMatchObject({ category: 'discovery' });
    expect(parsePayload(await pluginServer.hostTools.call('host_devices', {}))).toMatchObject({
      ok: true,
      crossDeviceAvailable: true,
      stale: true,
      partial: true,
      devices: [
        { deviceId: 'local', local: true, online: true, available: true },
        { deviceId: 'studio-1', local: false, online: false, available: false, unavailableReason: 'REMOTE_DEVICE_OFFLINE' },
      ],
    });
    expect(parsePayload(await pluginServer.hostTools.call('host_devices', { device: 'studio-1' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    listDevices.mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
    expect(parsePayload(await pluginServer.hostTools.call('host_devices', {}))).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    listDevices.mockRejectedValueOnce(new Error('internal relay url'));
    const failed = await pluginServer.hostTools.call('host_devices', {});
    expect(parsePayload(failed)).toMatchObject({ ok: false, errorCode: 'DEVICE_DISCOVERY_FAILED' });
    expect(JSON.stringify(failed)).not.toContain('internal relay url');
  } finally { await pluginServer.close(); }

  const remoteServer = createXdtHelperMcpServer(
    { hostServices: { list: () => ({ scope: 'local', services: [] }), listDevices } },
    { agentKind: 'codex', workingDir: '', sessionId: 's-remote', remoteHostId: 'peer-1' },
  );
  try {
    expect(parsePayload(await remoteServer.hostTools.call('host_devices', {}))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
  } finally { await remoteServer.close(); }

  const anonymousServer = createXdtHelperMcpServer(
    { hostServices: { list: () => ({ scope: 'local', services: [] }), listDevices } },
    { agentKind: 'codex', workingDir: '' },
  );
  try {
    expect(parsePayload(await anonymousServer.hostTools.call('host_devices', {}))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
  } finally { await anonymousServer.close(); }
});

it('registers read-only host diagnostics tools under cindy category and forwards arguments', async () => {
  const getPluginRuntimeStatus = vi.fn(async () => ({ ok: true, scope: 'local', plugins: [] }));
  const readHostLogs = vi.fn(async () => ({ ok: true, scope: 'remote', deviceId: 'mac-mini', entries: [], redacted: true }));
  const server = createXdtHelperMcpServer(
    { hostDiagnostics: { getPluginRuntimeStatus, readHostLogs } },
    { agentKind: 'codex', workingDir: '', sessionId: 's-diag' },
  );
  try {
    expect(server.hostTools.describe('get_plugin_runtime_status')).toMatchObject({ category: 'cindy' });
    expect(server.hostTools.describe('read_host_logs')).toMatchObject({ category: 'cindy' });
    expect(parsePayload(await server.hostTools.call('get_plugin_runtime_status', { plugin_id: 'cindy-github' })))
      .toMatchObject({ ok: true, scope: 'local', plugins: [] });
    expect(getPluginRuntimeStatus).toHaveBeenCalledWith(
      { pluginId: 'cindy-github' },
      expect.objectContaining({ sessionId: 's-diag' }),
    );
    expect(parsePayload(await server.hostTools.call('read_host_logs', { device: 'mac-mini', date: '2026-12-01', lines: 50, scope: 'cindy-brain', level: 'warn' })))
      .toMatchObject({ ok: true, scope: 'remote', deviceId: 'mac-mini', redacted: true });
    expect(parsePayload(await server.hostTools.call('read_host_logs', { date: '../bad' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(parsePayload(await server.hostTools.call('read_host_logs', { lines: 999 })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  } finally { await server.close(); }
});
it('exposes read-only subscription usage to the common validated tool registry', async () => {
  const read = vi.fn(async () => ({ scope: 'local', accounts: [{ accountId: 'second', windows: [] }] }));
  const hostCaller = { kind: 'plugin' as const, pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 };
  const server = createXdtHelperMcpServer({ subscriptionUsage: { read } }, { agentKind: 'codex', workingDir: '', hostCaller });
  try {
    expect(server.hostTools.describe('get_subscription_usage')).toMatchObject({ category: 'usage' });
    expect(parsePayload(await server.hostTools.call('get_subscription_usage', { providerId: 'anthropic' })))
      .toMatchObject({ ok: true, accounts: [{ accountId: 'second' }] });
    expect(read.mock.calls[0]).toEqual([expect.objectContaining({ hostCaller }), 'anthropic']);
    expect(parsePayload(await server.hostTools.call('get_subscription_usage', { providerId: 'anthropic', device: 'studio-1' })))
      .toMatchObject({ ok: true, accounts: [{ accountId: 'second' }] });
    expect(read.mock.calls[1]).toEqual([expect.objectContaining({ hostCaller }), 'anthropic', 'studio-1']);
    for (const key of ['ownerId', 'accountPath', 'refresh', 'deviceId', 'sessionId']) {
      expect(parsePayload(await server.hostTools.call('get_subscription_usage', { [key]: 'other' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    }
    expect(parsePayload(await server.hostTools.call('get_subscription_usage', { device: 'bad/device' }))).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(read).toHaveBeenCalledTimes(2);
    read.mockRejectedValueOnce(new Error('[REMOTE_UNSUPPORTED] old computer'));
    expect(parsePayload(await server.hostTools.call('get_subscription_usage', { device: 'old-mac' })))
      .toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
    read.mockRejectedValueOnce(new Error('secret host path'));
    const failed = await server.hostTools.call('get_subscription_usage', {});
    expect(parsePayload(failed)).toMatchObject({ errorCode: 'SUBSCRIPTION_USAGE_UNAVAILABLE' });
    expect(JSON.stringify(failed)).not.toContain('secret host path');
  } finally { await server.close(); }
});

it('exposes session quota without accepting caller-supplied routing', async () => {
  const readSession = vi.fn(async () => ({ status: 'unavailable' }));
  const hostCaller = { kind: 'plugin' as const, pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 };
  const server = createXdtHelperMcpServer({ subscriptionUsage: { read: vi.fn(), readSession } },
    { agentKind: 'codex', workingDir: '', hostCaller });
  try {
    expect(server.hostTools.describe('get_session_quota')).toMatchObject({ category: 'usage' });
    expect(parsePayload(await server.hostTools.call('get_session_quota', { sessionId: 'target' })))
      .toMatchObject({ ok: true, status: 'unavailable' });
    expect(parsePayload(await server.hostTools.call('get_session_quota', { sessionId: 'target', deviceId: 'other' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(readSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hostCaller }), 'target');
  } finally { await server.close(); }
});

it('rejects plugin external-history imports without invoking recovery callbacks', async () => {
  const job = { requestId: 'import-1', status: 'running', items: [] };
  const sessionImport = {
    scan: vi.fn(async () => ({ candidates: [], hiddenCounts: {}, sources: [], sourceErrors: [] })),
    start: vi.fn(async () => job),
    status: vi.fn(async () => job),
  };
  const calls = [
    { tool: 'scan_importable_sessions', args: {} },
    { tool: 'get_session_import_status', args: { request_id: job.requestId } },
    { tool: 'import_sessions', args: { keys: ['codex:session'] } },
  ];
  const plugin = createXdtHelperMcpServer({ sessionImport }, { agentKind: 'codex', workingDir: '',
    hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 } });
  try {
    for (const { tool, args } of calls) {
      expect(parsePayload(await plugin.hostTools.call(tool, args)))
        .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    }
    for (const callback of Object.values(sessionImport)) expect(callback).not.toHaveBeenCalled();
  } finally { await plugin.close(); }
  const agent = createXdtHelperMcpServer({ sessionImport }, { agentKind: 'codex', workingDir: '', sessionId: 'ordinary' });
  try {
    for (const { tool, args } of calls) expect(parsePayload(await agent.hostTools.call(tool, args))).toMatchObject({ ok: true, scope: 'local' });
    for (const callback of Object.values(sessionImport)) expect(callback).toHaveBeenCalledOnce();
  } finally { await agent.close(); }
});

it('deletes an explicit target through the shared lifecycle handler and protects the caller', async () => {
  const deleteSession = vi.fn(async ({ sessionId }: { sessionId: string }) => ({ ok: true as const, sessionId, status: 'deleted' as const }));
  for (const context of [
    { agentKind: 'codex' as const, workingDir: '', sessionId: 'ordinary' },
    { agentKind: 'codex' as const, workingDir: '', hostCaller: { kind: 'plugin' as const, pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 } },
  ]) {
    const server = createXdtHelperMcpServer({ deleteSession } as Parameters<typeof createXdtHelperMcpServer>[0], context);
    expect(parsePayload(await server.hostTools.call('delete_session', { session_id: TARGET_SESSION_ID }))).toMatchObject({ ok: true, status: 'deleted' });
    expect(parsePayload(await server.hostTools.call('delete_session', {}))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    if (context.sessionId) expect(parsePayload(await server.hostTools.call('delete_session', { session_id: 'local::ordinary' }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    await server.close();
  }
  expect(deleteSession).toHaveBeenCalledTimes(2);
});

it('discovers and dispatches terminal jobs through the shared schema for tasks and plugins', async () => {
  const caller = { kind: 'plugin' as const, pluginId: 'console', dataOwnerId: 'owner', ownerGeneration: 1 };
  let context: LiziMcpSessionContext = { agentKind: 'codex', workingDir: '/task', sessionId: 'task' };
  const call = vi.fn(async (_context: LiziMcpSessionContext, _method: string, _args: Record<string, unknown>, _signal?: AbortSignal) => ({ scope: 'local', jobs: [] }));
  const server = createXdtHelperMcpServer({ terminal: { call } }, { agentKind: 'codex', workingDir: '', getSessionContext: () => context });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'terminal-test', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: {} })).categories)
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'terminal' })]));
    expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'terminal_start', args: { program: { command: '/bin/sh', args: ['-c', 'printf ready'] } } } }))).toMatchObject({ ok: true });
    expect(call.mock.calls[0]).toMatchObject([context, 'terminal_start', { program: { command: '/bin/sh', args: ['-c', 'printf ready'] } }, expect.any(AbortSignal)]);
    context = { agentKind: 'codex', workingDir: '', hostCaller: caller };
    expect(parsePayload(await server.hostTools.call('terminal_list', {}))).toMatchObject({ ok: true, scope: 'local' });
    expect(call.mock.calls[1][0]).toEqual(context);
    expect(parsePayload(await server.hostTools.call('terminal_resize', { id: 'job', cols: 0, rows: 20 }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(parsePayload(await server.hostTools.call('terminal_start', { owner: 'other' }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(call).toHaveBeenCalledTimes(2);
  } finally { await client.close(); await server.close(); }
});

it('returns the stable managed-job limit and capacity through the shared terminal tool', async () => {
  const call = vi.fn(async () => { throw Object.assign(new Error('TERMINAL_JOB_LIMIT'), { current: 10, limit: 10 }); });
  const server = createXdtHelperMcpServer({ terminal: { call } }, { agentKind: 'codex', workingDir: '' });
  try {
    const result = await server.hostTools.call('terminal_start', {});
    expect(result.isError).toBe(true);
    expect(parsePayload(result)).toMatchObject({ ok: false, errorCode: 'TERMINAL_JOB_LIMIT', data: { current: 10, limit: 10 } });
  } finally { await server.close(); }
});

it('discovers the shared files service and validates its opaque directory requests', async () => {
  const context = { agentKind: 'codex' as const, workingDir: '', hostCaller: {
    kind: 'plugin' as const, pluginId: 'files', dataOwnerId: 'owner', ownerGeneration: 1,
  } };
  const call = vi.fn(async () => ({ ok: true, op: 'read', content: 'selected' }));
  const server = createXdtHelperMcpServer({ files: { call } }, context);
  try {
    expect(server.hostTools.describe('file_request')).toMatchObject({ category: 'files' });
    expect(parsePayload(await server.hostTools.call('file_request', { op: 'read', directoryRef: 'selected', path: 'a.txt' })))
      .toMatchObject({ ok: true, content: 'selected' });
    expect(call).toHaveBeenCalledExactlyOnceWith(context, { op: 'read', directoryRef: 'selected', path: 'a.txt' }, undefined);
    expect(parsePayload(await server.hostTools.call('file_request', { op: 'exec', directoryRef: 'selected' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(call).toHaveBeenCalledOnce();
  } finally { await server.close(); }
});

it('discovers storage providers through the public tool and rejects undeclared request shapes', async () => {
  const call = vi.fn(async (): Promise<Record<string, unknown>> => ({ ok: true, providers: [{ id: 'library' }] }));
  const server = createXdtHelperMcpServer({ storage: { call } }, { agentKind: 'codex', workingDir: '' });
  try {
    expect(server.hostTools.describe('storage_request')).toMatchObject({ category: 'storage' });
    expect(parsePayload(await server.hostTools.call('storage_request', { op: 'providers' })))
      .toMatchObject({ ok: true, providers: [{ id: 'library' }] });
    expect(parsePayload(await server.hostTools.call('storage_request', { op: 'share', targetPluginId: 'other' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(call).toHaveBeenCalledOnce();
    const file = { name: 'business.json', size: 3, sha256: 'a'.repeat(64) };
    call.mockResolvedValueOnce({ ok: false, errorCode: 'SHARE_RESULT_UNKNOWN', targetPluginId: 'receiver', file });
    const uncertain = await server.hostTools.call('storage_request', { op: 'share', targetPluginId: 'receiver', source: { provider: 'kv', key: 'record' } });
    expect(uncertain.isError).toBe(true);
    expect(parsePayload(uncertain)).toMatchObject({ ok: false, errorCode: 'SHARE_RESULT_UNKNOWN', targetPluginId: 'receiver', file });
  } finally { await server.close(); }
});

it('validates attachment reads against the same history scope before host I/O', async () => {
  let denied = false;
  const readSessionAttachment = vi.fn(async () => ({ ok: true as const, base64: 'dGV4dA==', nextOffset: null }));
  const history = { readSessionAttachment, resolveSessionScope: async () => ({ ok: true as const, sessionIds: denied ? [] : null }),
    listWorkdirs: vi.fn(), listSessions: vi.fn(), getMessages: vi.fn(), searchChatHistory: vi.fn() };
  const server = createXdtHelperMcpServer({ history }, { agentKind: 'codex', workingDir: '', sessionId: 'ordinary' });
  expect(parsePayload(await server.hostTools.call('read_session_attachment', { session_id: 'target', message_id: 'm', attachment_index: 0, mediaHash: 'a'.repeat(64) })))
    .toMatchObject({ ok: true, base64: 'dGV4dA==' });
  expect(readSessionAttachment).toHaveBeenCalledWith(expect.objectContaining({ mediaHash: 'a'.repeat(64) }), expect.any(Object));
  expect(parsePayload(await server.hostTools.call('read_session_attachment', { session_id: 'device::target', message_id: 'm', attachment_index: 0 })))
    .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  expect(parsePayload(await server.hostTools.call('read_session_attachment', { session_id: 'target', message_id: 'm', attachment_index: 0, mediaHash: 'invalid' })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(parsePayload(await server.hostTools.call('read_session_attachment', { message_id: 'm', attachment_index: 0 })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  denied = true;
  expect(parsePayload(await server.hostTools.call('read_session_attachment', { session_id: 'target', message_id: 'm', attachment_index: 0 })))
    .toMatchObject({ ok: false, errorCode: 'HISTORY_SCOPE_DENIED' });
  expect(readSessionAttachment).toHaveBeenCalledOnce();
  await server.close();
});

it('authorizes and delivers device-qualified replies to this host as local exactly once', async () => {
  const authorizeCall = vi.fn(async () => ({ ok: true as const }));
  const sendToSession = vi.fn(async () => ({
    ok: true as const, targetSessionId: 'buddy', agentKind: 'claude-code' as const, wakeKind: 'queued' as const,
    queuedMessageId: 'queued-1', targetTitle: null, targetLastUserSendAt: null,
  }));
  const sendToRemoteSession = vi.fn(async () => ({ ok: false as const, errorCode: 'REMOTE_DEVICE_OFFLINE', message: 'offline' }));
  const server = createXdtHelperMcpServer({
    authorizeCall, isLocalTaskDevice: device => device === 'host-A', sendToSession, sendToRemoteSession,
  }, { agentKind: 'claude-code', workingDir: '', sessionId: 'child' });
  try {
    for (const target of ['buddy', 'local::buddy', 'host-A::buddy']) {
      const args = { target_session_id: target, message: 'finished', receipt_status: 'done' };
      expect(parsePayload(await server.hostTools.call('send_to_session', args))).toMatchObject({
        ok: true, target_session_id: 'buddy', wake_kind: 'queued', queued_message_id: 'queued-1',
      });
      expect(args.target_session_id).toBe(target);
      expect(authorizeCall).toHaveBeenLastCalledWith(expect.objectContaining({
        args: { ...args, target_session_id: target === 'buddy' ? target : 'local::buddy' },
      }));
    }
    expect(sendToSession).toHaveBeenCalledTimes(3);
    expect(sendToSession).toHaveBeenLastCalledWith(expect.objectContaining({ targetSessionId: 'buddy', dispatcherSessionId: 'child' }));
    expect(sendToRemoteSession).not.toHaveBeenCalled();
    const remote = { target_session_id: 'host-B::buddy', message: 'follow up' };
    expect(parsePayload(await server.hostTools.call('send_to_session', { ...remote, receipt_status: 'done' })))
      .toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(parsePayload(await server.hostTools.call('send_to_session', remote))).toMatchObject({ errorCode: 'REMOTE_DEVICE_OFFLINE' });
    expect(sendToRemoteSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'host-B', sessionId: 'buddy' }));
    expect(sendToSession).toHaveBeenCalledTimes(3);
  } finally { await server.close(); }
});

it('keeps a plain handoff on the task host despite a different provider and respects denial', async () => {
  const sendToSession = vi.fn(async () => ({
    ok: true as const, targetSessionId: 'buddy', agentKind: 'claude-code' as const, wakeKind: 'already-active' as const,
    targetTitle: null, targetLastUserSendAt: null,
  }));
  const sendToRemoteSession = vi.fn();
  const server = createXdtHelperMcpServer({
    sendToSession, sendToRemoteSession, isLocalTaskDevice: device => device === 'host-A',
    authorizeCall: async ({ args }) => (args as { target_session_id: string }).target_session_id === 'local::buddy'
      ? { ok: true } : { ok: false, errorCode: 'PERMISSION_DENIED', message: 'denied' },
  }, { agentKind: 'claude-code', workingDir: '', sessionId: 'child' });
  try {
    const send = (target: string) => server.hostTools.call('send_to_session', {
      target_session_id: target, provider_device_id: 'host-B', message: 'finished',
    });
    expect(parsePayload(await send('host-A::buddy'))).toMatchObject({ ok: true, wake_kind: 'already-active' });
    expect(parsePayload(await send('host-A::other'))).toMatchObject({ errorCode: 'PERMISSION_DENIED' });
    expect(sendToSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetSessionId: 'buddy' }));
    expect(sendToSession).not.toHaveBeenCalledWith(expect.objectContaining({ agentDeviceId: 'host-B' }));
    expect(sendToRemoteSession).not.toHaveBeenCalled();
  } finally { await server.close(); }
});

it('sends a plugin message to an explicit remote task without borrowing a sender task', async () => {
  const sendToRemoteSession = vi.fn(async () => ({ ok: true as const, agentKind: 'codex' as const, wakeKind: 'queued' as const, targetTitle: null, targetLastUserSendAt: null }));
  const server = createXdtHelperMcpServer({ sendToRemoteSession, sendToSession: vi.fn() }, { agentKind: 'codex', workingDir: '',
    hostCaller: { kind: 'plugin', pluginId: 'p', dataOwnerId: 'owner', ownerGeneration: 1 } });
  expect(parsePayload(await server.hostTools.call('send_to_session', { target_session_id: 'device::task', message: 'Continue' }))).toMatchObject({ ok: true, wake_kind: 'queued' });
  expect(sendToRemoteSession).toHaveBeenCalledWith({ deviceId: 'device', sessionId: 'task', message: 'Continue', dispatcherSessionId: undefined });
  await server.close();
});

it.each(['fork_session', 'rewind_session'] as const)('routes %s to the existing Host history operation', async tool => {
  const sessionHistory = vi.fn(async () => ({ ok: true as const, sessionId: 'result-task' }));
  const server = createXdtHelperMcpServer({ sessionHistory } as Parameters<typeof createXdtHelperMcpServer>[0], {
    agentKind: 'codex', workingDir: '', hostCaller: { kind: 'plugin', pluginId: 'p', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  expect(parsePayload(await server.hostTools.call(tool, { session_id: 'target', message_client_id: 'boundary' })))
    .toMatchObject({ ok: true, session_id: 'result-task' });
  expect(sessionHistory).toHaveBeenCalledWith(expect.objectContaining({ kind: tool === 'fork_session' ? 'fork' : 'rewind', sessionId: 'target', messageClientId: 'boundary', callerSessionId: undefined }));
  expect(parsePayload(await server.hostTools.call(tool, { message_client_id: 'boundary' })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  await server.close();
});

it('carries fork recovery identity and target through the public tool', async () => {
  const sessionHistory = vi.fn(async () => ({ ok: true as const, sessionId: 'child', forkOutcome: 'history-handoff' as const }));
  const server = createXdtHelperMcpServer({ sessionHistory }, { agentKind: 'codex', workingDir: '', sessionId: 'caller' });
  const request = { session_id: 'computer::source', message_client_id: 'anchor', request_id: '1262e2db-f2b9-408d-9523-ee4e4d781409',
    target: { agentKind: 'pi', model: 'chosen', providerId: 'provider', agentDeviceId: null } };
  expect(parsePayload(await server.hostTools.call('fork_session', request))).toMatchObject({ ok: true,
    session_id: 'child', fork_outcome: 'history-handoff', request_id: request.request_id });
  await server.hostTools.call('fork_session', { ...request, check_result: true });
  expect(sessionHistory).toHaveBeenLastCalledWith({ kind: 'fork', callerSessionId: 'caller', sessionId: request.session_id,
    messageClientId: 'anchor', requestId: request.request_id, target: request.target, checkResult: true });
  expect(parsePayload(await server.hostTools.call('fork_session', { ...request, request_id: undefined })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(sessionHistory).toHaveBeenCalledTimes(2);
  await server.close();
});

it('discovers the complete teammate directory through history for task and plugin callers', async () => {
  const listTeammates = vi.fn(async () => ({ ok: true as const, page: { items: [{ id: 'paused', status: 'paused', hiddenAt: 1 }],
    hasMore: true, nextCursor: { createdAt: 0, id: 'paused' } } }));
  const history = { listTeammates, listWorkdirs: vi.fn(), listSessions: vi.fn(), getMessages: vi.fn(), searchChatHistory: vi.fn() };
  const server = createXdtHelperMcpServer({ history }, { agentKind: 'codex', workingDir: '', sessionId: 'ordinary' });
  expect(server.hostTools.describe('list_teammates')).toMatchObject({ category: 'history' });
  expect(parsePayload(await server.hostTools.call('list_teammates', {}))).toMatchObject({ ok: true,
    teammates: [{ id: 'paused', status: 'paused', hiddenAt: 1 }], hasMore: true, nextCursor: expect.any(String) });
  expect(listTeammates).toHaveBeenCalledWith({ limit: 100, cursor: null }, 'ordinary');
  const result = parsePayload(await server.hostTools.call('list_teammates', { teammate_id: 'paused', limit: 1,
    cursor: Buffer.from(JSON.stringify({ c: 0, i: 'routine', r: 7 })).toString('base64url') }));
  expect(result).toMatchObject({ ok: true, teammateId: 'paused', relationships: expect.any(Array) });
  expect(listTeammates).toHaveBeenLastCalledWith({ teammateId: 'paused', limit: 1,
    cursor: { createdAt: 0, id: 'routine', rowid: 7 } }, 'ordinary');
  expect(parsePayload(await server.hostTools.call('list_teammates', { limit: 1001 }))).toMatchObject({ ok: false });
  await server.close();
});

it('offers the same in-process handler to a plugin without borrowing a Session', async () => {
  const setSessionsStatus = vi.fn(async ({ sessionIds, status }) => ({ ok: true as const,
    changed: sessionIds.map((sessionId: string) => ({ sessionId, title: 'Task', workingDir: null, status })) }));
  const server = createXdtHelperMcpServer({ setSessionsStatus }, {
    agentKind: 'claude-code', workingDir: '', hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  expect(server.hostTools.describe('archive_sessions')).toMatchObject({ name: 'archive_sessions', category: 'control' });
  expect(parsePayload(await server.hostTools.call('archive_sessions', { session_ids: [TARGET_SESSION_ID] })))
    .toMatchObject({ ok: true, count: 1 });
  expect(parsePayload(await server.hostTools.call('archive_sessions', { sessionIds: [TARGET_SESSION_ID] })))
    .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  expect(setSessionsStatus).toHaveBeenCalledOnce();
  expect(server.hostTools.describe('request_input_handoff')).toBeUndefined();
  await server.close();
});

it('exposes GitHub to all harnesses without implicit association', async () => {
  for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
    let restricted = false;
    const call = vi.fn(async () => ({ ok: true, state: 'open', head_sha: 'abc' }));
    const server = createXdtHelperMcpServer({ github: { call }, resolveSurface: async () => restricted ? 'restricted' : 'default' },
      { agentKind, workingDir: '/fixture', sessionId: 'current' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'github-read-test', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
      expect(overview.categories).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'github' })]));
      const tools = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'github' } }));
      expect(tools.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'get_pr_status' }), expect.objectContaining({ name: 'manage_session_prs' }), expect.objectContaining({ name: 'find_pr_sessions' })]));
      const result = parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'get_pr_status', args: { pr: { repo: 'o/r', number: 1 } } } }));
      expect(result).toMatchObject({ ok: true, head_sha: 'abc' });
      expect(call).toHaveBeenCalledExactlyOnceWith('current', 'get_pr_status', { pr: { repo: 'o/r', number: 1 } });
      restricted = true;
      expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'get_pr_status', args: { pr: { repo: 'o/r', number: 1 } } } }))).toMatchObject({ ok: false });
      expect(call).toHaveBeenCalledTimes(1);
    } finally { await client.close(); await server.close(); }
  }
});

it('lets a plugin read GitHub data and requires an explicit task for association management', async () => {
  const call = vi.fn(async (_caller: string | undefined, method: string) => ({ ok: true, method }));
  const server = createXdtHelperMcpServer({ github: { call } }, {
    agentKind: 'claude-code', workingDir: '',
    hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  const pr = { repo: 'o/r', number: 1 };
  try {
    for (const [tool, args] of [
      ['get_pr_changes', { pr }],
      ['get_pr_details', { pr, kind: 'checks' }],
      ['find_pr_sessions', { pr }],
    ] as const) {
      expect(parsePayload(await server.hostTools.call(tool, args))).toMatchObject({ ok: true, method: tool });
    }
    call.mockClear();
    expect(parsePayload(await server.hostTools.call('manage_session_prs', { action: 'list' })))
      .toMatchObject({ ok: false, errorCode: 'SESSION_REQUIRED' });
    expect(call).not.toHaveBeenCalled();
    const args = { action: 'list', session_id: 'target' };
    expect(parsePayload(await server.hostTools.call('manage_session_prs', args)))
      .toMatchObject({ ok: true, method: 'manage_session_prs' });
    expect(call).toHaveBeenLastCalledWith(undefined, 'manage_session_prs', args);
  } finally { await server.close(); }
});

function parsePayload(result: unknown): Record<string, unknown> {
  const content = (
    result as { content?: Array<{ type: string; text?: string }> }
  ).content;
  const first = content?.[0];
  if (!first || first.type !== "text" || !first.text) {
    throw new Error("tool result has no text content");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("cindy_helper MCP server", () => {
  const jobArgs = { mode: 'job', program: { command: 'node', args: ['-e', 'console.log("a b")'] }, timeoutMs: 60000 };
  it.each((['codex', 'claude-code', 'pi'] as const).flatMap(agentKind => [
    { agentKind, state: 'local', remoteHostId: undefined, surface: 'default' as const, available: true },
    { agentKind, state: 'remote', remoteHostId: 'ssh-host', surface: 'default' as const, available: false },
    { agentKind, state: 'restricted', remoteHostId: undefined, surface: 'restricted' as const, available: false },
  ]))('discovers and dispatches managed terminal jobs only on authorized local tasks ($agentKind, $state)', async ({ agentKind, remoteHostId, surface, available }) => {
    const call = vi.fn(async () => ({ scope: 'local', job: { id: 'bg-top', status: 'running', exit: null } }));
    const context: LiziMcpSessionContext = {
      agentKind, workingDir: '/repo', sessionId: 'task', sessionInstanceId: 'instance', remoteHostId,
    };
    const server = createXdtHelperMcpServer({
      terminal: { call, supportsJobs: true }, resolveSurface: async () => surface,
    }, { agentKind, workingDir: '/repo', getSessionContext: () => context });
    const client = new Client({ name: 'terminal-surface-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listing = await client.listTools();
      expect(listing.tools.map(tool => tool.name)).not.toContain('run_command_background');
      expect(listing.tools.map(tool => tool.name)).not.toContain('terminal_start');
      const discover = async (args: Record<string, string>) =>
        parsePayload(await client.callTool({ name: 'list_tools', arguments: args }));
      const invoke = async () => parsePayload(await client.callTool({
        name: 'call_tool', arguments: { name: 'terminal_start', args: jobArgs },
      }));
      const schema = await discover({ name: 'terminal_start' });
      if (!available) {
        expect(listing.tools.find(tool => tool.name === 'list_tools')?.description).not.toContain('后台命令');
        expect(schema.ok).toBe(false);
        expect((await invoke()).ok).toBe(false);
        expect(call).not.toHaveBeenCalled();
        return;
      }
      expect(listing.tools.find(tool => tool.name === 'list_tools')?.description).toContain('后台命令');
      expect((await discover({ category: 'terminal' })).tools).toContainEqual(expect.objectContaining({ name: 'terminal_start' }));
      for (const query of ['后台命令', '后台作业', '后台运行', '后台执行']) {
        expect((await discover({ query })).items).toContainEqual(expect.objectContaining({ key: 'native.terminal_start' }));
      }
      expect(schema.tool).toMatchObject({ inputSchema: { properties: { mode: { const: 'job' }, timeoutMs: { minimum: 1000 } } } });
      expect(await invoke()).toMatchObject({ ok: true, job: { id: 'bg-top', status: 'running' } });
      expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(context), 'terminal_start', jobArgs, expect.any(AbortSignal));
    } finally { await client.close(); await server.close(); }
  });

  it('rejects missing programs, invalid job options and unbound callers before dispatch', async () => {
    let sessionId: string | undefined = 'task';
    const call = vi.fn();
    const server = createXdtHelperMcpServer({ terminal: { call, supportsJobs: true } }, {
      agentKind: 'pi', workingDir: '/repo', getSessionContext: () => ({ agentKind: 'pi', workingDir: '/repo', sessionId }),
    });
    const client = new Client({ name: 'terminal-arguments', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const invoke = async (args: Record<string, unknown>) => parsePayload(await client.callTool({
        name: 'call_tool', arguments: { name: 'terminal_start', args },
      }));
      for (const args of [{ mode: 'job' }, { ...jobArgs, shell: 'bash' }, { ...jobArgs, timeoutMs: 999 }, { timeoutMs: 3000 }]) {
        expect(await invoke(args)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
      sessionId = undefined;
      expect((await invoke(jobArgs)).ok).toBe(false);
      expect(call).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  });

  it('returns fast terminal outcomes directly with the exit status, output and release state', async () => {
    const run = async (exit: Record<string, unknown>) => {
      const job = { id: 'bg-test', logPath: '/tmp/bg.log', exit, tail: 'gate output' };
      const server = createXdtHelperMcpServer({
        terminal: { call: async () => ({ scope: 'local', job }), supportsJobs: true },
      }, { agentKind: 'pi', workingDir: '/repo', sessionId: 'task' });
      try {
        return parsePayload(await server.hostTools.call('terminal_start', jobArgs));
      } finally { await server.close(); }
    };
    expect(await run({ code: 3 })).toMatchObject({ ok: false, errorCode: 'COMMAND_FAILED', data: {
      hint: expect.stringContaining('exit 3'), job: { exit: { code: 3 }, logPath: '/tmp/bg.log', tail: 'gate output' },
    } });
    expect(await run({ code: 0 })).toMatchObject({ ok: true, job: { exit: { code: 0 }, tail: 'gate output' }, note: expect.stringContaining('不会再有') });
    expect(await run({ code: 1, outputCapped: true })).toMatchObject({
      ok: false, errorCode: 'COMMAND_FAILED', data: { hint: expect.stringContaining('输出超过宿主上限') },
    });
    expect(await run({ code: null, timedOut: true, treeUnconfirmed: true })).toMatchObject({
      ok: false, errorCode: 'COMMAND_TIMED_OUT', data: { job: { exit: { code: null, treeUnconfirmed: true } } },
    });
    expect(await run({ code: 0, treeUnconfirmed: true })).toMatchObject({
      ok: true, job: { exit: { treeUnconfirmed: true } }, note: expect.stringContaining('根进程已退出'),
    });
  });

  it('discovers shared progress and checks the live history scope before reading the link', async () => {
    const context = { agentKind: 'codex' as const, workingDir: '', sessionId: 'mine', sessionInstanceId: 'instance' };
    const link = 'cindy://session/session?device=fixture';
    const progress = { ok: true as const, title: 'Build', inTurn: true, observedAt: '2026-11-19T00:00:00Z', events: [], nextBefore: null };
    const readSharedTaskProgress = vi.fn(async () => progress);
    let allowedSessionIds: string[] | null = null;
    const server = createXdtHelperMcpServer({ history: {
      listWorkdirs: vi.fn(), listSessions: vi.fn(), getMessages: vi.fn(), searchChatHistory: vi.fn(), readSharedTaskProgress,
      resolveSessionScope: async () => ({ ok: true, sessionIds: allowedSessionIds }),
    } }, context);
    const client = new Client({ name: 'shared-task-progress', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const found = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '监控共享任务进度' } }));
      expect(found.items).toContainEqual(expect.objectContaining({ key: 'tasks.shared-progress', availability: 'available' }));
      const read = async () => parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'get_shared_task_progress', args: { task_link: link } } }));
      expect(await read()).toEqual(progress);
      expect(readSharedTaskProgress).toHaveBeenCalledWith({ task_link: link }, expect.objectContaining(context));
      allowedSessionIds = ['session'];
      expect(await read()).toMatchObject({ ok: false, errorCode: 'HISTORY_SCOPE_DENIED' });
      expect(readSharedTaskProgress).toHaveBeenCalledTimes(1);
    } finally { await client.close(); await server.close(); }
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('offers native current-task invitations to %s with live context and restricted-surface checks', async (agentKind) => {
    let context: LiziMcpSessionContext | undefined = {
      agentKind, workingDir: '/fixture', sessionId: 'current-task', sessionInstanceId: 'instance',
    };
    let restricted = false;
    const invitationLink = 'https://relay.example.test/shared-task/join#' + 'A'.repeat(43);
    const sharedTask = vi.fn(async (ctx: LiziMcpSessionContext, action: 'state' | 'invite') => ({
      ok: true as const, sessionId: ctx.sessionId!, device: 'local' as const, available: true, sharedTaskId: 'share',
      ...(action === 'invite' ? { invitationLink } : {}),
    }));
    const server = createXdtHelperMcpServer({ sharedTask, resolveSurface: async () => restricted ? 'restricted' : 'default' }, {
      ...context, agentKind, getSessionContext: () => context,
    });
    const client = new Client({ name: 'native-task-invitation-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: Record<string, unknown> = {}) => parsePayload(await client.callTool({
      name: 'call_tool', arguments: { name, args },
    }));
    try {
      const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
      expect(overview.categories).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'control', description: expect.stringContaining('create_shared_task_invitation') }),
      ]));
      const listed = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'control' } }));
      expect(listed.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'create_shared_task_invitation' }), expect.objectContaining({ name: 'get_shared_task_state' }),
      ]));
      const invitation = (listed.tools as Array<{ name: string; description: string }>)
        .find(tool => tool.name === 'create_shared_task_invitation');
      expect.soft(invitation?.description).toContain('Guest messages cannot trigger Worker assignments');
      const product = await call('get_capabilities', { key: 'self-management' });
      expect.soft(product).toMatchObject({
        capability: { detail: expect.stringContaining('访客消息不能触发 Worker 派活') },
      });
      expect(await call('create_shared_task_invitation')).toMatchObject({ ok: true, sessionId: 'current-task', sharedTaskId: 'share', invitationLink });
      expect(sharedTask).toHaveBeenLastCalledWith(context, 'invite');
      expect(await call('get_shared_task_state')).toMatchObject({ ok: true, sharedTaskId: 'share' });
      expect(await call('create_shared_task_invitation', { session_id: 'another-task' })).toMatchObject({ ok: false });
      expect(sharedTask).toHaveBeenCalledTimes(2);
      context = undefined;
      expect(await call('create_shared_task_invitation')).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });
      expect(sharedTask).toHaveBeenCalledTimes(2);
      context = { agentKind, workingDir: '/fixture', sessionId: 'mobile-controlled-task', sessionInstanceId: 'next-instance' };
      expect(await call('get_shared_task_state')).toMatchObject({ ok: true, sessionId: 'mobile-controlled-task' });
      expect(sharedTask).toHaveBeenLastCalledWith(context, 'state');
      restricted = true;
      expect(await call('create_shared_task_invitation')).toMatchObject({ ok: false });
      expect(sharedTask).toHaveBeenCalledTimes(3);
      restricted = false;
      sharedTask.mockRejectedValue(new Error('private invitation ' + invitationLink));
      const failed = await call('create_shared_task_invitation');
      expect(failed).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
      expect(JSON.stringify(failed)).not.toContain(invitationLink);
    } finally { await client.close(); await server.close(); }
  });

  it('requests phone diagnostics through the current task callback without waiting for the phone', async () => {
    const phoneDiagnostics = vi.fn(() => ({ ok: true as const, message: 'Request sent.' }));
    const server = createXdtHelperMcpServer({ phoneDiagnostics }, {
      agentKind: 'codex', workingDir: '/repo', sessionId: 'current-task',
    });
    const client = new Client({ name: 'phone-diagnostics-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const definition = (await client.listTools()).tools.find(tool => tool.name === 'request_phone_diagnostic_logs')!;
      expect(definition.inputSchema.required).toEqual(['purpose']);
      expect(Object.keys(definition.inputSchema.properties ?? {})).toEqual(['purpose']);
      expect(definition.description).toContain('reproduce the issue');
      const result = parsePayload(await client.callTool({ name: definition.name, arguments: { purpose: 'Diagnose audio' } }));
      expect(result).toMatchObject({ ok: true, message: 'Request sent.' });
      expect(phoneDiagnostics).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'current-task' }), 'Diagnose audio');
    } finally { await client.close(); await server.close(); }
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('offers %s independent input handoff for windows and screenshot QR codes', async (agentKind) => {
    const start = vi.fn(async () => ({ ok: true as const, requestId: 'handoff-1' }));
    const startImage = vi.fn(async () => ({ ok: true as const, requestId: 'handoff-image' }));
    let context: LiziMcpSessionContext = {
      agentKind, workingDir: '/repo', sessionId: 'current-task', sessionInstanceId: 'instance-1',
    };
    const server = createXdtHelperMcpServer({ inputHandoff: { start, startImage } }, {
      agentKind, workingDir: '/repo', sessionId: 'current-task',
      getSessionContext: () => context,
    });
    const client = new Client({ name: 'handoff-discovery-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const owner = (await client.listTools()).tools.find((tool) => tool.name === 'request_input_handoff')!;
      expect(owner.description).toContain('password');
      expect(owner.description).toContain('only on a macOS host');
      expect(owner.description).toContain('Windows and Linux hosts are unsupported');
      expect(owner.description).toContain('both window targets and screenshot QR codes');
      expect(owner.description).toContain('phone or another computer');
      expect(owner.inputSchema).toMatchObject({
        required: ['purpose'],
        properties: {
          purpose: { type: 'string' },
          image: { type: 'string' },
          target: { type: 'object', properties: { app: { type: 'string' } } },
        },
      });
      const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
      expect(overview.categories).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'auth' })]));
      expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: {
        name: 'request_input_handoff', args: { purpose: 'Sign in to continue', target: { app: 'Google Chrome' } },
      } }))).toMatchObject({ ok: true, request_id: 'handoff-1', status: 'pending' });
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'current-task' }), {
        purpose: 'Sign in to continue', target: { app: 'Google Chrome' },
      });
      const fields = [{ label: 'Code', contentType: 'one-time-code', targets: [{ label: 'Code 0', length: 1 }, { label: 'Code 1', length: 1 }] }];
      expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
        purpose: 'Enter code', target: {}, fields,
      } }))).toMatchObject({ ok: true, status: 'pending' });
      expect(start).toHaveBeenLastCalledWith(expect.anything(), { purpose: 'Enter code', target: {}, fields });
      expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
        purpose: 'Scan the simulator sign-in code', image: 'shots/qr.png',
      } }))).toMatchObject({ ok: true, request_id: 'handoff-image', status: 'pending' });
      expect(startImage).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'current-task' }), {
        purpose: 'Scan the simulator sign-in code', image: 'shots/qr.png',
      });
      for (const args of [{}, { image: 'qr.png', target: {} }, { image: 'qr.png', complete_when: { window_closed: true } }]) {
        expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
          purpose: 'Sign in', ...args,
        } }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
      context = { ...context, mcpCallerKind: 'descendant' };
      expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
        purpose: 'Sign in', image: 'qr.png',
      } }))).toMatchObject({ errorCode: 'ROOT_REQUIRED' });
      context = { ...context, mcpCallerKind: 'root', remoteHostId: 'ssh-host' };
      expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
        purpose: 'Sign in', image: 'qr.png',
      } }))).toMatchObject({ errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      context = { ...context, remoteHostId: undefined, sessionInstanceId: undefined };
      expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
        purpose: 'Sign in', target: {},
      } }))).toMatchObject({ errorCode: 'NO_SESSION_CONTEXT' });
      context = { ...context, sessionInstanceId: 'instance-2', sessionId: 'next-task' };
      start.mockResolvedValueOnce({ ok: false, errorCode: 'TARGET_IS_CINDY', message: 'That window is Cindy itself.' } as never);
      expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: {
        purpose: 'Sign in', target: { app: 'Cindy' },
      } }))).toMatchObject({ errorCode: 'TARGET_IS_CINDY' });
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'next-task', sessionInstanceId: 'instance-2' }),
        { purpose: 'Sign in', target: { app: 'Cindy' } });
      expect(start).toHaveBeenCalledTimes(3);
      expect(startImage).toHaveBeenCalledTimes(1);
    } finally { await client.close(); await server.close(); }
  });

  it.each((['codex', 'claude-code', 'pi'] as const).flatMap(agentKind => [
    { agentKind, state: 'local', remoteHostId: undefined, surface: 'default' as const, available: true },
    { agentKind, state: 'remote', remoteHostId: 'ssh-host', surface: 'default' as const, available: false },
    { agentKind, state: 'restricted', remoteHostId: undefined, surface: 'restricted' as const, available: false },
  ]))('lists input handoff only when available ($agentKind, $state)', async ({ agentKind, remoteHostId, surface, available }) => {
    const start = vi.fn(async () => ({ ok: true as const, requestId: 'handoff' }));
    const context: LiziMcpSessionContext = {
      agentKind, workingDir: '/repo', sessionId: 'task', sessionInstanceId: 'instance', remoteHostId,
    };
    const server = createXdtHelperMcpServer({
      inputHandoff: { start }, resolveSurface: async () => surface,
    }, { agentKind, workingDir: '/repo', getSessionContext: () => context });
    const client = new Client({ name: 'handoff-surface-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listing = await client.listTools();
      expect(listing.tools.some(tool => tool.name === 'request_input_handoff')).toBe(available);
      expect(listing.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(['list_tools', 'call_tool']));
      const byName = parsePayload(await client.callTool({ name: 'list_tools', arguments: { name: 'request_input_handoff' } }));
      expect(byName).toMatchObject(available
        ? { ok: true, tool: { name: 'request_input_handoff' } }
        : { ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      const byCategory = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'auth' } }));
      expect((byCategory.tools as Array<{ name: string }> | undefined)?.some(tool => tool.name === 'request_input_handoff') ?? false).toBe(available);
      if (!available) {
        const args = { purpose: 'Sign in', target: {} };
        expect(parsePayload(await client.callTool({ name: 'request_input_handoff', arguments: args })))
          .toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
        expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'request_input_handoff', args } })))
          .toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
        expect(start).not.toHaveBeenCalled();
      }
    } finally { await client.close(); await server.close(); }
  });

  it.each(['default', 'bot-main'] as const)('exposes runtime declarations through the same helper tool for %s', async (surface) => {
    const runtimeCapabilities = vi.fn(async () => ({ ok: true, capabilities: [{ server: 'fixture' }] }));
    const server = createXdtHelperMcpServer({ resolveSurface: async () => surface, runtimeCapabilities }, {
      agentKind: 'pi', workingDir: '/repo', sessionId: 'current-task',
    });
    const client = new Client({ name: 'catalog-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const result = parsePayload(await client.callTool({ name: 'call_tool', arguments: {
        name: 'get_capabilities', args: { scope: 'runtime', server: 'fixture', category: 'files' },
      } }));
      expect(result).toMatchObject({ ok: true, capabilities: [{ server: 'fixture' }] });
      expect(runtimeCapabilities).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'current-task', agentKind: 'pi' }), { server: 'fixture', category: 'files' });
    } finally { await client.close(); await server.close(); }
  });

  it('offers update checks without installation only to a live local task', async () => {
    let context = {
      agentKind: 'codex' as const, workingDir: '/repo', sessionId: 'local-task',
      sessionInstanceId: 'instance-1', remoteHostId: undefined as string | undefined,
    };
    let current = true;
    const check = vi.fn(async () => ({ status: 'available', currentVersion: '0.1.86', targetVersion: '0.1.90' }));
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => 'default',
      appUpdate: {
        isCurrentSession: (sessionId, instanceId) => current && sessionId === 'local-task' && instanceId === 'instance-1',
        check,
      },
    }, {
      ...context, getSessionContext: () => context,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'app-update-test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string) => parsePayload(await client.callTool({
      name: 'call_tool', arguments: { name, args: {} },
    }));
    try {
      for (const query of ['更新 Cindy', '升级 Cindy', 'update Cindy', 'upgrade Cindy']) {
        expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })))
          .toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ key: 'application.update' })]) });
      }
      const tools = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'app_update' } }));
      expect((tools.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual([
        'check_app_update',
      ]);
      expect(await call('check_app_update')).toMatchObject({ status: 'available', targetVersion: '0.1.90' });
      const detail = parsePayload(await client.callTool({ name: 'list_tools', arguments: { key: 'application.update' } }));
      expect(detail).toMatchObject({ control: { missingOperations: ['install_app_update'], notes: expect.any(String) } });
      expect(await call('install_app_update')).toMatchObject({ ok: false, errorCode: 'UNKNOWN_TOOL' });
      expect(check).toHaveBeenCalledOnce();
      current = false;
      expect(await call('check_app_update')).toMatchObject({ ok: false, errorCode: 'STALE_SESSION' });
      context = { ...context, remoteHostId: 'remote-machine' };
      expect(await call('check_app_update')).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      expect(check).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('routes install and auto-update requests to the Host with the bound caller', async () => {
    let current = true;
    const caller = { sessionId: 'local-task', sessionInstanceId: 'instance-1' };
    const check = vi.fn(async () => ({ status: 'available', currentVersion: '0.1.86', targetVersion: '0.1.90' }));
    const install = vi.fn(async (): Promise<Record<string, unknown>> => ({ status: 'started', targetVersion: '0.1.90' }));
    const setAutoUpdate = vi.fn(async (_caller: unknown, enabled: boolean) => enabled
      ? { status: 'updated', autoUpdateEnabled: true }
      : { ok: false, errorCode: 'OWNER_TURN_REQUIRED', message: 'owner only' });
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => 'default',
      appUpdate: { isCurrentSession: () => current, check, install, setAutoUpdate },
    }, {
      agentKind: 'claude-code', workingDir: '/repo', sessionId: 'local-task',
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: '/repo', ...caller }),
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'app-install-test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: Record<string, unknown> = {}) => parsePayload(await client.callTool({
      name: 'call_tool', arguments: { name, args },
    }));
    try {
      const tools = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'app_update' } }));
      expect((tools.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual([
        'check_app_update', 'install_app_update', 'set_app_auto_update',
      ]);
      expect(await call('check_app_update')).toMatchObject({ ok: true, status: 'available' });
      expect(check).toHaveBeenCalledWith(caller);
      expect(await call('install_app_update')).toMatchObject({ ok: true, status: 'started', targetVersion: '0.1.90' });
      expect(install).toHaveBeenCalledWith(caller);
      expect(await call('set_app_auto_update', { enabled: true })).toMatchObject({ ok: true, autoUpdateEnabled: true });
      expect(await call('set_app_auto_update', { enabled: false })).toMatchObject({
        ok: false, errorCode: 'OWNER_TURN_REQUIRED', data: { hint: 'owner only' },
      });
      expect(setAutoUpdate).toHaveBeenNthCalledWith(1, caller, true);
      check.mockImplementationOnce(async () => ({ status: 'idle', currentVersion: '0.1.90', targetVersion: '0.1.90', reason: 'channel_current' }));
      expect(await call('check_app_update')).toMatchObject({
        status: 'idle', reason: 'channel_current', guidance: expect.any(String),
      });
      install.mockResolvedValueOnce({ status: 'unsupported', reason: 'installation_unsupported' });
      expect(await call('install_app_update')).toMatchObject({
        status: 'unsupported', reason: 'installation_unsupported', guidance: expect.any(String),
      });
      install.mockResolvedValueOnce({ ok: false, errorCode: 'UPDATE_UNAVAILABLE', message: 'no installer' });
      expect(await call('install_app_update')).toMatchObject({
        ok: false, errorCode: 'UPDATE_UNAVAILABLE', data: { hint: 'no installer', guidance: expect.any(String) },
      });
      current = false;
      expect(await call('install_app_update')).toMatchObject({ ok: false, errorCode: 'STALE_SESSION' });
      expect(install).toHaveBeenCalledTimes(3);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('hides app updates from a remote Pi task while retaining its other helper categories', async () => {
    let remoteHostId: string | undefined;
    const check = vi.fn(async () => ({ status: 'ready', currentVersion: '0.1.86', targetVersion: '0.1.90' }));
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => 'default',
      appUpdate: { isCurrentSession: () => true, check },
    }, {
      agentKind: 'pi', workingDir: '/repo', sessionId: 'pi-task',
      getSessionContext: () => ({
        agentKind: 'pi', workingDir: '/repo', sessionId: 'pi-task',
        sessionInstanceId: 'instance-1', remoteHostId,
      }),
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'remote-pi-update-test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const list = async () => parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
      const local = (await list()).categories as Array<{ name: string }>;
      expect(local.map((category) => category.name)).toContain('app_update');
      remoteHostId = 'ssh-host';
      const remote = (await list()).categories as Array<{ name: string }>;
      expect(remote.map((category) => category.name)).not.toContain('app_update');
      expect(remote.map((category) => category.name)).toContain('cindy');
      expect(parsePayload(await client.callTool({
        name: 'list_tools', arguments: { category: 'app_update' },
      }))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      expect(parsePayload(await client.callTool({
        name: 'call_tool', arguments: { name: 'check_app_update', args: {} },
      }))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      expect(check).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('lets a remote agent start only the scoped Grok device login and returns no credential', async () => {
    let current = true;
    const start = vi.fn(async () => ({
      status: 'pending' as const,
      verificationUrl: 'https://auth.x.ai/device',
      userCode: 'ABCD-1234',
      expiresAt: Date.now() + 120_000,
    }));
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => 'default',
      grokLogin: { start, status: async () => ({ status: 'idle' }), cancel: async () => ({ status: 'idle' }) },
    }, {
      agentKind: 'codex', workingDir: '', remoteHostId: 'remote-host',
      getSessionContext: () => current ? {
        agentKind: 'codex', workingDir: '/remote', remoteHostId: 'remote-host',
        sessionId: 'remote-session', sessionInstanceId: 'instance-1',
      } : undefined,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'grok-remote-auth-test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
      expect(overview.categories).toEqual([
        { name: 'cindy', tool_count: 2, description: expect.stringContaining('self-management') },
        { name: 'auth', tool_count: 3, description: expect.any(String) },
      ]);
      expect((await client.listTools()).tools.some((tool) => tool.name === 'ask_owner')).toBe(false);
      for (const request of [
        { name: 'call_tool', arguments: { name: 'start_grok_device_login', args: {} } },
      ]) {
        const result = parsePayload(await client.callTool(request));
        expect(result).toMatchObject({ status: 'pending', userCode: 'ABCD-1234' });
        expect(JSON.stringify(result)).not.toContain('access_token');
      }
      expect(start).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'remote-session', sessionInstanceId: 'instance-1', remoteHostId: 'remote-host',
      }));
      current = false;
      const stale = parsePayload(await client.callTool({
        name: 'call_tool', arguments: { name: 'start_grok_device_login', args: {} },
      }));
      expect(stale).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it("creates a teammate through the scoped helper entry", async () => {
    const create = vi.fn(async () => ({
      ok: true as const,
      bot: { id: "bot-new", name: "程序员", description: "负责开发" },
    }));
    const server = createXdtHelperMcpServer(
      { resolveSurface: async () => "bot", botProfiles: { create } },
      { agentKind: "pi", workingDir: "/repo", sessionId: "bot-parent-session" },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cindy-helper-create-test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual(["call_tool", "list_tools"]);
      const result = await client.callTool({ name: "call_tool", arguments: { name: "create_teammate", args: {
          name: "程序员",
          description: "负责开发",
          identity_source: "你是一个可靠的程序员伙伴。",
          welcome_message: "你好，我是程序员，以后开发工作可以直接找我。",
        } } });
      expect(result.isError).not.toBe(true);
      expect(parsePayload(result)).toMatchObject({
        ok: true,
        action: "created",
        bot: { id: "bot-new", name: "程序员" },
      });
      expect(create).toHaveBeenCalledWith({
        callerSessionId: "bot-parent-session",
        name: "程序员",
        description: "负责开发",
        identitySource: "你是一个可靠的程序员伙伴。",
        welcomeMessage: "",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('discovers received shared-task delivery and exposes the same schema over the real MCP entry', async () => {
    const sendToSession = vi.fn();
    const sendToSharedTask = vi.fn(async () => ({ ok: true as const,
      target_session_id: 'cindy://session/task?device=shared', task_link: 'cindy://session/task?device=shared',
      delivery_id: 'delivery', delivery_state: 'pending' as const, wake_kind: 'queued' as const }));
    const server = createXdtHelperMcpServer({ sendToSession, sendToSharedTask }, {
      agentKind: 'codex', workingDir: '/fixture', sessionId: 'mine',
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'shared-handoff', version: '1' });
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      expect((await client.listTools()).tools.find(tool => tool.name === 'list_tools')?.description).toContain('共享任务');
      const list = async (args: Record<string, string>) => parsePayload(await client.callTool({ name: 'list_tools', arguments: args }));
      const tool = (await list({ name: 'send_to_session' })).tool as { description: string; inputSchema: { properties: Record<string, { description: string }> } };
      expect(tool.description).toContain('delivery_id');
      expect(tool.inputSchema.properties.target_session_id.description).toContain('复制任务链接');
      expect(tool.inputSchema.properties.delivery_id.description).toContain('绝不再次发送');
      expect((await list({ query: '给共享任务发消息' })).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: 'native.send_to_session', availability: 'available' }),
      ]));
      expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: {
        name: 'send_to_session', args: { target_session_id: 'cindy://session/task?device=shared', message: 'Chosen result', delivery_id: 'delivery' },
      } }))).toMatchObject({ ok: true, wake_kind: 'queued', delivery_id: 'delivery' });
      expect(sendToSharedTask).toHaveBeenCalledWith(expect.objectContaining({
        target: 'cindy://session/task?device=shared', message: 'Chosen result', deliveryId: 'delivery', context: expect.objectContaining({ sessionId: 'mine' }),
      }));
      expect(sendToSession).not.toHaveBeenCalled();
    } finally { await client.close(); await server.close(); }
  });

  it("discovers sending to an existing task without exposing it in rename discovery", async () => {
    const sendToSession = vi.fn(async () => ({
      ok: true as const,
      targetSessionId: TARGET_SESSION_ID,
      agentKind: "codex" as const,
      wakeKind: "queued" as const,
      targetTitle: "Issue follow-up",
      targetLastUserSendAt: null,
    }));
    const rename = vi.fn(async (args: { sessionId: string; title: string }) => ({
      ok: true as const,
      ...args,
    }));
    let restricted = false;
    const server = createXdtHelperMcpServer(
      { sendToSession, setCurrentSessionTitle: rename, resolveSurface: async () => restricted ? "restricted" : "default" },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "dispatcher-session",
      },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "cindy-helper-transport-test",
      version: "0.0.0",
    });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const topLevelTools = await client.listTools();
      expect(topLevelTools.tools.map((tool) => tool.name).sort()).toEqual([
        "call_tool",
        "list_tools",
      ]);
      const matchingEntries = topLevelTools.tools.filter((tool) => tool.description?.includes("send_to_session"));
      expect(matchingEntries.map((tool) => tool.name)).toEqual(["list_tools", "call_tool"]);
      expect(matchingEntries[0].description).toContain("仅本机");
      expect(matchingEntries[1].description).not.toContain("可带 device");
      const list = async (args: Record<string, string>) => parsePayload(
        await client.callTool({ name: "list_tools", arguments: args }),
      );

      expect(await list({ category: "handoff" })).toMatchObject({
        ok: true,
        category: "handoff",
        tools: [expect.objectContaining({
          name: "send_to_session",
          description: expect.not.stringContaining("目标在另一台电脑:target_session_id"),
        })],
      });
      expect(await list({})).toMatchObject({ categories: expect.arrayContaining([
        expect.objectContaining({ name: "handoff", description: expect.stringContaining("仅本机") }),
      ]) });
      expect(await list({ name: "send_to_session" })).toMatchObject({
        ok: true,
        tool: {
          name: "send_to_session",
          inputSchema: {
            properties: {
              target_session_id: { type: "string", description: expect.not.stringContaining("deviceId::sessionId") },
              message: { type: "string" },
            },
            required: ["message"],
          },
        },
      });
      const search = await list({ query: "发消息给另一个任务会话" });
      const [firstMatch] = search.items as Array<{ next: { tool: string; args: Record<string, string> } }>;
      expect(firstMatch).toMatchObject({
        key: "native.send_to_session",
        availability: "available",
        summary: expect.stringContaining("仅本机"),
      });
      for (const query of [
        "向另一个任务发送消息",
        "send a message to another task",
        "给伙伴发消息",
        "请发消息给另一个任务会话",
        "发消息给另一个任务会话。",
        "请帮我发消息给另一个任务会话！",
        "Please, send a message to another task.",
      ]) {
        const result = await list({ query });
        expect((result.items as unknown[])[0], query).toMatchObject({ key: "native.send_to_session", availability: "available" });
      }
      const genericSearch = await list({ query: "任务" });
      expect((genericSearch.items as unknown[])[0]).not.toMatchObject({ key: "native.send_to_session" });
      const wrappedGenericSearch = await list({ query: "请任务。" });
      expect((wrappedGenericSearch.items as Array<{ key: string }>).map(item => item.key)).not.toContain("native.send_to_session");
      const detail = parsePayload(await client.callTool({
        name: firstMatch.next.tool,
        arguments: firstMatch.next.args,
      }));
      const { operations: [{ call }] } = detail.control as {
        operations: Array<{ call: { tool: string; args: { name: string } } }>;
      };
      expect(detail).toMatchObject({ control: { domain: "tasks" } });

      const control = await list({ category: "control" });
      const controlNames = (control.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(controlNames).toContain("set_current_session_title");
      expect(controlNames).not.toContain("send_to_session");
      for (const query of [
        "把这个会话改名",
        "不要给伙伴发消息，只把这个会话改名",
        "请不要给伙伴发消息，只把这个会话改名。",
      ]) {
        const renameSearch = await list({ query });
        expect(renameSearch).toMatchObject({ ok: true });
        expect((renameSearch.items as Array<{ key: string }>).map((item) => item.key)).not.toContain("native.send_to_session");
      }
      expect(rename).not.toHaveBeenCalled();
      expect(sendToSession).not.toHaveBeenCalled();
      expect(parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "set_current_session_title", args: { title: "New title" } },
      }))).toMatchObject({ ok: true, title: "New title" });
      expect(rename).toHaveBeenCalledExactlyOnceWith({ sessionId: "dispatcher-session", title: "New title" });
      expect(sendToSession).not.toHaveBeenCalled();

      const result = await client.callTool({
        name: call.tool,
        arguments: {
          ...call.args,
          args: {
            target_session_id: TARGET_SESSION_ID,
            message: "Continue the existing task",
          },
        },
      });

      expect(result.isError).not.toBe(true);
      expect(parsePayload(result)).toMatchObject({
        ok: true,
        target_session_id: TARGET_SESSION_ID,
        wake_kind: "queued",
      });
      expect(sendToSession).toHaveBeenCalledOnce();
      expect(sendToSession).toHaveBeenCalledWith({
        targetSessionId: TARGET_SESSION_ID,
        message: "Continue the existing task",
        dispatcherSessionId: "dispatcher-session",
        title: undefined,
        useWorktree: undefined,
        workingDir: undefined,
        signal: expect.any(AbortSignal),
      });
      restricted = true;
      const restrictedEntries = await client.listTools();
      expect(restrictedEntries.tools.find(tool => tool.name === "list_tools")?.description).not.toContain("send_to_session");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(['codex', 'pi', 'claude-code'] as const)('exposes the shared model catalog to ordinary %s tasks without worker tools', async agentKind => {
    const listAvailableModels = vi.fn(async () => ({ ok: true as const, codex: [{ id: 'gpt-model', label: 'Test' }],
      ...(agentKind === 'codex' ? { pluginEngineCatalogUnavailable: true as const } : {}) }));
    const server = createXdtHelperMcpServer({ listAvailableModels, resolveSurface: async () => 'default' },
      { agentKind, workingDir: '/repo', sessionId: 'ordinary' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'ordinary-model-catalog', version: '1' });
    await Promise.all([server.connect(b), client.connect(a)]);
    try {
      const catalog = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'control' } }));
      expect(catalog.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'list_available_models' })]));
      expect(catalog.tools).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'create_worker' })]));
      expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'list_available_models',
        args: { device: 'destination', provider_device_id: 'local' } } }))).toMatchObject({ ok: true, device: 'destination',
        codex: [expect.objectContaining({ id: 'gpt-model' })],
        ...(agentKind === 'codex' ? { plugin_engine_catalog_unavailable: true } : {}) });
      expect(listAvailableModels).toHaveBeenCalledWith({ agent: undefined, callerSessionId: 'ordinary', executionDeviceId: 'destination', agentDeviceId: null });
    } finally { await client.close(); await server.close(); }
  });

  it.each(["bot", "default"] as const)("discovers teammates from %s without the retired message tools", async surface => {
    const listAgents = vi.fn(async () => ({ ok: true as const,
      agents: [{ id: 'studio::bot-b', name: 'Mimi', deviceName: 'Studio', session_id: 'studio::b-main' }], unavailableDevices: [] }));
    const server = createXdtHelperMcpServer(
      { resolveSurface: async () => surface, botMessaging: { listAgents } },
      { agentKind: "claude-code", workingDir: "/repo", sessionId: "bot-a-main" },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cindy-bot-list-agents-test", version: "0.0.0" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const roster = parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'list_agents', args: {} } }));
      expect(roster).toMatchObject({ ok: true, agents: [{ id: 'studio::bot-b', session_id: 'studio::b-main' }] });
      expect(listAgents).toHaveBeenCalledWith({ callerSessionId: 'bot-a-main' });
      expect(roster.hint).toContain('工具不可用时停止投递');
      expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: { name: 'send_to_session' } })))
        .toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      if (surface === 'bot') {
        expect(parsePayload(await client.callTool({ name: 'list_agents', arguments: {} }))).toEqual(roster);
      }
      const discovered = parsePayload(await client.callTool({ name: "list_tools", arguments: { category: "bots" } }));
      const names = (discovered.tools as Array<{ name: string }>).map(tool => tool.name);
      expect(names).toContain('list_agents');
      expect(names).not.toContain('send_to_agent');
      expect(names).not.toContain('check_agent_message');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('routes messages from namesake roster rows when the second receipt arrives first', async () => {
    const agents = [
      { name: 'Mimi', id: 'bot-a', local: true, session_id: 'main-chat' },
      { name: 'Mimi', id: 'studio::bot-b', local: false, deviceId: 'studio', session_id: 'studio::main-chat' },
      { name: 'Mimi', id: 'laptop::bot-c', local: false, deviceId: 'laptop' },
    ];
    const inboxes = { local: [] as string[], studio: [] as string[] };
    const localReceived = Promise.withResolvers<void>();
    const releaseLocalReceipt = Promise.withResolvers<void>();
    const queued = { ok: true, agentKind: 'codex', wakeKind: 'queued', targetTitle: null, targetLastUserSendAt: null } as const;
    const server = createXdtHelperMcpServer({
      botMessaging: { listAgents: async () => ({ ok: true, agents, unavailableDevices: [] }) },
      sendToSession: async ({ targetSessionId, message }) => {
        expect(targetSessionId).toBe('main-chat');
        inboxes.local.push(message);
        localReceived.resolve();
        await releaseLocalReceipt.promise;
        return { ...queued, targetSessionId: 'main-chat' };
      },
      sendToRemoteSession: async ({ deviceId, sessionId, message }) => {
        expect([deviceId, sessionId]).toEqual(['studio', 'main-chat']);
        inboxes.studio.push(message);
        return queued;
      },
    }, { agentKind: 'codex', workingDir: '/repo', sessionId: 'dispatcher' });
    const client = new Client({ name: 'roster-delivery', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: Record<string, unknown>) =>
      parsePayload(await client.callTool({ name: 'call_tool', arguments: { name, args } }));
    try {
      const roster = await call('list_agents', {});
      expect(roster.hint).toMatch(/send_to_session.*完整.*session_id.*原样.*target_session_id/);
      expect(roster.hint).toMatch(/缺少 session_id.*停止投递.*省略 target_session_id 会新建任务/);
      expect(roster.hint).toMatch(/SendMessage.*ListAgents.*name.*id/);
      const rows = roster.agents as typeof agents;
      expect(rows.find(row => row.deviceId === 'laptop')).toEqual(agents[2]);
      const local = rows.find(row => row.local)?.session_id;
      const studio = rows.find(row => row.deviceId === 'studio')?.session_id;
      expect([local, studio]).toEqual(['main-chat', 'studio::main-chat']);
      const first = call('send_to_session', { target_session_id: local, message: 'local-marker' });
      await localReceived.promise;
      expect(await call('send_to_session', { target_session_id: studio, message: 'studio-marker' }))
        .toMatchObject({ ok: true, wake_kind: 'queued', target_session_id: studio });
      releaseLocalReceipt.resolve();
      expect(await first).toMatchObject({ ok: true, wake_kind: 'queued', target_session_id: local });
      expect(inboxes).toEqual({ local: ['local-marker'], studio: ['studio-marker'] });
    } finally {
      releaseLocalReceipt.resolve();
      await client.close();
      await server.close();
    }
  });

  it("discovers and calls the arbitrary session queue tool through the entry tools", async () => {
    const listSessionQueue = vi.fn(async () => ({
      ok: true as const,
      messages: [],
    }));
    const server = createXdtHelperMcpServer(
      {
        sessionQueue: {
          listSessionQueue,
          listSessionQueuedCounts: vi.fn(async () => ({ ok: true as const, counts: {} })),
        },
      },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "dispatcher-session",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "cindy-helper-queue-test",
      version: "0.0.0",
    });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const discovered = parsePayload(
        await client.callTool({
          name: "list_tools",
          arguments: { category: "history" },
        }),
      );
      expect((discovered.tools as Array<{ name: string }>).map((tool) => tool.name)).toContain(
        "list_session_queue",
      );

      const result = await client.callTool({
        name: "call_tool",
        arguments: {
          name: "list_session_queue",
          args: { session_id: "session-1" },
        },
      });

      expect(parsePayload(result)).toMatchObject({
        ok: true,
        session_id: "session-1",
        queued_count: 0,
        queue: [],
      });
      expect(listSessionQueue).toHaveBeenCalledWith("session-1", "dispatcher-session");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("discovers the complete session control surface through the control category", async () => {
    const server = createXdtHelperMcpServer(
      {
        sessionControl: {
          controlSession: vi.fn(),
          updateQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
          })),
          cancelQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
          })),
          steerQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
            delivery: "steered" as const,
          })),
          moveQueuedMessage: vi.fn(async ({ queuedMessageId, position }) => ({
            ok: true as const,
            queuedMessageId,
            position,
          })),
          holdQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
            ok: true as const,
            queuedMessageId,
          })),
          releaseQueueHold: vi.fn(async () => ({ ok: true as const, released: true as const })),
          steerSession: vi.fn(async () => ({
            ok: true as const,
            queuedMessageId: "steer-1",
          })),
          stopSessionTurn: vi.fn(async () => ({
            ok: true as const,
            status: "requested" as const,
            turnGeneration: 4,
          })),
          getSessionRuntime: vi.fn(async () => ({
            ok: true as const,
            runtime: {
              sessionId: "target",
              phase: "idle" as const,
              recordStatus: "active" as const,
              attention: false,
              workflow: null,
              source: "persisted" as const,
              turnGeneration: null,
              startedAtMs: null,
              lastActivityAtMs: null,
              currentActionSummary: null,
              gracefulStopState: "none" as const,
            },
          })),
          setSessionRuntime: vi.fn(async () => ({
            ok: true as const,
            status: "applied" as const,
            generation: 1,
            effectiveProfile: {
              agentKind: "codex" as const,
              model: "gpt-5.6-sol",
              providerId: "openai",
              effort: "high" as const,
              fastMode: false,
            },
            pendingMutation: null,
          })),
        },
      },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "dispatcher-session",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "cindy-helper-control-test",
      version: "0.0.0",
    });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const discovered = parsePayload(
        await client.callTool({
          name: "list_tools",
          arguments: { category: "control" },
        }),
      );
      const names = (discovered.tools as Array<{ name: string }>).map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining([
        "control_session",
        "update_session_queued_message",
        "cancel_session_queued_message",
        "steer_session_queued_message",
        "move_session_queued_message",
        "steer_session",
        "stop_session_turn",
        "get_session_runtime",
        "set_session_runtime",
      ]));
      const detail = parsePayload(await client.callTool({
        name: "list_tools", arguments: { name: "control_session" },
      }));
      expect(detail.tool).toMatchObject({
        description: expect.stringMatching(/compact.*Pi.*instructions/),
        inputSchema: { properties: {
          instructions: { description: expect.stringMatching(/compact.*Pi.*Codex.*省略/) },
        } },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('binds send_to_user to the current lane without accepting an arbitrary recipient', async () => {
    const sendToUser = vi.fn(async () => ({ ok: true as const, messageId: 'saved', targetSessionId: 'owner-private', delivered: true }));
    const server = createXdtHelperMcpServer({ resolveSurface: async () => 'bot', botMessaging: { sendToUser } },
      { agentKind: 'codex', workingDir: '/fixture', sessionId: 'group-lane' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'group-private-message', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const catalog = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
      expect(JSON.stringify(catalog)).toContain('send_to_user');
      const result = parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'send_to_user',
        args: { message: 'Owner reply', idempotency_key: 'request-123', target_id: 'another-account' } } }));
      expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(sendToUser).not.toHaveBeenCalled();
      const valid = parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'send_to_user', args: { message: 'Owner reply', idempotency_key: 'request-123' } } }));
      expect(valid).toMatchObject({ ok: true, delivered: true, read: null, session_id: 'owner-private' });
      expect(sendToUser).toHaveBeenCalledWith({ callerSessionId: 'group-lane', message: 'Owner reply', idempotencyKey: 'request-123' });
    } finally { await client.close(); await server.close(); }
  });

  it.each(["default", "restricted", "error", "unbound"] as const)("limits companion self-management on %s surface", async (surface) => {
    const callback = vi.fn(async () => ({ ok: false as const, errorCode: "UNEXPECTED", message: "must not run" }));
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => {
        if (surface === "error") throw new Error("classification unavailable");
        return surface === "unbound" ? "bot" : surface;
      },
      botMessaging: { listAgents: callback, sendToUser: callback },
      botProfiles: { create: callback },
    }, { agentKind: "codex", workingDir: "/repo", sessionId: surface === "unbound" ? undefined : "normal-session" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "helper-surface-denial", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["call_tool", "list_tools"]);
      const discovery = parsePayload(await client.callTool({ name: "list_tools", arguments: { category: "bots" } }));
      if (surface === 'default') expect(discovery).toMatchObject({ ok: true, tools: [expect.objectContaining({ name: 'list_agents' }), expect.objectContaining({ name: 'create_teammate' })] });
      else expect(discovery).toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      for (const name of [...(surface === 'default' ? [] : ['list_agents', 'create_teammate']), "send_to_user"]) {
        const result = parsePayload(await client.callTool({ name: "call_tool", arguments: { name, args: {} } }));
        expect(result).toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      }
      const direct = await client.callTool({ name: "list_agents", arguments: {} });
      expect(parsePayload(direct)).toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("grants Bots only the named project tools, not the rest of control or history", async () => {
    let surface: "bot" | "default" = "bot";
    const createProject = vi.fn(async () => ({
      ok: true as const,
      workingDir: "/repo",
    }));
    const moveSession = vi.fn(async () => ({
      ok: true as const,
      sessionId: "task",
      workingDir: "/repo",
      workspaceKind: "project",
    }));
    const stopSessionTurn = vi.fn(async () => ({ ok: true as const, status: "requested" as const }));
    const listSessionQueue = vi.fn(async () => ({ ok: true as const, messages: [] }));
    const sendToSession = vi.fn(async () => ({
      ok: true as const,
      targetSessionId: TARGET_SESSION_ID,
      agentKind: "codex" as const,
      wakeKind: "resumed" as const,
      targetTitle: "Other task",
      targetLastUserSendAt: null,
    }));
    const listAgents = vi.fn(async () => ({ ok: true as const, agents: [], unavailableDevices: [] }));
    const server = createXdtHelperMcpServer(
      {
        resolveSurface: async () => surface,
        sendToSession,
        createProject,
        moveSession,
        sessionControl: {
          updateQueuedMessage: vi.fn(),
          cancelQueuedMessage: vi.fn(),
          steerQueuedMessage: vi.fn(),
          moveQueuedMessage: vi.fn(),
          holdQueuedMessage: vi.fn(),
          releaseQueueHold: vi.fn(),
          steerSession: vi.fn(),
          stopSessionTurn,
          getSessionRuntime: vi.fn(),
          setSessionRuntime: vi.fn(),
        },
        sessionQueue: {
          listSessionQueue,
          listSessionQueuedCounts: vi.fn(),
        },
        botMessaging: { listAgents },
      },
      {
        agentKind: "pi",
        workingDir: "/repo",
        sessionId: "bot-a-main",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cindy-bot-helper-surface-test", version: "0.0.0" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const overview = parsePayload(
        await client.callTool({ name: "list_tools", arguments: {} }),
      );
      expect(overview.categories).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'cindy' }),
        expect.objectContaining({ name: 'control' }),
        expect.objectContaining({ name: 'history' }),
        expect.objectContaining({ name: 'handoff' }),
        expect.objectContaining({ name: 'bots' }),
      ]));
      const described = Object.fromEntries(
        (overview.categories as Array<{ name: string; description: string }>).map((c) => [c.name, c.description]),
      );
      for (const description of Object.values(described)) expect(description).toMatch(/\S/);
      for (const name of ['history', 'bots']) expect(described[name]).toContain('可跨电脑');
      expect(described.handoff).toContain('宿主支持跨电脑新建时');
      expect(described.handoff).toContain('agent_device_id');
      expect(described.handoff).not.toContain('新建只在本机');
      expect(described.control).toMatch(/本机。$/);
      const controlTools = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'control' } }));
      const controlNames = controlTools.tools as Array<{ name: string; description: string }>;
      expect(controlNames.map((tool) => tool.name)).toEqual(expect.arrayContaining(['create_project', 'move_session', 'stop_session_turn']));
      expect(controlNames.find((tool) => tool.name === 'move_session')?.description).toContain('list_sessions');
      const handedOff = parsePayload(await client.callTool({ name: 'call_tool', arguments: {
        name: 'send_to_session', args: { target_session_id: TARGET_SESSION_ID, message: 'Do work' },
      } }));
      expect(handedOff).toMatchObject({ ok: true });
      expect(sendToSession).toHaveBeenCalled();

      const botTools = parsePayload(
        await client.callTool({ name: "list_tools", arguments: { category: "bots" } }),
      );
      expect((botTools.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["list_agents"]);
      surface = "default";
      const afterReclassification = parsePayload(await client.callTool({
        name: "call_tool", arguments: { name: "list_agents", args: {} },
      }));
      expect(afterReclassification).toMatchObject({ ok: true });
      expect(listAgents).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("gives a local Bot main task the ordinary surface and judges every call with the host", async () => {
    const stopSessionTurn = vi.fn(async () => ({ ok: true as const, status: "requested" as const }));
    const listAgents = vi.fn(async () => ({ ok: true as const, agents: [], unavailableDevices: [] }));
    const authorizeCall = vi.fn(async ({ tool }: { tool: string }) => (tool === "stop_session_turn"
      ? { ok: false as const, errorCode: "TASK_OUT_OF_SCOPE", message: "not yours" }
      : { ok: true as const }));
    const server = createXdtHelperMcpServer(
      {
        resolveSurface: async () => "bot-main",
        authorizeCall,
        sessionControl: {
          updateQueuedMessage: vi.fn(),
          cancelQueuedMessage: vi.fn(),
          steerQueuedMessage: vi.fn(),
          moveQueuedMessage: vi.fn(),
          holdQueuedMessage: vi.fn(),
          releaseQueueHold: vi.fn(),
          steerSession: vi.fn(),
          stopSessionTurn,
          getSessionRuntime: vi.fn(),
          setSessionRuntime: vi.fn(),
        },
        botMessaging: { listAgents },
      },
      { agentKind: "pi", workingDir: "/bot", sessionId: "bot-a-main" },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "bot-main-surface", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const overview = parsePayload(await client.callTool({ name: "list_tools", arguments: {} }));
      const categories = (overview.categories as Array<{ name: string }>).map((category) => category.name);
      expect(categories).toEqual(expect.arrayContaining(["control", "bots"]));

      expect(parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "stop_session_turn", args: { session_id: TARGET_SESSION_ID } },
      }))).toMatchObject({ ok: false, errorCode: "TASK_OUT_OF_SCOPE" });
      expect(stopSessionTurn).not.toHaveBeenCalled();
      expect(authorizeCall).toHaveBeenCalledWith({
        sessionId: "bot-a-main",
        server: "cindy_helper",
        tool: "stop_session_turn",
        args: { session_id: TARGET_SESSION_ID },
      });

      expect(parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "list_agents", args: {} },
      }))).toMatchObject({ ok: true });
      expect(listAgents).toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("fails closed when the host authorizer throws", async () => {
    const listAgents = vi.fn();
    const server = createXdtHelperMcpServer(
      {
        resolveSurface: async () => "bot-main",
        authorizeCall: async () => { throw new Error("db gone"); },
        botMessaging: { listAgents },
      },
      { agentKind: "pi", workingDir: "/bot", sessionId: "bot-a-main" },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "bot-main-authorizer-throws", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      expect(parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "list_agents", args: {} },
      }))).toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      expect(listAgents).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("gives remote and secondary companion tasks the ordinary surface for their transport", async () => {
    const authorizeCall = vi.fn(async () => ({ ok: true as const }));
    const createProject = vi.fn(async () => ({ ok: true as const, workingDir: "/repo" }));
    for (const context of [
      { agentKind: "codex" as const, workingDir: "/repo", sessionId: "bot-remote", remoteHostId: "ssh-host" },
      { agentKind: "pi" as const, workingDir: "/repo", sessionId: "bot-lane" },
    ]) {
      const server = createXdtHelperMcpServer(
        { resolveSurface: async () => (context.remoteHostId ? "bot-main" : "bot"), authorizeCall, createProject },
        context,
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "bot-narrow-surface", version: "0.0.0" });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      try {
        const overview = parsePayload(await client.callTool({ name: "list_tools", arguments: {} }));
        const categories = (overview.categories as Array<{ name: string }>).map((category) => category.name);
        if (context.remoteHostId) {
          expect(categories).not.toContain("history");
        } else {
          expect(categories).toContain("cindy");
          expect(categories).toContain("control");
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
    expect(authorizeCall).not.toHaveBeenCalled();
  });

  it("does not offer local project tools to a remote Bot", async () => {
    const createProject = vi.fn(async () => ({ ok: true as const, workingDir: "/repo" }));
    const server = createXdtHelperMcpServer(
      { resolveSurface: async () => "bot", createProject },
      {
        agentKind: "codex",
        workingDir: "/repo",
        sessionId: "bot-remote",
        remoteHostId: "ssh-host",
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "remote-bot-projects", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const overview = parsePayload(await client.callTool({ name: "list_tools", arguments: {} }));
      expect(overview.categories).toEqual([{ name: "cindy", tool_count: 2, description: expect.any(String) }]);
      expect(
        parsePayload(await client.callTool({
          name: "call_tool",
          arguments: { name: "create_project", args: { working_dir: "/repo" } },
        })),
      ).toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      expect(createProject).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("fails closed when the host cannot classify the Session surface", async () => {
    let canClassify = true;
    const sendToRemoteSession = vi.fn();
    const resolveSurface = vi.fn(async () => {
      if (!canClassify) throw new Error("db unavailable");
      return "default" as const;
    });
    const sendToSession = vi.fn(async () => ({
      ok: true as const,
      targetSessionId: TARGET_SESSION_ID,
      agentKind: "codex" as const,
      wakeKind: "resumed" as const,
      targetTitle: "Other task",
      targetLastUserSendAt: null,
    }));
    const server = createXdtHelperMcpServer(
      {
        resolveSurface,
        sendToSession,
        sendToRemoteSession,
      },
      { agentKind: "pi", workingDir: "/repo", sessionId: "unknown-session" },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "cindy-helper-restricted-test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listDescription = async () => (await client.listTools()).tools.find((tool) => tool.name === "list_tools")?.description;
      const description = await listDescription();
      expect(description).not.toContain("send_to_session");
      expect(resolveSurface).not.toHaveBeenCalled();
      const available = parsePayload(await client.callTool({ name: "list_tools", arguments: { query: "发消息给另一个任务会话" } }));
      expect((available.items as unknown[])[0]).toMatchObject({ summary: expect.stringContaining("本机或已授权电脑") });
      canClassify = false;
      expect(await listDescription()).toBe(description);
      const overview = parsePayload(
        await client.callTool({ name: "list_tools", arguments: {} }),
      );
      expect(overview.categories).toEqual([]);
      for (const args of [{ name: "send_to_session" }, { query: "请发消息给另一个任务会话。" }]) {
        expect(parsePayload(await client.callTool({ name: "list_tools", arguments: args })))
          .toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      }
      const forbiddenCall = parsePayload(
        await client.callTool({
          name: "call_tool",
          arguments: {
            name: "send_to_session",
            args: { target_session_id: TARGET_SESSION_ID, message: "Do work" },
          },
        }),
      );
      expect(forbiddenCall).toMatchObject({
        ok: false,
        errorCode: "CAPABILITY_NOT_AVAILABLE",
      });
      expect(sendToSession).not.toHaveBeenCalled();
      expect(sendToRemoteSession).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("direct Bot MCP tools", () => {
  it.each(["claude-code", "codex"] as const)("omits ghost plugin guidance from find_teammate_capabilities on remote %s", async (agentKind) => {
    let remoteHostId: string | undefined;
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => "bot",
      botCapabilities: {
        list: vi.fn(async () => ({ ok: true as const, capabilities: [] })),
        select: vi.fn(async () => ({ ok: true as const, effective: "next-turn" as const, joined: true })),
      },
    }, {
      agentKind,
      workingDir: "",
      getSessionContext: () => ({
        agentKind,
        workingDir: "/bot",
        sessionId: "bot-parent",
        ...(remoteHostId ? { remoteHostId } : {}),
      }),
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "remote-bot-capability-desc", version: "0.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const localTool = (await client.listTools()).tools.find((tool) => tool.name === "find_teammate_capabilities");
      expect(localTool?.description).toContain("ghost_list");
      const localDiscovered = parsePayload(await client.callTool({
        name: "list_tools",
        arguments: { category: "bots" },
      })).tools as Array<{ name: string; description: string }>;
      expect(localDiscovered.find((tool) => tool.name === "find_teammate_capabilities")?.description).toContain("ghost_list");

      remoteHostId = "ssh-host";
      const remoteTool = (await client.listTools()).tools.find((tool) => tool.name === "find_teammate_capabilities");
      expect(remoteTool?.description).toContain("Skill");
      expect(remoteTool?.description).not.toMatch(/ghost_list|ghost_info|ghost_call/);
      const remoteDiscovered = parsePayload(await client.callTool({
        name: "list_tools",
        arguments: { category: "bots" },
      })).tools as Array<{ name: string; description: string }>;
      expect(remoteDiscovered.find((tool) => tool.name === "find_teammate_capabilities")?.description).not.toMatch(
        /ghost_list|ghost_info|ghost_call/,
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(["claude-code", "codex"] as const)("judges direct Bot tools of a local Bot main task on %s", async (agentKind) => {
    const listAgents = vi.fn();
    const authorizeCall = vi.fn(async () => ({ ok: false as const, errorCode: "OWNER_TURN_REQUIRED", message: "owner only" }));
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => "bot-main",
      authorizeCall,
      botMessaging: { listAgents },
    }, {
      agentKind,
      workingDir: "",
      getSessionContext: () => ({ agentKind, workingDir: "/bot", sessionId: "bot-main" }),
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "direct-bot-gate", version: "0.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      expect(parsePayload(await client.callTool({
        name: "list_agents",
        arguments: {},
      }))).toMatchObject({ ok: false, errorCode: "OWNER_TURN_REQUIRED" });
      expect(authorizeCall).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "bot-main", tool: "list_agents" }));
      expect(listAgents).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps ghost plugin guidance in Pi helper discovery on remote sessions", async () => {
    const server = createXdtHelperMcpServer({
      resolveSurface: async () => "bot",
      botCapabilities: {
        list: vi.fn(async () => ({ ok: true as const, capabilities: [] })),
        select: vi.fn(async () => ({ ok: true as const, effective: "next-turn" as const, joined: true })),
      },
    }, {
      agentKind: "pi",
      workingDir: "/bot",
      sessionId: "bot-parent",
      remoteHostId: "ssh-host",
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "remote-pi-capability-desc", version: "0.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["call_tool", "list_tools"]);
      const discovered = parsePayload(await client.callTool({
        name: "list_tools",
        arguments: { category: "bots" },
      })).tools as Array<{ name: string; description: string }>;
      const find = discovered.find((tool) => tool.name === "find_teammate_capabilities");
      expect(find?.description).toContain("Skill");
      expect(find?.description).toContain("ghost_list");
      expect(find?.description).toContain("ghost_info");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(["claude-code", "codex"] as const)("exposes and executes teammate tools on %s without discovery", async (agentKind) => {
    let sessionId: string | undefined = "bot-parent";
    const listAgents = vi.fn(async () => ({ ok: true as const, agents: [], unavailableDevices: [] }));
    const server = createXdtHelperMcpServer({
      resolveSurface: async ({ sessionId }) => sessionId === "bot-parent" ? "bot" : "default",
      botMessaging: { listAgents },
    }, {
      agentKind, workingDir: "",
      getSessionContext: () => sessionId ? { agentKind, workingDir: "/bot", sessionId } : undefined,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "direct-bot-test", version: "0.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const first = await client.listTools();
      const tool = first.tools.find(t => t.name === "list_agents");
      const discovered = parsePayload(await client.callTool({ name: "list_tools", arguments: { category: "bots" } })).tools as Array<{ name: string; description: string }>;
      expect(tool?.description).toBe(discovered.find(item => item.name === "list_agents")?.description);
      expect(await client.listTools()).toEqual(first);
      expect(parsePayload(await client.callTool({ name: "list_agents", arguments: {} }))).toMatchObject({ ok: true });
      for (const next of ["ordinary-task", undefined]) {
        sessionId = next;
        expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["call_tool", "list_tools"]);
        expect(parsePayload(await client.callTool({ name: "list_agents", arguments: {} })))
          .toMatchObject({ ok: false, errorCode: "CAPABILITY_NOT_AVAILABLE" });
      }
      expect(listAgents).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it.each(['claude-code', 'codex', 'pi'] as const)('opens MCP Settings through the %s helper and returns only metadata', async agentKind => {
  const request = vi.fn(async () => ({ status: 'saved' as const, serverId: 'custom_example' }));
  const context = { agentKind, workingDir: '/repo', sessionId: 'task', sessionInstanceId: 'instance' };
  const server = createXdtHelperMcpServer({ mcpSetup: request }, { ...context, getSessionContext: () => context });
  const client = new Client({ name: 'mcp-form-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const catalog = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'auth' } }));
    expect(catalog.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'request_mcp_setup' })]));
    const result = parsePayload(await client.callTool({ name: 'call_tool', arguments: {
      name: 'request_mcp_setup', args: { name: 'Example', url: 'https://example.test/mcp', transport: 'sse' },
    } }));
    expect(result).toEqual({ ok: true, status: 'saved', serverId: 'custom_example' });
    expect(request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(context), {
      name: 'Example', url: 'https://example.test/mcp', transport: 'sse',
    });
    request.mockClear();
    await client.callTool({ name: 'call_tool', arguments: { name: 'request_mcp_setup', args: { url: 'https://example.test/mcp?token=test-invalid-token' } } });
    expect(request).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
});

it('discovers native app settings in all three harnesses and rejects invalid or guest writes', async () => {
  for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
    let restricted = false;
    const settings = vi.fn(async () => ({ section: 'appearance', state: { uiSize: 16 } }));
    const models = vi.fn(async () => ({ scope: 'local', providers: [] }));
    const defaults = vi.fn(async () => ({ ok: true as const, current: null, available: [] }));
    const server = createXdtHelperMcpServer({ appSettings: { call: settings }, modelSettings: { call: models },
      appModels: { models: defaults }, resolveSurface: async () => restricted ? 'restricted' : 'default' },
      { agentKind, workingDir: '/fixture', sessionId: 'settings-owner' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'settings-test', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} }));
      expect(overview.categories).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'settings' })]));
      const catalog = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'settings' } }));
      expect(catalog.tools).toEqual(expect.arrayContaining(['list_app_settings', 'get_app_default_model', 'list_model_providers', 'set_model_configuration', 'configure_model_connection']
        .map(name => expect.objectContaining({ name }))));
      const call = (name: string, args = {}) => client.callTool({ name: 'call_tool', arguments: { name, args } });
      expect(parsePayload(await call('get_app_default_model'))).toMatchObject({ ok: true, available: [] });
      expect(defaults).toHaveBeenCalledExactlyOnceWith({ callerSessionId: 'settings-owner' });
      expect(parsePayload(await call('get_app_settings', { section: 'appearance' }))).toMatchObject({ ok: true, state: { uiSize: 16 } });
      const invalid = await call('set_model_configuration', { target: { providerId: 'p', agent: 'pi', modelId: 'm' },
        change: { setting: 'contextLimit', value: -1 } });
      expect(invalid.isError).toBe(true);
      expect(models).not.toHaveBeenCalled();
      for (const change of [
        { action: 'setKey', providerId: 'example', agent: 'pi', apiKey: 'synthetic-secret' },
        { action: 'create', name: 'Example', runtimes: { pi: { baseUrl: 'https://example.test/?token=synthetic-secret', wireProtocol: 'openai-chat', models: [] } } },
        { action: 'create', name: 'Example', runtimes: { pi: { baseUrl: 'not-a-url', wireProtocol: 'openai-chat', models: [] } } },
      ]) expect((await call('configure_model_connection', { change })).isError).toBe(true);
      if (agentKind === 'codex') expect(parsePayload(await call('configure_model_connection', { change: {
        action: 'setKey', providerId: 'example', agent: 'codex', interruptCodex: true,
      } }))).toMatchObject({ ok: false, errorCode: 'CODEX_CALLER_WOULD_STOP' });
      expect(models).not.toHaveBeenCalled();
      await call('configure_model_connection', { change: { action: 'presets' } });
      expect(models).toHaveBeenCalledExactlyOnceWith({ callerSessionId: 'settings-owner', operation: 'connection', change: { action: 'presets' } }, expect.any(AbortSignal));
      const mediaChange = { action: 'setModels', providerId: 'relay', agent: 'pi', models: [
        { id: 'new-image', mode: 'image_generation', modalities: { input: ['text', 'image'], output: ['image'] } },
        { id: 'new-video', mode: 'video_generation', modalities: { input: ['text', 'image'], output: ['video'] } },
      ] };
      expect((await call('configure_model_connection', { change: mediaChange })).isError).not.toBe(true);
      expect(models).toHaveBeenLastCalledWith({ callerSessionId: 'settings-owner', operation: 'connection', change: mediaChange }, expect.any(AbortSignal));
      const guideTarget = { providerId: 'relay', agent: 'pi', modelId: 'new-image' };
      await call('manage_media_guide', { target: guideTarget, change: { action: 'get' } });
      expect(models).toHaveBeenLastCalledWith({ callerSessionId: 'settings-owner', operation: 'mediaGuide', target: guideTarget, change: { action: 'get' } }, expect.any(AbortSignal));
      for (const expectedRevision of [null, '']) {
        expect((await call('manage_media_guide', { target: guideTarget, change: { action: 'clear', expectedRevision } })).isError).toBe(true);
      }
      const clearChange = { action: 'clear', expectedRevision: 'revision-1' };
      expect((await call('manage_media_guide', { target: guideTarget, change: clearChange })).isError).not.toBe(true);
      expect(models).toHaveBeenLastCalledWith({ callerSessionId: 'settings-owner', operation: 'mediaGuide', target: guideTarget, change: clearChange }, expect.any(AbortSignal));
      restricted = true;
      expect(parsePayload(await call('configure_model_connection', { change: { action: 'presets' } })).ok).toBe(false);
      expect(parsePayload(await call('manage_media_guide', { target: guideTarget, change: { action: 'save', guide: {}, expectedRevision: null } })).ok).toBe(false);
      expect(parsePayload(await call('manage_media_guide', { target: guideTarget, change: clearChange })).ok).toBe(false);
      expect(models).toHaveBeenCalledTimes(4);
      expect(parsePayload(await call('update_app_settings', { section: 'appearance', patch: { uiSize: 17 } })).ok).toBe(false);
      expect(settings).toHaveBeenCalledTimes(1);
    } finally { await client.close(); await server.close(); }
  }
});

it.each(['codex', 'claude-code', 'pi'] as const)('accepts kind-only media evidence and rejects raw references in %s', async agentKind => {
  const models = vi.fn(async () => ({ ok: true as const, saved: true }));
  const server = createXdtHelperMcpServer({ modelSettings: { call: models } },
    { agentKind, workingDir: '/fixture', sessionId: 'guide-evidence-owner' });
  const client = new Client({ name: 'guide-evidence-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const target = { providerId: 'relay', agent: 'pi', modelId: 'new-image' };
    const change = { action: 'save', guide: {}, expectedRevision: null, evidence: { kind: 'curl' } };
    const call = (value: typeof change) => client.callTool({ name: 'call_tool', arguments: {
      name: 'manage_media_guide', args: { target, change: value },
    } });
    const evidence = { kind: 'curl', reference: "curl -H 'Authorization: Bearer invalid-test-mcp-evidence-key' https://example.test/render" };
    expect((await call({ ...change, evidence })).isError).toBe(true);
    expect(models).not.toHaveBeenCalled();
    expect(parsePayload(await call(change))).toMatchObject({ ok: true, saved: true });
    expect(models).toHaveBeenCalledExactlyOnceWith({ callerSessionId: 'guide-evidence-owner',
      operation: 'mediaGuide', target, change }, expect.any(AbortSignal));
  } finally { await client.close(); await server.close(); }
});

it('reads and updates app settings through the shared handler for a plugin caller', async () => {
  let state = { uiSize: 16, animation: true };
  const settings = vi.fn(async (input: { callerSessionId?: string; operation: string; patch?: Record<string, unknown> }) => {
    if (input.operation === 'update') state = { ...state, ...input.patch };
    return input.operation === 'list' ? { sections: [{ id: 'appearance' }] } : { state: { ...state } };
  });
  const server = createXdtHelperMcpServer({ appSettings: { call: settings } }, {
    agentKind: 'codex', workingDir: '', hostCaller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
  });
  try {
    expect(server.hostTools.describe('update_app_settings')).toMatchObject({ category: 'settings' });
    expect(parsePayload(await server.hostTools.call('list_app_settings', {}))).toMatchObject({ ok: true, sections: [{ id: 'appearance' }] });
    expect(parsePayload(await server.hostTools.call('get_app_settings', { section: 'appearance' }))).toMatchObject({ ok: true, state });
    expect(parsePayload(await server.hostTools.call('update_app_settings', { section: 'appearance', patch: { uiSize: 18 } })))
      .toMatchObject({ ok: true, state: { uiSize: 18, animation: true } });
    expect(settings).toHaveBeenLastCalledWith({ callerSessionId: undefined, operation: 'update', section: 'appearance', patch: { uiSize: 18 } });
    expect(settings.mock.calls.every(([input]) => input.callerSessionId === undefined)).toBe(true);
    expect(parsePayload(await server.hostTools.call('update_app_settings', { patch: { uiSize: 20 } })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(settings).toHaveBeenCalledTimes(3);
  } finally { await server.close(); }
});

it('forwards connection tool cancellation to the host in all three harnesses', async () => {
  for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
    let entered!: () => void;
    let cancelled!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const aborted = new Promise<void>(resolve => { cancelled = resolve; });
    const server = createXdtHelperMcpServer({ modelSettings: { call: async (_input, signal) => {
      expect(signal).toBeDefined();
      signal!.addEventListener('abort', cancelled, { once: true });
      entered();
      await aborted;
      return { saved: false };
    } } }, { agentKind, workingDir: '/fixture', sessionId: 'owner' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'model-cancel-test', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const controller = new AbortController();
      const pending = client.callTool({ name: 'call_tool', arguments: { name: 'configure_model_connection',
        args: { change: { action: 'setKey', providerId: 'example', agent: 'pi' } } } }, undefined, { signal: controller.signal });
      const rejected = expect(pending).rejects.toBeDefined();
      await waiting;
      controller.abort();
      await rejected;
      await aborted;
    } finally { await client.close(); await server.close(); }
  }
});

it('discovers theme imports in each harness and keeps them on the authorized local host', async () => {
  for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
    let restricted = false;
    let remoteHostId: string | undefined;
    const install = vi.fn(async () => ({ status: 'installed', refreshed: true, names: ['Mist'] }));
    const server = createXdtHelperMcpServer({ themePackages: { import: install },
      resolveSurface: async () => restricted ? 'restricted' : 'default' }, {
      agentKind, workingDir: '/fixture', sessionId: 'theme-owner',
      getSessionContext: () => ({ agentKind, workingDir: '/fixture', sessionId: 'theme-owner', remoteHostId }),
    });
    const client = new Client({ name: 'theme-import-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = (filePath: string) => client.callTool({ name: 'call_tool', arguments: { name: 'import_theme_package', args: { filePath } } });
    try {
      const search = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '导入主题' } }));
      const item = (search.items as any[]).find(item => item.key === 'appearance.themes');
      expect(item).toMatchObject({ availability: 'available' });
      const detail = parsePayload(await client.callTool({ name: 'list_tools', arguments: { key: item.key } })).control as any;
      expect(detail.operations).toEqual([expect.objectContaining({ name: 'import_theme_package' })]);
      expect(install).not.toHaveBeenCalled();
      expect(parsePayload(await call('/fixture/mist.cindy'))).toMatchObject({ ok: true, status: 'installed', refreshed: true });
      expect(install).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'theme-owner', workingDir: '/fixture', agentKind }), '/fixture/mist.cindy');
      expect(parsePayload(await call('/fixture/mist.json'))).toMatchObject({ ok: false });
      expect(install).toHaveBeenCalledTimes(1);
      remoteHostId = 'ssh-host';
      expect(parsePayload(await call('/fixture/mist.cindy'))).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      expect(install).toHaveBeenCalledTimes(1);
      remoteHostId = undefined;
      restricted = true;
      expect(parsePayload(await call('/fixture/mist.cindy'))).toMatchObject({ ok: false });
      expect(install).toHaveBeenCalledTimes(1);
    } finally { await client.close(); await server.close(); }
  }
});

it.each(['default', 'bot-main'] as const)('discovers controls from the root and executes their returned binding in %s', async surface => {
  for (const agentKind of ['codex', 'claude-code', 'pi'] as const) {
    let restricted = false;
    const settings = vi.fn(async (input: { operation: string; patch?: Record<string, unknown> }) => ({ state: input.patch ?? { uiSize: 16 } }));
    const server = createXdtHelperMcpServer({ appSettings: { call: settings },
      resolveSurface: async () => restricted ? 'restricted' : surface },
      { agentKind, workingDir: '/fixture', sessionId: 'owner' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'control-discovery-test', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const follow = (binding: any) => client.callTool({ name: binding.tool, arguments: binding.args });
    try {
      const root = (await client.listTools()).tools.find(tool => tool.name === 'list_tools')!;
      expect(root.inputSchema.properties).toHaveProperty('query');
      const search = parsePayload(await client.callTool({ name: root.name, arguments: { query: '修改壁纸' } }));
      const item = (search.items as any[]).find(item => item.key === 'appearance.wallpaper');
      expect(item.availability).toBe('available');
      const detail = parsePayload(await follow(item.next)).control as any;
      const write = detail.operations.find((op: any) => op.name === 'update_app_settings');
      expect(write.call.args.args).toEqual({ section: 'appearance' });
      const schema = (parsePayload(await follow(write.describe)).control as any).operations[0];
      expect(schema).toMatchObject({ schemaComplete: true, inputSchema: { required: ['section', 'patch'] } });
      expect(detail.operations.map((op: any) => op.name)).toContain('reset_app_settings');
      const preferences = parsePayload(await client.callTool({ name: root.name, arguments: { key: 'application.preferences' } })).control as any;
      expect(preferences.operations.map((op: any) => op.name)).toEqual(['get_app_settings', 'update_app_settings']);
      expect(parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'get_capabilities', args: { scope: 'control', key: 'application.preferences', operation: 'reset_app_settings' } } })))
        .toMatchObject({ ok: false, errorCode: 'UNKNOWN_OPERATION' });
      expect(settings).not.toHaveBeenCalled();
      expect(parsePayload(await follow({ ...write.call, args: { ...write.call.args, args: { ...write.call.args.args, patch: { uiSize: 17 } } } })))
        .toMatchObject({ ok: true, state: { uiSize: 17 } });
      expect(settings).toHaveBeenCalledExactlyOnceWith({ callerSessionId: 'owner', operation: 'update', section: 'appearance', patch: { uiSize: 17 } });
      restricted = true;
      expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '壁纸' } }))).toMatchObject({ ok: false });
      expect(parsePayload(await follow(write.describe))).toMatchObject({ ok: false });
      expect(parsePayload(await follow(write.call))).toMatchObject({ ok: false });
      expect(settings).toHaveBeenCalledTimes(1);
    } finally { await client.close(); await server.close(); }
  }
});

it('在协同任务的静默操作摘要中保留最后一步和最终交付前恢复提醒的指引', async () => {
  const ctx = { agentKind: 'acp', workingDir: '/fixture', sessionId: 'lead' };
  const server = createXdtHelperMcpServer({
    turnNotification: { setCurrentTurnNotification: vi.fn() },
  }, { ...ctx, agentKind: 'claude-code', getSessionContext: () => ctx });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'turn-notification-discovery', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const search = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: 'silence_current_turn' } }));
    const [item] = search.items as Array<{ key: string; next: { tool: string; args: Record<string, unknown> } }>;
    expect(item!.key).toBe('tasks.turn-notification');
    const detail = parsePayload(await client.callTool({ name: item!.next.tool, arguments: item!.next.args }));
    const { operations } = detail.control as { operations: Array<{ name: string; description: string }> };
    const silence = operations.find(op => op.name === 'silence_current_turn')!;
    expect(silence.description).toMatch(/最终交付.*notify_current_turn 恢复提醒/);
    expect(silence.description).toMatch(/最后一步/);
    expect(silence.description).toMatch(/Lead.*Worker.*提前静默/);
  } finally { await client.close(); await server.close(); }
});

it('keeps the control directory compact and reports gaps and invalid continuations', async () => {
  const rename = vi.fn(async (input: { sessionId: string; title: string }) => ({ ok: true as const, ...input }));
  const server = createXdtHelperMcpServer({ setCurrentSessionTitle: rename }, { agentKind: 'codex', workingDir: '/fixture', sessionId: 'owner' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'control-pagination-test', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const read = async (args = {}) => parsePayload(await client.callTool({ name: 'call_tool', arguments: { name: 'get_capabilities', args: { scope: 'control', ...args } } }));
  try {
    const root = await read();
    expect((root.domains as unknown[]).length).toBe(13);
    expect(JSON.stringify(root).length).toBeLessThan(2500);
    expect(await read({ key: 'mobile.preferences' })).toMatchObject({ control: { availability: 'not_exposed', operations: [] } });
    const buddySettings = await read({ toolQuery: '伙伴性格与工作规则' });
    expect((buddySettings.items as Array<{ key: string }>)[0]?.key).toBe('teammates.profile');
    expect(await read({ key: 'teammates.profile' })).toMatchObject({ control: {
      availability: 'unavailable_in_context', operations: [], notes: expect.stringMatching(
        /桌面端：.*右上角「设置」→「性格与说话习惯」。iOS \/ Android：.*「伙伴设置」→「资料与性格」.*鸿蒙端.*没有直接编辑 AGENTS\.md.*勿提供应用级「个性化」链接/,
      ),
    } });
    expect(await read({ key: 'native.set_current_session_title' })).toMatchObject({ control: { operations: [expect.objectContaining({ name: 'set_current_session_title' })] } });
    const entries = await client.listTools();
    expect(entries.tools.find(tool => tool.name === 'list_tools')?.description).not.toContain('send_to_session');
    expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: { name: 'send_to_session' } })))
      .toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
    expect(rename).not.toHaveBeenCalled();
    expect(await read({ key: 'missing' })).toMatchObject({ ok: false, errorCode: 'UNKNOWN_CONTROL' });
    expect(await read({ toolQuery: 'list_agents' })).toMatchObject({ items: [expect.objectContaining({ key: 'teammates.management' })] });
    const page = await read({ toolQuery: '模型' });
    expect(page.complete).toBe(false);
    const next = await read({ toolQuery: '模型', cursor: page.nextCursor });
    expect((next.items as any[]).every(item => !(page.items as any[]).some(first => first.key === item.key))).toBe(true);
    expect(await read({ toolQuery: '壁纸', cursor: page.nextCursor })).toMatchObject({ ok: false, errorCode: 'INVALID_CURSOR' });
    expect(await read({ key: 'appearance.wallpaper', operation: 'schedule_run_now' })).toMatchObject({ ok: false, errorCode: 'UNKNOWN_OPERATION' });
  } finally { await client.close(); await server.close(); }
});

it('finds tools by the words of a request, whatever their order or language', async () => {
  const write = vi.fn(async () => ({ ok: true as const, changed: [] }));
  const server = createXdtHelperMcpServer({ setSessionsStatus: write, setSessionsPinned: write, setSessionsSnooze: write,
    setCurrentSessionTitle: write } as unknown as Parameters<typeof createXdtHelperMcpServer>[0],
    { agentKind: 'codex', workingDir: '/fixture', sessionId: 'owner' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'control-word-search-test', version: '1' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const search = async (query: string) =>
    (parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })).items as Array<{ key: string; availability: string }>);
  try {
    for (const query of ['archive session task', '归档任务 archive session', '归档任务', '把这些任务归档', '取消归档',
      '置顶任务', '稍后处理', 'unpin tasks', 'snooze a session']) {
      expect((await search(query))[0], query).toMatchObject({ key: 'tasks.organization', availability: 'available' });
    }
    expect((await search('current session title'))[0]).toMatchObject({ key: 'native.set_current_session_title' });
    expect((await search('自动归档任务'))[0]).toMatchObject({ key: 'tasks.auto-archive' });
    expect((await search('任务权限'))[0]).toMatchObject({ key: 'tasks.runtime' });
    expect((await search('archive_sessions')).map(item => item.key)).toEqual(['tasks.organization']);
    const detail = parsePayload(await client.callTool({ name: 'list_tools', arguments: { key: 'tasks.organization' } })).control as
      { operations: Array<{ name: string }>; missingOperations: string[] };
    expect(detail.operations.map(operation => operation.name))
      .toEqual(['archive_sessions', 'unarchive_sessions', 'pin_sessions', 'unpin_sessions', 'snooze_sessions']);
    expect(detail.missingOperations).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
});

it('routes Pi version checks and exact-version installs to the managed runtime', async () => {
  let remoteHostId: string | undefined;
  const call = vi.fn(async () => ({ currentVersion: '1.4.0' }));
  const server = createXdtHelperMcpServer({ piRuntime: { call } }, {
    agentKind: 'pi', workingDir: '/fixture', sessionId: 'owner',
    getSessionContext: () => ({ agentKind: 'pi', workingDir: '/fixture', sessionId: 'owner', remoteHostId }),
  });
  const client = new Client({ name: 'pi-control-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const invoke = async (name: string, args = {}) => parsePayload(await client.callTool({ name: 'call_tool', arguments: { name, args } }));
  try {
    expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '更新 pi' } })))
      .toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ key: 'runtimes.pi', availability: 'available' })]) });
    expect(call).not.toHaveBeenCalled();
    expect(await invoke('get_pi_runtime', { check: true })).toMatchObject({ ok: true, currentVersion: '1.4.0' });
    expect(call).toHaveBeenLastCalledWith('owner', { check: true });
    expect(await invoke('update_pi_runtime', { source: 'upstream', version: 'latest' })).toMatchObject({ ok: false });
    expect(call).toHaveBeenCalledTimes(1);
    expect(await invoke('update_pi_runtime', { source: 'upstream', version: '1.4.0' })).toMatchObject({ ok: true });
    expect(call).toHaveBeenLastCalledWith('owner', { install: { source: 'upstream', version: '1.4.0' } });
    remoteHostId = 'ssh-target';
    expect(parsePayload(await client.callTool({ name: 'list_tools', arguments: { key: 'runtimes.pi' } })))
      .toMatchObject({ control: { availability: 'requires_local_task', operations: [] } });
    expect(await invoke('update_pi_runtime', { source: 'upstream', version: '1.4.0' })).toMatchObject({ ok: false });
    expect(call).toHaveBeenCalledTimes(2);
  } finally { await client.close(); await server.close(); }
});

it('discovers and generates settings links on the task computer', async () => {
  const call = vi.fn();
  const server = createXdtHelperMcpServer({ appSettings: { call, navigationDeviceId: () => 'computer-a' } }, {
    agentKind: 'codex', workingDir: '/repo', sessionId: 'task-a',
  });
  try {
    const result = parsePayload(await server.hostTools.call('get_settings_link', { page: 'voice-input', query: '词典' }));
    expect(result).toMatchObject({ ok: true, deviceId: 'computer-a', page: 'voice-input' });
    expect(result.markdown).toContain('cindy://settings-link/voice-input?device=computer-a');
    expect(call).not.toHaveBeenCalled();
    expect(parsePayload(await server.hostTools.call('get_settings_link', { page: 'slack' })))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  } finally { await server.close(); }
});

it('names snooze_sessions and its cross-computer scope in the control overview', async () => {
  const setSessionsSnooze = vi.fn(async () => ({ ok: true as const, changed: [] }));
  const server = createXdtHelperMcpServer({ setSessionsSnooze }, { agentKind: 'codex', workingDir: '/tmp', sessionId: 's' });
  const client = new Client({ name: 'snooze-discovery', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} })) as { categories: Array<{ name: string; description: string }> };
    const control = overview.categories.find((c) => c.name === 'control');
    expect(control?.description).toMatch(/snooze_sessions[^；]*支持本机与跨电脑（deviceId::sessionId）/);
    expect(server.hostTools.describe('snooze_sessions')).toMatchObject({ category: 'control' });
  } finally { await client.close(); await server.close(); }
});

it('accepts plugin engine providers for account management but never a secret', () => {
  const change = (command: Record<string, unknown>, providerId = 'acp-plugin:zcode-plugin:zcode') =>
    appProviderChange.safeParse({ action: 'subscriptionAccounts', providerId, command });
  expect(change({ action: 'add', loginKey: 'k1', methodId: 'zai' }).success).toBe(true);
  expect(change({ action: 'place', accountId: 'a', target: 'acp-plugin:zcode-plugin:zcode~ab12cd34' }).success).toBe(true);
  expect(change({ action: 'read' }, 'acp-plugin:zcode-plugin:zcode~ab12cd34').success).toBe(true);
  expect(change({ action: 'add', loginKey: 'k1', methodId: 'api-key', secret: 'sk-1' }).success).toBe(false);
  expect(change({ action: 'read' }, 'acp-plugin:zcode-plugin:ZCode').success).toBe(false);
});

it('wires sessionUrl from top-level or history deps into send_to_session', async () => {
  const buildUrl = (key: string) =>
    key.includes('::')
      ? `cindy://session/${key.split('::')[1]}?device=${key.split('::')[0]}`
      : `cindy://session/${key}?device=local-dev`;
  const sendToSession = vi.fn(async () => ({
    ok: true as const,
    targetSessionId: 'created-1',
    agentKind: 'codex' as const,
    wakeKind: 'created' as const,
    targetTitle: 'Created task',
    targetLastUserSendAt: null,
  }));
  const sendToRemoteSession = vi.fn(async () => ({
    ok: true as const,
    agentKind: 'codex' as const,
    wakeKind: 'queued' as const,
    targetTitle: 'Remote task',
    targetLastUserSendAt: null,
  }));
  const baseCtx = { agentKind: 'codex' as const, workingDir: '/repo', sessionId: 'caller-1' };

  const viaHistory = createXdtHelperMcpServer(
    {
      sendToSession,
      sendToRemoteSession,
      history: {
        sessionUrl: buildUrl,
        listWorkdirs: vi.fn(),
        listSessions: vi.fn(),
        getMessages: vi.fn(),
        searchChatHistory: vi.fn(),
      },
    },
    baseCtx,
  );
  const viaTopLevel = createXdtHelperMcpServer(
    { sendToSession, sendToRemoteSession, sessionUrl: buildUrl },
    baseCtx,
  );
  try {
    expect(parsePayload(await viaHistory.hostTools.call('send_to_session', { message: 'start' }))).toMatchObject({
      ok: true,
      target_session_id: 'created-1',
      sessionUrl: 'cindy://session/created-1?device=local-dev',
    });
    expect(
      parsePayload(await viaTopLevel.hostTools.call('send_to_session', { target_session_id: 'mac::r1', message: 'ping' })),
    ).toMatchObject({
      ok: true,
      target_session_id: 'mac::r1',
      target_device_id: 'mac',
      sessionUrl: 'cindy://session/r1?device=mac',
    });
  } finally {
    await viaHistory.close();
    await viaTopLevel.close();
  }
});

it('discovers and calls manage_custom_routes locally and hides it from remote tasks', async () => {
  const manageAppModels = vi.fn(async (req: unknown) => ({ ok: true as const, received: req }));
  let remoteHostId: string | undefined;
  const server = createXdtHelperMcpServer(
    { modelSettings: { call: manageAppModels }, resolveSurface: async () => 'default' },
    {
      agentKind: 'codex',
      workingDir: '/repo',
      sessionId: 'local-task',
      getSessionContext: () => ({ agentKind: 'codex', workingDir: '/repo', sessionId: 'local-task', remoteHostId }),
    },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'custom-routes-tool-test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const queryResult = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '自定义路由 备注' } }));
    expect(queryResult.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'models.custom-routes', availability: 'available' }),
    ]));

    const listed = parsePayload(await client.callTool({
      name: 'call_tool',
      arguments: { name: 'manage_custom_routes', args: { change: { action: 'list' } } },
    }));
    expect(listed).toMatchObject({ ok: true, received: { operation: 'customRoutes', change: { action: 'list' } } });

    const setRes = parsePayload(await client.callTool({
      name: 'call_tool',
      arguments: { name: 'manage_custom_routes', args: { change: { action: 'setNote', routeId: 'expert', note: '复杂架构设计' } } },
    }));
    expect(setRes).toMatchObject({
      ok: true,
      received: { operation: 'customRoutes', change: { action: 'setNote', routeId: 'expert', note: '复杂架构设计' } },
    });

    const missingId = parsePayload(await client.callTool({
      name: 'call_tool',
      arguments: { name: 'manage_custom_routes', args: { change: { action: 'setNote', note: '缺 ID' } } },
    }));
    expect(missingId).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    remoteHostId = 'ssh-box';
    const remoteQuery = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '自定义路由 备注' } }));
    expect(remoteQuery.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'models.custom-routes', availability: 'requires_local_task' }),
    ]));
    const remoteCall = parsePayload(await client.callTool({
      name: 'call_tool',
      arguments: { name: 'manage_custom_routes', args: { change: { action: 'list' } } },
    }));
    expect(remoteCall).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
    expect(manageAppModels).toHaveBeenCalledTimes(2);
  } finally {
    await client.close();
    await server.close();
  }
});

it('forwards custom route create, update, delete and merged route edits with the settings limits', async () => {
  const manageAppModels = vi.fn(async (req: { change: { action: string } }) => (req.change.action === 'delete'
    ? { ok: false as const, errorCode: 'ROUTE_NOT_FOUND', message: '找不到路由' }
    : { ok: true as const, received: req }));
  const server = createXdtHelperMcpServer(
    { modelSettings: { call: manageAppModels as never }, resolveSurface: async () => 'default' },
    { agentKind: 'codex', workingDir: '/repo', sessionId: 'local-task' },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'custom-routes-edit-test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const call = async (change: Record<string, unknown>) => parsePayload(await client.callTool({
    name: 'call_tool', arguments: { name: 'manage_custom_routes', args: { change } },
  }));
  try {
    const create = {
      action: 'create', name: '专家', note: '架构设计', strategy: 'weighted', effort: 'high', autoSwitch: false,
      candidates: [
        { agent: 'claude-code', providerId: 'anthropic', model: 'claude-opus-4', weight: 3, tier: 'secondary', effort: 'max' },
        { agent: 'codex', providerId: 'openai', model: 'gpt-5.5', agentDeviceId: 'mac-2', off: true },
        { mergedRouteId: 'src:abc' },
        { mergedSource: { routeId: 'auto:openai', model: 'gpt-5.5' } },
      ],
      exceptions: [{ type: 'image' }, { type: 'hours', from: 23, to: 8, days: [1, 2], routeId: 'night' }],
    };
    expect(await call(create)).toMatchObject({ ok: true, received: { operation: 'customRoutes', change: create } });
    expect(await call({ action: 'get', routeId: 'expert' })).toMatchObject({ ok: true });
    expect(await call({ action: 'update', routeId: 'expert', note: null, candidates: [] })).toMatchObject({ ok: true });
    expect(await call({ action: 'updateMerged', routeId: 'auto:openai', hidden: true,
      sources: [{ providerId: 'openai', weight: 2 }, { providerId: 'relay', agentDeviceId: 'mac-2', off: true }] })).toMatchObject({ ok: true });
    expect(await call({ action: 'createMerged', name: '我的合并', sources: [{ providerId: 'openai' }] })).toMatchObject({ ok: true });
    expect(await call({ action: 'deleteMerged', routeId: 'mine' })).toMatchObject({ ok: true });
    expect(await call({ action: 'delete', routeId: 'gone' })).toMatchObject({ ok: false, errorCode: 'ROUTE_NOT_FOUND', data: { message: '找不到路由' } });
    const callsBeforeInvalid = manageAppModels.mock.calls.length;

    const invalid = [
      { action: 'create', name: 'x'.repeat(41) },
      { action: 'create', name: '  ' },
      { action: 'create', name: 'x', strategy: 'fastest' },
      { action: 'create', name: 'x', effort: 'ultra' },
      { action: 'create', name: 'x', candidates: Array.from({ length: 17 }, (_, i) => ({ agent: 'codex', providerId: 'openai', model: `m${i}` })) },
      { action: 'create', name: 'x', candidates: [{ agent: 'codex', providerId: 'openai', model: 'm', weight: 0 }] },
      { action: 'create', name: 'x', candidates: [{ agent: 'codex', providerId: 'openai', model: 'm', tier: 'backup' }] },
      { action: 'create', name: 'x', candidates: [{ agent: 'codex', providerId: 'openai', model: 'm', mergedRouteId: 'src:abc' }] },
      { action: 'create', name: 'x', exceptions: [{ type: 'hours', from: 24, to: 8, routeId: 'night' }] },
      { action: 'create', name: 'x', exceptions: Array.from({ length: 9 }, () => ({ type: 'image' })) },
      { action: 'update', name: 'x' },
      { action: 'update', routeId: 'expert', note: 'x'.repeat(301) },
      { action: 'updateMerged', routeId: 'auto:openai', sources: [{ providerId: 'openai', weight: 1001 }] },
      { action: 'delete' },
      { action: 'rename', routeId: 'expert' },
    ];
    for (const change of invalid) expect(await call(change)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(manageAppModels).toHaveBeenCalledTimes(callsBeforeInvalid);
  } finally {
    await client.close();
    await server.close();
  }
});

describe('cindy_helper groups progressive tools', () => {
  const SAMPLE_GROUP_ID = '22222222-2222-4222-8222-222222222222';
  const SAMPLE_MSG_ID = '33333333-3333-4333-8333-333333333333';
  const SAMPLE_ACTOR_ID = '44444444-4444-4444-8444-444444444444';

  function makeGroupCallbacks() {
    return {
      listGroups: vi.fn(async input => ({ ok: true as const, echoed: input })),
      getGroup: vi.fn(async input => ({ ok: true as const, echoed: input })),
      searchMessages: vi.fn(async input => ({ ok: true as const, echoed: input })),
      readMessages: vi.fn(async input => ({ ok: true as const, echoed: input })),
      listThreads: vi.fn(async input => ({ ok: true as const, echoed: input })),
      sendMessage: vi.fn(async input => ({ ok: true as const, echoed: input })),
      replyThread: vi.fn(async input => ({ ok: true as const, echoed: input })),
      setAvatar: vi.fn(async input => ({ ok: true as const, echoed: input })),
      setReaction: vi.fn(async input => ({ ok: true as const, echoed: input })),
    };
  }

  it('discovers groups tools lazily without inline schemas, preserves remote companion access, and routes all 9 operations', async () => {
    const groupChat = makeGroupCallbacks();
    const ctx: LiziMcpSessionContext = {
      agentKind: 'codex',
      workingDir: '/workspace',
      sessionId: 'session-alpha',
      remoteHostId: 'ssh-devbox',
    };
    const server = createXdtHelperMcpServer(
      { groupChat, resolveSurface: async () => 'default' },
      { agentKind: 'codex', workingDir: '/workspace', getSessionContext: () => ctx },
    );
    const client = new Client({ name: 'groups-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const searchCatalog = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '群聊消息搜索' } }));
      expect(searchCatalog).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ key: 'groups.messages' })]),
      });

      const listed = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'groups' } })) as {
        tools: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
      };
      expect(listed.tools.map(t => t.name)).toEqual([
        'list_groups',
        'get_group',
        'search_group_messages',
        'read_group_messages',
        'list_group_threads',
        'send_group_message',
        'reply_group_thread',
        'set_group_reaction',
        'set_group_avatar',
      ]);
      for (const tool of listed.tools) {
        expect(tool.inputSchema).toBeUndefined();
      }
      const described = parsePayload(
        await client.callTool({ name: 'list_tools', arguments: { name: 'search_group_messages' } }),
      ) as { ok: boolean; tool?: { name: string; inputSchema?: Record<string, unknown> } };
      expect(described.ok).toBe(true);
      expect(described.tool?.name).toBe('search_group_messages');
      expect(described.tool?.inputSchema).toMatchObject({ type: 'object' });

      for (const toolName of ['send_group_message', 'reply_group_thread']) {
        const attachmentTool = parsePayload(
          await client.callTool({ name: 'list_tools', arguments: { name: toolName } }),
        ) as {
          ok: boolean;
          tool?: {
            name: string;
            description?: string;
            inputSchema?: { properties?: { attachments?: { description?: string } } };
          };
        };
        expect(attachmentTool.ok).toBe(true);
        expect(attachmentTool.tool?.description).toContain('用户在私聊里发的文件可直接传它的本机路径');
        expect(attachmentTool.tool?.inputSchema?.properties?.attachments?.description).toContain(
          '用户在私聊里发的文件本机路径',
        );
      }

      const call = async (name: string, args: Record<string, unknown>) =>
        parsePayload(await client.callTool({ name: 'call_tool', arguments: { name, args } }));
      const image = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
      expect(await call('set_group_avatar', { image })).toMatchObject({
        ok: true, echoed: { callerSessionId: 'session-alpha', image },
      });

      expect(await call('list_groups', { query: '产品', include_archived: true })).toMatchObject({
        ok: true,
        echoed: { callerSessionId: 'session-alpha', query: '产品', includeArchived: true },
      });
      expect(await call('get_group', { group_id: '产品群' })).toMatchObject({
        ok: true,
        echoed: { callerSessionId: 'session-alpha', groupId: '产品群' },
      });
      expect(
        await call('search_group_messages', {
          group_id: 'current',
          query: '发版 计划',
          mentions_me: true,
          scope: 'threads',
          context_radius: 3,
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          groupId: 'current',
          query: '发版 计划',
          mentionsMe: true,
          scope: 'threads',
          contextRadius: 3,
        },
      });
      expect(
        await call('read_group_messages', {
          group_id: SAMPLE_GROUP_ID,
          around_message_id: SAMPLE_MSG_ID,
          limit: 15,
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          groupId: SAMPLE_GROUP_ID,
          aroundMessageId: SAMPLE_MSG_ID,
          limit: 15,
        },
      });
      expect(await call('list_group_threads', { group_id: SAMPLE_GROUP_ID, before_seq: '42', limit: 10 })).toMatchObject({
        ok: true,
        echoed: { callerSessionId: 'session-alpha', groupId: SAMPLE_GROUP_ID, beforeSeq: '42', limit: 10 },
      });
      expect(
        await call('send_group_message', {
          group_id: SAMPLE_GROUP_ID,
          text: '已核对完毕',
          quote_message_id: SAMPLE_MSG_ID,
          mention_actor_ids: [SAMPLE_ACTOR_ID],
          idempotency_key: 'idem-send-0001',
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          groupId: SAMPLE_GROUP_ID,
          text: '已核对完毕',
          quoteMessageId: SAMPLE_MSG_ID,
          mentionActorIds: [SAMPLE_ACTOR_ID],
          idempotencyKey: 'idem-send-0001',
        },
      });
      const followed = await call('send_group_message', { group_id: SAMPLE_GROUP_ID, text: '选 A 还是 B？', follow_replies: true });
      expect(followed).toMatchObject({ ok: true, echoed: { groupId: SAMPLE_GROUP_ID, text: '选 A 还是 B？', followReplies: true } });
      const plain = await call('send_group_message', { group_id: SAMPLE_GROUP_ID, text: '普通消息', follow_replies: false });
      expect((plain as { echoed: Record<string, unknown> }).echoed).not.toHaveProperty('followReplies');
      const pluginId = 'c' + 'a'.repeat(24);
      expect(await call('send_group_message', { group_id: SAMPLE_GROUP_ID, plugin_id: pluginId, as_teammate: true }))
        .toMatchObject({ ok: true, echoed: { groupId: SAMPLE_GROUP_ID, pluginId, text: '', asTeammate: true } });
      expect(
        await call('send_group_message', {
          group_id: SAMPLE_GROUP_ID,
          attachments: ['charts/report.png', 'cindy-media://blobs/' + 'a'.repeat(64) + '.png'],
          as_teammate: true,
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          groupId: SAMPLE_GROUP_ID,
          text: '',
          attachments: ['charts/report.png', 'cindy-media://blobs/' + 'a'.repeat(64) + '.png'],
          asTeammate: true,
        },
      });
      expect(
        await call('reply_group_thread', {
          target_message_id: SAMPLE_MSG_ID,
          attachments: ['summary.pdf'],
          as_teammate: true,
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          targetMessageId: SAMPLE_MSG_ID,
          text: '',
          attachments: ['summary.pdf'],
          asTeammate: true,
        },
      });
      expect(await call('send_group_message', { group_id: SAMPLE_GROUP_ID })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });
      expect(await call('reply_group_thread', { target_message_id: SAMPLE_MSG_ID })).toMatchObject({
        ok: false,
        errorCode: 'INVALID_PARAMS',
      });
      expect(await call('reply_group_thread', { target_message_id: SAMPLE_MSG_ID, plugin_id: pluginId, text: '试试这个', as_teammate: true }))
        .toMatchObject({ ok: true, echoed: { targetMessageId: SAMPLE_MSG_ID, pluginId, text: '试试这个', asTeammate: true } });
      expect(
        await call('reply_group_thread', {
          target_message_id: SAMPLE_MSG_ID,
          text: '新开话题跟进',
          also_share_to_main: true,
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          targetMessageId: SAMPLE_MSG_ID,
          text: '新开话题跟进',
          alsoShareToMain: true,
        },
      });
      expect(
        await call('set_group_reaction', {
          message_id: SAMPLE_MSG_ID,
          emoji: '🎉',
          present: false,
          as_teammate: true,
        }),
      ).toMatchObject({
        ok: true,
        echoed: {
          callerSessionId: 'session-alpha',
          messageId: SAMPLE_MSG_ID,
          emoji: '🎉',
          present: false,
          asTeammate: true,
        },
      });

      expect(
        await call('read_group_messages', {
          message_ids: [SAMPLE_MSG_ID],
          before_seq: '10',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(
        await call('read_group_messages', {
          around_message_id: SAMPLE_MSG_ID,
          around_seq: '10',
        }),
      ).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(groupChat.readMessages).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('hides and blocks groups tools when helper surface is restricted', async () => {
    const groupChat = makeGroupCallbacks();
    const server = createXdtHelperMcpServer(
      { groupChat, resolveSurface: async () => 'restricted' },
      { agentKind: 'claude-code', workingDir: '/workspace', sessionId: 'guest-task' },
    );
    const client = new Client({ name: 'groups-restricted', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const listed = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'groups' } }));
      expect(listed).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      const blocked = parsePayload(
        await client.callTool({ name: 'call_tool', arguments: { name: 'list_groups', args: {} } }),
      );
      expect(blocked).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      expect(groupChat.listGroups).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps old-conversation history discovery ahead of groups and avoids group collisions on generic history queries', async () => {
    const groupChat = makeGroupCallbacks();
    const history = {
      listWorkdirs: vi.fn(),
      listSessions: vi.fn(),
      getMessages: vi.fn(),
      searchChatHistory: vi.fn(),
      taskDigest: vi.fn(),
    };
    const server = createXdtHelperMcpServer(
      { groupChat, history, setSessionsStatus: vi.fn(), resolveSurface: async () => 'default' },
      { agentKind: 'claude-code', workingDir: '/workspace', sessionId: 'ordinary-task' },
    );
    const client = new Client({ name: 'history-vs-groups', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const overview = parsePayload(await client.callTool({ name: 'list_tools', arguments: {} })) as {
        categories: Array<{ name: string; description: string }>;
      };
      const names = overview.categories.map(c => c.name);
      expect(names.indexOf('history')).toBeGreaterThanOrEqual(0);
      expect(names.indexOf('groups')).toBeGreaterThan(names.indexOf('history'));
      expect(overview.categories.find(c => c.name === 'groups')?.description).toContain('history');

      const groupQuery = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '以伙伴身份发群消息' } })) as {
        items: Array<{ key: string; summary: string }>;
      };
      expect(groupQuery.items[0]?.key).toBe('groups.messages');
      const product = parsePayload(await client.callTool({
        name: 'call_tool', arguments: { name: 'get_capabilities', args: { key: 'self-management' } },
      })) as { capability: { detail: string } };
      for (const guide of [groupQuery.items[0]?.summary, overview.categories.find(c => c.name === 'groups')?.description, product.capability.detail]) {
        expect(guide).toContain('as_teammate=true');
        expect(guide).toContain('group_id');
      }

      for (const query of ['老对话', '查老对话', '聊天记录']) {
        const res = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })) as {
          items: Array<{ key: string }>;
        };
        expect(res.items[0]?.key, `query=${query}`).toBe('tasks.history');
        expect(res.items.map(i => i.key), `query=${query}`).not.toContain('groups.messages');
      }

      for (const query of ['历史对话', '历史', '历史消息']) {
        const res = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })) as {
          items: Array<{ key: string }>;
        };
        expect(res.items[0]?.key, `query=${query}`).toBe('tasks.history');
      }

      const archiveSession = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '归档会话' } })) as {
        items: Array<{ key: string }>;
      };
      expect(archiveSession.items[0]?.key).toBe('tasks.organization');

      const groupSettings = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '群聊设置' } })) as {
        items: Array<{ key: string }>;
      };
      expect(groupSettings.items[0]?.key).toBe('groups.settings');

      for (const query of ['最新助手回复', '待回答的问题']) {
        const res = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })) as {
          items: Array<{ key: string }>;
        };
        expect(res.items[0]?.key, `query=${query}`).toBe('native.get_task_digest');
      }
      for (const query of ['查询群历史对话', '群历史', '引用回复', '回复话题', '生成话题', 'thread', '群聊消息搜索', '搜群', '群消息']) {
        const res = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })) as {
          items: Array<{ key: string }>;
        };
        expect(res.items[0]?.key, `query=${query}`).toBe('groups.messages');
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('ranks get_task_digest and list_session_queue aliases without stealing cross-domain queries', async () => {
    const server = createXdtHelperMcpServer(
      {
        groupChat: makeGroupCallbacks(),
        history: {
          listWorkdirs: vi.fn(),
          listSessions: vi.fn(),
          getMessages: vi.fn(),
          searchChatHistory: vi.fn(),
          taskDigest: vi.fn(),
        },
        sessionQueue: {
          listSessionQueue: vi.fn(),
          listSessionQueuedCounts: vi.fn(),
        },
        sessionControl: {
          updateQueuedMessage: vi.fn(),
          cancelQueuedMessage: vi.fn(),
          steerQueuedMessage: vi.fn(),
          moveQueuedMessage: vi.fn(),
          holdQueuedMessage: vi.fn(),
          releaseQueueHold: vi.fn(),
          steerSession: vi.fn(),
          stopSessionTurn: vi.fn(),
          getSessionRuntime: vi.fn(),
          setSessionRuntime: vi.fn(),
        },
        hostDiagnostics: {
          getPluginRuntimeStatus: vi.fn(),
          readHostLogs: vi.fn(),
        },
        setSessionsStatus: vi.fn(),
        completeSessions: vi.fn(),
        openSession: vi.fn(),
        sendToSession: vi.fn(),
        resolveSurface: async () => 'default',
      },
      { agentKind: 'claude-code', workingDir: '/workspace', sessionId: 'combined-discovery' },
    );
    const client = new Client({ name: 'combined-discovery-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const expectedTopKey: Array<[string, string]> = [
        ['最新助手回复', 'native.get_task_digest'],
        ['待回答的问题', 'native.get_task_digest'],
        ['任务摘要', 'native.get_task_digest'],
        ['已知本机任务编号，怎样一次取得当前动作和排队数？', 'native.get_task_digest'],
        ['按任务 id 看当前动作和排队数', 'native.get_task_digest'],
        ['查这件任务现在在做什么、有几条排队', 'native.get_task_digest'],
        ['有几条排队', 'native.get_task_digest'],
        ['还有几条排队', 'native.get_task_digest'],
        ['还有多少条排队', 'native.get_task_digest'],
        ['排队多少', 'native.get_task_digest'],
        ['查看排队消息明细', 'native.list_session_queue'],
        ['有哪些排队消息', 'native.list_session_queue'],
        ['列出这几条排队消息的内容', 'native.list_session_queue'],
        ['查看队列明细', 'native.list_session_queue'],
        ['插件现在在做什么', 'tools.plugins'],
        ['插件当前状态', 'tools.plugins'],
        ['收件箱有哪些待答问题', 'tasks.inbox'],
        ['待处理收件箱', 'tasks.inbox'],
        ['查聊天记录中的最新回复', 'tasks.history'],
        ['查历史聊天记录', 'tasks.history'],
        ['current model', 'tasks.runtime'],
      ];
      for (const [query, expectedKey] of expectedTopKey) {
        const res = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query } })) as {
          items: Array<{ key: string }>;
        };
        expect(res.items[0]?.key, `query=${query}`).toBe(expectedKey);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("wires live runtime into list_session_queue and scopes queued context on send_to_session receipts", async () => {
    const listSessionQueue = vi.fn(async () => ({
      ok: true as const,
      messages: [
        {
          queuedMessageId: "q-0",
          position: 0,
          source: "user" as const,
          sourceLabel: null,
          enqueuedAtMs: 1000,
          content: "earlier pending task",
          consuming: false,
        },
        {
          queuedMessageId: "q-1",
          position: 1,
          source: "session" as const,
          sourceLabel: "caller",
          enqueuedAtMs: 2000,
          content: "latest handoff",
          consuming: false,
        },
      ],
    }));
    const getSessionRuntime = vi.fn(async ({ targetSessionId }: { targetSessionId: string }) => ({
      ok: true as const,
      runtime: {
        sessionId: targetSessionId,
        phase: "running" as const,
        startedAtMs: 1000,
        lastActivityAtMs: 2000,
        currentActionSummary: "正在运行测试",
        attention: false,
        workflow: null,
        turnGeneration: 1,
        gracefulStopState: "none" as const,
        source: "live" as const,
      },
    }));
    const sendToSession = vi.fn(async ({ targetSessionId }: { targetSessionId?: string }) => ({
      ok: true as const,
      targetSessionId: targetSessionId ?? "allowed-target",
      agentKind: "codex" as const,
      wakeKind: "queued" as const,
      queuedMessageId: "q-1",
      targetTitle: "Target",
      targetLastUserSendAt: null,
    }));
    const server = createXdtHelperMcpServer(
      {
        history: {
          resolveSessionScope: async () => ({ ok: true as const, sessionIds: ["allowed-target"] }),
          listWorkdirs: vi.fn(),
          listSessions: vi.fn(),
          getMessages: vi.fn(),
          searchChatHistory: vi.fn(),
        },
        sessionQueue: {
          listSessionQueue,
          listSessionQueuedCounts: vi.fn(),
        },
        sessionControl: {
          updateQueuedMessage: vi.fn(),
          cancelQueuedMessage: vi.fn(),
          steerQueuedMessage: vi.fn(),
          moveQueuedMessage: vi.fn(),
          holdQueuedMessage: vi.fn(),
          releaseQueueHold: vi.fn(),
          steerSession: vi.fn(),
          stopSessionTurn: vi.fn(),
          getSessionRuntime,
          setSessionRuntime: vi.fn(),
        },
        sendToSession,
      },
      { agentKind: "codex", workingDir: "/repo", sessionId: "caller" },
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "queue-context-test", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      for (const query of ["查看排队消息明细", "有哪些排队消息"]) {
        const queueDiscovery = parsePayload(await client.callTool({
          name: "list_tools", arguments: { query },
        })) as { items: Array<{ key: string }> };
        expect(queueDiscovery.items[0]?.key, `query=${query}`).toBe("native.list_session_queue");
      }
      const queueRes = parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "list_session_queue", args: { session_id: "allowed-target" } },
      }));
      expect(queueRes).toMatchObject({
        ok: true,
        phase: "running",
        active: true,
        current_action_summary: "正在运行测试",
        queued_count: 2,
      });

      const allowedSend = parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "send_to_session", args: { target_session_id: "allowed-target", message: "latest handoff" } },
      }));
      expect(allowedSend).toMatchObject({
        ok: true,
        wake_kind: "queued",
        queued_message_id: "q-1",
        queue_position: 1,
        queued_count: 2,
        other_queued_messages: [
          { queued_message_id: "q-0", position: 0, source: "user", starts: "earlier pending task", consuming: false },
        ],
      });

      listSessionQueue.mockClear();
      const deniedSend = parsePayload(await client.callTool({
        name: "call_tool",
        arguments: { name: "send_to_session", args: { target_session_id: "out-of-scope-target", message: "latest handoff" } },
      }));
      expect(deniedSend).toMatchObject({
        ok: true,
        wake_kind: "queued",
        queued_message_id: "q-1",
      });
      expect(deniedSend).not.toHaveProperty("other_queued_messages");
      expect(listSessionQueue).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
