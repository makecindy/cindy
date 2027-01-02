import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { McpAppSandboxView } from '../../../shared/mcpApps.js';

const state = vi.hoisted(() => ({
  next: 0,
  mounts: new Map<string, { caller: string; frame: (raw: unknown) => Promise<unknown>; dispose: () => void; assets?: { read(path: string, request: Request): Promise<Response> }; files?: true }>(),
  readFile: undefined as undefined | ((id: string, token: string, request: Request) => Promise<Response>),
  cleared: 0,
  windows: new Map<number, { send: ReturnType<typeof vi.fn> }>(),
  listeners: new Map<string, () => void>(),
  focused: true,
  save: vi.fn(),
}));
vi.mock('electron', () => ({ dialog: { showSaveDialog: state.save }, shell: { openExternal: vi.fn(async () => {}) } }));
vi.mock('../pluginWindowContext.desktop.js', () => {
  const idOf = (caller: string) => Number(caller.slice('renderer:'.length));
  return {
    pluginViewControllerId: idOf,
    pluginViewController: (caller: string) => state.windows.get(idOf(caller)),
    pluginViewControllerWindow: (caller: string) => state.windows.has(idOf(caller)) ? { id: idOf(caller) } : undefined,
    localPluginEnvironment: (caller: string) => ({
      read: () => ({ region: 'global', window: { visible: true, focused: state.focused } }),
      subscribe(changed: () => void) { state.listeners.set(caller, changed); return () => { state.listeners.delete(caller); }; },
    }),
  };
});
vi.mock('../../deepLink.js', () => ({
  getDeepLinkMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 1 } }),
  openMainWindowSession: vi.fn(), openMainWindowChatMessage: vi.fn(), openMainWindowSettingsNavigation: vi.fn(),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: () => ({}) }));
vi.mock('../sandboxProtocol.js', () => ({
  assertMcpAppCarrierLive() {},
  setMcpAppDocumentOwner() {}, setMcpAppFileReader(read: NonNullable<typeof state.readFile>) { state.readFile = read; }, setMcpAppCallerCleanup() {},
  clearMcpAppDocuments() {
    state.cleared += 1;
    for (const [id, entry] of [...state.mounts]) { state.mounts.delete(id); entry.dispose(); }
  },
  mountRemoteAppDocument(_document: unknown, caller: string, invoke: (raw: unknown, assertDisplayCurrent: () => void) => Promise<unknown>, dispose: () => void,
    _context: unknown, assets: undefined | { read(path: string, request: Request): Promise<Response> }, _display: unknown, files?: true) {
    const id = `local-${++state.next}`;
    state.mounts.set(id, { caller, frame: raw => invoke(raw, () => {}), dispose, assets, files });
    return id;
  },
  assertMcpAppDocumentCaller(id: string, caller: string) { if (state.mounts.get(id)?.caller !== caller) throw new Error('MCP_APP_VIEW_UNAVAILABLE'); },
  unmountRemoteAppDocument(id: string, caller: string) {
    const entry = state.mounts.get(id);
    if (entry?.caller !== caller) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    state.mounts.delete(id); entry.dispose();
  },
}));
import { markRsbWindowWebContentsId } from '../../right-sidebar-window/registry.js';
import { createHostPluginViews } from '../hostPluginViews.js';

type Sent = { action: string; sessionId: string | null; input: Record<string, unknown>; sideWindow: boolean; environment: { window: { focused: boolean } }; document: string };

