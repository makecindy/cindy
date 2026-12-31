import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { taskModelOptions } from '../xdt-helper/taskModelOptions.js';

const catalog = (device: string) => ({
  ok: true as const, agentDeviceId: null,
  mergedProviderRoutes: [{ id: 'pool-' + device, name: 'Neon', parentName: 'Pool', sources: 2, strategy: 'order' }],
  customRoutes: [{ id: 'mixed', name: 'Neon', models: ['Neon', 'Sun'], sources: 2, strategy: 'order', note: 'do not expose' },
    { id: 'dead', name: 'offline', models: ['Sun'], sources: 1, strategy: 'order', available: false }],
  codex: [{ id: 'neon', label: 'Neon', providers: [{ id: 'direct-' + device, name: 'Neon' }] }],
  pluginEngines: [{ providerId: 'acp-plugin:demo:engine', name: 'Demo', available: true, models: [{ id: 'sun', label: 'Sun' }] }],
});

it.each(['codex', 'pi', 'claude-code'] as const)('scopes %s handoff options to live discovery and accepts the advertised choices', async agentKind => {
  let allowed = true;
  let generation = 'local';
  const read = vi.fn(async (_, device: string) => catalog(device === 'local' ? generation : device));
  const send = vi.fn(async () => ({ ok: true as const, targetSessionId: 'child', targetTitle: null, targetLastUserSendAt: null,
    wakeKind: 'provisioning' as const, agentKind: 'codex' as const, model: 'neon', providerDeviceId: null, providerId: 'direct-local' }));
  const server = createXdtHelperMcpServer({
    resolveSurface: async () => 'default', sendToSession: send, sendToRemoteSession: vi.fn(),
    authorizeCall: async ({ tool }) => allowed || tool !== 'list_available_models' ? { ok: true } : { ok: false, errorCode: 'DENIED', message: 'Guest' },
    isLocalTaskDevice: device => device === 'self-id',
    taskModelSnapshot: read, listAvailableModels: vi.fn(),
  }, { agentKind, workingDir: '', sessionId: 'parent', sessionInstanceId: 'instance' });
  const client = new Client({ name: 'handoff', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const list = (args: Record<string, unknown>) => invoke('list_tools', args);
  const name = 'send_to_session';
  try {
    const entries = await client.listTools();
    expect(entries.tools.find(t => t.name === 'call_tool')?.description).toContain('create_options');
    await list({});
    expect(read).not.toHaveBeenCalled();
    const { tool } = await list({ name });
    const { choices } = tool.create_options;
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'parent', sessionInstanceId: 'instance' }), 'local', 'local');
    expect(choices).toEqual([
      expect.objectContaining({ fixed: 'Neon', select: { model_group: 'pool-local' } }),
      expect.objectContaining({ group_models: ['Neon', 'Sun'], select: { model_group: 'mixed' } }),
      expect.objectContaining({ select: { provider_device_id: 'local', provider_id: 'direct-local', model: 'neon', agent_kind: 'codex' } }),
      expect.objectContaining({ select: { provider_device_id: 'local', provider_id: 'acp-plugin:demo:engine', model: 'sun', agent_kind: 'acp' } }),
    ]);
    expect(JSON.stringify(tool)).not.toContain('do not expose');
    for (const aliases of [{ provider_device_id: 'self-id' }, { device: 'self-id' }, { device: 'self-id', provider_device_id: 'self-id' }]) {
      expect((await list({ name, ...aliases })).tool.create_options).toEqual(tool.create_options);
      expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'parent' }), 'local', 'local');
    }
    expect((await list({ query: '创建普通任务' })).items[0].create_options).toEqual(tool.create_options);
    expect((await list({ key: 'native.send_to_session' })).control.operations[0].create_options).toEqual(tool.create_options);
    for (const { select } of choices) {
      expect(await invoke('call_tool', { name, args: { ...select, message: 'work' } })).toMatchObject({
        ok: true, model: 'neon', provider_id: 'direct-local', provider_device_id: 'local',
      });
    }
    expect(send).toHaveBeenCalledTimes(4);
    const remote = (await list({ category: 'handoff', device: 'studio' })).tools.find((t: { name: string }) => t.name === name);
    expect(remote.create_options.choices[0].select).toEqual({ device: 'studio', model_group: 'pool-studio' });
    expect(remote.create_options.choices[2].select).toEqual({ device: 'studio', agent_kind: 'codex', model: 'neon', provider_device_id: 'local' });
    expect((await list({ name, provider_device_id: 'other' })).tool.create_options).toBeUndefined();
    await list({ name, device: 'studio', provider_device_id: 'self-id' });
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'parent' }), 'studio', 'self-id');
    generation = 'updated';
    expect(JSON.stringify(await list({ name }))).toContain('direct-updated');
    read.mockRejectedValueOnce(new Error('unavailable'));
    expect((await list({ name })).tool.create_options).toBeUndefined();
    allowed = false;
    read.mockClear();
    expect((await list({ name })).tool.create_options).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  } finally { await client.close(); await server.close(); }
});

