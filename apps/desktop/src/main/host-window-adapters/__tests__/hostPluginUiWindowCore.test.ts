import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { MCP_APPS_INVOKE } from '../../../shared/mcpApps.js';
import { claimProxiedChannels } from '../../host-delegation.js';
import { registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { HOST_PLUGIN_UI_ALIAS, PLUGIN_UI_NATIVE_INTEREST, createHostPluginUiReplay, createHostPluginUiWindowRelay } from '../hostPluginUiWindowCore.js';

function fakeSender() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const add = (name: string, fn: (...args: unknown[]) => void) => listeners.set(name, [...listeners.get(name) ?? [], fn]);
  return {
    once: add, on: add, removeListener() {}, isDestroyed: () => false,
    emit(name: string, ...args: unknown[]) { for (const fn of listeners.get(name) ?? []) fn(...args); },
  };
}

type Registration = Parameters<typeof registerHostIpcProxies>[0];
type Alias = NonNullable<Registration['aliases']>[number];
function register(alias: Alias = HOST_PLUGIN_UI_ALIAS, options: {
  track?: Registration['trackWebContents'];
  captureWindow?: (document: { id: string }) => void;
} = {}) {
  const entry = findHostIpcEntry(PLUGIN_UI_NATIVE_INTEREST)!;
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const ipcMain = {
    removeHandler(channel: string) { handlers.delete(channel); },
    handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) { handlers.set(channel, listener); },
  };
  const trusted = new WeakSet<object>();
  const invoke = vi.fn(async (_entry: unknown, _args: readonly unknown[], _document: { id: string; signal: AbortSignal }) => ({ updates: [] }));
  const captured: Array<{ id: string }> = [];
  const routed = registerHostIpcProxies({
    ipcMain, entries: [entry], aliases: [alias], trackWebContents: options.track,
    admit: {
      'trusted-app-renderer': event => { if (!trusted.has(event.sender)) throw new Error('[PERMISSION_DENIED] untrusted renderer'); },
      'trusted-main-shell-renderer': () => {},
      'trusted-main-window-main-frame': () => {},
    },
    proxy: {
      invoke: invoke as never, captureEvent: () => async () => {}, invalidate() {},
      captureWindow: (_event, document) => { options.captureWindow?.(document); captured.push({ id: document.id }); },
    },
  });
  claimProxiedChannels(ipcMain, () => {}, routed);
  const call = (sender: object, channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: {} } as unknown as IpcMainInvokeEvent, ...args);
  return { entry, handlers, ipcMain, routed, trusted, invoke, captured, call };
}

describe('client-mode plugin UI interest alias', () => {
  it('forwards only native-interest from the existing preload channel to the Host entry with the window document', async () => {
    const r = register();
    expect(r.entry).toMatchObject({ nativeOnly: true, sender: 'trusted-app-renderer', documentScope: 'connection', audience: ['local'] });
    expect(r.routed).toEqual([PLUGIN_UI_NATIVE_INTEREST, MCP_APPS_INVOKE]);
    const embedded = vi.fn();
    r.ipcMain.handle(MCP_APPS_INVOKE, embedded);
    const sender = fakeSender();
    r.trusted.add(sender);
    const interest = { instanceId: 'plugin-a', id: 'status', sessionId: 'sess-1' };

    await expect(r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '1', entries: [interest] })).resolves.toEqual({ updates: [] });
    expect(embedded).not.toHaveBeenCalled();
    expect(r.invoke).toHaveBeenCalledTimes(1);
    const [forwardedEntry, forwardedArgs, document] = r.invoke.mock.calls[0]!;
    expect(forwardedEntry).toBe(r.entry);
    expect(forwardedArgs).toEqual([{ epoch: '1', entries: [interest] }]);
    expect(r.captured.at(-1)?.id).toBe(document.id);

    await r.call(sender, PLUGIN_UI_NATIVE_INTEREST, { epoch: '2', entries: [] });
    expect(r.invoke.mock.calls[1]![2].id).toBe(document.id);

    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(document.signal.aborted).toBe(true);
    sender.emit('did-navigate');
    await r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '1', entries: [] });
    expect(r.invoke.mock.calls[2]![2].id).not.toBe(document.id);
  });

  it('lets the alias observe the mapped interest and document of an admitted window only', async () => {
    const seen: unknown[] = [];
    const r = register({ ...HOST_PLUGIN_UI_ALIAS, forward: async (sender, args, document, dispatch) => { seen.push([sender, args, document.id]); return dispatch(); } });
    const sender = fakeSender();
    r.trusted.add(sender);
    await r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '7', entries: [] });
    expect(r.invoke).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([[sender, [{ epoch: '7', entries: [] }], r.invoke.mock.calls[0]![2].id]]);
    await expect(r.call(fakeSender(), MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '8', entries: [] })).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(r.call(sender, MCP_APPS_INVOKE, null, { op: 'plugin-action' })).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
    expect(seen).toHaveLength(1);
  });

  it('keeps every other mcp-apps operation, task-scoped call and untrusted renderer refused before the Host', async () => {
    const r = register();
    const sender = fakeSender();
    r.trusted.add(sender);
    for (const args of [
      [null, { op: 'plugin-action', instanceId: 'plugin-a', id: 'apply', kind: 'contribution' }],
      [null, { op: 'plugin-settings', instanceId: 'plugin-a', operation: 'get' }],
      ['sess-1', { op: 'native-interest', epoch: '1', entries: [] }],
      [null, { op: 'native-interest', epoch: '1', entries: [] }, 'extra'],
      [null, null],
    ]) await expect(r.call(sender, MCP_APPS_INVOKE, ...args)).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
    await expect(r.call(fakeSender(), MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '1', entries: [] }))
      .rejects.toThrow(/PERMISSION_DENIED/);
    expect(r.invoke).not.toHaveBeenCalled();
  });
});