function fixture() {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  let current: typeof owner | null = owner;
  let abort = new AbortController();
  let stream = { instance: 'host', id: 'stream-1', owner, signal: abort.signal };
  const sent: Sent[] = [];
  const reply = vi.fn(async (request: Sent): Promise<unknown> => {
    if (request.action.startsWith('open')) return { viewId: `host-${request.input.openId}`, html: '<p>card</p>', csp: '', prefersBorder: true };
    return request.action === 'poll' ? [] : {};
  });
  const views = createHostPluginViews({
    readStream: () => stream as never, readOwner: () => current,
    invoke: async (request, document) => {
      const entry = { ...request, document: document.id } as unknown as Sent;
      sent.push(entry);
      return reply(entry);
    },
  });
  const documents = new Map<number, { id: string; abort: AbortController }>();
  function open(id: number) {
    documents.get(id)?.abort.abort();
    documents.set(id, { id: `document-${id}-${Math.random()}`, abort: new AbortController() });
    if (!state.windows.has(id)) state.windows.set(id, { send: vi.fn() });
  }
  open(1); open(2);
  const call = async (id: number, sessionId: string | null, input: Record<string, unknown>) => {
    const document = documents.get(id)!;
    return views.invoke({ sender: { id } } as never, [sessionId, input], { id: document.id, signal: document.abort.signal });
  };
  return {
    views, sent, reply, call, navigate: open,
    document: (id: number) => documents.get(id)!.id,
    redeem: (id: number, input: unknown = { sessionId: 'task', ticket: 'a'.repeat(48) }) => {
      const document = documents.get(id)!;
      return views.redeemDrag({ sender: { id } } as never, [input], { id: document.id, signal: document.abort.signal });
    },
    openCard: async (id = 1, sessionId = 'task') => await call(id, sessionId, { op: 'open', clientId: 'card', openId: `try-${id}`, context: {} }) as McpAppSandboxView,
    push: (id: number, message: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      views.receive('plugin-ui:action', { document: documents.get(id)!.id, streamId: stream.id, ownerStamp: owner, requestId: 'request', ...message, ...extra }),
    changeOwner() { current = { dataOwnerId: 'other', ownerGeneration: 2 }; },
    signOut() { current = null; },
    reconnect() { abort.abort(); abort = new AbortController(); stream = { ...stream, id: 'stream-2', signal: abort.signal }; },
  };
}

beforeEach(() => {
  state.next = 0; state.cleared = 0; state.focused = true;
  state.mounts.clear(); state.windows.clear(); state.listeners.clear(); state.save.mockReset();
  markRsbWindowWebContentsId(9);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('opens a card on the Host and binds it to the calling window document', async () => {
  const f = fixture();
  const view = await f.openCard();
  expect(view.viewId).toBe('local-1');
  expect(f.sent[0]).toMatchObject({ action: 'open', sessionId: 'task', sideWindow: false, document: f.document(1),
    environment: { region: 'global', window: { visible: true, focused: true } }, input: { op: 'open', clientId: 'card', openId: 'try-1' } });
  await f.call(1, 'task', { op: 'context', viewId: view.viewId, context: {} });
  expect(f.sent.at(-1)).toMatchObject({ action: 'context', input: { viewId: 'host-try-1' } });
});

it('refuses another window and another session before anything reaches the Host', async () => {
  const f = fixture();
  const view = await f.openCard();
  const before = f.sent.length;
  await expect(f.call(2, 'task', { op: 'context', viewId: view.viewId, context: {} })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(f.call(1, 'other', { op: 'context', viewId: view.viewId, context: {} })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(f.call(1, 'task', { op: 'context', viewId: 'host-try-1', context: {} })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  expect(f.sent).toHaveLength(before);
  await expect(f.call(1, 'task', { op: 'context', viewId: view.viewId, context: {} })).resolves.toEqual({});
});

it('drops the cards of a window when it refreshes', async () => {
  const f = fixture();
  const view = await f.openCard();
  f.navigate(1);
  await vi.waitFor(() => expect(state.mounts.size).toBe(0));
  await expect(f.call(1, 'task', { op: 'context', viewId: view.viewId, context: {} })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
});

it('drops everything when the account or the Host connection changes', async () => {
  const f = fixture();
  const view = await f.openCard();
  f.reconnect();
  expect(state.cleared).toBe(1);
  expect(state.mounts.size).toBe(0);
  await expect(f.call(1, 'task', { op: 'context', viewId: view.viewId, context: {} })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  const again = await f.openCard();
  f.changeOwner();
  const before = f.sent.length;
  await expect(f.call(1, 'task', { op: 'context', viewId: again.viewId, context: {} })).rejects.toThrow('MCP_APP_OWNER_UNAVAILABLE');
  await expect(f.openCard()).rejects.toThrow('MCP_APP_OWNER_UNAVAILABLE');
  expect(f.sent).toHaveLength(before);
});

it.each([
  { op: 'open', clientId: 'card', openId: 'x', context: {} },
  { op: 'open-session', openId: 'x', context: {} },
  { op: 'plugin-action', instanceId: 'plugin', id: 'action' },
])('says plainly that $op for a task on another computer is not available here', async input => {
  const f = fixture();
  await expect(f.call(1, 'task', { ...input, deviceId: 'device-b' }))
    .rejects.toThrow('MCP_APP_REMOTE_DEVICE_UNSUPPORTED');
  expect(f.sent).toEqual([]);
});

it.each(['settings', 'commands', 'mount-remote', 'package-read', 'save-result', 'asset-read'])('refuses %s from page code', async op => {
  const f = fixture();
  await expect(f.call(1, 'task', { op })).rejects.toThrow('MCP_APP_UNSUPPORTED');
  expect(f.sent).toEqual([]);
});

it('leaves the control state subscription on its own route', () => {
  const f = fixture();
  expect(f.views.invoke({ sender: { id: 1 } } as never, [null, { op: 'native-interest' }], { id: 'd', signal: new AbortController().signal })).toBeUndefined();
});

it('shows a page action in the asking window and takes the answer from there only', async () => {
  const f = fixture();
  await f.openCard();
  await f.openCard(2);
  f.push(1, { kind: 'draft', text: 'hello' });
  expect(state.windows.get(1)!.send).toHaveBeenCalledExactlyOnceWith('plugin-ui:action',
    { kind: 'draft', text: 'hello', requestId: 'request', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } });
  expect(state.windows.get(2)!.send).not.toHaveBeenCalled();
  await expect(f.call(2, null, { op: 'host-result', requestId: 'request', result: {} })).rejects.toThrow('MCP_APP_ACTION_UNAVAILABLE');
  await f.call(1, null, { op: 'host-result', requestId: 'request', result: { ok: true } });
  expect(f.sent.at(-1)).toMatchObject({ action: 'host-result', document: f.document(1), input: { requestId: 'request', result: { ok: true } } });
  await expect(f.call(1, null, { op: 'host-result', requestId: 'request', result: {} })).rejects.toThrow('MCP_APP_ACTION_UNAVAILABLE');
});

it('sends side window actions to the main window and answers with the side window document', async () => {
  const f = fixture();
  f.navigate(9);
  await f.openCard(1);
  await f.openCard(9);
  expect(f.sent.at(-1)).toMatchObject({ sideWindow: true });
  f.push(9, { kind: 'draft-read' });
  expect(state.windows.get(9)!.send).not.toHaveBeenCalled();
  expect(state.windows.get(1)!.send).toHaveBeenCalledOnce();
  await f.call(1, null, { op: 'host-result', requestId: 'request', result: {} });
  expect(f.sent.at(-1)).toMatchObject({ action: 'host-result', document: f.document(9) });
});

it('ignores actions of an earlier connection, account or document', async () => {
  const f = fixture();
  await f.openCard();
  expect(f.push(1, { kind: 'draft' }, { streamId: 'stream-0' })).toBe(true);
  f.push(1, { kind: 'draft' }, { ownerStamp: { dataOwnerId: 'other', ownerGeneration: 1 } });
  f.push(1, { kind: 'draft' }, { document: 'document-old' });
  expect(state.windows.get(1)!.send).not.toHaveBeenCalled();
  expect(f.views.receive('plugin-ui:state', {})).toBe(false);
});

it('asks for the save location in the calling window and reports a cancel', async () => {
  const f = fixture();
  await f.openCard();
  state.save.mockResolvedValueOnce({ canceled: false, filePath: '/tmp/report.txt' }).mockResolvedValueOnce({ canceled: true, filePath: '' });
  f.push(1, { kind: 'save-file', name: 'report.txt' });
  await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: 'save-result', input: { requestId: 'request', path: '/tmp/report.txt' } }));
  expect(state.save).toHaveBeenCalledWith({ id: 1 }, { defaultPath: 'report.txt' });
  f.push(1, { kind: 'save-file', name: 'report.txt' }, { requestId: 'second' });
  await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: 'save-result', input: { requestId: 'second', path: null } }));
  expect(state.windows.get(1)!.send).not.toHaveBeenCalled();
});

it('reports window focus changes to the Host', async () => {
  const f = fixture();
  await f.openCard();
  state.focused = false;
  state.listeners.get('renderer:1')!();
  await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: 'window-state', environment: { window: { focused: false } } }));
});

