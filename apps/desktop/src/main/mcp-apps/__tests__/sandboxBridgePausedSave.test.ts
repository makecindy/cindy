/// <reference path="../../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/cindy-ext-apps.d.ts" />
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script, compileFunction } from 'node:vm';
import ts from 'typescript';
import { McpUiResourceTeardownResultSchema } from '@modelcontextprotocol/ext-apps';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createViewState } from '@cindy/ext-apps';
import type { AppConnection, AppServerConfig } from '../connection.js';
import { McpAppsHost, appServerRevision } from '../host.js';
import { handleMcpAppFrameOperation } from '../operations.js';
import { mcpAppDirectSandboxDocument } from '../sandboxBridge.js';

const resourceOrigin = 'cindy-mcp-app://view-view';
const hiddenActivity = { jsonrpc: '2.0', method: 'ui/notifications/sandbox-hidden-activity' };
const unavailable = (id: number) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP_APP_VIEW_UNAVAILABLE' } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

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

function wrapper(viewId = 'view-view') {
  const origin = `cindy-mcp-app://${viewId}`;
  const handlers = new Map<string, (event: unknown) => void>();
  const frame = { setAttribute: vi.fn(), style: {}, src: '', contentWindow: { postMessage: vi.fn() } };
  const parent = { postMessage: vi.fn() };
  const pending: Array<(response: Response) => void> = [];
  const fetch = vi.fn<(url: string, input: { body: string }) => Promise<Response>>(() => new Promise(resolve => pending.push(resolve)));
  const window = { parent, addEventListener: (name: string, callback: (event: unknown) => void) => handlers.set(name, callback) };
  const document = { documentElement: { style: { colorScheme: 'light' } }, createElement: () => frame, body: { appendChild: vi.fn() } };
  const html = mcpAppDirectSandboxDocument(`${origin}/resource`, 'cindy-mcp-app://view/bridge');
  new Script(html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')))
    .runInNewContext({ window, document, fetch, setTimeout, clearTimeout, performance, navigator: { userActivation: { isActive: false } } });
  const receive = handlers.get('message')!;
  const answered = new Set<number>();
  const requests = () => f.fetch.mock.calls.map(([, input], index) => ({ index, ...JSON.parse(input.body) }));
  const f = {
    frame, parent, fetch, origin,
    pause: (paused: boolean) => receive({ source: parent, data: { type: 'cindy:sandbox-window-paused', paused } }),
    closeRetained: () => receive({ source: parent, data: { type: 'cindy:sandbox-close-retained' } }),
    fromPage: (data: object) => receive({ source: frame.contentWindow, origin, data }),
    forwarded: () => requests().filter(input => input.op === 'message').map(input => input.message),
    requests,
    async respond(index: number, body: unknown = {}) {
      if (answered.has(index)) throw new Error('Already answered');
      answered.add(index);
      pending[index](Response.json(body));
      await vi.advanceTimersByTimeAsync(0);
    },
    async reject(index: number, response = new Response(null, { status: 500 })) {
      if (answered.has(index)) throw new Error('Already answered');
      answered.add(index);
      pending[index](response);
      await vi.advanceTimersByTimeAsync(0);
    },
    async acknowledge(body: unknown = {}) {
      for (const request of requests()) if (request.op === 'message' && !answered.has(request.index)) {
        answered.add(request.index);
        pending[request.index](Response.json(body));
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

function page(f: ReturnType<typeof wrapper>, restored: unknown = { version: 1, note: 'retention-before-hide' }) {
  let next = 100;
  const waiting = new Map<unknown, { resolve(value: unknown): void; reject(error: unknown): void }>();
  const app = {
    onteardown: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
    getHostCapabilities: () => ({ experimental: { 'cindy/view-state': { maxBytes: 65536 } } }),
    getHostContext: () => ({ 'cindy/view-state': restored }),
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

it.each(sdks)('flushes the second edit from the %s SDK when retained close discards the first receipt', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const save = (id: number, note: string) => ({
    jsonrpc: '2.0', method: 'cindy/view-state/set', id, params: { state: { version: 1, note } },
  });
  const first = save(100, 'first');
  const last = save(101, 'last');
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  state.set(first.params.state);
  await vi.advanceTimersByTimeAsync(500);
  await f.acknowledge();
  state.set(last.params.state);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.forwarded()).toEqual([first]);
  f.pause(true);
  await f.poll([{ seq: 1, generation: 0, message: {
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { cindy: { window: { visible: false } } },
  } }]);
  f.closeRetained();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.forwarded()).toEqual([first]);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(unavailable(100), resourceOrigin);

  await f.poll([{ seq: 2, generation: 0, message: teardown }]);
  expect(f.forwarded()).toEqual([first, last]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(unavailable(100), resourceOrigin);
  await f.acknowledge();
  f.fromPage(save(102, 'extra'));
  f.fromPage({ jsonrpc: '2.0', method: 'tools/list', id: 103 });
  f.fromPage({ jsonrpc: '2.0', id: 40, result: {} });
  const receipt = { jsonrpc: '2.0', id: 101, result: {} };
  await f.poll([
    { seq: 3, generation: 0, message: { ...receipt, id: 100 } },
    { seq: 4, generation: 1, message: receipt },
  ]);
  await vi.advanceTimersByTimeAsync(899);
  expect(f.forwarded()).toEqual([first, last]);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith({ ...receipt, id: 100 }, resourceOrigin);
  await f.poll([{ seq: 5, generation: 0, message: receipt }]);
  const closed = [first, last, { jsonrpc: '2.0', id: 41, result: {} }];
  expect(f.forwarded()).toEqual(closed);
  f.fromPage(save(104, 'after close'));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual(closed);
  expect(warn).toHaveBeenCalledExactlyOnceWith('VIEW_STATE_SAVE_FAILED');
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(hiddenActivity, '*');
});

it.each(sdks.flatMap(([sdk, load]) => [
  { sdk, load, delay: 'page message' },
  { sdk, load, delay: 'handshake receipt' },
]))('saves the newest edit from the $sdk SDK on retained close after a delayed $delay', async ({ load, delay }) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  const initialized = { jsonrpc: '2.0', method: 'ui/notifications/initialized' };
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  const latest = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 101, params: { state: { version: 1, note: 'latest' } } };
  f.fromPage(initialized);
  if (delay === 'page message') {
    await f.acknowledge();
    const deliver = f.fromPage;
    vi.spyOn(f, 'fromPage').mockImplementationOnce(message => { setTimeout(() => deliver(message), 120); });
  }
  state.set({ version: 1, note: 'earlier' });
  await vi.advanceTimersByTimeAsync(510);
  state.set(latest.params.state);
  await vi.advanceTimersByTimeAsync(99);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(11);
  if (delay === 'handshake receipt') await f.acknowledge();
  await vi.advanceTimersByTimeAsync(280);
  f.closeRetained();
  await vi.advanceTimersByTimeAsync(20);
  expect(f.forwarded()).toEqual([initialized]);
  await f.poll([{ seq: 1, generation: 0, message: teardown }]);
  expect(f.forwarded()).toEqual([initialized, latest]);
  await f.acknowledge();
  await f.poll([{ seq: 2, generation: 0, message: { jsonrpc: '2.0', id: latest.id, result: {} } }]);
  const closed = [initialized, latest, { jsonrpc: '2.0', id: teardown.id, result: {} }];
  expect(f.forwarded()).toEqual(closed);
  await vi.advanceTimersByTimeAsync(901);
  expect(f.forwarded()).toEqual(closed);
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(hiddenActivity, '*');
});

it.each(['poll', 'busy POST'] as const)('waits for the held save receipt via %s before forwarding a teardown reply', async channel => {
  const f = wrapper();
  const save = { jsonrpc: '2.0', method: 'ui/set-view-state', id: 'draft', params: { state: { note: 'only' } } };
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  const closed = { jsonrpc: '2.0', id: teardown.id, result: {} };
  f.pause(true);
  f.fromPage(save);
  await f.poll([{ seq: 1, generation: 0, message: teardown }]);
  f.closeRetained();
  f.fromPage({ ...closed, id: 40 });
  expect(f.forwarded()).toEqual([]);
  f.fromPage(closed);
  f.fromPage(closed);
  f.fromPage({ ...save, id: 'extra' });
  expect(f.forwarded()).toEqual([save]);
  if (channel === 'poll') {
    await f.acknowledge();
    const receipt = { jsonrpc: '2.0', id: save.id, result: {} };
    await f.poll([{ seq: 2, generation: 1, message: receipt }, { seq: 3, message: { ...receipt, id: 4 } }]);
    expect(f.forwarded()).toEqual([save]);
    await f.poll([{ seq: 4, generation: 0, message: receipt }]);
  } else {
    await f.acknowledge({ reply: { jsonrpc: '2.0', id: save.id, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } } });
  }
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual([save, closed]);
});

it('still sends the held state if a page never responds to teardown', async () => {
  const f = wrapper();
  const save = { jsonrpc: '2.0', method: 'ui/set-view-state', id: 0, params: { state: null } };
  f.pause(true);
  f.fromPage(save);
  f.closeRetained();
  await f.poll([{ seq: 1, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} } }]);
  expect(f.forwarded()).toEqual([]);
  await vi.advanceTimersByTimeAsync(900);
  expect(f.forwarded()).toEqual([save]);
  await f.acknowledge();
  await f.poll([{ seq: 2, message: { jsonrpc: '2.0', id: save.id, result: {} } }]);
  f.fromPage({ ...save, id: 1 });
  expect(f.forwarded()).toEqual([save]);
});

