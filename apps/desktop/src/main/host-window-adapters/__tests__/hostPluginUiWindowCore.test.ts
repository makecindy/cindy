import { readFileSync } from 'node:fs';
import type { IpcMainInvokeEvent } from 'electron';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { MCP_APPS_INVOKE } from '../../../shared/mcpApps.js';
import { claimProxiedChannels } from '../../host-delegation.js';
import { registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { createHostDraftCheck, draftCheckEntry, interestV2Entry, HOST_PLUGIN_UI_ALIAS, PLUGIN_UI_NATIVE_INTEREST, createHostPluginUiWindowRelay } from '../hostPluginUiWindowCore.js';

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
function register(alias: Alias = HOST_PLUGIN_UI_ALIAS, options: { captureWindow?: (document: { id: string }) => void; registration?: Partial<Registration> } = {}) {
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
    ipcMain, entries: [entry], aliases: [alias], ...options.registration,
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

  it('admits the sender before parsing and never forwards an unproven window to the Host', async () => {
    const state = { unproven: false };
    const r = register(HOST_PLUGIN_UI_ALIAS, { captureWindow: () => { if (state.unproven) throw new Error('[PERMISSION_DENIED] window not proven'); } });
    const forged = fakeSender();
    await expect(r.call(forged, MCP_APPS_INVOKE, null, { op: 'plugin-action' })).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(r.call(forged, MCP_APPS_INVOKE, null, null)).rejects.toThrow(/PERMISSION_DENIED/);
    const sender = fakeSender();
    r.trusted.add(sender);
    state.unproven = true;
    await expect(r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '1', entries: [] })).rejects.toThrow(/PERMISSION_DENIED/);
    state.unproven = false;
    expect(r.invoke).not.toHaveBeenCalled();
    r.invoke.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] MCP_APP_STALE_INTEREST'));
    await expect(r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '1', entries: [] })).rejects.toThrow(/STALE/);
    await expect(r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '2', entries: [] })).resolves.toEqual({ updates: [] });
    expect(r.invoke.mock.calls.map(([, args]) => args)).toEqual([[{ epoch: '1', entries: [] }], [{ epoch: '2', entries: [] }]]);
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

  it('hands other operations to the window views only after the sender and window are proven', async () => {
    const state = { unproven: false };
    const views = vi.fn((_event: unknown, args: readonly unknown[], _document: { id: string; signal: AbortSignal }) =>
      (args[1] as { op?: string } | null)?.op === 'native-interest' ? undefined : Promise.resolve('view'));
    const r = register({ ...HOST_PLUGIN_UI_ALIAS, invoke: views }, { captureWindow: () => { if (state.unproven) throw new Error('[PERMISSION_DENIED] window not proven'); } });
    await expect(r.call(fakeSender(), MCP_APPS_INVOKE, 'sess-1', { op: 'open' })).rejects.toThrow(/PERMISSION_DENIED/);
    const sender = fakeSender();
    r.trusted.add(sender);
    state.unproven = true;
    await expect(r.call(sender, MCP_APPS_INVOKE, 'sess-1', { op: 'open' })).rejects.toThrow(/PERMISSION_DENIED/);
    expect(views).not.toHaveBeenCalled();
    state.unproven = false;
    await expect(r.call(sender, MCP_APPS_INVOKE, 'sess-1', { op: 'open' })).resolves.toBe('view');
    expect(r.invoke).not.toHaveBeenCalled();
    const document = views.mock.calls[0]![2];
    await expect(r.call(sender, MCP_APPS_INVOKE, null, { op: 'native-interest', epoch: '1', entries: [] })).resolves.toEqual({ updates: [] });
    expect(r.invoke.mock.calls[0]![2].id).toBe(document.id);
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(document.signal.aborted).toBe(true);
  });
});