it('reads page assets and granted files through the Host without exposing its view id', async () => {
  const f = fixture();
  const token = '00000000-0000-4000-8000-000000000001';
  const link = (viewId: string) => ({ type: 'resource_link', uri: 'library:a.txt', name: 'a', _meta: { 'cindy/file': { url: `cindy-mcp-app://${viewId}-view/__cindy/files/${token}`, mimeType: 'text/plain', size: 4 } } });
  f.reply.mockImplementation(async request => {
    if (request.action === 'open') return { viewId: 'host-view', html: '<p>card</p>', csp: '', prefersBorder: true, files: 1, assetEntry: '/__cindy/assets/index.html' };
    if (request.action === 'asset-read') return { data: Buffer.from('body{}').toString('base64') };
    if (request.action === 'file-read') return { offset: 0, size: 4, mimeType: 'text/plain', data: Buffer.from('file').toString('base64') };
    if (request.action === 'poll') return [{ seq: 1, message: { jsonrpc: '2.0', id: 1, result: { content: [link('host-view')] } } }];
    return {};
  });
  const view = await f.openCard();
  const page = state.mounts.get(view.viewId)!;
  expect(page.files).toBe(true);
  const asset = await page.assets!.read('css/a%20b.css', new Request('https://cindy.invalid/'));
  expect([asset.status, await asset.text()]).toEqual([200, 'body{}']);
  expect(f.sent.at(-1)).toMatchObject({ action: 'asset-read', input: { viewId: 'host-view', path: 'css/a%20b.css' } });
  expect(await (await state.readFile!(view.viewId, token, new Request('https://cindy.invalid/'))).text()).toBe('file');
  expect(f.sent.at(-1)).toMatchObject({ action: 'file-read', input: { viewId: 'host-view', token } });

  await expect(page.frame({ op: 'poll', after: 0 })).resolves.toMatchObject([{ message: { result: { content: [link(view.viewId)] } } }]);
  await page.frame({ op: 'message', message: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send', arguments: { file: link(view.viewId) } } } });
  expect(f.sent.at(-1)).toMatchObject({ action: 'message', input: { viewId: 'host-view', message: { params: { arguments: { file: link('host-view') } } } } });
});

it('forwards save admission and its deferred receipt through the local Host bridge', async () => {
  const f = fixture();
  const view = await f.openCard();
  const page = state.mounts.get(view.viewId)!;
  const oldSave = { jsonrpc: '2.0', id: 2, method: 'cindy/view-state/set', params: { state: { draft: 'old' } } };
  const finalSave = { ...oldSave, id: 3, params: { state: { draft: 'latest' } } };
  f.reply.mockResolvedValueOnce({ retainedSaveDeferred: true }).mockResolvedValueOnce({});
  await expect(page.frame({ op: 'message', retainedTeardownId: null, message: oldSave }))
    .resolves.toEqual({ retainedSaveDeferred: true });
  await expect(page.frame({ op: 'message', retainedTeardownId: 41, message: finalSave })).resolves.toEqual({});
  expect(f.sent.slice(-2).map(request => request.input)).toEqual([
    { op: 'message', viewId: 'host-try-1', retainedTeardownId: null, message: oldSave },
    { op: 'message', viewId: 'host-try-1', retainedTeardownId: 41, message: finalSave },
  ]);
});

it('opens a page without a task and never falls back to a task card', async () => {
  const f = fixture();
  await f.call(1, null, { op: 'open-resource', openId: 'page', source: { instanceId: 'plugin', viewId: 'board' }, context: {} });
  expect(f.sent.at(-1)).toMatchObject({ action: 'open-resource', sessionId: null, input: { source: { instanceId: 'plugin', viewId: 'board' } } });
});

const held = ['MCP_APP_HOST_BUSY', 'HOST_PROFILE_IN_USE_BY_DESKTOP: Cindy uses this profile'];
function holdHost(f: ReturnType<typeof fixture>, code = held[0]) {
  const answer = f.reply.getMockImplementation()!;
  const hold = { active: true, refused: 0, done: [] as Sent[] };
  f.reply.mockImplementation(async request => {
    if (hold.active) { hold.refused += 1; throw new Error(`[PRECONDITION_FAILED] ${code}`); }
    hold.done.push(request);
    return answer(request);
  });
  return hold;
}
const message = (id: number | undefined, method = 'tools/call') => ({ op: 'message', message: { jsonrpc: '2.0', id, method } });

it.each(held)('keeps an open card waiting through a long hold (%s)', async code => {
  vi.useFakeTimers();
  const f = fixture();
  const view = await f.openCard();
  const page = state.mounts.get(view.viewId)!;
  const hold = holdHost(f, code);
  const polled = vi.fn();
  void page.frame({ op: 'poll', after: 0 }).then(polled, polled);
  const themed = f.call(1, 'task', { op: 'context', viewId: view.viewId, context: { theme: 'dark' } });
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(polled).not.toHaveBeenCalled();
  hold.active = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(polled).toHaveBeenCalledExactlyOnceWith([]);
  await expect(themed).resolves.toEqual({});
});

it('sends page messages in order once a short hold ends', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const page = state.mounts.get((await f.openCard()).viewId)!;
  const hold = holdHost(f);
  const first = page.frame(message(1));
  await vi.advanceTimersByTimeAsync(400);
  const second = page.frame(message(2));
  await vi.advanceTimersByTimeAsync(800);
  expect(hold.refused).toBe(2);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(Promise.all([first, second])).resolves.toEqual([{}, {}]);
  expect(hold.done.map(sent => (sent.input.message as { id: number }).id)).toEqual([1, 2]);
});

it('answers the page instead of closing the card when the Host stays busy, and never sends the message late', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const page = state.mounts.get((await f.openCard()).viewId)!;
  const hold = holdHost(f);
  const asked = [page.frame(message(1)), page.frame(message(2)), page.frame(message(undefined, 'ui/notifications/size-changed'))];
  await vi.advanceTimersByTimeAsync(31_000);
  const busy = (id: number) => ({ reply: { jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } } });
  await expect(Promise.all(asked)).resolves.toEqual([busy(1), busy(2), {}]);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(hold.done).toEqual([]);
  await expect(page.frame(message(3))).resolves.toEqual({});
});