it('abandons only the resumed save still waiting for a receipt when teardown arrives before close', async () => {
  const f = wrapper();
  const save = { jsonrpc: '2.0', method: 'ui/set-view-state', id: 0, params: { state: { note: 'first' } } };
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  f.pause(true);
  f.fromPage(save);
  f.pause(false);
  f.fromPage({ jsonrpc: '2.0', method: 'tools/list', id: 7 });
  await f.acknowledge();
  f.pause(true);
  await f.poll([
    { seq: 1, generation: 1, message: { jsonrpc: '2.0', id: 0, result: {} } },
    { seq: 2, generation: 0, message: teardown },
  ]);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  f.closeRetained();
  f.closeRetained();
  expect(f.frame.contentWindow.postMessage.mock.calls).toEqual([[teardown, resourceOrigin], [unavailable(0), resourceOrigin]]);
});

it.each(['result', 'error', 'replacement'])('does not cancel a previous save after %s', async ending => {
  const f = wrapper();
  f.fromPage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await f.acknowledge();
  f.fromPage({ jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { note: 'first' } } });
  await f.acknowledge();
  if (ending === 'replacement') {
    f.fromPage({ jsonrpc: '2.0', method: 'ui/initialize', id: 1, params: {} });
    await f.acknowledge();
    f.fromPage({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
    await f.acknowledge();
  } else {
    const reply = { jsonrpc: '2.0', id: 100, [ending]: ending === 'result' ? {} : { code: -32603, message: 'failed' } };
    await f.poll([{ seq: 1, generation: 0, message: reply }]);
    expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(reply, resourceOrigin);
  }
  f.pause(true);
  f.closeRetained();
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  await f.poll([{ seq: 2, generation: ending === 'replacement' ? 1 : 0, message: teardown }]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith(teardown, resourceOrigin);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(unavailable(100), resourceOrigin);
});

it.each(sdks)('relays a busy save receipt returned with the resumed POST from the %s SDK', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'first' } } };
  const busy = { jsonrpc: '2.0', id: 100, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } };
  state.set(first.params.state);
  await vi.advanceTimersByTimeAsync(99);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(500);
  f.pause(false);
  expect(f.forwarded()).toEqual([first]);
  await f.acknowledge({ reply: busy });
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(busy, resourceOrigin);
  await vi.advanceTimersByTimeAsync(30_000);
  state.set({ version: 1, note: 'after busy' });
  await vi.advanceTimersByTimeAsync(500);
  expect(f.forwarded()).toEqual([first, {
    jsonrpc: '2.0', method: 'cindy/view-state/set', id: 101, params: { state: { version: 1, note: 'after busy' } },
  }]);
  expect(warn).toHaveBeenCalledWith('VIEW_STATE_SAVE_FAILED');
});

