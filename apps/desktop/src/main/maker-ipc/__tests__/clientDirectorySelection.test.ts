import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHostIpcDocumentPolicy, findHostIpcEntry, HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS, recordClientDirectorySelection, takeClientDirectorySelections } from '../writableDirectoryPickerGrant.js';
import { authorizeRecentWritablePick, captureClientWritablePick, recordClientWritablePick } from '../clientWritableDirectoryPickCore.js';

const owner = { dataOwnerId: 'account', ownerGeneration: 3, canEnterApp: true };
const recentGrantWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger: (scope: string) => scope === 'writable-directory:recent-grant'
      ? { ...actual.createLogger(scope), warn: recentGrantWarn }
      : actual.createLogger(scope),
  };
});
const legacyLifetime = createHostIpcDocumentPolicy([]);
const entry: HostIpcEntry = { channel: 'maker:set-writable-dirs', contractVersion: 1, access: 'write',
  audience: ['local'], sender: 'trusted-app-renderer', params: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], result: { type: 'boolean' } };

async function directory() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'client-directory-selection-')));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it('forwards the native selection once and retires the original window on navigation', async () => {
  const dir = await directory();
  const calls: { id: string; body: { operation?: string; writableSelections?: unknown[] } }[] = [];
  const ended = Promise.withResolvers<void>();
  const proxy = createHostIpcProxy({ documentPolicy: legacyLifetime, instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      calls.push({ body, id: new Headers(options?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER)! });
      if (body.operation === 'retire') ended.resolve();
      return Response.json({ ok: true, result: pathname.endsWith(DOCUMENT_LIFETIME_CONTROL) && body.operation === 'open' ? 'ticket' : true });
    },
  });
  const emitter = new EventEmitter();
  const sender = emitter as unknown as IpcMainInvokeEvent['sender'];
  const event = { sender } as IpcMainInvokeEvent;
  type Register = Parameters<typeof registerHostIpcProxies>[0];
  let track!: Parameters<NonNullable<Register['trackWebContents']>>[0];
  let invoke!: Parameters<Register['ipcMain']['handle']>[1];
  registerHostIpcProxies({ proxy, entries: [entry], trackWebContents: fn => { track = fn; },
    ipcMain: { removeHandler() {}, handle(_, fn) { invoke = fn; } },
    admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
  const doc = track(sender);
  onTestFinished(() => { emitter.emit('destroyed'); });
  const scope = { owner, document: doc.id, instance: 'host', sessionId: 'task' };
  await recordClientDirectorySelection(scope, doc.signal, dir);
  await invoke(event, 'task', [dir]);
  await invoke(event, 'task', [dir]);
  emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  emitter.emit('render-process-gone');
  await ended.promise;
  expect(calls.map(call => call.id)).toEqual(Array(4).fill(doc.id));
  expect(calls.map(call => call.body.operation ?? 'write')).toEqual(['open', 'write', 'write', 'retire']);
  expect(calls[1]!.body.writableSelections).toMatchObject([{ sessionId: 'task', owner: { dataOwnerId: 'account', ownerGeneration: 3 }, root: { path: dir } }]);
  expect(calls[2]!.body.writableSelections).toEqual([]);
  expect(doc.signal.aborted).toBe(true);
});

it('drops a picker result for a retired document and isolates grants across document signals', async () => {
  const dir = await directory();
  const first = new AbortController(), other = new AbortController();
  const scope = { document: 'window', owner, instance: 'host', sessionId: 'task' };
  const late = recordClientDirectorySelection(scope, first.signal, dir);
  first.abort();
  await expect(late).rejects.toThrow();
  expect(takeClientDirectorySelections(scope, other.signal, [dir])).toEqual([]);
  await recordClientDirectorySelection(scope, other.signal, dir);
  expect(takeClientDirectorySelections({ ...scope, sessionId: 'other' }, other.signal, [dir])).toEqual([]);
  expect(takeClientDirectorySelections({ ...scope, owner: { ...owner, ownerGeneration: 4 } }, other.signal, [dir])).toEqual([]);
  expect(takeClientDirectorySelections(scope, other.signal, [dir])).toHaveLength(1);
  expect(takeClientDirectorySelections(scope, other.signal, [dir])).toEqual([]);
});

it('retries transient document renewal failures within lifetime and resumes normal cadence', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let renewCalls = 0;
  const operations: string[] = [];
  const proxy = createHostIpcProxy({ documentPolicy: legacyLifetime, instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      operations.push(body.operation ?? 'write');
      if (body.operation === 'open') return Response.json({ ok: true, result: 'ticket-1' });
      if (body.operation === 'renew') {
        renewCalls += 1;
        if (renewCalls === 1) throw new Error('ECONNRESET');
        if (renewCalls === 2) return Response.json({ ok: false }, { status: 503 });
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    },
  });
  const doc = { id: 'renew-recover', signal: new AbortController().signal };
  onTestFinished(() => { proxy.retireDocument?.(doc.id); });
  await proxy.invoke(entry, ['task', []], doc);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 12);
  expect(renewCalls).toBe(2);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 12);
  expect(renewCalls).toBe(3);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(4);
  await proxy.invoke(entry, ['task', []], doc);
  expect(operations.filter(op => op === 'open')).toHaveLength(1);
  proxy.retireDocument?.(doc.id);
  const countAtRetire = renewCalls;
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS);
  expect(renewCalls).toBe(countAtRetire);
});