describe('createHostPluginUiWindowRelay', () => {
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
  function relay() {
    const stream = { id: 'stream-1', signal: new AbortController().signal, owner };
    const state = { stream: stream as typeof stream | undefined, owner: owner as typeof owner | null, documents: new Map([['doc-a', 'win-a'], ['doc-b', 'win-b']]) };
    const sent: Array<{ window: string; channel: string; payload: unknown }> = [];
    const receive = createHostPluginUiWindowRelay<string>({
      readStream: () => state.stream, readOwner: () => state.owner,
      findDocumentWindow: document => state.documents.get(document),
      isTrustedWindow: (window): window is string => window === 'win-a' || window === 'win-b',
      isWindowDestroyed: () => false,
      sendToWindow: (window, channel, payload) => { sent.push({ window, channel, payload }); },
    });
    return { state, sent, receive };
  }
  const frame = (overrides: Record<string, unknown> = {}) => ({
    document: 'doc-a', streamId: 'stream-1', ownerStamp: owner, epoch: '4',
    updates: [{ key: 'k', revision: 1, state: { title: 'Ready' } }], ...overrides,
  });

  it('delivers a frame only to the original document window, without the routing envelope', () => {
    const r = relay();
    expect(r.receive(frame())).toBe(true);
    expect(r.sent).toEqual([{ window: 'win-a', channel: 'plugin-ui:state', payload: { epoch: '4', updates: frame().updates } }]);
  });

  it('drops late, foreign-stream, other-account, retired-document and malformed frames', () => {
    const r = relay();
    expect(r.receive(frame({ streamId: 'stream-0' }))).toBe(false);
    expect(r.receive(frame({ ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 2 } }))).toBe(false);
    expect(r.receive(frame({ ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 3 } }))).toBe(false);
    expect(r.receive(frame({ document: 'doc-gone' }))).toBe(false);
    expect(r.receive(frame({ updates: 'nope' }))).toBe(false);
    expect(r.receive(frame({ epoch: 4 }))).toBe(false);
    r.state.documents.set('doc-forged', 'win-untrusted');
    expect(r.receive(frame({ document: 'doc-forged' }))).toBe(false);
    r.state.owner = null;
    expect(r.receive(frame())).toBe(false);
    r.state.owner = owner;
    r.state.stream = undefined;
    expect(r.receive(frame())).toBe(false);
    expect(r.sent).toEqual([]);
  });
});