it.each(sdks)('keeps a delayed save arriving after retained close before teardown from the %s SDK', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'late' } } };
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  state.set(save.params.state);
  await vi.advanceTimersByTimeAsync(99);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(391);
  f.closeRetained();
  await vi.advanceTimersByTimeAsync(10);
  expect(f.forwarded()).toEqual([]);
  await f.poll([{ seq: 1, message: teardown }]);
  expect(f.forwarded()).toEqual([save]);
  await f.acknowledge();
  await f.poll([{ seq: 2, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.forwarded()).toEqual([save, { jsonrpc: '2.0', id: 41, result: {} }]);
});

it.each(sdks)('replays a paused save from the %s SDK after initialized when the initialize reply precedes its POST receipt', async (_, load) => {
  const f = wrapper();
  const app = page(f);
  const initialize = { jsonrpc: '2.0', method: 'ui/initialize', id: 1, params: {} };
  const initialized = { jsonrpc: '2.0', method: 'ui/notifications/initialized' };
  const reply = { jsonrpc: '2.0', id: initialize.id, result: {} };
  f.fromPage(initialize);
  await f.poll([{ seq: 1, generation: 0, message: reply }]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(reply, resourceOrigin);
  f.fromPage(initialized);

  const state = load()(app, { version: 1, note: 'initial' });
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'last edit' } } };
  state.set(save.params.state);
  await vi.advanceTimersByTimeAsync(99);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(500);
  f.pause(false);
  expect(f.forwarded()).toEqual([initialize]);
  await f.acknowledge();
  expect(f.forwarded()).toEqual([initialize, initialized]);
  await f.acknowledge();
  expect(f.forwarded()).toEqual([initialize, initialized, save]);
  await f.acknowledge();
  await f.poll([{ seq: 2, generation: 0, message: { jsonrpc: '2.0', id: save.id, result: {} } }]);
  await state.flush();
  expect(f.forwarded()).toEqual([initialize, initialized, save]);
});

