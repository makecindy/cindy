import { Script } from 'node:vm';
import { defaultTreeAdapter, parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { MCP_APP_RESOURCE_PRESENTED_SCRIPT } from '@cindy/maker-shared/mcp-apps';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MCP_APP_RETENTION_INTERACTION_SCRIPT, mcpAppDirectSandboxDocument } from '../sandboxBridge.js';

const resourceOrigin = 'cindy-mcp-app://view-view';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function fixture() {
  const handlers = new Map<string, (event: unknown) => void>();
  const frame = {
    setAttribute: vi.fn(), style: {}, src: '',
    contentWindow: { postMessage: vi.fn() },
  };
  const parent = { postMessage: vi.fn() };
  const pending: Array<(response: { ok: boolean; json(): Promise<unknown> }) => void> = [];
  const fetch = vi.fn<(url: string, input: { body: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>>(() => new Promise((resolve) => pending.push(resolve)));
  const window = { parent, addEventListener: (name: string, callback: (event: unknown) => void) =>
    handlers.set(name, callback) };
  const style = { colorScheme: 'light' };
  const document = { documentElement: { style }, createElement: () => frame, body: { appendChild: vi.fn() } };
  const html = mcpAppDirectSandboxDocument('cindy-mcp-app://view-view/resource', 'cindy-mcp-app://view/bridge');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const userActivation = { isActive: false };
  new Script(script).runInNewContext({ window, document, fetch, setTimeout, clearTimeout, performance, navigator: { userActivation } });
  return { handlers, parent, frame, fetch, pending, style, userActivation };
}

it('changes only the wrapper scheme on an exact theme message from its parent', () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const theme = { type: 'cindy:sandbox-color-scheme', scheme: 'dark' };
  for (const data of [{ ...theme, scheme: 'light dark' }, { ...theme, extra: true }, { scheme: 'dark' }])
    receive({ source: f.parent, data });
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: theme });
  expect(f.style.colorScheme).toBe('light');
  receive({ source: f.parent, data: theme });
  expect(f.style.colorScheme).toBe('dark');
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledOnce();
});

it('parks the trusted wrapper after delivering the hidden context and restarts only when its parent resumes it', async () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const control = (paused: boolean) => ({ type: 'cindy:sandbox-window-paused', paused });
  const context = (visible: boolean) => ({
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: {
      cindy: { region: 'global', window: { visible, focused: visible } },
    },
  });
  receive({ source: f.parent, data: control(true) });
  f.pending[0](Response.json([{ seq: 1, message: context(false) }]));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(context(false), resourceOrigin);
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: control(false) });
  receive({ source: f.parent, data: { ...control(false), extra: true } });
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', method: 'tools/list', id: 1 } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.parent.postMessage).toHaveBeenCalledWith({
    jsonrpc: '2.0', method: 'ui/notifications/sandbox-hidden-activity',
  }, '*');
  receive({ source: f.parent, data: control(false) });
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(f.fetch.mock.calls[1][1].body)).toEqual({ op: 'poll', after: 1 });
  f.pending[1](Response.json([{ seq: 2, message: context(true) }]));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(context(true), resourceOrigin);
});

function windowContext(visible: boolean, focused = visible) {
  return {
    jsonrpc: '2.0', method: 'ui/notifications/host-context-changed',
    params: { cindy: { window: { visible, focused } } },
  };
}

it.each(['parked', 'backoff', 'before empty batch', 'resume during backoff'])(
  'wakes immediately without overlapping polls when %s', async timing => {
    const f = fixture();
    const receive = f.handlers.get('message')!;
    const control = (paused: boolean) => receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused } });
    const close = () => receive({ source: f.parent, data: { type: 'cindy:sandbox-close-retained' } });
    if (timing === 'parked') {
      f.pending.shift()!(Response.json([{ seq: 1, message: windowContext(false) }]));
      await vi.advanceTimersByTimeAsync(0);
    }
    control(true);
    const pollsBeforeWake = timing === 'parked' ? 2 : 1;
    if (timing !== 'before empty batch') {
      f.pending.shift()!(Response.json([]));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(timing === 'parked' ? 0 : 1);
    }
    expect(f.fetch).toHaveBeenCalledTimes(pollsBeforeWake);
    if (timing === 'resume during backoff') control(false);
    else close();
    if (timing === 'before empty batch') {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.fetch).toHaveBeenCalledOnce();
      f.pending.shift()!(Response.json([]));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.fetch).toHaveBeenCalledTimes(pollsBeforeWake + 1);
    expect(JSON.parse(f.fetch.mock.calls[pollsBeforeWake][1].body)).toEqual({ op: 'poll', after: timing === 'parked' ? 1 : 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.fetch).toHaveBeenCalledTimes(pollsBeforeWake + 1);
  },
);