it('sends nothing late after the computer slept through the 30 seconds, but still delivers what has to wait', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const view = await f.openCard();
  const page = state.mounts.get(view.viewId)!;
  state.save.mockResolvedValue({ canceled: false, filePath: '/tmp/report.txt' });
  const hold = holdHost(f);
  const asked = [page.frame(message(1)), page.frame(message(2))];
  const action = expect(f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'run' })).rejects.toThrow('MCP_APP_HOST_BUSY');
  f.push(1, { kind: 'save-file', name: 'report.txt' });
  await vi.advanceTimersByTimeAsync(0);
  expect(hold.refused).toBe(3);
  vi.setSystemTime(Date.now() + 60_000);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(1_000);
  const busy = (id: number) => ({ reply: { jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } } });
  await expect(Promise.all(asked)).resolves.toEqual([busy(1), busy(2)]);
  await action;
  expect(hold.done.map(sent => sent.action)).toEqual(['save-result']);
  await expect(page.frame(message(3))).resolves.toEqual({});
});

it('still reports other message failures to the card', async () => {
  const f = fixture();
  const page = state.mounts.get((await f.openCard()).viewId)!;
  f.reply.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MCP_APP_VIEW_UNAVAILABLE'));
  await expect(page.frame(message(1))).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(page.frame(message(2))).resolves.toEqual({});
});