it('stops retrying after a definitive renewal rejection without reopening a new born timestamp', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let openCalls = 0;
  let renewCalls = 0;
  let writeCalls = 0;
  let retireCalls = 0;
  const proxy = createHostIpcProxy({ documentPolicy: legacyLifetime, instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      if (body.operation === 'open') {
        openCalls += 1;
        return Response.json({ ok: true, result: 'ticket-1' });
      }
      if (body.operation === 'renew') {
        renewCalls += 1;
        return Response.json({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'expired' } }, { status: 403 });
      }
      if (body.operation === 'retire') {
        retireCalls += 1;
        return Response.json({ ok: true, result: true });
      }
      writeCalls += 1;
      return writeCalls === 1
        ? Response.json({ ok: true, result: true })
        : Response.json({ ok: false, error: { code: 'PERMISSION_DENIED', message: 'expired' } }, { status: 403 });
    },
  });
  const doc = { id: 'renew-rejected', signal: new AbortController().signal };
  onTestFinished(() => { proxy.retireDocument?.(doc.id); });
  await proxy.invoke(entry, ['task', []], doc);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS);
  expect(renewCalls).toBe(1);
  await expect(proxy.invoke(entry, ['task', []], doc)).rejects.toThrow(/expired|PERMISSION_DENIED/i);
  expect(openCalls).toBe(1);
  expect(renewCalls).toBe(1);
  proxy.retireDocument?.(doc.id);
  await Promise.resolve();
  expect(retireCalls).toBe(1);
});

it('stops bounded background retries after dropped replies, resumes renewal on later call, and still retires on navigation', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let openCalls = 0;
  let renewCalls = 0;
  let retireCalls = 0;
  let dropRenew = true;
  const proxy = createHostIpcProxy({ documentPolicy: legacyLifetime, instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      if (body.operation === 'open') {
        openCalls += 1;
        return Response.json({ ok: true, result: 'ticket-1' });
      }
      if (body.operation === 'renew') {
        renewCalls += 1;
        if (dropRenew) throw new Error('ETIMEDOUT');
        return Response.json({ ok: true, result: true });
      }
      if (body.operation === 'retire') {
        retireCalls += 1;
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    },
  });
  const doc = { id: 'renew-expired', signal: new AbortController().signal };
  onTestFinished(() => { proxy.retireDocument?.(doc.id); });
  await proxy.invoke(entry, ['task', []], doc);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS);
  expect(renewCalls).toBeGreaterThan(1);
  const countAtExpiry = renewCalls;
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS);
  expect(renewCalls).toBe(countAtExpiry);
  dropRenew = false;
  await proxy.invoke(entry, ['task', []], doc);
  expect(openCalls).toBe(1);
  expect(renewCalls).toBe(countAtExpiry + 1);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(countAtExpiry + 2);
  proxy.retireDocument?.(doc.id);
  proxy.retireDocument?.(doc.id);
  await Promise.resolve();
  expect(retireCalls).toBe(1);
});