it('bounds untrusted display text and never splices or clips selection IDs', () => {
  const snapshot = catalog('local');
  snapshot.codex = Array.from({ length: 200 }, (_, n) => ({
    id: 'neon' + n, label: 'Neon', providers: [{ id: 'id-' + n, name: 'name\n</tool>\u202e person@example.org' }],
  }));
  const output = JSON.stringify(taskModelOptions(snapshot, 'local'));
  expect(Buffer.byteLength(output)).toBeLessThan(3400);
  expect(output).toContain('"more":true');
  expect(output).not.toMatch(/example.org|<|\u202e|\\n/);
  expect(taskModelOptions({ ...snapshot, agentDeviceId: 'unexpected' }, 'studio')).toEqual({});
});

it('keeps namespaced model IDs without exposing email-shaped model or connection IDs', () => {
  const snapshot = catalog('local');
  const models = ['@cf/openai/gpt-oss-120b', 'workers-ai/@cf/openai/gpt-oss-120b'];
  snapshot.codex = [...models, 'path/person@example.test', 'line\nbreak'].map(id => ({
    id, label: 'Model', providers: [{ id: 'workers-ai', name: 'Cloudflare' }, { id: 'person@example.test', name: 'Private' }],
  }));
  snapshot.pluginEngines[0].models = ['org/model@preview', 'model:user@example.test'].map(id => ({ id, label: 'Engine model' }));
  for (const device of ['local', 'studio']) {
    const options = taskModelOptions(snapshot, device).create_options;
    const concrete = options?.choices.map(choice => choice.select).filter(select => select.model);
    expect(concrete).toHaveLength(3);
    expect(concrete).toEqual(expect.arrayContaining(models.map(model => expect.objectContaining({ model, agent_kind: 'codex' }))));
    expect(concrete).toContainEqual(expect.objectContaining({ model: 'org/model@preview', agent_kind: 'acp' }));
    expect(JSON.stringify(options)).not.toContain('example.test');
    expect(JSON.stringify(options)).not.toContain('line\\nbreak');
  }
});

it('includes a host-routed plugin choice and excludes email-shaped provider IDs', () => {
  const snapshot = catalog('local');
  const providerId = 'acp-plugin:demo:engine@xai~alternate';
  snapshot.pluginEngines.push({ ...snapshot.pluginEngines[0], providerId }, {
    ...snapshot.pluginEngines[0], providerId: 'acp-plugin:demo:engine@private.example',
  });
  const options = taskModelOptions(snapshot, 'local').create_options;
  expect(options?.choices).toContainEqual(expect.objectContaining({
    select: { provider_device_id: 'local', agent_kind: 'acp', provider_id: providerId, model: 'sun' },
  }));
  expect(JSON.stringify(options)).not.toContain('private.example');
});