describe('attached draft validation', () => {
  const owner = { dataOwnerId: 'a', ownerGeneration: 3 };
  const request = { op: 'check-draft-append-v1', instanceId: 'phrases', sessionId: 'task', contributionId: 'plain',
    approvalRevision: 'one', ownerStamp: owner, stateRevision: null };
  const denied = { op: request.op, ok: false, reason: 'unavailable' };
  const accepted = { op: request.op, ok: true, text: 'A' };

  function start() {
    const current = { owner, abort: new AbortController() };
    const pending = Promise.withResolvers<unknown>();
    const reply = Promise.withResolvers<unknown>();
    const send = vi.fn(reply.resolve);
    const warn = vi.fn();
    const check = createHostDraftCheck({
      readOwner: () => current.owner,
      captureTrusted: () => ({ id: 'win', signal: current.abort.signal }),
      proxy: { invoke: () => pending.promise }, warn,
    });
    check({ set returnValue(value: unknown) { send(value); } }, [request]);
    return { current, pending, reply: reply.promise, send, warn };
  }

  it('rejects a late grant after navigation or account change and ignores obsolete roster replies', async () => {
    const navigation = start();
    navigation.current.abort.abort();
    navigation.pending.resolve(accepted);
    expect(await navigation.reply).toEqual(denied);
    const switched = start();
    switched.current.owner = { ...owner, ownerGeneration: 4 };
    switched.pending.resolve(accepted);
    expect(await switched.reply).toEqual(denied);
    const oldHost = start();
    oldHost.pending.resolve({ ghosts: [] });
    expect(await oldHost.reply).toEqual(denied);
  });

  it('unblocks the renderer on timeout and never delivers a second result', async () => {
    vi.useFakeTimers();
    try {
      const f = start();
      await vi.advanceTimersByTimeAsync(300);
      expect(await f.reply).toEqual(denied);
      f.pending.resolve(accepted);
      await vi.runAllTimersAsync();
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.warn).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('desktop registration', () => {
  it('serves both the GitHub sign-in and the plugin views while the views entry stays closed to renderers', async () => {
    const source = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8');
    const start = source.indexOf('{', source.indexOf('const routed = registerHostIpcProxies('));
    const literal = source.slice(start, source.indexOf('    observeEvent:', start));
    const compiled = transpileModule(`const registration = ${literal}};`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
    const openGithubSignIn = vi.fn(() => true);
    const views = vi.fn(() => Promise.resolve('view'));
    const signIn = [findHostIpcEntry('ghosts:install-github-release')!, findHostIpcEntry('ghosts:github-release')!];
    const redeemDrag = vi.fn(() => Promise.resolve('dropped'));
    const pluginAppEntry = findHostIpcEntry('plugin-ui:views')!;
    const pluginActionEntry = findHostIpcEntry('plugin-ui:actions')!;
    const interest = findHostIpcEntry(PLUGIN_UI_NATIVE_INTEREST)!;
    const scope = { vaultWindow: undefined, ipcMain: undefined, openGithubSignIn, pluginAppEntry, pluginActionEntry, draftCheckEntry, interestV2Entry, localAgentControls: [], relayHostControls: [],
      HOST_IPC_ENTRIES: [], HOST_PLUGIN_UI_ALIAS, pluginViews: { invoke: views, redeemDrag } };
    const { ipcMain: _ipcMain, ...registration } = new Function(...Object.keys(scope), `${compiled}\nreturn registration;`)(...Object.values(scope)) as Registration;
    const r = register(undefined, { registration: { ...registration, entries: [...signIn, pluginAppEntry, pluginActionEntry, interest, draftCheckEntry, interestV2Entry] } });
    const sender = fakeSender();
    r.trusted.add(sender);
    for (const entry of signIn) await expect(r.call(sender, entry.channel, 'sign-in')).resolves.toBe(true);
    expect(openGithubSignIn).toHaveBeenCalledTimes(2);
    await expect(r.call(sender, MCP_APPS_INVOKE, 'sess-1', { op: 'open' })).resolves.toBe('view');
    expect(views).toHaveBeenCalledTimes(1);
    expect(r.handlers.has(pluginAppEntry.channel)).toBe(false);
    expect(r.handlers.has(pluginActionEntry.channel)).toBe(false);
    expect(r.handlers.has(draftCheckEntry.channel)).toBe(false);
    expect(r.handlers.has(interestV2Entry.channel)).toBe(false);
    await expect(r.call(fakeSender(), 'maker:redeem-composer-attachment-drag', {})).rejects.toThrow(/PERMISSION_DENIED/);
    expect(redeemDrag).not.toHaveBeenCalled();
    await expect(r.call(sender, 'maker:redeem-composer-attachment-drag', {})).resolves.toBe('dropped');
    const calls = source.slice(source.indexOf('{', source.indexOf('pluginViews = createHostPluginViews(')), source.indexOf('const routed = registerHostIpcProxies('));
    const deps = transpileModule(`const deps = ${calls.slice(0, calls.lastIndexOf(')'))};`, { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
    const route = new Function('pluginAppEntry', 'pluginActionEntry', 'ipcProxy', `${deps}\nreturn deps.invoke;`)(pluginAppEntry, pluginActionEntry, { invoke: (entry: { channel: string }) => entry.channel }) as (request: object) => string;
    expect(['plugin-action', 'plugin-action-cancel', 'open'].map(action => route({ action }))).toEqual(['plugin-ui:actions', 'plugin-ui:views', 'plugin-ui:views']);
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