describe('createHostPluginUiReplay', () => {
  function replay() {
    const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    const state = { owner: owner as typeof owner | null, documents: new Map<object, { id: string; signal: AbortSignal }>() };
    const invoke = vi.fn(async (_args: readonly unknown[], _document: { id: string }) => ({ updates: [{ key: 'k', revision: 9, state: { title: 'again' } }] }));
    const sent: Array<{ sender: object; payload: unknown }> = [];
    const r = createHostPluginUiReplay<object>({
      readOwner: () => state.owner, currentDocument: sender => state.documents.get(sender), invoke,
      send: (sender, payload) => { sent.push({ sender, payload }); },
    });
    const window = () => {
      const sender = {};
      const abort = new AbortController();
      const document = { id: `doc-${Math.random()}`, signal: abort.signal };
      state.documents.set(sender, document);
      return { sender, abort, document };
    };
    return { r, state, invoke, sent, window };
  }
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));

  it('replays only each window latest interest on its own current document after the Host stream reconnects', async () => {
    const f = replay();
    const a = f.window();
    const b = f.window();
    await f.r.forward(a.sender, [{ epoch: '1', entries: ['a1'] }], a.document, async () => ({ updates: [] }));
    await f.r.forward(a.sender, [{ epoch: '2', entries: ['a2'] }], a.document, async () => ({ updates: [] }));
    await f.r.forward(b.sender, [{ epoch: '5', entries: ['b'] }], b.document, async () => ({ updates: [] }));
    f.r.reconnected();
    await flush();
    expect(f.invoke.mock.calls.map(([args, document]) => [args, document.id])).toEqual([
      [[{ epoch: '2', entries: ['a2'] }], a.document.id], [[{ epoch: '5', entries: ['b'] }], b.document.id],
    ]);
    expect(f.sent).toEqual([
      { sender: a.sender, payload: { epoch: '2', updates: [{ key: 'k', revision: 9, state: { title: 'again' } }] } },
      { sender: b.sender, payload: { epoch: '5', updates: [{ key: 'k', revision: 9, state: { title: 'again' } }] } },
    ]);
  });

  it('never replays for a reloaded document, another account or a failed request', async () => {
    const f = replay();
    const a = f.window();
    const b = f.window();
    const c = f.window();
    await f.r.forward(a.sender, [{ epoch: '1', entries: [] }], a.document, async () => ({ updates: [] }));
    await f.r.forward(b.sender, [{ epoch: '1', entries: [] }], b.document, async () => ({ updates: [] }));
    await f.r.forward(c.sender, [{ epoch: '1', entries: [] }], c.document, async () => ({ updates: [] }));
    a.abort.abort();
    f.state.documents.set(b.sender, { id: 'doc-reloaded', signal: new AbortController().signal });
    f.invoke.mockRejectedValueOnce(new Error('PRECONDITION_FAILED'));
    f.r.reconnected();
    await flush();
    expect(f.invoke.mock.calls.map(([, document]) => document.id)).toEqual([c.document.id]);
    expect(f.sent).toEqual([]);
    f.state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
    f.r.reconnected();
    await flush();
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });
});