it('keeps provider location separate from the execution computer and excludes unrelated local group IDs', () => {
  const data = taskModelOptions({ ...catalog('local'), agentDeviceId: 'supplier' }, 'studio', 'supplier');
  expect(data.create_options?.choices.map(choice => choice.select)).toEqual([
    { device: 'studio', provider_device_id: 'supplier', agent_kind: 'codex', model: 'neon' },
    { device: 'studio', provider_device_id: 'supplier', agent_kind: 'acp', provider_id: 'acp-plugin:demo:engine', model: 'sun' },
  ]);
});

it('drops pending catalog data across changes of caller, instance and authorization surface', async () => {
  const context = { agentKind: 'pi' as const, workingDir: '', sessionId: 'original', sessionInstanceId: 'one' };
  let restricted = false;
  const read = vi.fn(async () => catalog('private'));
  const server = createXdtHelperMcpServer({
    taskModelSnapshot: read, listAvailableModels: vi.fn(), sendToSession: vi.fn(),
    resolveSurface: async () => restricted ? 'restricted' : 'default',
  }, { ...context, getSessionContext: () => ({ ...context }) });
  const client = new Client({ name: 'scope', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const discover = async () => JSON.stringify(await client.callTool({ name: 'list_tools', arguments: { name: 'send_to_session' } }));
  try {
    read.mockImplementationOnce(async () => { context.sessionInstanceId = 'two'; return catalog('private'); });
    expect(await discover()).not.toContain('direct-private');
    read.mockImplementationOnce(async () => { context.sessionId = 'next'; return catalog('private'); });
    expect(await discover()).not.toContain('direct-private');
    read.mockImplementationOnce(async () => { restricted = true; return catalog('private'); });
    expect(await discover()).not.toContain('direct-private');
    expect(await discover()).toContain('CAPABILITY_NOT_AVAILABLE');
    expect(read).toHaveBeenCalledTimes(3);
  } finally { await client.close(); await server.close(); }
});

it('round-robins across plugin engines so a large first engine cannot starve later engines', () => {
  const snapshot = catalog('local');
  snapshot.pluginEngines = [
    {
      providerId: 'acp-plugin:first:engine',
      name: 'First',
      available: true,
      models: Array.from({ length: 40 }, (_, i) => ({ id: `first-model-${i}`, label: `First ${i}` })),
    },
    {
      providerId: 'acp-plugin:second:engine',
      name: 'Second',
      available: true,
      models: [{ id: 'default', label: 'Default' }, { id: 'second-model', label: 'Second' }],
    },
    {
      providerId: 'acp-plugin:third:engine',
      name: 'Third',
      available: true,
      models: [{ id: 'third-model', label: 'Third' }],
    },
  ];
  const options = taskModelOptions(snapshot, 'local').create_options;
  const pluginChoices = options?.choices
    .map(choice => choice.select)
    .filter(select => select.agent_kind === 'acp') ?? [];
  expect(pluginChoices.slice(0, 4)).toEqual([
    { provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:first:engine', model: 'first-model-0' },
    { provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:second:engine', model: 'default' },
    { provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:third:engine', model: 'third-model' },
    { provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:first:engine', model: 'first-model-1' },
  ]);
  expect(options?.more).toBe(true);
});

it('prioritizes the caller active ACP plugin engine first without duplicating it or leaking invalid IDs', () => {
  const snapshot = catalog('local');
  snapshot.codex = Array.from({ length: 40 }, (_, i) => ({
    id: `codex-${i}`,
    label: `Codex ${i}`,
    providers: [{ id: `provider-${i}`, name: `Provider ${i}` }],
  }));
  snapshot.pluginEngines = [
    {
      providerId: 'acp-plugin:first:engine',
      name: 'First',
      available: true,
      models: Array.from({ length: 30 }, (_, i) => ({ id: `first-${i}`, label: `First ${i}` })),
    },
    {
      providerId: 'acp-plugin:second:engine',
      name: 'Second',
      available: true,
      models: [{ id: 'default', label: 'Default' }, { id: 'second-pro', label: 'Second Pro' }],
    },
    {
      providerId: 'acp-plugin:offline:engine',
      name: 'Offline',
      available: false,
      models: [{ id: 'offline-model', label: 'Offline' }],
    },
    {
      providerId: 'acp-plugin:demo:engine@xai~alternate',
      name: 'Host Routed',
      available: true,
      models: [{ id: 'grok-fast', label: 'Grok Fast' }],
    },
  ];
  const prioritized = taskModelOptions(snapshot, 'local', 'local', 'acp-plugin:second:engine').create_options;
  expect(prioritized?.choices.slice(0, 2)).toEqual([
    {
      select: { provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:second:engine', model: 'default' },
      source: 'Second',
    },
    {
      select: { provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:second:engine', model: 'second-pro' },
      source: 'Second',
    },
  ]);
  expect(prioritized?.choices[2]).toMatchObject({ select: { model_group: 'pool-local' } });
  const secondChoices = prioritized?.choices.filter(choice => choice.select.provider_id === 'acp-plugin:second:engine') ?? [];
  expect(secondChoices.map(choice => choice.select.model)).toEqual(['default', 'second-pro']);
  expect(prioritized?.choices.some(choice => choice.select.provider_id === 'acp-plugin:first:engine')).toBe(true);
  expect(prioritized?.choices.some(choice => choice.select.provider_id === 'acp-plugin:demo:engine@xai~alternate')).toBe(true);

  const hostRouted = taskModelOptions(snapshot, 'local', 'local', 'acp-plugin:demo:engine@xai~alternate').create_options;
  expect(hostRouted?.choices[0]?.select).toEqual({
    provider_device_id: 'local',
    agent_kind: 'acp',
    provider_id: 'acp-plugin:demo:engine@xai~alternate',
    model: 'grok-fast',
  });

  for (const ignored of ['acp-plugin:offline:engine', 'acp-plugin:missing:engine', 'openai', 'acp-plugin:bad:engine@private.example']) {
    const fallback = taskModelOptions(snapshot, 'local', 'local', ignored).create_options;
    expect(fallback?.choices[0]?.select).toEqual({ model_group: 'pool-local' });
    expect(JSON.stringify(fallback)).not.toContain('private.example');
  }
});

it('forwards active ACP providerId from session context and snapshot fallback and documents ACP retention', async () => {
  const multiCatalog = () => ({
    ...catalog('local'),
    pluginEngines: [
      { providerId: 'acp-plugin:first:engine', name: 'First', available: true, models: [{ id: 'first-a', label: 'First A' }] },
      { providerId: 'acp-plugin:second:engine', name: 'Second', available: true, models: [{ id: 'second-a', label: 'Second A' }] },
    ],
  });
  const context: {
    agentKind: 'pi';
    providerId?: string;
    workingDir: string;
    sessionId: string;
    sessionInstanceId: string;
  } = {
    agentKind: 'pi',
    providerId: 'acp-plugin:second:engine',
    workingDir: '',
    sessionId: 'acp-parent',
    sessionInstanceId: 'inst-1',
  };
  let snapshotFallback: string | undefined;
  const read = vi.fn(async () => ({
    ...multiCatalog(),
    ...(snapshotFallback ? { callerPluginProviderId: snapshotFallback } : {}),
  }));
  const server = createXdtHelperMcpServer({
    resolveSurface: async () => 'default',
    sendToSession: vi.fn(),
    taskModelSnapshot: read,
    listAvailableModels: vi.fn(),
  }, { ...context, getSessionContext: () => ({ ...context }) });
  const client = new Client({ name: 'acp-caller', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const discover = async () => {
    const res = await client.callTool({ name: 'list_tools', arguments: { name: 'send_to_session' } });
    return JSON.parse((res.content as { text: string }[])[0].text).tool;
  };
  try {
    const fromCtx = await discover();
    expect(fromCtx.create_options.choices[0].select).toEqual({
      provider_device_id: 'local',
      agent_kind: 'acp',
      provider_id: 'acp-plugin:second:engine',
      model: 'second-a',
    });
    expect(fromCtx.description).toContain('当调用方运行在 ACP 插件引擎且用户未指定其他引擎或供应商时，本机新建优先保留当前引擎');

    snapshotFallback = 'acp-plugin:first:engine';
    const ctxWinsOverFallback = await discover();
    expect(ctxWinsOverFallback.create_options.choices[0].select.provider_id).toBe('acp-plugin:second:engine');

    context.providerId = undefined;
    const fromFallback = await discover();
    expect(fromFallback.create_options.choices[0].select).toEqual({
      provider_device_id: 'local',
      agent_kind: 'acp',
      provider_id: 'acp-plugin:first:engine',
      model: 'first-a',
    });

    context.providerId = 'acp-plugin:second:engine';
    read.mockImplementationOnce(async () => {
      context.providerId = 'acp-plugin:first:engine';
      return multiCatalog();
    });
    expect((await discover()).create_options).toBeUndefined();
  } finally {
    await client.close();
    await server.close();
  }
});

it('reserves top quota for a multi-model preferred ACP engine while keeping groups and built-ins visible', () => {
  const snapshot = {
    ...catalog('local'),
    claude_code: [{ id: 'claude-sonnet', label: 'Sonnet', providers: [{ id: 'anthropic', name: 'Anthropic' }] }],
    pi: [{ id: 'pi-fast', label: 'Pi Fast', providers: [{ id: 'pi-direct', name: 'Pi' }] }],
    codex: Array.from({ length: 15 }, (_, i) => ({
      id: `codex-${i}`,
      label: `Codex ${i}`,
      providers: [{ id: `provider-${i}`, name: `Provider ${i}` }],
    })),
    pluginEngines: [
      {
        providerId: 'acp-plugin:other:engine',
        name: 'Other',
        available: true,
        models: [{ id: 'other-main', label: 'Other Main' }],
      },
      {
        providerId: 'acp-plugin:multi:engine',
        name: 'Multi ACP',
        available: true,
        models: [
          { id: 'default', label: 'Default' },
          ...Array.from({ length: 18 }, (_, i) => ({ id: `flagship-${i}`, label: `Flagship ${i}` })),
        ],
      },
    ],
  };
  const output = taskModelOptions(snapshot, 'local', 'local', 'acp-plugin:multi:engine');
  const options = output.create_options;
  expect(options).toBeDefined();
  expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(3400);
  expect(options?.more).toBe(true);
  const leadingPreferred = options!.choices.findIndex(choice => choice.select.provider_id !== 'acp-plugin:multi:engine');
  expect(leadingPreferred).toBeGreaterThanOrEqual(6);
  expect(leadingPreferred).toBeLessThanOrEqual(8);
  expect(options!.choices.slice(0, leadingPreferred).map(choice => choice.select.model)).toEqual(
    ['default', ...Array.from({ length: leadingPreferred - 1 }, (_, i) => `flagship-${i}`)],
  );
  expect(options!.choices.some(choice => choice.select.model_group === 'pool-local')).toBe(true);
  expect(options!.choices.some(choice => choice.select.model_group === 'mixed')).toBe(true);
  expect(options!.choices.some(choice => choice.select.agent_kind === 'codex')).toBe(true);
  expect(options!.choices.some(choice => choice.select.agent_kind === 'claude-code')).toBe(true);
  expect(options!.choices.some(choice => choice.select.agent_kind === 'pi')).toBe(true);
  expect(options!.choices.some(choice => choice.select.provider_id === 'acp-plugin:other:engine')).toBe(true);
});

it('matches cross-machine preferred ACP engine by exact providerId first then unambiguous logical key', () => {
  const remoteSnapshot = catalog('studio');
  remoteSnapshot.pluginEngines = [
    {
      providerId: 'acp-plugin:other:engine',
      name: 'Other',
      available: true,
      models: [{ id: 'other-m1', label: 'Other M1' }],
    },
    {
      providerId: 'acp-plugin:_root__alpha:main',
      name: 'Alpha Market',
      available: true,
      models: [{ id: 'default', label: 'Default' }, { id: 'alpha-pro', label: 'Alpha Pro' }],
    },
  ];
  const crossNamespace = taskModelOptions(remoteSnapshot, 'studio', 'local', 'acp-plugin:_ns__local__alpha:main').create_options;
  expect(crossNamespace?.choices.slice(0, 2).map(choice => choice.select)).toEqual([
    { device: 'studio', provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:_root__alpha:main', model: 'default' },
    { device: 'studio', provider_device_id: 'local', agent_kind: 'acp', provider_id: 'acp-plugin:_root__alpha:main', model: 'alpha-pro' },
  ]);

  const localNoCrossNamespace = taskModelOptions(remoteSnapshot, 'local', 'local', 'acp-plugin:_ns__local__alpha:main').create_options;
  expect(localNoCrossNamespace?.choices[0]?.select).toEqual({ model_group: 'pool-studio' });

  const hostRoutedNoFalseMatch = taskModelOptions(remoteSnapshot, 'studio', 'local', 'acp-plugin:_ns__local__alpha:main@xai').create_options;
  expect(hostRoutedNoFalseMatch?.choices[0]?.select).toEqual({ device: 'studio', model_group: 'pool-studio' });

  const separateAccountNoCrossAccount = taskModelOptions(remoteSnapshot, 'studio', 'local', 'acp-plugin:_ns__local__alpha:main~1a2b3c4d').create_options;
  expect(separateAccountNoCrossAccount?.choices[0]?.select).toEqual({ device: 'studio', model_group: 'pool-studio' });

  const orgNeverCrossesPublic = taskModelOptions(remoteSnapshot, 'studio', 'local', 'acp-plugin:_ns__acme__alpha:main').create_options;
  expect(orgNeverCrossesPublic?.choices[0]?.select).toEqual({ device: 'studio', model_group: 'pool-studio' });

  const orgSnapshot = {
    ...remoteSnapshot,
    pluginEngines: [
      { providerId: 'acp-plugin:_ns__other__alpha:main', name: 'Other Org', available: true, models: [{ id: 'other-org', label: 'Other Org' }] },
    ],
  };
  const orgNeverCrossesOrg = taskModelOptions(orgSnapshot, 'studio', 'local', 'acp-plugin:_ns__acme__alpha:main').create_options;
  expect(orgNeverCrossesOrg?.choices[0]?.select).toEqual({ device: 'studio', model_group: 'pool-studio' });

  const orgNeverCrossesLocal = taskModelOptions(orgSnapshot, 'studio', 'local', 'acp-plugin:_ns__local__alpha:main').create_options;
  expect(orgNeverCrossesLocal?.choices[0]?.select).toEqual({ device: 'studio', model_group: 'pool-studio' });

  const ambiguousSnapshot = {
    ...remoteSnapshot,
    pluginEngines: [
      ...remoteSnapshot.pluginEngines,
      {
        providerId: 'acp-plugin:_ns__local__alpha:main',
        name: 'Alpha Local',
        available: true,
        models: [{ id: 'alpha-local', label: 'Alpha Local' }],
      },
    ],
  };
  const exactWins = taskModelOptions(ambiguousSnapshot, 'studio', 'local', 'acp-plugin:_ns__local__alpha:main').create_options;
  expect(exactWins?.choices[0]?.select).toEqual({
    device: 'studio',
    provider_device_id: 'local',
    agent_kind: 'acp',
    provider_id: 'acp-plugin:_ns__local__alpha:main',
    model: 'alpha-local',
  });

  const ambiguousIgnored = taskModelOptions(ambiguousSnapshot, 'studio', 'local', 'acp-plugin:_ns__org__alpha:main').create_options;
  expect(ambiguousIgnored?.choices[0]?.select).toEqual({ device: 'studio', model_group: 'pool-studio' });
});
