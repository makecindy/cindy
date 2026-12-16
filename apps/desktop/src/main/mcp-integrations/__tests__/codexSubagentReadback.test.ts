import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { createRuntimeModelRequestProxyPolicy } from '../../maker-ipc/runtimeModelRequestCore.js';
import { withRuntimePluginDefaults } from '../../../shared/pluginRuntime.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getLiziMcpSessionContext } from '@cindy/mcps';
import type { Logger } from '@cindy/maker-core';
import { z } from 'zod';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { startCodexHttpBridge, withMcpRouteIdentity, type CodexHttpBridge } from '../codexHttpBridge.desktop.js';

vi.mock('../../bot-import/host.js', () => ({ continueCompanionImport: vi.fn(), getCompanionImportSetupStatus: vi.fn(), useCindyImportSettings: vi.fn() }));
vi.mock('../../bot-import/runtime.js', () => ({ readCompanionSessionDiscovery: vi.fn(async () => undefined), readCompanionSessionEnvironment: vi.fn(async () => undefined), readCompanionSessionScope: vi.fn(async () => undefined) }));

function logger(): Logger {
  const value: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return value; } };
  return value;
}

async function parse(response: Response): Promise<{ result: { content: Array<{ text: string }> } }> {
  const text = await response.text();
  return JSON.parse(text.split(/\r?\n/).find(line => line.startsWith('data: '))?.slice(6) ?? text);
}

