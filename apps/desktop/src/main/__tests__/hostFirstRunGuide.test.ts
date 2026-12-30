import { EventEmitter, once } from 'node:events';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { findHostIpcEntry, HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import type { ModelPageConnection } from '../../shared/officialModelPaging';
import { createHostIpcProxy, registerHostIpcProxies } from '../host-ipc-proxy';
import { createHostWindowRoles } from '../hostWindowRoleCore';
import { answerSetupWindow, installSetupWindow } from '../setup-migration/setupWindowCore';

const channel = 'setup-migration:first-run-guide';
const entry = findHostIpcEntry(channel)!;
const guide = { show: true, migration: false, legacyMigrated: false };

afterEach(() => { vi.useRealTimers(); });

function setup(revokeOnTicket = false) {
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const document = new AbortController();
  const events = new EventEmitter();
  const send = vi.fn(() => Response.json({ ok: true, result: guide }));
  let stream: ModelPageConnection | undefined;
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
    readOwner: () => owner, applyAuthState: vi.fn(), modelConnection: () => stream,
    waitForGuideConnection: signal => once(events, 'ready', { signal }).then(([connection]) => connection),
    fetch: async url => {
      if (String(url).endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel, fingerprint: hostIpcFingerprint(entry) }] });
      if (String(url).endsWith(hostIpcPath(channel))) return send();
      if (revokeOnTicket) owner.canEnterApp = false;
      return Response.json({ ok: true, result: 'ticket' });
    },
  });
  const connect = () => {
    stream = { id: 'connection', instance: 'host', owner: { ...owner }, signal: new AbortController().signal };
    events.emit('ready', stream);
  };
  const invoke = () => proxy.invoke(entry, [{ ticket: 'guide' }], { id: 'window', signal: document.signal });
  return { invoke, send, connect, owner, document, events };
}

it.each(['ready', 'late', 'switch', 'close', 'revoked', 'ticket-revoked', 'replaced', 'timeout'])(
  'binds the first guide to its original window and account (%s)', async scenario => {
    vi.useFakeTimers();
    const { invoke, send, connect, owner, document, events } = setup(scenario === 'ticket-revoked');
    try {
      if (scenario === 'ready') connect();
      const pending = invoke().catch(error => error);
      await vi.advanceTimersByTimeAsync(300);
      if (scenario !== 'ready') expect(send).not.toHaveBeenCalled();
      if (scenario === 'switch') owner.ownerGeneration++;
      if (scenario === 'close') document.abort();
      if (scenario === 'revoked') owner.canEnterApp = false;
      if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(5_000);
      if (scenario !== 'ready') connect();
      if (scenario === 'replaced') connect();
      const result = await pending;
      if (scenario === 'ready' || scenario === 'late') {
        expect(result).toEqual(guide);
        expect(send).toHaveBeenCalledOnce();
      } else {
        expect(result).toBeInstanceOf(Error);
        expect(send).not.toHaveBeenCalled();
      }
      expect(events.listenerCount('ready')).toBe(0);
    } finally {
      document.abort();
    }
  },
);

it.each(['ready', 'late', 'detached', 'relogin'])('binds the guide and group reads to the original frame and account (%s)', async scenario => {
  const owner = { dataOwnerId: 'account', ownerGeneration: 7, canEnterApp: true };
  const frame = { url: 'file:///fixture/index.html', parent: null, detached: false, isDestroyed: () => false };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  const windows = createHostWindowRoles({
    main: () => win, fromSender: () => win, secondary: () => false, trusted: () => true, shell: url => url === frame.url,
  });
  installSetupWindow({
    owner: () => owner.dataOwnerId,
    accountState: () => ({ generation: owner.ownerGeneration, boundaryPending: false }),
    capture: () => ({ document: frame, senderId: 1, generation: 1, assertCurrent: vi.fn(), assertDelivery: vi.fn() }),
    service: { legacyMigrated: () => false, looksNew: async () => true, buildPreview: vi.fn(), reserveHostPlan: vi.fn(),
      refreshChecklist: vi.fn() },
  });
  const group = findHostIpcEntry('maker:bot-group:get')!;
  const entries = [entry, group];
  const waiting = Promise.withResolvers<ModelPageConnection>();
  const waitForGuideConnection = vi.fn(() => waiting.promise);
  const lifetime = new AbortController();
  const opens: unknown[] = [];
  const reads: string[] = [];
  let stream: ModelPageConnection | undefined;
  const connect = () => {
    stream = { id: 'stream', instance: 'host', signal: lifetime.signal, owner: { ...owner } };
    windows.ready({ streamId: stream.id, signal: lifetime.signal, windowChallenge: 'A'.repeat(43), subscribe: vi.fn() });
    waiting.resolve(stream);
  };
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host', windows,
    readOwner: () => owner, applyAuthState: vi.fn(), modelConnection: () => stream,
    waitForGuideConnection,
    async fetch(url, init) {
      if (String(url).endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: entries.map(e => ({ channel: e.channel, fingerprint: hostIpcFingerprint(e) })) });
      const body = JSON.parse(String(init?.body));
      const document = new Headers(init?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER)!;
      if (body.operation === 'open') opens.push(body);
      if (String(url).endsWith(hostIpcPath(channel))) {
        await answerSetupWindow({ action: 'open', channel, document, ticket: body.args[0].ticket }, lifetime.signal);
        return Response.json({ ok: true, result: guide });
      }
      if (String(url).endsWith(hostIpcPath(group.channel))) {
        reads.push(document);
        return Response.json({ ok: true, result: { ok: true, group: {} } });
      }
      return Response.json({ ok: true, result: 'ticket' });
    },
  });
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  registerHostIpcProxies({ entries, proxy, ipcMain: { removeHandler: vi.fn(), handle: (name, fn) => handlers.set(name, fn) },
    admit: { 'trusted-app-renderer': vi.fn(), 'trusted-main-shell-renderer': vi.fn(), 'trusted-main-window-main-frame': vi.fn() } });
  try {
    if (scenario === 'ready') connect();
    const result = handlers.get(channel)!(event);
    if (scenario === 'ready') {
      expect(waitForGuideConnection).not.toHaveBeenCalled();
    } else {
      expect(waitForGuideConnection).toHaveBeenCalledOnce();
      expect(opens).toHaveLength(0);
      if (scenario === 'detached') frame.detached = true;
      if (scenario === 'relogin') owner.ownerGeneration++;
      connect();
    }
    if (scenario === 'detached') {
      await expect(result).rejects.toThrow('Original Host window retired');
      expect(opens).toHaveLength(0);
      return;
    }
    if (scenario === 'relogin') {
      await expect(result).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
      expect(opens).toHaveLength(0);
      expect(await handlers.get(channel)!(event)).toEqual(guide);
    } else {
      expect(await result).toEqual(guide);
    }
    await handlers.get(group.channel)!(event, 'group');
    await handlers.get(group.channel)!(event, 'group');
    expect(reads).toEqual([expect.any(String), reads[0]]);
    expect(opens).toEqual([expect.objectContaining({ windowBinding: expect.objectContaining({
      documentId: reads[0], windowRole: 'main', streamId: 'stream', proof: expect.any(String),
      ownerStamp: { dataOwnerId: 'account', ownerGeneration: scenario === 'relogin' ? 8 : 7 },
    }) })]);
  } finally {
    sender.emit('destroyed');
    lifetime.abort();
  }
});