it('closes a card on the Host after the hold that refused it', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const view = await f.openCard();
  const hold = holdHost(f);
  const closed = f.call(1, 'task', { op: 'teardown', viewId: view.viewId });
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  expect(hold.done).toEqual([]);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(closed).resolves.toEqual({});
  expect(hold.done).toMatchObject([{ action: 'teardown', input: { viewId: 'host-try-1' } }]);
});

it('delivers the chosen save location after a hold, but never for a refreshed window', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.openCard();
  state.save.mockResolvedValue({ canceled: false, filePath: '/tmp/report.txt' });
  const hold = holdHost(f);
  f.push(1, { kind: 'save-file', name: 'report.txt' });
  await vi.advanceTimersByTimeAsync(2 * 60_000);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(hold.done).toMatchObject([{ action: 'save-result', input: { requestId: 'request', path: '/tmp/report.txt' } }]);
  hold.active = true;
  f.push(1, { kind: 'save-file', name: 'report.txt' }, { requestId: 'second' });
  await vi.advanceTimersByTimeAsync(5_000);
  f.navigate(1);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(hold.done.filter(sent => sent.action === 'save-result')).toHaveLength(1);
});

it('does not run a queued request of a page that reloaded inside its card', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const page = state.mounts.get((await f.openCard()).viewId)!;
  await page.frame(message(1, 'ui/initialize'));
  const hold = holdHost(f);
  const late = [page.frame(message(2)), page.frame(message(3))];
  await vi.advanceTimersByTimeAsync(500);
  const reloaded = page.frame(message(1, 'ui/initialize'));
  hold.active = false;
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(Promise.all([...late, reloaded])).resolves.toEqual([{}, {}, {}]);
  expect(hold.done.map(sent => (sent.input.message as { method: string }).method)).toEqual(['ui/initialize']);
});