it.each(['parked', 'backoff'])('clears a %s poll wait if an in-flight RPC fails', async wait => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const pause = (paused: boolean) => receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused } });
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', method: 'tools/list', id: 1 } });
  pause(true);
  f.pending[0](Response.json(wait === 'parked' ? [{ seq: 1, message: windowContext(false) }] : []));
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(wait === 'parked' ? 0 : 1);
  f.pending[1](new Response(null, { status: 500 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(f.parent.postMessage).toHaveBeenLastCalledWith({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
  pause(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it.each(['close', 'resume'])('keeps pause authority with the parent until %s', async command => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const control = (paused: boolean) => receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused } });
  const fromPage = (data: object) => receive({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  const visible = windowContext(true);
  const hidden = windowContext(false);
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  const request = { jsonrpc: '2.0', method: 'tools/list', id: 42 };
  control(true);
  f.pending[0](Response.json([
    { seq: 1, message: windowContext(true, false) },
    { seq: 2, message: visible },
    ...(command === 'close' ? [{ seq: 3, message: hidden }] : []),
    { seq: 4, message: teardown },
  ]));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage.mock.calls).toEqual(command === 'close' ? [[hidden, resourceOrigin]] : []);
  if (command === 'close') {
    fromPage(request);
    expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
      jsonrpc: '2.0', id: 42, error: { code: -32000, message: 'MCP_APP_VIEW_UNAVAILABLE' },
    }, resourceOrigin);
    receive({ source: f.parent, data: { type: 'cindy:sandbox-close-retained' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith(teardown, resourceOrigin);
    expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(visible, resourceOrigin);
    expect(JSON.parse(f.fetch.mock.calls[1][1].body)).toEqual({ op: 'poll', after: 4 });
  } else {
    expect(f.parent.postMessage).not.toHaveBeenCalled();
    const reply = { jsonrpc: '2.0', id: teardown.id, result: {} };
    control(false);
    expect(f.frame.contentWindow.postMessage.mock.calls).toEqual([[visible, resourceOrigin], [teardown, resourceOrigin]]);
    expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(visible, '*');
    fromPage(reply);
    fromPage(request);
    const forwarded = f.fetch.mock.calls.map(([, input]) => JSON.parse(input.body))
      .filter(input => input.op === 'message').map(input => input.message);
    expect(forwarded).toEqual([reply, request]);
  }
});

it.each([
  { patch: { cindy: { window: { focused: false } } }, expectedTheme: 'dark', flush: false },
  { patch: windowContext(false).params, expectedTheme: 'dark', flush: true },
  { patch: { theme: 'light' }, expectedTheme: 'light', flush: false },
])('merges paused context patches in order (theme=$expectedTheme, flush=$flush)', async ({ patch, expectedTheme, flush }) => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const pause = (paused: boolean) => receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused } });
  const visible = windowContext(true);
  const first = { ...visible, params: { ...visible.params, theme: 'dark' } };
  const second = { ...visible, params: patch };
  const merged = { ...visible, params: { ...first.params, ...patch, theme: expectedTheme } };
  pause(true);
  f.pending.shift()!(Response.json([{ seq: 1, message: first }]));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  pause(true);
  f.pending.shift()!(Response.json([{ seq: 2, message: second }]));
  await vi.advanceTimersByTimeAsync(0);
  if (flush) expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(merged, resourceOrigin);
  else expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  pause(false);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(merged, resourceOrigin);
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(merged, '*');
});

it('drops an in-flight batch from the previous document after the frame initializes again', async () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const fromPage = (method: string) => receive({
    source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', method },
  });
  fromPage('ui/notifications/initialized');
  f.pending[1](Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  fromPage('ui/initialize');
  const fresh = windowContext(false);
  f.pending[0](Response.json([
    { seq: 1, generation: 0, message: windowContext(true) },
    { seq: 2, generation: 0, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 40 } },
    { seq: 3, generation: 1, message: fresh },
  ]));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(fresh, resourceOrigin);
});

