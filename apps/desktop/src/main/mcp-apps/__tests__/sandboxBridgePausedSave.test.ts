/// <reference path="../../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/cindy-ext-apps.d.ts" />
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script, compileFunction } from 'node:vm';
import ts from 'typescript';
import { McpUiResourceTeardownResultSchema } from '@modelcontextprotocol/ext-apps';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createViewState } from '@cindy/ext-apps';
import { mcpAppDirectSandboxDocument } from '../sandboxBridge.js';

const resourceOrigin = 'cindy-mcp-app://view-view';
const hiddenActivity = { jsonrpc: '2.0', method: 'ui/notifications/sandbox-hidden-activity' };
const unavailable = (id: number) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP_APP_VIEW_UNAVAILABLE' } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function releasedSdk(): typeof createViewState {
  const bytes = readFileSync(new URL('../../cindy-brain/__tests__/fixtures/view-baseline-v0.1.135/view-state-sdk-v0.1.137.js.txt', import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex')).toBe('616f3c020928d09371000049b1ce0684763d5962dff663332f9027188346f333');
  const { outputText } = ts.transpileModule(bytes.toString(), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {} as { createViewState: typeof createViewState };
  compileFunction(outputText, ['exports', 'require'])(exports, (id: string) => {
    if (id !== '@modelcontextprotocol/ext-apps') throw new Error('Unexpected released SDK import: ' + id);
    return { McpUiResourceTeardownResultSchema };
  });
  return exports.createViewState;
}

function wrapper() {
  const handlers = new Map<string, (event: unknown) => void>();
  const frame = { setAttribute: vi.fn(), style: {}, src: '', contentWindow: { postMessage: vi.fn() } };
  const parent = { postMessage: vi.fn() };
  const pending: Array<(response: Response) => void> = [];
  const fetch = vi.fn<(url: string, input: { body: string }) => Promise<Response>>(() => new Promise(resolve => pending.push(resolve)));
  const window = { parent, addEventListener: (name: string, callback: (event: unknown) => void) => handlers.set(name, callback) };
  const document = { documentElement: { style: { colorScheme: 'light' } }, createElement: () => frame, body: { appendChild: vi.fn() } };
  const html = mcpAppDirectSandboxDocument('cindy-mcp-app://view-view/resource', 'cindy-mcp-app://view/bridge');
  new Script(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')))
    .runInNewContext({ window, document, fetch, setTimeout, clearTimeout, performance, navigator: { userActivation: { isActive: false } } });
  const receive = handlers.get('message')!;
  const answered = new Set<number>();
  const requests = () => f.fetch.mock.calls.map(([, input], index) => ({ index, ...JSON.parse(input.body) }));
  const f = {
    frame, parent, fetch,
    pause: (paused: boolean) => receive({ source: parent, data: { type: 'cindy:sandbox-window-paused', paused } }),
    closeRetained: () => receive({ source: parent, data: { type: 'cindy:sandbox-close-retained' } }),
    fromPage: (data: object) => receive({ source: frame.contentWindow, origin: resourceOrigin, data }),
    forwarded: () => requests().filter(input => input.op === 'message').map(input => input.message),
    async acknowledge() {
      for (const request of requests()) if (request.op === 'message' && !answered.has(request.index)) {
        answered.add(request.index);
        pending[request.index](Response.json({}));
      }
      await vi.advanceTimersByTimeAsync(0);
    },
    async fail() {
      const request = requests().find(input => input.op === 'poll' && !answered.has(input.index))!;
      answered.add(request.index);
      pending[request.index](new Response(null, { status: 500 }));
      await vi.advanceTimersByTimeAsync(0);
    },
    async poll(events: unknown[]) {
      const request = requests().find(input => input.op === 'poll' && !answered.has(input.index))!;
      answered.add(request.index);
      pending[request.index](Response.json(events));
      await vi.advanceTimersByTimeAsync(0);
    },
  };
  return f;
}

function page(f: ReturnType<typeof wrapper>) {
  let next = 100;
  const waiting = new Map<unknown, { resolve(value: unknown): void; reject(error: unknown): void }>();
  const app = {
    onteardown: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
    getHostCapabilities: () => ({ experimental: { 'cindy/view-state': { maxBytes: 65536 } } }),
    getHostContext: () => ({ 'cindy/view-state': { version: 1, note: 'retention-before-hide' } }),
    request: ({ method, params }: { method: string; params: unknown }) => new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      f.fromPage({ jsonrpc: '2.0', method, id, params });
    }),
  };
  f.frame.contentWindow.postMessage.mockImplementation((message: { id?: unknown; method?: string; result?: unknown; error?: { code: number; message: string } }) => {
    if (message.method === 'ui/resource-teardown') {
      void app.onteardown?.({}, {}).then(result => f.fromPage({ jsonrpc: '2.0', id: message.id, result }));
      return;
    }
    const request = waiting.get(message.id);
    if (!request || message.method !== undefined) return;
    waiting.delete(message.id);
    if (message.error) request.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else request.resolve(message.result);
  });
  return app;
}

const sdks = [['current', () => createViewState], ['released v0.1.137', releasedSdk]] as const;

it.each(sdks.flatMap(([name, load]) => [
  { sdk: name, load, ending: 'resume' as const },
  { sdk: name, load, ending: 'retained close' as const },
]))('keeps an edit saved by the $sdk SDK just after hiding and writes it once on $ending', async ({ load, ending }) => {
  const f = wrapper();
  const app = page(f);
  const state = load()(app as never, { version: 1, note: 'initial' });
  expect(state.get()).toEqual({ version: 1, note: 'retention-before-hide' });
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(99);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(500);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(hiddenActivity, '*');
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(unavailable(100), resourceOrigin);
  expect(f.forwarded()).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.forwarded()).toEqual([]);

  if (ending === 'resume') {
    f.pause(false);
    expect(f.forwarded()).toEqual([save]);
    await f.acknowledge();
    await f.poll([{ seq: 1, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
    await state.flush();
    f.pause(true);
    f.pause(false);
    expect(f.forwarded()).toEqual([save]);
  } else {
    f.closeRetained();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.forwarded()).toEqual([]);
    const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
    await f.poll([{ seq: 1, message: teardown }]);
    expect(f.forwarded()).toEqual([save]);
    await f.acknowledge();
    await f.poll([{ seq: 2, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.forwarded()).toEqual([save, { jsonrpc: '2.0', id: 41, result: {} }]);
  }
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(hiddenActivity, '*');
});

it('holds only the first paused save and still rejects tools and later requests without replaying them', async () => {
  const f = wrapper();
  const save = (id: number, note: string) => ({ jsonrpc: '2.0', method: 'ui/set-view-state', id, params: { state: { note } } });
  const tool = { jsonrpc: '2.0', method: 'tools/call', id: 7, params: { name: 'open_card', arguments: {} } };
  f.pause(true);
  f.fromPage({ jsonrpc: '2.0', method: 'cindy/view-state/set', params: { state: { note: 'no id' } } });
  f.fromPage(save(1, 'held'));
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  f.fromPage(tool);
  f.fromPage(save(2, 'second'));
  expect(f.frame.contentWindow.postMessage.mock.calls).toEqual([[unavailable(7), resourceOrigin], [unavailable(2), resourceOrigin]]);
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(hiddenActivity, '*');
  f.pause(false);
  f.pause(false);
  expect(f.forwarded()).toEqual([save(1, 'held')]);
  await f.acknowledge();
  await f.poll([{ seq: 1, message: { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'CINDY_VIEW_STATE_STORAGE_UNAVAILABLE' } } }]);
  f.pause(true);
  f.pause(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual([save(1, 'held')]);
});

it('drops a held save once the wrapper has stopped', async () => {
  const f = wrapper();
  f.pause(true);
  f.fromPage({ jsonrpc: '2.0', method: 'cindy/view-state/set', id: 3, params: { state: { note: 'held' } } });
  await f.fail();
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
  f.pause(false);
  f.closeRetained();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual([]);
});