it('reports a card that could not open during a hold without waiting for its end', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.openCard(2);
  const hold = holdHost(f, held[1]);
  const opened = expect(f.openCard()).rejects.toThrow('MCP_APP_HOST_BUSY');
  await vi.advanceTimersByTimeAsync(31_000);
  await opened;
  hold.active = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(hold.done).toEqual([]);
  await expect(f.openCard()).resolves.toMatchObject({ transport: 'sandbox' });
});

it('never sends a chosen save location over another Host connection', async () => {
  const f = fixture();
  await f.openCard();
  const picked = Promise.withResolvers<{ canceled: boolean; filePath: string }>();
  state.save.mockReturnValueOnce(picked.promise);
  f.push(1, { kind: 'save-file', name: 'report.txt' });
  f.reconnect();
  await f.openCard(2);
  picked.resolve({ canceled: false, filePath: '/tmp/report.txt' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.sent.some(sent => sent.action === 'save-result')).toBe(false);
  await f.openCard(1);
  expect(state.listeners.has('renderer:1')).toBe(true);
});

it('never sends a chosen save location once the account has changed', async () => {
  const f = fixture();
  await f.openCard();
  const picked = Promise.withResolvers<{ canceled: boolean; filePath: string }>();
  state.save.mockReturnValueOnce(picked.promise);
  f.push(1, { kind: 'save-file', name: 'report.txt' });
  f.changeOwner();
  picked.resolve({ canceled: false, filePath: '/tmp/report.txt' });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.sent.some(sent => sent.action === 'save-result')).toBe(false);
});

