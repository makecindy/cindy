import assert from 'node:assert/strict';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { AppConnection, AppServerConfig } from '../connection.js';
import type { McpAppDocument, McpAppRecord } from '../../../shared/mcpApps.js';
import { appServerRevision, McpAppsHost } from '../host.js';
import { createNodeMcpAppInvoker, handleMcpAppFrameOperation, handleMcpAppOperation } from '../operations.js';

export async function checkViewSessionTranscript(surface: 'desktop' | 'node'): Promise<void> {
  let owner = {};
  const task = 'view-task';
  const caller = surface === 'desktop' ? 'renderer:1' : 'device:phone';
  const config: AppServerConfig = {
    id: 'fixture', url: '', transport: 'in-process', plugin: {
      instance: 'fixture', revision: 'approved', directory: '/fixture', packageSha256: 'approved',
      title: 'Fixture', trust: 'unverified', domains: [], assertCurrent() {},
      assetPage: () => undefined, browserFeatures: () => undefined,
      createTransport() { throw new Error('Fixture supplies a connection'); },
    },
  };
  const resourceUri = 'ui://fixture/page';
  const tool = {
    name: 'open',
    inputSchema: { type: 'object' as const },
    _meta: { ui: { resourceUri } },
  };
  const record: McpAppRecord = {
    version: 1, serverId: config.id, serverRevision: appServerRevision(config),
    resourceUri, tool, arguments: {}, result: { content: [] },
  };
  let enabled = true;
  let pauseOpen: { ready(): void; proceed: Promise<void> } | undefined;
  let markRead!: () => void;
  let finishRead!: () => void;
  const reading = new Promise<void>(resolve => { markRead = resolve; });
  const readFinished = new Promise<void>(resolve => { finishRead = resolve; });
  const html = '<main>View session fixture</main>';
  const connection = {
    config,
    tools: async () => [tool],
    getClient: async () => ({
      getServerCapabilities: () => ({ resources: {} }),
      readResource: async () => {
        markRead();
        await readFinished;
        return { contents: [{ uri: 'test:late', text: 'Late result' }] };
      },
    }),
    resource: async () => {
      pauseOpen?.ready();
      await pauseOpen?.proceed;
      return { result: { contents: [{ uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: html }] } };
    },
    listen: () => () => {},
    close: async () => {},
  } as unknown as AppConnection;
  const host = new McpAppsHost({
    owner: () => owner, config: () => enabled ? config : undefined, connection: () => connection,
    localPluginEnvironment: () => undefined,
    readCard: async () => record, writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: async () => {},
  });
  let supplied: McpAppDocument | undefined;
  const binding = {
    id: 'named', serverId: config.id, serverRevision: record.serverRevision, title: 'Fixture',
    resourceUri, assertCurrent() {},
  };
  const local = {
    supply(document: McpAppDocument) { supplied = document; },
    resource: async () => binding,
  };
  const nodeInvoke = createNodeMcpAppInvoker(host, () => {}, () => true);
  const invoke = (input: Record<string, unknown>) => surface === 'desktop'
    ? handleMcpAppOperation(host, caller, task, input, local, async () => binding)
    : nodeInvoke(caller, task, input);
  const open = async (input: Record<string, unknown>) => {
    supplied = undefined;
    const result = await invoke(input) as { viewId: string };
    const document = surface === 'desktop' ? supplied : result as McpAppDocument;
    assert.equal(document?.viewId, result.viewId);
    assert.equal(document?.html, html);
    return result.viewId;
  };
  const optionalEntries = [
    { input: { op: 'open-resource', source: { instanceId: 'fixture', viewId: 'named' } }, error: 'MCP_APP_OWNER_ONLY' },
    { input: { op: 'open-session' }, error: 'MCP_APP_SESSION_UNAVAILABLE' },
  ];

  try {
    for (const { input, error } of optionalEntries) {
      if (surface === 'desktop') {
        const viewId = await open(input);
        await invoke({ op: 'teardown', viewId });
      } else {
        await assert.rejects(invoke(input), { message: error });
      }
    }
    const viewId = await open({ op: 'open', clientId: 'old-card', openId: 'open-one' });
    const fromPage = (input: Record<string, unknown>) => surface === 'desktop'
      ? handleMcpAppFrameOperation(host, caller, task, viewId, input, async () => {})
      : invoke({ ...input, viewId });
    const dispatch = (message: JSONRPCMessage) => fromPage({ op: 'message', message });
    const initialize = (id: number) => dispatch({ jsonrpc: '2.0', id, method: 'ui/initialize', params: {
      protocolVersion: '2026-01-26', appInfo: { name: 'Fixture', version: '1' }, appCapabilities: {},
    } });
    const poll = async () => await fromPage({ op: 'poll', after: 0 }) as { message?: JSONRPCMessage }[];
    await initialize(1);
    assert.ok((await poll()).some(({ message }) => message && 'id' in message && message.id === 1 && 'result' in message));
    await dispatch({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await dispatch({ jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'test:late' } });
    await reading;
    await initialize(2);
    finishRead();
    await dispatch({ jsonrpc: '2.0', id: 3, method: 'ping' });
    const events = (await poll()).flatMap(event => event.message ? [event.message] : []);
    assert.ok(events.some(message => 'id' in message && message.id === 2 && 'result' in message));
    assert.ok(!events.some(message => 'id' in message && message.id === 10));
    await invoke({ op: 'teardown', viewId, alreadyNotified: true });
    await assert.rejects(poll(), { message: 'MCP_APP_VIEW_UNAVAILABLE' });

    const revoked = await open({ op: 'open', clientId: 'revoked-card' });
    enabled = false;
    await assert.rejects(invoke({ op: 'context', viewId: revoked, context: {} }), { message: 'MCP_APP_SERVER_CHANGED' });

    enabled = true;
    owner = {};
    let markOpenReady!: () => void;
    let finishOpen!: () => void;
    const opening = new Promise<void>(resolve => { markOpenReady = resolve; });
    pauseOpen = { ready: markOpenReady, proceed: new Promise<void>(resolve => { finishOpen = resolve; }) };
    supplied = undefined;
    const rejected = assert.rejects(invoke({ op: 'open', clientId: 'owner-bound', openId: 'owner-bound' }), { message: 'MCP_APP_OWNER_CHANGED' });
    await opening;
    owner = {};
    finishOpen();
    await rejected;
    assert.equal(supplied, undefined);
  } finally {
    finishRead();
    await host.reset();
  }
}
