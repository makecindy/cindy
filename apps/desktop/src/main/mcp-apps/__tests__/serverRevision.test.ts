import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AppConnection } from '../connection.js';
import { appServerRevision, McpAppsHost } from '../host.js';
import type { AppServerConfig } from '../connection.js';

const key = 'a'.repeat(64);
const config: AppServerConfig = {
  id: 'example', url: 'https://mcp.example.invalid', transport: 'http',
  headers: { Authorization: 'Basic invalid-test-only', 'x-api-key': 'fake-test-secret' },
};

function host(readKey: () => string) {
  return new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => ({}), config: () => config, revisionKey: readKey,
    readCard: async () => { throw new Error('unused'); },
    writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {},
  });
}

describe('private MCP App server revisions', () => {
  it('requires a host secret instead of persisting an offline credential verifier', () => {
    const input = JSON.stringify([config.id, config.url, config.transport, config.headers]);
    const revision = appServerRevision(config, key);
    expect(revision).toBe(createHmac('sha256', key)
      .update('cindy:mcp-app-server-revision:v1\0').update(input).digest('hex'));
    expect(revision).not.toBe(createHash('sha256').update(input).digest('hex'));
    expect(revision).not.toBe(appServerRevision(config, 'b'.repeat(64)));
  });

  it('retains the revision across Host recreation with the same vault key', () => {
    const first = host(() => key).serverRevision(config);
    expect(host(() => key).serverRevision({ ...config, headers: { ...config.headers } })).toBe(first);
    expect(first).not.toBe(host(() => 'b'.repeat(64)).serverRevision(config));
  });

  it.each([
    { ...config, url: config.url + '/changed' },
    { ...config, headers: { ...config.headers, Authorization: 'Bearer invalid-test-only-rotated' } },
    { ...config, headers: { ...config.headers, 'x-api-key': 'fake-test-secret-rotated' } },
  ])('still revokes a changed endpoint or credential', (changed) => {
    const current = host(() => key);
    expect(current.serverRevision(changed)).not.toBe(current.serverRevision(config));
  });

  it('keeps the persisted revision stable across a registration generation bump', () => {
    expect(appServerRevision({ ...config, generation: 2 }, key)).toBe(appServerRevision(config, key));
    expect(host(() => key).serverRevision({ ...config, generation: 7 })).toBe(host(() => key).serverRevision(config));
  });

  it('revokes an open View after the registration generation changes', async () => {
    const tool = { name: 'form', description: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
    let generation = 1;
    const owner = {};
    const connection = new AppConnection(config);
    vi.spyOn(connection, 'getClient').mockResolvedValue({ getServerCapabilities: () => ({}) } as never);
    vi.spyOn(connection, 'tools').mockResolvedValue([tool]);
    vi.spyOn(connection, 'resource').mockResolvedValue({ result: { contents: [{
      uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<html>form</html>',
    }] } });
    const current = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: () => ({ ...config, generation }),
      revisionKey: () => key,
      connection: () => connection,
      readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config, key),
        resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] } }),
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    const document = await current.open('renderer:1', 'task', 'card', {});
    generation = 2;
    await expect(current.poll('renderer:1', 'task', document.viewId, 0)).rejects.toThrow('MCP_APP_SERVER_CHANGED');
  });

  it('reopens a saved card whose record predates the generation bump', async () => {
    const tool = { name: 'form', description: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
    const owner = {};
    const connection = new AppConnection(config);
    vi.spyOn(connection, 'getClient').mockResolvedValue({ getServerCapabilities: () => ({}) } as never);
    vi.spyOn(connection, 'tools').mockResolvedValue([tool]);
    vi.spyOn(connection, 'resource').mockResolvedValue({ result: { contents: [{
      uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<html>form</html>',
    }] } });
    const current = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: () => ({ ...config, generation: 3 }),
      revisionKey: () => key,
      connection: () => connection,
      readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config, key),
        resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] } }),
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    await expect(current.open('renderer:1', 'task', 'card', {})).resolves.toMatchObject({
      viewId: expect.any(String),
      html: expect.stringContaining('form'),
    });
  });

  it('does not reuse a connection created before a same-id recreation', async () => {
    const tool = { name: 'form', description: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
    let generation = 1;
    const owner = {};
    const cardTool = tool;
    const oldConnection = new AppConnection(config);
    const newConnection = new AppConnection(config);
    const oldClient = { getServerCapabilities: () => ({}) };
    const newClient = { getServerCapabilities: () => ({}) };
    vi.spyOn(oldConnection, 'getClient').mockResolvedValue(oldClient as never);
    vi.spyOn(newConnection, 'getClient').mockResolvedValue(newClient as never);
    vi.spyOn(oldConnection, 'tools').mockResolvedValue([tool]);
    vi.spyOn(newConnection, 'tools').mockResolvedValue([tool]);
    vi.spyOn(newConnection, 'resource').mockResolvedValue({ result: { contents: [{
      uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '<html>form</html>',
    }] } });
    const closeOld = vi.spyOn(oldConnection, 'close');
    const current = new McpAppsHost({
      localPluginEnvironment: () => undefined,
      owner: () => owner,
      config: () => ({ ...config, generation }),
      revisionKey: () => key,
      connection: () => newConnection,
      readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config, key),
        resourceUri: 'ui://form', tool: cardTool, arguments: {}, result: { content: [] },
        connectionId: current.registerConnection(oldConnection, owner) }),
      writeCard: async () => {},
      authorizeTool: async () => {},
      sendMessage: async () => {},
    });
    generation = 2;
    const document = await current.open('renderer:1', 'task', 'card', {});
    expect(document.viewId).toEqual(expect.any(String));
    expect(newConnection.getClient).toHaveBeenCalled();
    expect(closeOld).toHaveBeenCalled();
  });

  it('fails closed when the injected persistent key cannot be read', () => {
    const current = host(() => { throw new Error('MCP_APP_REVISION_KEY_UNAVAILABLE'); });
    expect(() => current.serverRevision(config)).toThrow('MCP_APP_REVISION_KEY_UNAVAILABLE');
  });
});
