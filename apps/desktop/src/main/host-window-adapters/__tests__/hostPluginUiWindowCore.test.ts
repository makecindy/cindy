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

function register(alias = HOST_PLUGIN_UI_ALIAS as Parameters<typeof registerHostIpcProxies>[0]['aliases'] extends readonly (infer A)[] | undefined ? A : never) {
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
    ipcMain, entries: [entry], aliases: [alias],
    admit: {
      'trusted-app-renderer': event => { if (!trusted.has(event.sender)) throw new Error('[PERMISSION_DENIED] untrusted renderer'); },
      'trusted-main-shell-renderer': () => {},
      'trusted-main-window-main-frame': () => {},
    },
    proxy: {
      invoke: invoke as never, captureEvent: () => async () => {}, invalidate() {},
      captureWindow: (_event, document) => { captured.push({ id: document.id }); },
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

  it('lets the alias observe the mapped interest of the calling window before it reaches the Host', async () => {
    const seen: unknown[] = [];
    const r = register({ ...HOST_PLUGIN_UI_ALIAS, forward: async (sender, args, dispatch) => { seen.push([sender, args]); return dispatch(); } });
    const sender = fakeSender();
    r.trusted.add(sender);
    await r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '7', entries: [] });
    expect(seen).toEqual([[sender, [{ epoch: '7', entries: [] }]]]);
    expect(r.invoke).toHaveBeenCalledTimes(1);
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
    await f.r.forward(a.sender, [{ epoch: '1', entries: ['a1'] }], async () => ({ updates: [] }));
    await f.r.forward(a.sender, [{ epoch: '2', entries: ['a2'] }], async () => ({ updates: [] }));
    await f.r.forward(b.sender, [{ epoch: '5', entries: ['b'] }], async () => ({ updates: [] }));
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
    await f.r.forward(a.sender, [{ epoch: '1', entries: [] }], async () => ({ updates: [] }));
    await f.r.forward(b.sender, [{ epoch: '1', entries: [] }], async () => ({ updates: [] }));
    await f.r.forward(c.sender, [{ epoch: '1', entries: [] }], async () => ({ updates: [] }));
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