it.each(sdks)('holds a save queued behind the handshake receipt when the window pauses from the %s SDK', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  const initialized = { jsonrpc: '2.0', method: 'ui/notifications/initialized' };
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'queued' } } };
  f.fromPage(initialized);
  expect(f.forwarded()).toEqual([initialized]);
  state.set(save.params.state);
  await vi.advanceTimersByTimeAsync(500);
  expect(f.forwarded()).toEqual([initialized]);
  f.pause(true);
  await f.acknowledge();
  expect(f.forwarded()).toEqual([initialized]);
  f.pause(false);
  expect(f.forwarded()).toEqual([initialized, save]);
});

it.each(sdks)('keeps the reported 40ms hide edit across a 26.4s resume with the %s SDK', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'retention-before-hide' });
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(40);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(460);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  expect(f.forwarded()).toEqual([]);
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(hiddenActivity, '*');
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(unavailable(100), resourceOrigin);
  await vi.advanceTimersByTimeAsync(25_900);
  expect(f.forwarded()).toEqual([]);
  f.pause(false);
  expect(f.forwarded()).toEqual([save]);
  await f.acknowledge();
  await f.poll([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
  await state.flush();
  expect(f.forwarded()).toEqual([save]);
  f.pause(true);
  f.pause(false);
  expect(f.forwarded()).toEqual([save]);
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(hiddenActivity, '*');
});

it.each(sdks)('writes the latest edit once when early eviction closes after 26.4s from the %s SDK', async (_, load) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'retention-before-hide' });
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(40);
  f.pause(true);
  await vi.advanceTimersByTimeAsync(26_360);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  expect(f.forwarded()).toEqual([]);
  f.closeRetained();
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  await f.poll([{ seq: 1, generation: 0, message: teardown }]);
  expect(f.forwarded()).toEqual([save]);
  await f.acknowledge();
  await f.poll([{ seq: 2, generation: 0, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
  expect(f.forwarded()).toEqual([save, { jsonrpc: '2.0', id: 41, result: {} }]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual([save, { jsonrpc: '2.0', id: 41, result: {} }]);
});

it.each(sdks)('holds teardown until a 200ms delayed save POST reaches the host from the %s SDK', async (_, load) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'retention-before-hide' });
  const host = { note: 'retention-before-hide', disposed: false, events: [] as string[] };
  const teardownId = 41;
  const deliver = async (request: { index: number; message?: { method?: string; id?: number | string; params?: { state?: { note?: string } } } }) => {
    if (host.disposed) return;
    if (request.message?.method === 'cindy/view-state/set') {
      host.note = request.message.params?.state?.note ?? host.note;
      host.events.push('save');
    } else if (request.message?.id === teardownId && request.message.method === undefined) {
      host.disposed = true;
      host.events.push('teardown');
    }
    await f.respond(request.index, {});
  };
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(500);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  expect(f.forwarded()).toEqual([save]);
  const saveRequest = f.requests().find(request => request.op === 'message' && request.message?.id === save.id)!;
  f.pause(true);
  f.closeRetained();
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: teardownId, params: {} };
  await f.poll([{ seq: 1, generation: 0, message: teardown }]);
  expect(f.forwarded()).toEqual([save]);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(unavailable(save.id), resourceOrigin);
  await vi.advanceTimersByTimeAsync(199);
  expect(f.forwarded()).toEqual([save]);
  expect(host.events).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await deliver(saveRequest);
  expect(host.note).toBe('retention-latest-edit');
  expect(host.events).toEqual(['save']);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(unavailable(save.id), resourceOrigin);
  expect(f.forwarded()).toEqual([save, { jsonrpc: '2.0', id: teardownId, result: {} }]);
  const teardownReply = f.requests().find(request => request.op === 'message' && request.message?.id === teardownId && request.message?.method === undefined)!;
  await deliver(teardownReply);
  expect(host.disposed).toBe(true);
  expect(host.note).toBe('retention-latest-edit');
  expect(host.events).toEqual(['save', 'teardown']);
  expect(f.forwarded().filter(message => message.method === 'cindy/view-state/set')).toEqual([save]);
});

