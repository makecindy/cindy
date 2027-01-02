import { expect, it, vi } from 'vitest';
import { AppConnection } from '../connection.js';
import { appServerRevision, McpAppsHost } from '../host.js';

const { evaluated, readAsset } = vi.hoisted(() => ({ evaluated: vi.fn(), readAsset: vi.fn() }));
vi.mock('@modelcontextprotocol/ext-apps/app-with-deps?raw', async importOriginal => {
  evaluated();
  const actual = await importOriginal<typeof import('@modelcontextprotocol/ext-apps/app-with-deps?raw')>();
  readAsset.mockReturnValue(actual.default);
  return { get default() { return readAsset(); } };
});

it('defers the SDK until view open, shares concurrent loads and retries after failure', async () => {
  const owner = {};
  const config = { id: 'example', url: 'https://mcp.example.invalid', transport: 'http' as const };
  const uri = 'ui://form';
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined, owner: () => owner, config: () => config,
    readCard: async () => { throw new Error('unexpected card'); },
    writeCard: async () => {}, authorizeTool: async () => {}, sendMessage: async () => {},
    connection: () => {
      const connection = new AppConnection(config);
      vi.spyOn(connection, 'getClient').mockResolvedValue({ getServerCapabilities: () => ({}) } as never);
      vi.spyOn(connection, 'resource').mockResolvedValue({ result: { contents: [
        { uri, mimeType: 'text/html;profile=mcp-app', text: '<p>Form</p>' },
      ] } });
      return connection;
    },
  });
  const open = () => host.openResource('renderer:1', 'task', {
    id: 'form', title: 'Form', serverId: config.id, serverRevision: appServerRevision(config),
    resourceUri: uri, assertCurrent() {},
  }, {});
  try {
    expect(evaluated).toHaveBeenCalledTimes(0);
    const failure = new Error('SDK unavailable');
    readAsset.mockImplementationOnce(() => { throw failure; });
    await expect(open()).rejects.toBe(failure);
    const [first, second] = await Promise.all([open(), open()]);
    expect(first.sdk?.source).toBeTruthy();
    expect(second.sdk).toEqual(first.sdk);
    expect(evaluated).toHaveBeenCalledOnce();
    expect(readAsset).toHaveBeenCalledTimes(2);
  } finally {
    await host.reset();
  }
});