it('drops deferred context and teardown when the Host connection fails', async () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const pause = (paused: boolean) => receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused } });
  pause(true);
  f.pending.shift()!(Response.json([
    { seq: 1, message: windowContext(true) },
    { seq: 2, message: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41 } },
  ]));
  await vi.advanceTimersByTimeAsync(0);
  f.pending.shift()!(new Response(null, { status: 500 }));
  await vi.advanceTimersByTimeAsync(0);
  pause(false);
  receive({ source: f.parent, data: { type: 'cindy:sandbox-close-retained' } });
  expect(vi.getTimerCount()).toBe(0);
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it.each(['close first', 'teardown first', 'ordinary close after resume'])('relays teardown and one final save with %s', async order => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const origin = 'cindy-mcp-app://view-view';
  const fromPage = (data: object, sourceOrigin = origin) => receive({
    source: f.frame.contentWindow, origin: sourceOrigin, data,
  });
  const close = { type: 'cindy:sandbox-close-retained' };
  receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused: true } });
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41, params: {} };
  const otherReply = { jsonrpc: '2.0', id: 17, result: 'unrelated' };
  const hidden = windowContext(false);
  const deliver = async (events: unknown[]) => {
    f.pending.shift()!(Response.json(events));
    await vi.advanceTimersByTimeAsync(0);
  };
  if (order !== 'close first') {
    await deliver([
      { seq: 1, generation: 1, message: { ...teardown, id: 99 } },
      { seq: 2, message: hidden },
      ...(order === 'ordinary close after resume' ? [{ seq: 3, message: windowContext(true) }] : []),
      { seq: 4, generation: 0, message: teardown },
      { seq: 5, generation: 0, message: teardown },
    ]);
    expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(hidden, origin);
  } else {
    await deliver([{ seq: 1, message: hidden }]);
  }
  fromPage(close);
  receive({ source: {}, origin, data: close });
  receive({ source: f.parent, data: { ...close, extra: true } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch).toHaveBeenCalledTimes(order === 'ordinary close after resume' ? 2 : 1);
  receive({ source: f.parent, data: close });
  receive({ source: f.parent, data: close });
  await vi.advanceTimersByTimeAsync(0);
  if (order === 'close first') {
    await deliver([
      { seq: 6, message: teardown },
      { seq: 7, message: otherReply },
      { seq: 8, message: teardown },
    ]);
  } else {
    expect(f.frame.contentWindow.postMessage.mock.calls).toEqual([[hidden, origin], [teardown, origin]]);
    await deliver([{ seq: 8, message: otherReply }]);
  }
  expect(f.frame.contentWindow.postMessage.mock.calls).toEqual([[hidden, origin], [teardown, origin]]);
  const save = { jsonrpc: '2.0', method: 'cindy/view-state/set', id: 42, params: { state: { draft: 'last' } } };
  fromPage({ jsonrpc: '2.0', method: 'tools/call', id: 17, params: {} });
  fromPage({ jsonrpc: '2.0', id: 17, result: {} });
  fromPage({ ...save, id: 90 }, 'null');
  expect(f.fetch.mock.calls.map(([, request]) => JSON.parse(request.body).op)).toEqual(['poll', 'poll', 'poll']);
  fromPage(save);
  fromPage({ ...save, id: 43 });
  const saveReply = { jsonrpc: '2.0', id: 42, result: {} };
  await deliver([{ seq: 9, message: saveReply }]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith(saveReply, origin);
  const reply = { jsonrpc: '2.0', id: 41, result: {} };
  fromPage(reply);
  fromPage(reply);
  const forwarded = f.fetch.mock.calls.map(([, request]) => JSON.parse(request.body))
    .filter(input => input.op === 'message').map(input => input.message);
  expect(forwarded).toEqual([save, reply]);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports a loaded resource only from its own resource window and origin', () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const data = { type: 'cindy:resource-presented' };
  const origin = 'cindy-mcp-app://view-view';
  receive({ source: f.parent, origin, data });
  receive({ source: f.frame.contentWindow, origin: 'null', data });
  receive({ source: f.frame.contentWindow, origin, data: {
    jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded',
  } });
  const callbacks = new Map<string, () => void>();
  const script = parseFragment(MCP_APP_RESOURCE_PRESENTED_SCRIPT).childNodes
    .find((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'script');
  if (!script) throw new Error('Missing resource-presented script');
  const resource = script.childNodes.filter(defaultTreeAdapter.isTextNode)
    .map(defaultTreeAdapter.getTextNodeContent).join('');
  new Script(resource).runInNewContext({
    window: { addEventListener: (name: string, callback: () => void) => callbacks.set(name, callback) },
    parent: { postMessage: (payload: unknown) => receive({ source: f.frame.contentWindow, origin, data: payload }) },
  });
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  callbacks.get('load')!();
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith({
    jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-loaded',
  }, '*');
  expect(f.fetch).toHaveBeenCalledOnce();
});

it('reports interaction from the visible resource with browser activation without issuing a bridge request', () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const resourceWindow = f.frame.contentWindow;
  const origin = 'cindy-mcp-app://view-view';
  const data = { type: 'cindy:resource-interaction' };
  receive({ source: resourceWindow, origin, data });
  f.userActivation.isActive = true;
  receive({ source: {}, origin, data });
  receive({ source: resourceWindow, origin: 'null', data });
  const script = parseFragment(MCP_APP_RETENTION_INTERACTION_SCRIPT).childNodes
    .find((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'script');
  if (!script) throw new Error('Missing retention interaction script');
  const callbacks = new Map<string, (event: { isTrusted: boolean }) => void>();
  new Script(script.childNodes.filter(defaultTreeAdapter.isTextNode).map(defaultTreeAdapter.getTextNodeContent).join(''))
    .runInNewContext({
      addEventListener: (name: string, callback: (event: { isTrusted: boolean }) => void) => callbacks.set(name, callback),
      parent: { postMessage: (payload: unknown) => receive({ source: resourceWindow, origin, data: payload }) },
    });
  callbacks.get('pointerup')!({ isTrusted: false });
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  callbacks.get('pointerup')!({ isTrusted: true });
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith({
    jsonrpc: '2.0', method: 'ui/notifications/sandbox-interaction',
  }, '*');
  receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused: true } });
  callbacks.get('keydown')!({ isTrusted: true });
  expect(f.parent.postMessage).toHaveBeenCalledOnce();
  expect(f.fetch).toHaveBeenCalledOnce();
});