it('delivers an in-flight save before a newer paused save and its teardown reply', async () => {
  const f = wrapper();
  const first = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { note: 'first' } } };
  const last = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 101, params: { state: { note: 'last' } } };
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  const reply = { jsonrpc: '2.0', id: 41, result: {} };
  f.fromPage(first);
  const firstRequest = f.requests().find(request => request.op === 'message' && request.message?.id === 100)!;
  f.pause(true);
  f.fromPage(last);
  f.closeRetained();
  await f.poll([{ seq: 1, generation: 0, message: teardown }]);
  expect(f.forwarded()).toEqual([first]);
  f.fromPage(reply);
  expect(f.forwarded()).toEqual([first]);
  await vi.advanceTimersByTimeAsync(899);
  expect(f.forwarded()).toEqual([first]);
  await f.respond(firstRequest.index, {});
  expect(f.forwarded()).toEqual([first, last]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(unavailable(100), resourceOrigin);
  const lastRequest = f.requests().find(request => request.op === 'message' && request.message?.id === 101)!;
  await f.respond(lastRequest.index, {});
  await f.poll([{ seq: 2, generation: 0, message: { jsonrpc: '2.0', id: 101, result: {} } }]);
  expect(f.forwarded()).toEqual([first, last, reply]);
});

it.each(sdks)('reports failure and drops the delayed save when its POST fails during retained close from the %s SDK', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(500);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  expect(f.forwarded()).toEqual([save]);
  const saveRequest = f.requests().find(request => request.op === 'message' && request.message?.id === save.id)!;
  f.pause(true);
  f.closeRetained();
  await f.poll([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} } }]);
  await f.reject(saveRequest.index);
  expect(f.parent.postMessage).toHaveBeenCalledWith({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
  expect(f.forwarded()).toEqual([save]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual([save]);
});

it.each(sdks)('holds a timed-out teardown reply until the delayed save POST settles from the %s SDK', async (_, load) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(500);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  const saveRequest = f.requests().find(request => request.op === 'message' && request.message?.id === save.id)!;
  f.pause(true);
  f.closeRetained();
  await f.poll([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} } }]);
  await vi.advanceTimersByTimeAsync(900);
  expect(f.forwarded()).toEqual([save]);
  await vi.advanceTimersByTimeAsync(50);
  await f.respond(saveRequest.index, {});
  expect(f.forwarded()).toEqual([save, { jsonrpc: '2.0', id: 41, result: {} }]);
});

it.each(sdks)('ignores a delayed save POST that settles after the wrapper stopped from the %s SDK', async (_, load) => {
  const f = wrapper();
  const state = load()(page(f), { version: 1, note: 'initial' });
  state.set({ version: 1, note: 'retention-latest-edit' });
  await vi.advanceTimersByTimeAsync(500);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'retention-latest-edit' } } };
  const saveRequest = f.requests().find(request => request.op === 'message' && request.message?.id === save.id)!;
  f.pause(true);
  f.closeRetained();
  await f.poll([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} } }]);
  await f.fail();
  expect(f.parent.postMessage).toHaveBeenCalledWith({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
  const posted = f.frame.contentWindow.postMessage.mock.calls.length;
  await f.respond(saveRequest.index, {});
  expect(f.frame.contentWindow.postMessage.mock.calls.length).toBe(posted);
  expect(f.forwarded()).toEqual([save]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.forwarded()).toEqual([save]);
});