it('defers renewal across a transient owner-boundary pending state without dropping the cached lease', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let pending = false;
  let openCalls = 0;
  let renewCalls = 0;
  const proxy = createHostIpcProxy({ documentPolicy: legacyLifetime, instanceId: 'host', baseUrl: 'http://localhost', token: 'test',
    readOwner: () => owner, isOwnerBoundaryPending: () => pending, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      if (body.operation === 'open') {
        openCalls += 1;
        return Response.json({ ok: true, result: 'ticket-1' });
      }
      if (body.operation === 'renew') {
        renewCalls += 1;
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    },
  });
  const doc = { id: 'renew-boundary-pending', signal: new AbortController().signal };
  onTestFinished(() => { proxy.retireDocument?.(doc.id); });
  await proxy.invoke(entry, ['task', []], doc);
  pending = true;
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(0);
  pending = false;
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 12);
  expect(renewCalls).toBe(1);
  await proxy.invoke(entry, ['task', []], doc);
  expect(openCalls).toBe(1);
});

it('skips sending an expired renewal after clock jump and does not retry non-transient statuses like 204', async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let renewCalls = 0;
  let retireCalls = 0;
  let mode: 'sleep' | '204' = 'sleep';
  const proxy = createHostIpcProxy({ documentPolicy: legacyLifetime, instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner, applyAuthState() {},
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] });
      if (body.operation === 'open') return Response.json({ ok: true, result: 'ticket-1' });
      if (body.operation === 'renew') {
        renewCalls += 1;
        return mode === '204' ? new Response(null, { status: 204 }) : Response.json({ ok: true, result: true });
      }
      if (body.operation === 'retire') {
        retireCalls += 1;
        return Response.json({ ok: true, result: true });
      }
      return Response.json({ ok: true, result: true });
    },
  });
  const slept = { id: 'renew-slept', signal: new AbortController().signal };
  await proxy.invoke(entry, ['task', []], slept);
  vi.setSystemTime(Date.now() + DOCUMENT_LIFETIME_MS + 50_000);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(0);
  proxy.retireDocument?.(slept.id);
  await Promise.resolve();
  expect(retireCalls).toBe(1);

  mode = '204';
  const unexpectedStatus = { id: 'renew-204', signal: new AbortController().signal };
  await proxy.invoke(entry, ['task', []], unexpectedStatus);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  expect(renewCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS);
  expect(renewCalls).toBe(1);
  proxy.retireDocument?.(unexpectedStatus.id);
  await Promise.resolve();
  expect(retireCalls).toBe(2);
});