it('ignores forged App requests and Host responses from the Renderer, relaying only the inner window', () => {
  const f = fixture();
  expect(f.frame.setAttribute).toHaveBeenCalledWith('sandbox', 'allow-scripts allow-same-origin allow-forms');
  const receive = f.handlers.get('message')!;
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'credentialed-tool' } };
  receive({ source: f.parent, data: call });
  receive({ source: f.parent, data: { jsonrpc: '2.0', id: 2, result: { forged: true } } });
  expect(f.fetch).toHaveBeenCalledOnce();
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: call });
  expect(f.fetch).toHaveBeenCalledTimes(2);
  expect(f.fetch.mock.calls[1][0]).toBe('cindy-mcp-app://view/bridge');
  expect(JSON.parse(f.fetch.mock.calls[1][1].body))
    .toEqual({ op: 'message', message: call });
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-escape' } });
  expect(f.parent.postMessage).not.toHaveBeenCalled();
});
it('forwards links only from the mounted resource origin without restricting the link destination', () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const send = (origin: string, url: string) => receive({
    source: f.frame.contentWindow, origin,
    data: { jsonrpc: '2.0', id: 1, method: 'ui/open-link', params: { url } },
  });
  const url = 'cindy://session/target';
  send('https://different.invalid', url);
  expect(f.fetch).toHaveBeenCalledOnce();
  send('cindy-mcp-app://view-view', url);
  send('https://different.invalid', 'https://example.invalid');
  expect(f.fetch).toHaveBeenCalledTimes(2);
  send(resourceOrigin, 'https://example.invalid');
  expect(f.fetch.mock.calls.slice(1).map(([, request]) => JSON.parse(request.body).message.params.url))
    .toEqual([url, 'https://example.invalid']);
});
it.each(['MCP_PLUGIN_UNAVAILABLE', 'MCP_APP_SERVER_CHANGED'])('preserves %s from an outstanding sandbox poll', async code => {
  const f = fixture();
  f.pending[0](Response.json({ code }, { status: 410 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.parent.postMessage).toHaveBeenCalledWith({
    jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed', params: { code },
  }, '*');
});
it('gives the UI only display state while keeping Host results on the direct App transport', async () => {
  const f = fixture();
  const result = { jsonrpc: '2.0', id: 1, result: { private: 'tool-result' } };
  const size = { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 420 } };
  f.pending[0]({ ok: true, json: async () => [{ seq: 1, message: result }, { seq: 2, message: size }] });
  for (let index = 0; index < 8; index++) await Promise.resolve();
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(result, resourceOrigin);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(size, resourceOrigin);
  expect(f.parent.postMessage).toHaveBeenCalledWith(size, '*');
  expect(f.parent.postMessage).toHaveBeenCalledOnce();
});
it('changes Renderer display state only from the Host poll, never from the App', async () => {
  const f = fixture();
  const context = { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed',
    params: { displayMode: 'fullscreen', theme: 'dark' } };
  f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data: context });
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  f.pending[0]({ ok: true, json: async () => [{ seq: 1, message: context }] });
  for (let index = 0; index < 8; index++) await Promise.resolve();
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(context, '*');
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(context, resourceOrigin);
});
it('still relays App readiness and size notifications to the Renderer and Host', async () => {
  const f = fixture();
  const messages = [
    { jsonrpc: '2.0', method: 'ui/notifications/initialized' },
    { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 420 } },
  ];
  for (const message of messages) {
    f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data: message });
    expect(f.parent.postMessage).toHaveBeenCalledWith(message, '*');
    if (message.method === 'ui/notifications/initialized') {
      f.pending[1]({ ok: true, json: async () => ({}) });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(JSON.parse(f.fetch.mock.calls.at(-1)![1].body)).toEqual({ op: 'message', message });
  }
  expect(f.parent.postMessage).toHaveBeenCalledTimes(2);
});
it('emits host-owned handshake and result markers, while rejecting page-forged markers', async () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} } });
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { jsonrpc: '2.0', method: 'ui/notifications/sandbox-handshake-started' }, '*');
  f.parent.postMessage.mockClear();
  receive({ source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-result-delivered' } });
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  f.pending[0]({ ok: true, json: async () => [{ seq: 1, message: {
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { private: true } },
  } }] });
  for (let index = 0; index < 8; index++) await Promise.resolve();
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { jsonrpc: '2.0', method: 'ui/notifications/sandbox-result-delivered' }, '*');
});