it.each(sdks)('keeps two cards isolated when switching cards during retained saves with the %s SDK', async (_, load) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = wrapper('view-a');
  const second = wrapper('view-b');
  const firstState = load()(page(first), { version: 1, note: 'a-before' });
  const secondState = load()(page(second), { version: 1, note: 'b-before' });
  const saveA = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'a-latest' } } };
  const saveB = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 100, params: { state: { version: 1, note: 'b-latest' } } };
  firstState.set(saveA.params.state);
  await vi.advanceTimersByTimeAsync(40);
  first.pause(true);
  await vi.advanceTimersByTimeAsync(460);
  secondState.set(saveB.params.state);
  await vi.advanceTimersByTimeAsync(40);
  second.pause(true);
  await vi.advanceTimersByTimeAsync(460);
  expect(first.forwarded()).toEqual([]);
  expect(second.forwarded()).toEqual([]);
  second.pause(false);
  expect(second.forwarded()).toEqual([saveB]);
  await second.acknowledge();
  await second.poll([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
  await secondState.flush();
  first.closeRetained();
  await first.poll([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} } }]);
  expect(first.forwarded()).toEqual([saveA]);
  await first.acknowledge();
  await first.poll([{ seq: 2, generation: 0, message: { jsonrpc: '2.0', id: 100, result: {} } }]);
  expect(first.forwarded()).toEqual([saveA, { jsonrpc: '2.0', id: 41, result: {} }]);
  expect(second.forwarded()).toEqual([saveB]);
  expect(JSON.stringify(first.forwarded())).not.toContain('b-latest');
  expect(JSON.stringify(second.forwarded())).not.toContain('a-latest');
});

