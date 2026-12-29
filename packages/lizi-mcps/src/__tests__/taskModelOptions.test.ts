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