it.each(['result', 'error'])('tracks one startup tool through its matching Host %s', async outcome => {
  const f = fixture();
  const receive = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  const method = 'ui/notifications/sandbox-initial-tool-active';
  const activity = () => f.parent.postMessage.mock.calls.map(([m]) => m)
    .filter(m => m.method === method);
  const call = { jsonrpc: '2.0', method: 'tools/call', id: 37, params: { name: 'private' } };
  receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  f.pending[1](Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  if (outcome === 'error') receive(call);
  f.pending[0](Response.json([{ seq: 1, generation: 0, message: { jsonrpc: '2.0', method: 'ui/notifications/tool-result' } }]));
  await vi.advanceTimersByTimeAsync(0);
  if (outcome === 'result') receive(call);
  expect(activity()).toEqual([{ jsonrpc: '2.0', method, params: { active: true } }]);
  const ops = f.fetch.mock.calls.map(([, input]) => JSON.parse(input.body));
  f.pending[ops.findIndex(op => op.message?.id === 37)](Response.json({}));
  receive({ jsonrpc: '2.0', method, params: { active: false } });
  receive({ jsonrpc: '2.0', id: 37, result: {} });
  const poll = ops.findIndex(op => op.op === 'poll' && op.after === 1);
  f.pending[poll](Response.json([{ seq: 2, generation: 1, message: { jsonrpc: '2.0', id: 37, result: {} } },
    { seq: 3, generation: 0, message: { jsonrpc: '2.0', id: 99, result: {} } }]));
  await vi.advanceTimersByTimeAsync(0);
  expect(activity()).toHaveLength(1);
  const nextPoll = f.fetch.mock.calls.findIndex(([, i]) => JSON.parse(i.body).after === 3);
  f.pending[nextPoll](Response.json([{ seq: 4, generation: 0, message: { jsonrpc: '2.0', id: 37, [outcome]: {} } }]));
  await vi.advanceTimersByTimeAsync(0);
  receive({ ...call, id: 38 });
  expect(activity()).toEqual([true, false].map(active => ({ jsonrpc: '2.0', method, params: { active } })));
});

it('clears initial tool activity on reinitialize and ignores later user tools', async () => {
  const f = fixture();
  const receive = (method: string, id?: number) => f.handlers.get('message')!({
    source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', method, id },
  });
  const pollResult = (after: number, generation: number) => {
    const i = f.fetch.mock.calls.findIndex(([, input]) => JSON.parse(input.body).after === after);
    f.pending[i](Response.json([{ seq: after + 1, generation, message: {
      jsonrpc: '2.0', method: 'ui/notifications/tool-result',
    } }]));
  };
  receive('ui/notifications/initialized');
  f.pending[1](Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  pollResult(0, 0);
  await vi.advanceTimersByTimeAsync(0);
  receive('tools/call', 37);
  receive('ui/initialize', 38);
  f.pending.at(-1)!(Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  receive('ui/notifications/initialized');
  f.pending.at(-1)!(Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  pollResult(1, 1);
  await vi.advanceTimersByTimeAsync(501);
  receive('tools/call', 37);
  expect(f.parent.postMessage.mock.calls.map(([m]) => m)
    .filter(m => m.method === 'ui/notifications/sandbox-initial-tool-active').map(m => m.params.active))
    .toEqual([true, false]);
});

it('drops in-flight old-document replies before posting to the new frame', async () => {
  const f = fixture();
  const receive = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  receive({ jsonrpc: '2.0', id: 70, method: 'ui/initialize', params: {} });
  const old = { jsonrpc: '2.0', id: 70, error: { code: -1, message: 'old document' } };
  const current = { jsonrpc: '2.0', id: 70, result: { protocolVersion: '2026-01-26' } };
  f.pending[0]({ ok: true, json: async () => [
    { seq: 1, generation: 0, message: old }, { seq: 2, generation: 1, message: current },
  ] });
  for (let index = 0; index < 8; index++) await Promise.resolve();
  expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(old, resourceOrigin);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(current, resourceOrigin);
});

it('bounds replacement initialization without extending the deadline for retries', () => {
  const f = fixture();
  const receive = (method: string) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin,
    data: { jsonrpc: '2.0', method, ...(method === 'ui/initialize' ? { id: 1, params: {} } : {}) } });
  receive('ui/notifications/initialized');
  f.parent.postMessage.mockClear();
  receive('ui/initialize');
  f.parent.postMessage.mockClear();
  vi.advanceTimersByTime(44_000);
  receive('ui/initialize');
  f.parent.postMessage.mockClear();
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
});
it('clears a ready replacement deadline and gives the next document a fresh one', () => {
  const f = fixture();
  const receive = (method: string) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin,
    data: { jsonrpc: '2.0', method, ...(method === 'ui/initialize' ? { id: 1, params: {} } : {}) } });
  receive('ui/notifications/initialized');
  receive('ui/initialize');
  vi.advanceTimersByTime(44_000);
  receive('ui/notifications/initialized');
  receive('ui/initialize');
  f.parent.postMessage.mockClear();
  vi.advanceTimersByTime(1_000);
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  vi.advanceTimersByTime(44_000);
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
});