it('refuses everything while no account is known', async () => {
  const f = fixture();
  const view = await f.openCard();
  f.signOut();
  const before = f.sent.length;
  await expect(f.call(1, 'task', { op: 'context', viewId: view.viewId, context: {} })).rejects.toThrow('MCP_APP_OWNER_UNAVAILABLE');
  await expect(f.openCard()).rejects.toThrow('MCP_APP_OWNER_UNAVAILABLE');
  f.push(1, { kind: 'draft-read' });
  expect(state.windows.get(1)!.send).not.toHaveBeenCalled();
  expect(f.sent).toHaveLength(before);
});

it('sends actions, settings and drafts straight to the Host for the calling document', async () => {
  const f = fixture();
  f.reply.mockResolvedValueOnce({ content: [] });
  await expect(f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'run' })).resolves.toEqual({ content: [] });
  await f.call(2, null, { op: 'plugin-settings', instanceId: 'plugin', operation: 'get' });
  await f.call(1, 'task', { op: 'composer-snapshot', snapshot: null });
  expect(f.sent.map(sent => [sent.action, sent.sessionId, sent.document])).toEqual([
    ['plugin-action', 'task', f.document(1)], ['plugin-settings', null, f.document(2)], ['composer-snapshot', 'task', f.document(1)]]);
  await expect(f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'file', input: { attachment: { bytes: new Uint8Array(1) } } }))
    .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  await expect(f.call(1, 'task', { op: 'redeem-drag', ticket: 'a'.repeat(48) })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  f.changeOwner();
  await expect(f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'run' })).rejects.toThrow('MCP_APP_OWNER_UNAVAILABLE');
  expect(f.sent).toHaveLength(3);
});

it('waits out a short hold for actions and settings but never sends expired typing help late', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.openCard();
  const hold = holdHost(f);
  const waiting = [f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'run' }), f.call(1, null, { op: 'plugin-settings', instanceId: 'plugin', operation: 'get' })];
  for (const input of [{ op: 'plugin-action', instanceId: 'plugin', id: 'complete', requestId: 'typing' }, { op: 'plugin-action-cancel', requestId: 'typing' }, { op: 'composer-snapshot' }])
    await expect(f.call(1, 'task', input)).rejects.toThrow('MCP_APP_HOST_BUSY');
  await expect(f.redeem(1)).rejects.toThrow('MCP_APP_HOST_BUSY');
  hold.active = false;
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(Promise.all(waiting)).resolves.toEqual([{}, {}]);
  expect(hold.done.map(sent => sent.action)).toEqual(['plugin-action', 'plugin-settings']);
  hold.active = true;
  const late = expect(f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'run' })).rejects.toThrow('MCP_APP_HOST_BUSY');
  await vi.advanceTimersByTimeAsync(31_000);
  await late;
  const gone = expect(f.call(1, 'task', { op: 'plugin-action', instanceId: 'plugin', id: 'run' })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  f.navigate(1);
  hold.active = false;
  await vi.advanceTimersByTimeAsync(5_000);
  await gone;
  expect(hold.done).toHaveLength(2);
});