it('a connected native window forwards only the directory its own picker recorded for the same account, Host and page', async () => {
  const dir = await directory();
  const registered = findHostIpcEntry('maker:set-writable-dirs');
  expect(registered?.documentScope).toBe('connection');
  const calls: { id: string; writableSelections?: { document: string; sessionId: string; root: { path: string } }[] }[] = [];
  const stream = { id: 'stream', instance: 'host', owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
    signal: new AbortController().signal };
  const proxy = createHostIpcProxy({ instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner,
    applyAuthState() {}, modelConnection: () => stream,
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: registered!.channel, fingerprint: hostIpcFingerprint(registered!) }] });
      if (pathname.endsWith(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: body.operation === 'open' ? 'ticket' : true });
      calls.push({ ...body, id: new Headers(options?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER) });
      return Response.json({ ok: true, result: body.args[1] });
    },
  });
  const emitter = new EventEmitter();
  const sender = emitter as unknown as IpcMainInvokeEvent['sender'];
  const event = { sender } as IpcMainInvokeEvent;
  type Register = Parameters<typeof registerHostIpcProxies>[0];
  let track!: Parameters<NonNullable<Register['trackWebContents']>>[0];
  let invoke!: Parameters<Register['ipcMain']['handle']>[1];
  registerHostIpcProxies({ proxy, entries: [registered!], trackWebContents: fn => { track = fn; },
    ipcMain: { removeHandler() {}, handle(_, fn) { invoke = fn; } },
    admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
  onTestFinished(() => { emitter.emit('destroyed'); });
  const view = { owner: { ...owner }, instance: 'host' as string | undefined, boundaryPending: false };
  const window = () => ({ ...view, document: track(sender) });
  const picked = await recordClientWritablePick(captureClientWritablePick(window(), 'task'), dir, window);
  expect(picked).toBe(dir);
  await invoke(event, 'task', [dir]);
  await invoke(event, 'task', [dir]);
  expect(calls.map(call => call.writableSelections?.map(item => [item.sessionId, item.root.path]))).toEqual([[['task', dir]], []]);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DOCUMENT_LIFETIME_MS + 1);
  try {
    await recordClientWritablePick(captureClientWritablePick(window(), 'task'), dir, window);
    await invoke(event, 'task', [dir]);
    const current = calls.at(-1)!;
    expect(current.id).not.toBe(window().document.id);
    expect(current.writableSelections).toMatchObject([{ document: current.id, sessionId: 'task', root: { path: dir } }]);
    await invoke(event, 'task', [dir]);
    expect(calls.at(-1)?.writableSelections).toEqual([]);
  } finally { clock.mockRestore(); }
  for (const change of ['owner', 'instance', 'boundary', 'page'] as const) {
    const pick = captureClientWritablePick(window(), 'task');
    let reads = 0;
    const moving = () => {
      if (++reads === 2) {
        if (change === 'owner') view.owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 };
        if (change === 'instance') view.instance = 'replacement';
        if (change === 'boundary') view.boundaryPending = true;
        if (change === 'page') emitter.emit('did-navigate');
      }
      return window();
    };
    await expect(recordClientWritablePick(pick, dir, moving)).rejects.toThrow(/PRECONDITION_FAILED/);
    Object.assign(view, { owner: { ...owner }, instance: 'host', boundaryPending: false });
    await invoke(event, 'task', [dir]);
    expect(calls.at(-1)?.writableSelections, change).toEqual([]);
  }
  expect(() => captureClientWritablePick({ ...window(), instance: undefined }, 'task')).toThrow(/PRECONDITION_FAILED/);
  expect(() => captureClientWritablePick({ ...window(), document: undefined }, 'task')).toThrow(/PRECONDITION_FAILED/);
});

it('records a recent-project selection as the original window receipt for the connection', async () => {
  const dir = (await directory()).replace(/\\/g, '/');
  const other = (await directory()).replace(/\\/g, '/');
  const registered = findHostIpcEntry('maker:set-writable-dirs');
  const calls: { writableSelections?: { sessionId: string; root: { path: string } }[] }[] = [];
  const stream = { id: 'stream', instance: 'host', owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
    signal: new AbortController().signal };
  const proxy = createHostIpcProxy({ instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner,
    applyAuthState() {}, modelConnection: () => stream,
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: [{ channel: registered!.channel, fingerprint: hostIpcFingerprint(registered!) }] });
      if (pathname.endsWith(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: body.operation === 'open' ? 'ticket' : true });
      calls.push(body);
      return Response.json({ ok: true, result: body.args[1] });
    },
  });
  const emitter = new EventEmitter();
  const sender = emitter as unknown as IpcMainInvokeEvent['sender'];
  const event = { sender } as IpcMainInvokeEvent;
  type Register = Parameters<typeof registerHostIpcProxies>[0];
  let track!: Parameters<NonNullable<Register['trackWebContents']>>[0];
  let invoke!: Parameters<Register['ipcMain']['handle']>[1];
  registerHostIpcProxies({ proxy, entries: [registered!], trackWebContents: fn => { track = fn; },
    ipcMain: { removeHandler() {}, handle(_, fn) { invoke = fn; } },
    admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
  onTestFinished(() => { emitter.emit('destroyed'); });
  const view = { owner: { ...owner }, instance: 'host' as string | undefined, boundaryPending: false };
  const window = () => ({ ...view, document: track(sender) });
  await authorizeRecentWritablePick({
    scopeId: 'task', directory: dir, senderId: 7, isRecentProject: async () => true,
    client: { current: window, listRecentProjects: async () => [dir] },
  });
  await invoke(event, 'task', [dir]);
  expect(calls.at(-1)?.writableSelections?.map(item => [item.sessionId, item.root.path])).toEqual([['task', dir]]);
  await expect(authorizeRecentWritablePick({
    scopeId: 'task', directory: dir, senderId: 7, isRecentProject: async () => true,
    client: { current: window, listRecentProjects: async () => [other] },
  })).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' });
  await invoke(event, 'task', [dir]);
  expect(calls.at(-1)?.writableSelections).toEqual([]);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = authorizeRecentWritablePick({
    scopeId: 'task', directory: dir, senderId: 7, isRecentProject: async () => true,
    client: { current: window, async listRecentProjects() { started.resolve(); await release.promise; return [dir]; } },
  });
  await started.promise;
  view.owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 };
  release.resolve();
  await expect(pending).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  Object.assign(view, { owner: { ...owner } });
  await invoke(event, 'task', [dir]);
  expect(calls.at(-1)?.writableSelections).toEqual([]);
});