describe('client-mode plugin UI replay admission order', () => {
  type Interest = { epoch: string; entries: string[] };
  function wired() {
    const state = { owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 } as { dataOwnerId: string; ownerGeneration: number } | null, unproven: false };
    let track!: (sender: never) => { id: string; signal: AbortSignal };
    const replayed = vi.fn(async (args: readonly unknown[], _document: { id: string; signal: AbortSignal }) =>
      ({ updates: [{ key: 'k', revision: 1, state: { title: (args[0] as Interest).epoch } }] }));
    const sent: Array<{ sender: object; payload: { epoch: string } }> = [];
    const replay = createHostPluginUiReplay<object>({
      readOwner: () => state.owner, currentDocument: sender => track(sender as never), invoke: replayed,
      send: (sender, payload) => { sent.push({ sender, payload }); },
    });
    const r = register({ ...HOST_PLUGIN_UI_ALIAS, forward: replay.forward }, {
      track: fn => { track = fn as never; },
      captureWindow: () => { if (state.unproven) throw new Error('[PERMISSION_DENIED] window not proven'); },
    });
    const trustedWindow = () => { const sender = fakeSender(); r.trusted.add(sender); return sender; };
    const subscribe = (sender: object, epoch: string, entries: string[]) =>
      r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch, entries });
    const replays = () => replayed.mock.calls.map(([args, document]) => [(args[0] as Interest).epoch, (args[0] as Interest).entries, document.id]);
    return { ...r, state, replay, replayed, replays, sent, track: (sender: object) => track(sender as never), trustedWindow, subscribe };
  }
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const held = () => {
    const gate = Promise.withResolvers<{ updates: never[] }>();
    return { gate, run: async () => gate.promise };
  };

  it('a refused, stale, unproven or unauthorised request never replaces the accepted subscription or becomes valid on reconnect', async () => {
    const f = wired();
    const a = f.trustedWindow();
    await f.subscribe(a, '2', ['accepted']);
    const doc = f.track(a).id;
    f.invoke.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MCP_APP_STALE_INTEREST'));
    await expect(f.subscribe(a, '1', ['stale'])).rejects.toThrow(/STALE/);
    f.invoke.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] PLUGIN_PAGE_UNAVAILABLE'));
    await expect(f.subscribe(a, '3', ['refused'])).rejects.toThrow(/PERMISSION_DENIED/);
    f.state.unproven = true;
    await expect(f.subscribe(a, '4', ['unproven'])).rejects.toThrow(/PERMISSION_DENIED/);
    f.state.unproven = false;
    const forged = fakeSender();
    await expect(f.subscribe(forged, '1', ['forged'])).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(f.call(a, MCP_APPS_INVOKE, null, { op: 'plugin-action', epoch: '9', entries: ['action'] })).rejects.toThrow(/UNSUPPORTED/);
    f.replay.reconnected();
    await flush();
    expect(f.replays()).toEqual([['2', ['accepted'], doc]]);
    expect(f.sent).toEqual([{ sender: a, payload: { epoch: '2', updates: [{ key: 'k', revision: 1, state: { title: '2' } }] } }]);

    await f.subscribe(a, '5', []);
    f.replay.reconnected();
    await flush();
    expect(f.replays().at(-1)).toEqual(['5', [], doc]);
  });

  it('records an interest only after the Host accepted it and never lets an older late reply overwrite a newer one', async () => {
    const f = wired();
    const a = f.trustedWindow();
    const older = held();
    f.invoke.mockImplementationOnce(older.run);
    const pending = f.subscribe(a, '2', ['older']);
    f.replay.reconnected();
    await flush();
    expect(f.replays()).toEqual([]);
    await f.subscribe(a, '3', ['newer']);
    older.gate.resolve({ updates: [] });
    await pending;
    f.replay.reconnected();
    await flush();
    expect(f.replays().map(([epoch]) => epoch)).toEqual(['3']);
  });

  it('replays an interest the Host accepted only after a reconnect onto the newest stream', async () => {
    const f = wired();
    const a = f.trustedWindow();
    await f.subscribe(a, '1', ['first']);
    const slow = held();
    f.invoke.mockImplementationOnce(slow.run);
    const pending = f.subscribe(a, '2', ['second']);
    f.replay.reconnected();
    await flush();
    expect(f.replays().map(([epoch]) => epoch)).toEqual(['1']);
    slow.gate.resolve({ updates: [] });
    await pending;
    await flush();
    expect(f.replays().map(([epoch]) => epoch)).toEqual(['1', '2']);
  });

  it('delivers only the replay of the newest stream when an older replay answers late', async () => {
    const f = wired();
    const a = f.trustedWindow();
    await f.subscribe(a, '1', ['only']);
    const late = Promise.withResolvers<{ updates: unknown[] }>();
    f.replayed.mockImplementationOnce(async () => late.promise as never);
    f.replay.reconnected();
    f.replay.reconnected();
    await flush();
    late.resolve({ updates: [{ key: 'k', revision: 0, state: { title: 'late' } }] });
    await flush();
    expect(f.replays().map(([epoch]) => epoch)).toEqual(['1', '1']);
    expect(f.sent.map(item => item.payload)).toEqual([{ epoch: '1', updates: [{ key: 'k', revision: 1, state: { title: '1' } }] }]);
  });

  it('drops the record on navigation and on an account switch before the next stream', async () => {
    const f = wired();
    const a = f.trustedWindow();
    const b = f.trustedWindow();
    await f.subscribe(a, '1', ['a']);
    await f.subscribe(b, '1', ['b']);
    a.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    a.emit('did-navigate');
    f.replay.reconnected();
    await flush();
    expect(f.replays().map(([, entries]) => entries)).toEqual([['b']]);
    f.state.owner = { dataOwnerId: 'owner-a', ownerGeneration: 2 };
    f.replay.reconnected();
    await flush();
    expect(f.replayed).toHaveBeenCalledTimes(1);
  });
});