it('orders handshake fetches without blocking on outstanding tools', async () => {
  const f = fixture();
  const receive = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  let initialized = false;
  let acknowledge!: () => void;
  const current = { jsonrpc: '2.0', id: 72, result: { protocolVersion: '2026-01-26' } };
  f.fetch.mockImplementation(async (_url, input) => {
    const { message } = JSON.parse(input.body);
    if (message?.method === 'ui/notifications/initialized')
      return new Promise(resolve => { acknowledge = () => {
        initialized = true; resolve({ ok: true, json: async () => ({}) });
      }; });
    if (message?.method === 'ui/initialize') {
      f.pending[0]({ ok: true, json: async () => [
        { seq: 1, generation: initialized ? 1 : 0, message: current },
      ] });
      return { ok: true, json: async () => ({}) };
    }
    return new Promise(() => {});
  });
  receive({ jsonrpc: '2.0', id: 50, method: 'tools/call' });
  receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  receive({ jsonrpc: '2.0', id: 51, method: 'tools/call' });
  receive({ jsonrpc: '2.0', id: 72, method: 'ui/initialize' });
  acknowledge();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(current, resourceOrigin);
  expect(f.fetch.mock.calls.some(([, input]) => JSON.parse(input.body).message?.id === 51)).toBe(false);
});
it('reports one sandbox failure and stops messages queued behind a failed handshake', async () => {
  const f = fixture();
  const receive = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  receive({ jsonrpc: '2.0', id: 73, method: 'ui/initialize' });
  receive({ jsonrpc: '2.0', id: 74, method: 'tools/call' });
  f.parent.postMessage.mockClear();
  f.pending[1]({ ok: false, json: async () => ({}) });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith(
    { jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed' }, '*');
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it('delivers replacement replies from a Host without generation fields', async () => {
  const f = fixture();
  const receive = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  receive({ jsonrpc: '2.0', id: 75, method: 'ui/initialize' });
  const current = { jsonrpc: '2.0', id: 75, result: {} };
  f.pending[0]({ ok: true, json: async () => [{ seq: 1, message: current }] });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledWith(current, resourceOrigin);
});

it('does not report an old link result after document replacement', async () => {
  const f = fixture();
  f.pending[0]({ ok: true, json: async () => [
    { seq: 1, generation: 0, openLink: { id: 'link', url: 'https://example.org/' } },
  ] });
  await vi.advanceTimersByTimeAsync(0);
  const receive = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  receive({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  receive({ jsonrpc: '2.0', id: 77, method: 'ui/initialize' });
  f.pending[1]({ ok: true, json: async () => ({}) });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.fetch.mock.calls.some(([, input]) => JSON.parse(input.body).op === 'link-result')).toBe(false);
});

it('only relays pet motion to the initialized resource and accepts finite positions from that origin', () => {
  const { handlers, parent, frame } = fixture();
  const receive = handlers.get('message')!;
  const origin = 'cindy-mcp-app://view-view';
  const data = { type: 'cindy:composer-pet', event: { kind: 'tap' } };
  const position = { type: 'cindy:pet-position', left: 50, lift: 20 };
  const hide = { type: 'cindy:pet-visibility', visible: false };
  receive({ source: frame.contentWindow, origin, data: hide });
  expect(parent.postMessage).not.toHaveBeenCalled();
  const source = frame.contentWindow;
  receive({ source: parent, data });
  expect(source.postMessage).not.toHaveBeenCalled();
  receive({ source, origin, data: { jsonrpc: '2.0', method: 'ui/notifications/initialized' } });
  parent.postMessage.mockClear();
  receive({ source: parent, data });
  expect(source.postMessage).toHaveBeenCalledWith(data, origin);
  receive({ source, origin: 'null', data: position });
  receive({ source, origin, data: { ...position, lift: Infinity } });
  receive({ source: {}, origin, data: position });
  expect(parent.postMessage).not.toHaveBeenCalled();
  receive({ source, origin, data: { ...position, extra: 'ignored' } });
  expect(parent.postMessage).toHaveBeenCalledWith(position, '*');
  receive({ source, origin, data: { ...position, settled: true } });
  expect(parent.postMessage).toHaveBeenLastCalledWith({ ...position, settled: true }, '*');
  parent.postMessage.mockClear();
  receive({ source, origin: 'null', data: hide });
  receive({ source, origin, data: { ...hide, visible: 0 } });
  receive({ source: {}, origin, data: hide });
  expect(parent.postMessage).not.toHaveBeenCalled();
  receive({ source, origin, data: { ...hide, extra: 'ignored' } });
  expect(parent.postMessage).toHaveBeenCalledWith(hide, '*');
});

it('delivers the direct wrapper notifications in order without letting the App forge wrapper state', async () => {
  const f = fixture();
  const origin = 'cindy-mcp-app://view-view';
  const receive = f.handlers.get('message')!;
  const app = (data: object) => receive({ source: f.frame.contentWindow, origin, data });
  const rpc = (method: string, params?: object): object =>
    ({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  const initialized = rpc('ui/notifications/initialized');
  const context = rpc('ui/notifications/host-context-changed', { displayMode: 'fullscreen' });
  const size = rpc('ui/notifications/size-changed', { height: 398 });
  const loaded = rpc('ui/notifications/sandbox-resource-loaded');
  const handshake = rpc('ui/notifications/sandbox-handshake-started');
  const result = rpc('ui/notifications/sandbox-result-delivered');
  const toolActive = rpc('ui/notifications/sandbox-initial-tool-active', { active: true });
  const interaction = rpc('ui/notifications/sandbox-interaction');
  const escape = rpc('ui/notifications/sandbox-escape', {});
  const hidden = rpc('ui/notifications/sandbox-hidden-activity');
  const failed = rpc('ui/notifications/sandbox-failed', { code: 'MCP_PLUGIN_UNAVAILABLE' });
  for (const data of [initialized, context, size, loaded, handshake, result, toolActive, interaction, escape, hidden, failed]) {
    receive({ source: {}, origin, data });
  }
  for (const message of [loaded, handshake, result, toolActive, interaction, hidden, failed]) {
    app(message);
  }
  expect(f.parent.postMessage).not.toHaveBeenCalled();
  expect(f.fetch).toHaveBeenCalledOnce();

  app({ type: 'cindy:resource-presented' });
  app({ ...rpc('ui/initialize'), id: 1 });
  app(initialized);
  f.pending[1](Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  f.pending[2](Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  f.pending[0](Response.json([
    { seq: 1, generation: 0, message: context },
    { seq: 2, generation: 0, message: rpc('ui/notifications/tool-result', { value: 'only sent to App' }) },
  ]));
  await vi.advanceTimersByTimeAsync(0);

  app({ ...rpc('tools/call'), id: 37 });
  app(size);
  f.userActivation.isActive = true;
  app({ type: 'cindy:resource-interaction' });
  const keydown = f.handlers.get('keydown')!;
  keydown({ key: 'Escape', isComposing: true });
  keydown({ key: 'Escape', isComposing: false });

  receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused: true } });
  app({ ...rpc('tools/call'), id: 38 });
  app({ ...rpc('tools/call'), id: 39 });
  const pollAtTwo = f.fetch.mock.calls.findIndex(([, input]) => JSON.parse(input.body).after === 2);
  f.pending[pollAtTwo](Response.json({ code: 'MCP_PLUGIN_UNAVAILABLE' }, { status: 410 }));
  await vi.advanceTimersByTimeAsync(0);

  expect(f.parent.postMessage.mock.calls).toEqual(
    [loaded, handshake, initialized, context, result, toolActive, size, interaction, escape, hidden, failed]
      .map(message => [message, '*']),
  );
  expect(f.fetch.mock.calls.filter(([, input]) => [38, 39].includes(JSON.parse(input.body).message?.id))).toEqual([]);
});

it('hands the page a refusal that came back with its message and keeps the card running', async () => {
  const f = fixture();
  const reply = { jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } };
  f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data: { jsonrpc: '2.0', id: 7, method: 'tools/call' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(f.fetch.mock.calls[1][1].body)).toMatchObject({ op: 'message' });
  f.pending[1](Response.json({ reply }));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(reply, resourceOrigin);
  expect(f.parent.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'ui/notifications/sandbox-failed' }), '*');
});

it('drops a late refusal for a page that reloaded or a card that stopped', async () => {
  const reply = { jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } };
  const initialize = { jsonrpc: '2.0', id: 1, method: 'ui/initialize' };
  for (const end of ['reload', 'stop']) {
    const f = fixture();
    const page = (data: unknown) => f.handlers.get('message')!({ source: f.frame.contentWindow, origin: resourceOrigin, data });
    const answer = async (index: number, body: unknown) => { f.pending[index](Response.json(body)); await vi.advanceTimersByTimeAsync(0); };
    page(initialize); await vi.advanceTimersByTimeAsync(0); await answer(1, {});
    page({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }); await vi.advanceTimersByTimeAsync(0); await answer(2, {});
    page({ jsonrpc: '2.0', id: 7, method: 'tools/call' }); await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(f.fetch.mock.calls[3][1].body).message.id).toBe(7);
    if (end === 'reload') page(initialize);
    else f.pending[0]({ ok: false, json: async () => ({}) });
    await vi.advanceTimersByTimeAsync(0);
    await answer(3, { reply });
    expect(f.frame.contentWindow.postMessage).not.toHaveBeenCalledWith(reply, resourceOrigin);
  }
});

it('requires fresh user activation for each ui/message and clears the grant on pause, reload, or timeout', async () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const page = (data: unknown) => receive({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  const sendMessage = (id: number) => ({
    jsonrpc: '2.0', id, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: `msg-${id}` }] },
  });
  const forwarded = () => f.fetch.mock.calls
    .map(([, input]) => JSON.parse(input.body))
    .filter((input: { op?: string }) => input.op === 'message')
    .map((input: { message?: { id?: number; method?: string } }) => input.message);

  page(sendMessage(1));
  expect(forwarded()).toEqual([]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, resourceOrigin);

  f.userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 2, method: 'ui/update-model-context', params: {} });
  f.userActivation.isActive = false;
  page(sendMessage(3));
  page(sendMessage(4));
  expect(forwarded().map(m => m?.id)).toEqual([2, 3]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 4, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, resourceOrigin);

  f.userActivation.isActive = true;
  page({ type: 'cindy:resource-interaction' });
  f.userActivation.isActive = false;
  vi.advanceTimersByTime(10_001);
  page(sendMessage(5));
  expect(forwarded().map(m => m?.id)).toEqual([2, 3]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, resourceOrigin);

  f.userActivation.isActive = true;
  page({ type: 'cindy:resource-interaction' });
  f.userActivation.isActive = false;
  receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused: true } });
  receive({ source: f.parent, data: { type: 'cindy:sandbox-window-paused', paused: false } });
  page(sendMessage(6));
  expect(forwarded().map(m => m?.id)).toEqual([2, 3]);

  f.userActivation.isActive = true;
  page({ type: 'cindy:resource-interaction' });
  f.userActivation.isActive = false;
  page({ jsonrpc: '2.0', id: 7, method: 'ui/initialize', params: {} });
  f.pending.at(-1)!(Response.json({}));
  await vi.advanceTimersByTimeAsync(0);
  page(sendMessage(8));
  expect(forwarded().map(m => m?.id)).toEqual([2, 3, 7]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 8, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, resourceOrigin);

  f.userActivation.isActive = true;
  page({ type: 'cindy:resource-interaction' });
  page(sendMessage(9));
  page(sendMessage(10));
  await vi.advanceTimersByTimeAsync(0);
  expect(forwarded().map(m => m?.id)).toEqual([2, 3, 7, 9]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 10, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, resourceOrigin);
  page({ type: 'cindy:resource-interaction' });
  page(sendMessage(11));
  await vi.advanceTimersByTimeAsync(0);
  expect(forwarded().map(m => m?.id)).toEqual([2, 3, 7, 9, 11]);
  f.userActivation.isActive = false;
});