it('redeems a drag ticket only for the current document of a window that uses plugins', async () => {
  const f = fixture();
  await expect(f.redeem(1)).rejects.toThrow('MCP_APP_COMPOSER_DRAG_INVALID');
  await f.openCard();
  await f.redeem(1);
  expect(f.sent.at(-1)).toMatchObject({ action: 'redeem-drag', sessionId: 'task', document: f.document(1), input: { ticket: 'a'.repeat(48) } });
  const count = f.sent.length;
  await expect(f.redeem(1, { sessionId: 'task', ticket: 'short' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(f.redeem(1, null)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  f.navigate(1);
  await expect(f.redeem(1)).rejects.toThrow('MCP_APP_COMPOSER_DRAG_INVALID');
  expect(f.sent).toHaveLength(count);
});

it('hands a file to the composer beside the card that sent it and to no other window', async () => {
  const f = fixture();
  const { viewId } = await f.openCard();
  await f.openCard(2);
  const asked = { sessionId: 'task', viewId: 'host-try-1' };
  f.push(1, { kind: 'contains', resourceKey: 'key', ...asked });
  expect(state.windows.get(1)!.send).toHaveBeenLastCalledWith('maker:mcp-apps:composer-attachment',
    expect.objectContaining({ kind: 'contains', sessionId: 'task', viewId, requestId: 'request', resourceKey: 'key' }));
  await expect(f.call(2, 'task', { op: 'host-result', requestId: 'request', result: true })).rejects.toThrow('MCP_APP_ACTION_UNAVAILABLE');
  await f.call(1, 'task', { op: 'host-result', requestId: 'request', result: false });
  expect(f.sent.at(-1)).toMatchObject({ action: 'host-result', input: { result: false } });
  f.push(1, { kind: 'attachment', attachment: { id: 'file' }, ...asked }, { requestId: 'add' });
  expect(state.windows.get(1)!.send).toHaveBeenLastCalledWith('maker:mcp-apps:composer-attachment', { sessionId: 'task', viewId, attachment: { id: 'file' } });
  await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: 'host-result', input: { requestId: 'add', result: true } }));
  const shown = state.windows.get(1)!.send.mock.calls.length;
  f.push(1, { kind: 'attachment', attachment: { id: 'file' }, sessionId: 'task', viewId: 'host-try-2' }, { requestId: 'foreign' });
  await vi.waitFor(() => expect(f.sent.at(-1)).toMatchObject({ action: 'host-result', input: { requestId: 'foreign', error: 'MCP_APP_ACTION_UNAVAILABLE' } }));
  f.push(1, { kind: 'attachment', attachment: { id: 'file' }, ...asked }, { ownerStamp: { dataOwnerId: 'other', ownerGeneration: 1 } });
  expect(state.windows.get(1)!.send.mock.calls).toHaveLength(shown);
  expect(state.windows.get(2)!.send).not.toHaveBeenCalled();
});

it('forwards open-resource with a remote deviceId to Host while still rejecting other operations with deviceId', async () => {
  const f = fixture();
  const opened = await f.call(1, 'remote-task', {
    op: 'open-resource',
    openId: 'remote-pop-1',
    source: { instanceId: 'plugin-a', viewId: 'page' },
    deviceId: 'device-b',
  }) as McpAppSandboxView;
  expect(opened.transport).toBe('sandbox');
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({
    action: 'open-resource',
    sessionId: 'remote-task',
    input: {
      op: 'open-resource',
      openId: 'remote-pop-1',
      source: { instanceId: 'plugin-a', viewId: 'page' },
      deviceId: 'device-b',
    },
  });

  const beforeRejected = f.sent.length;
  for (const input of [
    { op: 'open', clientId: 'card-1', openId: 'r-open', deviceId: 'device-b' },
    { op: 'open-session', openId: 'r-session', deviceId: 'device-b' },
    { op: 'plugin-action', instanceId: 'plugin-a', id: 'run', deviceId: 'device-b' },
    { op: 'plugin-settings', instanceId: 'plugin-a', operation: 'get', deviceId: 'device-b' },
    { op: 'context', viewId: opened.viewId, context: {}, deviceId: 'device-b' },
    { op: 'teardown', viewId: opened.viewId, deviceId: 'device-b' },
    { op: 'open-resource', openId: 'bad-type', source: { instanceId: 'plugin-a', viewId: 'page' }, deviceId: 123 },
  ]) {
    await expect(f.call(1, 'remote-task', input)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: expect.stringContaining('MCP_APP_REMOTE_DEVICE_UNSUPPORTED'),
    });
  }
  expect(f.sent).toHaveLength(beforeRejected);
});