it.each(sdks.flatMap(([sdk, load]) =>
  (['late', 'no further edits', 'early eviction', 'unresponsive page', 'accepted', 'storage failure'] as const).map(timing => ({ sdk, load, timing })),
))('restores the final edit from $sdk on $timing', async ({ load, timing }) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const initial = { version: 1, note: 'initial' };
  const latest = { version: 1, note: 'latest' };
  const older = { version: 1, note: 'older' };
  const caller = 'renderer:1';
  const task = 'task';
  const owner = {};
  let visible = true;
  let stored = initial;
  const peerDraft = { version: 1, note: 'peer draft' };
  const savePeer = vi.fn();
  const save = vi.fn(async ({ json }: { json: string | null }) => { stored = JSON.parse(json!); });
  if (timing === 'storage failure') save.mockRejectedValueOnce(new Error('fixture write failed'));
  const tool = { name: 'form', inputSchema: { type: 'object' as const }, _meta: { ui: { resourceUri: 'ui://form' } } };
  const config: AppServerConfig = {
    id: 'fixture', url: 'https://example.invalid', transport: 'http',
    plugin: {
      instance: 'fixture', revision: 'one', packageSha256: 'hash', directory: '/fixture', title: 'Fixture',
      trust: 'unverified', assetPage: () => undefined, browserFeatures: () => undefined, domains: [],
      assertCurrent() {}, createTransport() { throw new Error('unused'); },
    },
  };
  const connection = {
    config, getClient: async () => ({ getServerCapabilities: () => ({}) }), tools: vi.fn(async () => [tool]),
    resource: async () => ({ result: { contents: [{ uri: 'ui://form', mimeType: 'text/html;profile=mcp-app', text: '' }] } }),
    listen: () => () => {}, close: async () => {},
  } as unknown as AppConnection;
  const host = new McpAppsHost({
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config),
      resourceUri: 'ui://form', tool, arguments: {}, result: { content: [] } }),
    writeCard: async () => {}, authorizeTool: vi.fn(), sendMessage: vi.fn(),
    localPluginEnvironment: () => ({
      read: () => ({ region: 'global', window: { visible, focused: visible } }),
      subscribe: () => () => {},
    }),
    viewState: (_owner, _session, clientId) => clientId === 'card'
      ? { read: async () => stored, save }
      : { read: async () => peerDraft, save: savePeer },
  });
  const frame = (id: string, input: unknown) => handleMcpAppFrameOperation(host, caller, task, id, input, async () => {});
  const initialize = async (id: string) => {
    await frame(id, { op: 'message', message: { jsonrpc: '2.0', id: 1, method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appInfo: { name: 'fixture', version: '1' }, appCapabilities: {} } } });
    await vi.advanceTimersByTimeAsync(0);
    const events = await host.poll(caller, task, id, 0);
    await frame(id, { op: 'message', message: { jsonrpc: '2.0', method: 'ui/notifications/initialized' } });
    await vi.advanceTimersByTimeAsync(0);
    const response = events.find(({ message }) => message && 'id' in message && message.id === 1)?.message;
    if (!response || !('result' in response)) throw new Error('Missing initialize result');
    return response.result.hostContext as Record<string, unknown>;
  };
  try {
    const { viewId } = await host.open(caller, task, 'card', {});
    const context = await initialize(viewId);
    if (timing === 'late') {
      const peer = await host.open(caller, task, 'peer', {});
      expect((await initialize(peer.viewId))['cindy/view-state']).toEqual(peerDraft);
    }
    const f = wrapper();
    const app = page(f, context['cindy/view-state']);
    const state = load()(app, initial);
    if (timing === 'unresponsive page') app.onteardown = () => new Promise(() => {});
    const deliver = async (request: { index: number }) => {
      const input = JSON.parse(f.fetch.mock.calls[request.index][1].body);
      const receipt = await frame(viewId, input);
      await f.respond(request.index, receipt);
    };
    const suspend = async (paused: boolean) => {
      visible = !paused;
      await host.setSuspended(caller, task, viewId, paused, true);
      f.pause(paused);
    };
    state.set(older);
    await vi.advanceTimersByTimeAsync(40);
    await suspend(true);
    await vi.advanceTimersByTimeAsync(26_360);
    expect(f.forwarded()).toEqual([]);
    const beforeClose = timing === 'accepted' || timing === 'storage failure';
    const expected = ['no further edits', 'early eviction', 'unresponsive page'].includes(timing) ? older : latest;
    let delayedIndex: number | undefined;
    let oldReceipt: unknown;
    if (timing !== 'early eviction') {
      await suspend(false);
      await vi.advanceTimersByTimeAsync(0);
      const delayed = f.requests().find(request => request.message?.id === 100)!;
      expect(delayed.message.params.state).toEqual(older);
      delayedIndex = delayed.index;
      if (beforeClose) {
        oldReceipt = await frame(viewId, JSON.parse(f.fetch.mock.calls[delayed.index][1].body));
        await vi.advanceTimersByTimeAsync(0);
      }
      if (expected === latest) state.set(latest);
      await vi.advanceTimersByTimeAsync(40);
      await suspend(true);
    }
    f.closeRetained();
    const closing = host.teardown(caller, task, viewId, false, true);
    await vi.advanceTimersByTimeAsync(0);
    const teardown = await host.poll(caller, task, viewId, 0);
    expect(teardown).toEqual([expect.objectContaining({ message: expect.objectContaining({ method: 'ui/resource-teardown' }) })]);
    await f.poll(teardown);
    await vi.advanceTimersByTimeAsync(160);
    if (delayedIndex !== undefined) {
      if (beforeClose) await f.respond(delayedIndex, oldReceipt);
      else await deliver({ index: delayedIndex });
    }
    if (timing === 'unresponsive page') {
      expect(f.requests().some(request => request.retainedTeardownId != null)).toBe(false);
      await vi.advanceTimersByTimeAsync(740);
    }
    const final = f.requests().find(request => request.retainedTeardownId != null)!;
    expect(final.message.params.state).toEqual(expected);
    await deliver(final);
    expect(stored).toEqual(expected);
    const writes = beforeClose ? [older, expected] : [expected];
    expect(save.mock.calls.map(([snapshot]) => snapshot.json)).toEqual(writes.map(value => JSON.stringify(value)));
    expect(savePeer).not.toHaveBeenCalled();
    const saved = await host.poll(caller, task, viewId, teardown[0].seq);
    await f.poll(saved);
    if (timing === 'unresponsive page') await vi.advanceTimersByTimeAsync(100);
    else await deliver(f.requests().find(request => request.message?.method === undefined && request.message?.id !== undefined)!);
    await closing;
    const reopened = await host.open(caller, task, 'card', {});
    const restored = await initialize(reopened.viewId);
    expect(load()(page(wrapper(), restored['cindy/view-state']), initial).get()).toEqual(expected);
  } finally {
    const resetting = host.reset();
    await vi.advanceTimersByTimeAsync(1_000);
    await resetting;
  }
});