describe('Codex subagent MCP readback', () => {
  let bridge: CodexHttpBridge | undefined;

  afterEach(async () => { await bridge?.shutdown(); bridge = undefined; });

  it('binds paginated readback to the registered task and rejects unregistered threads', async () => {
    const original = '0123456789abcdefghijklmnopqrstuvwxyz';
    const archive = new Map([['task-a', original]]);
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy: () => {
        const server = new McpServer({ name: 'readback_fixture', version: '1' });
        server.tool('read_original', { offset: z.number(), length: z.number() }, async ({ offset, length }) => {
          const sessionId = getLiziMcpSessionContext()?.sessionId;
          const value = sessionId && archive.get(sessionId);
          return value === undefined
            ? { isError: true, content: [{ type: 'text' as const, text: 'not found' }] }
            : { content: [{ type: 'text' as const, text: value.slice(offset, offset + length) }] };
        });
        return server;
      } }, logger: logger(),
    });
    const active = bridge;
    const taskA = { agentKind: 'codex' as const, sessionId: 'task-a', sessionInstanceId: 'instance-a', workingDir: '/a' };
    const taskB = { agentKind: 'codex' as const, sessionId: 'task-b', sessionInstanceId: 'instance-b', workingDir: '/b' };
    active.registerThreadContext('unknown-child', taskA);
    active.registerThreadContext('other-child', taskB);

    async function connect(instance: string) {
      const url = withMcpRouteIdentity(active.url('cindy'), { sessionInstanceId: instance });
      const headers: Record<string, string> = { authorization: `Bearer ${active.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
      const init = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'readback-test', version: '1' } } }) });
      expect(init.status).toBe(200);
      headers['mcp-session-id'] = init.headers.get('mcp-session-id')!;
      await init.text();
      return async (threadId: string, offset: number, length: number) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_original', arguments: { offset, length }, _meta: { threadId } } }) });
    }

    const callA = await connect('instance-a');
    const page1 = await parse(await callA('unknown-child', 0, 10));
    const page2 = await parse(await callA('unknown-child', 10, 26));
    expect(page1.result.content[0].text + page2.result.content[0].text).toBe(original);
    const unknown = await callA('unregistered-child', 0, 10);
    expect(unknown.status).toBe(401);
    await unknown.text();
    const callB = await connect('instance-b');
    expect(await parse(await callB('other-child', 0, 36))).toMatchObject({ result: { isError: true, content: [{ text: 'not found' }] } });
    const forged = await callA('other-child', 0, 36);
    expect(forged.status).toBe(401);
    await forged.text();
  });

  it('does not expose or execute readback when the tool is unavailable', async () => {
    bridge = await startCodexHttpBridge({
      serverFactories: { cindy: () => {
        const server = new McpServer({ name: 'without_readback', version: '1' });
        server.tool('other_tool', {}, async () => ({ content: [{ type: 'text' as const, text: 'available' }] }));
        return server;
      } }, logger: logger(),
    });
    const active = bridge;
    active.registerThreadContext('unknown-child', { agentKind: 'codex', sessionId: 'task-a', sessionInstanceId: 'instance-a', workingDir: '/a' });
    const url = withMcpRouteIdentity(active.url('cindy'), { sessionInstanceId: 'instance-a' });
    const headers: Record<string, string> = { authorization: `Bearer ${active.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    const request = (id: number, method: string, params: object) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    const init = await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'readback-test', version: '1' } });
    headers['mcp-session-id'] = init.headers.get('mcp-session-id')!;
    await init.text();
    expect(await parse(await request(2, 'tools/list', { _meta: { threadId: 'unknown-child' } }))).toMatchObject({ result: { tools: [expect.objectContaining({ name: 'other_tool' })] } });
    const result = await parse(await request(3, 'tools/call', { name: 'read_original', arguments: { offset: 0, length: 10 }, _meta: { threadId: 'unknown-child' } }));
    expect(result).toMatchObject({ result: { isError: true } });
  });

  for (const [version, bundle] of [['legacy', process.env.CINDY_TEST_LEGACY_TOOL_FOLD_BUNDLE], ['current', process.env.CINDY_TEST_TOOL_FOLD_BUNDLE]] as const) {
    it.skipIf(!bundle)(`routes ${version} plugin readback through the same task context`, () => verifyPlugin(bundle!, version === 'legacy'));
  }

  async function verifyPlugin(bundle: string, legacy: boolean) {
    const handlers: Array<(message: unknown) => Promise<void>> = [];
    const sent: any[] = [];
    const files = new Map<string, string>();
    const store: Record<string, unknown> = {};
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const cindy = {
      onHostMessage(handler: (message: unknown) => Promise<void>) { handlers.push(handler); },
      async send(message: any) {
        if (message.type === 'session-state-request') return { ok: false };
        if (message.type !== 'fs-request') { sent.push(message); return; }
        if (message.op === 'write') { files.set(message.path, message.content); return { ok: true }; }
        if (message.op === 'delete') return { ok: true, existed: files.delete(message.path) };
        if (message.op === 'list') return { ok: true, entries: [...files].filter(([name]) => name.startsWith(`${message.path}/`)).map(([name, content]) => ({ path: name, bytes: Buffer.byteLength(content), mtime: Date.now() })) };
        return files.has(message.path) ? { ok: true, content: files.get(message.path) } : { ok: false, errorCode: 'NOT_FOUND' };
      },
      host: { call: async () => ({ isError: true, content: [] }) },
    };
    const context = vm.createContext({ cindy, crypto: webcrypto, TextEncoder, console, performance,
      setTimeout: (...args: Parameters<typeof setTimeout>) => { const timer = setTimeout(...args); timers.add(timer); return timer; }, clearTimeout,
      fetch: async (url: string, init: { method?: string; body?: string } = {}) => {
        if (url === '/ghost.json') return { ok: true, json: async () => ({ version: 'test' }) };
        if (url !== '/kv') return { ok: false, status: 404 };
        if (init.method === 'PUT') { Object.assign(store, JSON.parse(init.body!)); return { ok: true, status: 204 }; }
        return { ok: true, json: async () => ({ ...store }) };
      },
    });
    const dispatch = async (message: unknown) => { for (const handler of handlers) await handler(message); };
    try {
      new vm.Script(fs.readFileSync(bundle, 'utf8')).runInContext(context);
      const original = `start\n${'xy'.repeat(6000)}\nend`;
      const request = { model: 'gpt-5.5', previous_response_id: 'response-a', input: [{ type: 'function_call_output', call_id: 'call-a', output: original }] };
      await dispatch({ type: 'event', name: 'will-model-request', hookId: 'fold', data: { phase: 'payload', sessionId: 'task-a', request, retained: [] } });
      const verdict = sent.find(message => message.type === 'event-verdict');
      expect(verdict.action).toBe('transform');
      expect(verdict.readbackTool).toBe(legacy ? undefined : 'cindy_toolfold_read');
      const readSettings = () => withRuntimePluginDefaults(undefined, [{ pluginId: 'folder', points: ['will-model-request'] }]);
      const control = createRuntimePluginControl({
        readSettings, readTaskSettings: () => undefined, captureOwner: () => () => true,
        screen: async () => ({ ...verdict, ghostId: 'folder', ghostName: 'Folder' }),
      });
      const policy = createRuntimeModelRequestProxyPolicy({ readCodexRouteGeneration: () => undefined, control: () => control, readSettings });
      const raw = Buffer.from(JSON.stringify(request));
      const identity = { sessionId: 'task-a', agentKind: 'codex' as const, independentTurnBudget: true };
      const check = vi.fn(async (instance: string, tool: string) => instance === 'folder' && tool === 'cindy_toolfold_read');
      const gated = await policy.transformWebSocketModelRequest(raw, request, { ...identity, isReadbackAvailable: check });
      expect(check).toHaveBeenCalledTimes(legacy ? 0 : 1);
      expect(JSON.parse(gated.toString())).toEqual(legacy ? request : verdict.request);
      const ordinary = await policy.transformWebSocketModelRequest(raw, request, { ...identity, independentTurnBudget: false });
      expect(JSON.parse(ordinary.toString())).toEqual(verdict.request);
      const ref = verdict.request.input[0].output.match(/"call_id":"(tf1-[a-f0-9]{64})"/)?.[1];
      expect(ref).toBeTruthy();
      bridge = await startCodexHttpBridge({ serverFactories: { cindy: () => {
        const server = new McpServer({ name: 'local_plugin_bridge', version: '1' });
        server.tool('ghost_call', { offset: z.number() }, async ({ offset }) => {
          const sessionId = getLiziMcpSessionContext()?.sessionId;
          const callId = `read-${sessionId}-${offset}`;
          await dispatch({ type: 'tool-call', tool: 'cindy_toolfold_read', callId, args: { call_id: ref, offset, limit: 6000, part: 'result', session_context: { session_id: sessionId } } });
          const result = sent.findLast(message => message.type === 'tool-result' && message.callId === callId);
          return { isError: !result?.ok, content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        });
        return server;
      } }, logger: logger() });
      const active = bridge;
      active.registerThreadContext('child-a', { agentKind: 'codex', sessionId: 'task-a', sessionInstanceId: 'instance-a', workingDir: '/a' });
      active.registerThreadContext('child-b', { agentKind: 'codex', sessionId: 'task-b', sessionInstanceId: 'instance-b', workingDir: '/b' });
      async function connect(instance: string) {
        const url = withMcpRouteIdentity(active.url('cindy'), { sessionInstanceId: instance });
        const headers: Record<string, string> = { authorization: `Bearer ${active.token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
        const request = (id: number, method: string, params: object) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
        const init = await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'local-plugin-test', version: '1' } });
        headers['mcp-session-id'] = init.headers.get('mcp-session-id')!;
        await init.text();
        return async (threadId: string, offset: number) => parse(await request(2, 'tools/call', { name: 'ghost_call', arguments: { offset }, _meta: { threadId } }));
      }
      const callA = await connect('instance-a');
      let text = '';
      let offset: number | null = 0;
      do {
        const reply = await callA('child-a', offset);
        const page = JSON.parse(reply.result.content[0].text);
        expect(page.ok).toBe(true);
        text += page.result.text;
        offset = page.result.nextOffset;
      } while (offset !== null);
      expect(text).toBe(original);
      const callB = await connect('instance-b');
      const other = await callB('child-b', 0);
      expect(JSON.parse(other.result.content[0].text).ok).toBe(false);
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  }
});