it('logs controlled diagnostics without full paths when recent project capture fails', async () => {
  recentGrantWarn.mockClear();
  const baseDir = await directory();
  const missing = path.join(baseDir, 'missing-project').replace(/\\/g, '/');
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const current = () => ({
    document: { id: 'doc', signal: controller.signal },
    owner: { ...owner },
    instance: 'host',
    boundaryPending: false,
  });
  await expect(authorizeRecentWritablePick({
    scopeId: 'task',
    directory: missing,
    senderId: 7,
    isRecentProject: async () => true,
    client: { current, listRecentProjects: async () => [missing] },
  })).rejects.toMatchObject({ code: 'WRITABLE_DIRECTORY_UNAVAILABLE' });
  expect(recentGrantWarn).toHaveBeenCalledTimes(1);
  expect(recentGrantWarn).toHaveBeenCalledWith('recent writable directory capture failed', {
    stage: 'capture_project_root',
    code: 'ENOENT',
    syscall: 'lstat',
    errorName: 'Error',
  });
  expect(JSON.stringify(recentGrantWarn.mock.calls)).not.toContain(missing);
  expect(JSON.stringify(recentGrantWarn.mock.calls)).not.toContain(baseDir);
});

it.each([true, undefined])('forwards matching session import picks only with relocationSelections=%s', async relocationSelections => {
  const dir = await directory();
  const other = await directory();
  const registered = findHostIpcEntry('local-db:session-import:relocate');
  expect(registered?.documentScope).toBe('connection');
  const calls: { writableSelections?: { sessionId: string; root: { path: string } }[] }[] = [];
  const stream = { id: 'stream', instance: 'host', owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
    signal: new AbortController().signal };
  const proxy = createHostIpcProxy({ instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => owner,
    applyAuthState() {}, modelConnection: () => stream,
    async fetch(url, options) {
      const pathname = decodeURIComponent(new URL(String(url)).pathname);
      const body = JSON.parse(String(options?.body));
      if (pathname.endsWith('ipc-manifest')) return Response.json({ relocationSelections, protocol: 1, instanceId: 'host',
        entries: [{ channel: registered!.channel, fingerprint: hostIpcFingerprint(registered!) }] });
      if (pathname.endsWith(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: body.operation === 'open' ? 'ticket' : true });
      calls.push(body);
      return Response.json({ ok: true, result: { ok: true } });
    },
  });
  const emitter = new EventEmitter();
  const sender = emitter as unknown as IpcMainInvokeEvent['sender'];
  const event = { sender } as IpcMainInvokeEvent;
  type Register = Parameters<typeof registerHostIpcProxies>[0];
  let track!: Parameters<NonNullable<Register['trackWebContents']>>[0];
  let invoke!: Parameters<Register['ipcMain']['handle']>[1];
  registerHostIpcProxies({ proxy, entries: [registered!], trackWebContents: fn => { track = fn; },
    ipcMain: { removeHandler() {}, handle(_, fn) { invoke = fn; } },
    admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
  onTestFinished(() => { emitter.emit('destroyed'); });
  const view = { owner: { ...owner }, instance: 'host' as string | undefined, boundaryPending: false };
  const window = () => ({ ...view, document: track(sender) });
  const sessionId = 'session-import';
  expect(await recordClientWritablePick(captureClientWritablePick(window(), sessionId), dir, window)).toBe(dir);
  await invoke(event, { sessionId, workingDir: dir });
  await invoke(event, { sessionId, workingDir: dir });
  await recordClientWritablePick(captureClientWritablePick(window(), 'other-session'), dir, window);
  await invoke(event, { sessionId, workingDir: dir });
  await recordClientWritablePick(captureClientWritablePick(window(), sessionId), other, window);
  await invoke(event, { sessionId, workingDir: dir });
  await invoke(event, { sessionId, workingDir: other });
  if (!relocationSelections) {
    expect(calls).toHaveLength(5);
    for (const call of calls) expect(call).not.toHaveProperty('writableSelections');
    return;
  }
  expect(calls.map(call => call.writableSelections?.map(item => [item.sessionId, item.root.path])))
    .toEqual([[['session-import', dir]], [], [], [], [['session-import', other]]]);
});

it.each(['same-window', 'other-window', 'closed-window', 'other-account'] as const)(
  'session import after the window id was replaced forwards only that window\'s own pick (%s)', async mode => {
    const dir = await directory();
    const registered = findHostIpcEntry('local-db:session-import:relocate');
    const account = { ...owner };
    const stream = { id: 'stream', instance: 'host', owner: account, signal: new AbortController().signal };
    const calls: { id: string; writableSelections?: { document: string; root: { path: string } }[] }[] = [];
    const proxy = createHostIpcProxy({ instanceId: 'host', baseUrl: 'http://localhost', token: 'test', readOwner: () => ({ ...account }),
      applyAuthState() {}, modelConnection: () => stream,
      async fetch(url, options) {
        const pathname = decodeURIComponent(new URL(String(url)).pathname);
        const body = JSON.parse(String(options?.body));
        if (pathname.endsWith('ipc-manifest')) return Response.json({ relocationSelections: true, protocol: 1, instanceId: 'host',
          entries: [{ channel: registered!.channel, fingerprint: hostIpcFingerprint(registered!) }] });
        if (pathname.endsWith(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: body.operation === 'open' ? 'ticket' : true });
        calls.push({ ...body, id: new Headers(options?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER) });
        return Response.json({ ok: true, result: { ok: true } });
      },
    });
    type Register = Parameters<typeof registerHostIpcProxies>[0];
    let track!: Parameters<NonNullable<Register['trackWebContents']>>[0];
    let invoke!: Parameters<Register['ipcMain']['handle']>[1];
    registerHostIpcProxies({ proxy, entries: [registered!], trackWebContents: fn => { track = fn; },
      ipcMain: { removeHandler() {}, handle(_, fn) { invoke = fn; } },
      admit: { 'trusted-app-renderer'() {}, 'trusted-main-shell-renderer'() {}, 'trusted-main-window-main-frame'() {} } });
    const open = () => {
      const emitter = new EventEmitter();
      onTestFinished(() => { emitter.emit('destroyed'); });
      const sender = emitter as unknown as IpcMainInvokeEvent['sender'];
      return { emitter, event: { sender } as IpcMainInvokeEvent,
        window: () => ({ owner: { ...account }, instance: 'host', boundaryPending: false, document: track(sender) }) };
    };
    const first = open();
    const second = open();
    const request = { sessionId: 'session-import', workingDir: dir };
    await invoke(first.event, request);
    await invoke(second.event, request);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DOCUMENT_LIFETIME_MS + 1);
    onTestFinished(() => clock.mockRestore());
    await recordClientWritablePick(captureClientWritablePick(first.window(), 'session-import'), dir, first.window);
    if (mode === 'closed-window') first.emitter.emit('destroyed');
    if (mode === 'other-account') account.ownerGeneration += 1;
    const caller = mode === 'other-window' || mode === 'closed-window' ? second : first;
    await invoke(caller.event, request);
    const sent = calls.at(-1)!;
    if (mode !== 'same-window') {
      expect(sent.writableSelections).toEqual([]);
      return;
    }
    expect(sent.id).not.toBe(first.window().document.id);
    expect(sent.writableSelections).toMatchObject([{ document: sent.id, root: { path: dir } }]);
    await invoke(first.event, request);
    expect(calls.at(-1)?.writableSelections).toEqual([]);
  });