it('renews an expired fallback grant on the next user activation without an explicit interaction reporter', () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const page = (data: unknown) => receive({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  const forwarded = () => f.fetch.mock.calls
    .map(([, input]) => JSON.parse(input.body))
    .filter((input: { op?: string }) => input.op === 'message')
    .map((input: { message?: { id?: number } }) => input.message?.id);

  f.userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 1, method: 'ui/update-model-context', params: {} });
  f.userActivation.isActive = false;
  vi.advanceTimersByTime(10_001);

  page({ jsonrpc: '2.0', id: 2, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'stale' }] } });
  expect(forwarded()).toEqual([1]);
  expect(f.frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, resourceOrigin);

  f.userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 3, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'fresh' }] } });
  expect(forwarded()).toEqual([1, 3]);
});

it('captures pointerdown and renews expired grants after an earlier explicit interaction', () => {
  const f = fixture();
  const receive = f.handlers.get('message')!;
  const page = (data: unknown) => receive({ source: f.frame.contentWindow, origin: resourceOrigin, data });
  const forwarded = () => f.fetch.mock.calls
    .map(([, input]) => JSON.parse(input.body))
    .filter((input: { op?: string }) => input.op === 'message')
    .map((input: { message?: { id?: number } }) => input.message?.id);

  const script = parseFragment(MCP_APP_RETENTION_INTERACTION_SCRIPT).childNodes
    .find((node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'script');
  if (!script) throw new Error('Missing retention interaction script');
  const callbacks = new Map<string, (event: { isTrusted: boolean }) => void>();
  new Script(script.childNodes.filter(defaultTreeAdapter.isTextNode).map(defaultTreeAdapter.getTextNodeContent).join(''))
    .runInNewContext({
      addEventListener: (name: string, callback: (event: { isTrusted: boolean }) => void) => callbacks.set(name, callback),
      parent: { postMessage: (payload: unknown) => page(payload) },
    });

  f.userActivation.isActive = true;
  callbacks.get('pointerdown')!({ isTrusted: true });
  page({ jsonrpc: '2.0', id: 1, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'down' }] } });
  expect(forwarded()).toEqual([1]);

  f.userActivation.isActive = false;
  vi.advanceTimersByTime(10_001);
  f.userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 2, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: 'after-expiry' }] } });
  expect(forwarded()).toEqual([1, 2]);
});
