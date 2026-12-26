import { randomBytes, randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createHostIpcDocumentPolicy,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy.js';
import { createHostWindowRoles } from '../hostWindowRoleCore.js';
import { DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS } from '../maker-ipc/writableDirectoryPickerGrant.js';

vi.mock('electron', () => ({ BrowserWindow: {} }));

const write: HostIpcEntry = {
  channel: 'fixture:window-write', contractVersion: 1, access: 'write', documentScope: 'connection',
  nativeOnly: true, audience: ['local'], sender: 'trusted-app-renderer', params: [], result: { type: 'boolean' },
};
const read: HostIpcEntry = { ...write, channel: 'fixture:window-read', access: 'read' };
const entries = [write, read];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_800_000_000_000);
});
afterEach(() => { vi.useRealTimers(); });

function newDocumentId() {
  const time = Date.now().toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
}

function fixture(renewReply?: Promise<void>) {
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const stream = { id: randomUUID(), instance: 'host', owner, signal: new AbortController().signal };
  const frame = { url: 'file:///index.html', parent: null, detached: false, send: vi.fn(), isDestroyed: () => false };
  const sender = { id: 1, mainFrame: frame, isDestroyed: () => false };
  const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  const windows = createHostWindowRoles({
    main: () => window, secondary: () => false, trusted: () => true, shell: () => true, fromSender: () => window,
  });
  windows.ready({
    streamId: stream.id, signal: stream.signal, windowChallenge: randomBytes(32).toString('base64url'), subscribe: () => () => {},
  });
  const abort = new AbortController();
  const document = { id: newDocumentId(), signal: abort.signal };
  windows.capture({ sender, senderFrame: frame } as unknown as IpcMainInvokeEvent, { id: document.id, abort });

  const active = new Map<string, { ticket: string; expires: number }>();
  const retired = new Set<string>();
  const operations: string[] = [];
  const submissions: { ticket: string; status: number }[] = [];
  let dropReply = false;
  let expireDuringWrite = false;
  let denyNextOpen = false;
  let denyWrite = false;
  const live = (id: string) => {
    const life = active.get(id);
    if (life && life.expires <= Date.now()) { active.delete(id); retired.add(id); return undefined; }
    return life;
  };
  const denied = () => Response.json({ ok: false, error: {
    code: 'PERMISSION_DENIED', message: 'The window document or directory selection is no longer authorized',
  } }, { status: 403 });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', instanceId: 'host', token: 'fixture', windows, modelConnection: () => stream,
    documentPolicy: createHostIpcDocumentPolicy(entries), readOwner: () => owner, applyAuthState() {},
    async fetch(url, init) {
      const target = decodeURIComponent(String(url));
      if (target.endsWith('ipc-manifest')) return Response.json({ protocol: 1, instanceId: 'host',
        entries: entries.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })) });
      const id = new Headers(init?.headers).get(HOST_IPC_CALLER_DOCUMENT_HEADER)!;
      const body = JSON.parse(String(init?.body));
      const life = live(id);
      if (target.endsWith('/api/im/regional-handover')) {
        if (!life || life.ticket !== body.documentTicket) return denied();
        return Response.json({ instance: 'host', document: id, operationId: body.operationId, result: null });
      }
      if (!target.endsWith(DOCUMENT_LIFETIME_CONTROL)) {
        const status = life && life.ticket === body.documentTicket ? 200 : 403;
        submissions.push({ ticket: body.documentTicket, status });
        if (expireDuringWrite) vi.setSystemTime(Date.now() + DOCUMENT_LIFETIME_MS);
        if (denyWrite) return denied();
        if (dropReply) throw new Error('reply lost');
        return status === 200 ? Response.json({ ok: true, result: true }) : denied();
      }
      operations.push(body.operation);
      if (body.operation === 'open') {
        if (denyNextOpen) { denyNextOpen = false; return denied(); }
        if (body.windowBinding?.documentId !== id) return denied();
        if (life || retired.has(id)) return denied();
        const ticket = randomUUID();
        active.set(id, { ticket, expires: body.born + DOCUMENT_LIFETIME_MS });
        return Response.json({ ok: true, result: ticket });
      }
      if (!life || life.ticket !== body.ticket) return denied();
      if (body.operation === 'renew') {
        life.expires = body.sent + DOCUMENT_LIFETIME_MS;
        await renewReply;
      } else { active.delete(id); retired.add(id); }
      return Response.json({ ok: true, result: true });
    },
  });
  const invoke = (entry: HostIpcEntry) => proxy.invoke(entry, [], document)
    .then(value => ({ value }), (error: { code?: string }) => ({ code: error.code }));
  return {
    invoke, operations, submissions, proxy, document, owner, stream, active, abort,
    target: { contents: sender, frame, pageGeneration: () => 1, watchGone: () => () => {} },
    loseReplies() { dropReply = true; },
    delayReply() { expireDuringWrite = true; },
    rejectOpening() { denyNextOpen = true; },
    rejectWrite() { denyWrite = true; },
  };
}

async function sleepPastExpiry() {
  vi.setSystemTime(Date.now() + DOCUMENT_LIFETIME_MS + 60_000);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
}

it.each([['write', write], ['read', read]] as const)(
  'an open window obtains a fresh ticket for a %s after sleeping past expiry', async (_kind, entry) => {
    const f = fixture();
    expect(await f.invoke(entry)).toEqual({ value: true });
    const stale = f.submissions[0]!.ticket;
    await sleepPastExpiry();

    const outcomes = [await f.invoke(entry), await f.invoke(entry)];

    expect({ outcomes, staleSubmissions: f.submissions.slice(1).filter(call => call.ticket === stale).length })
      .toEqual({ outcomes: [{ value: true }, { value: true }], staleSubmissions: 0 });
    expect(f.submissions.map(call => call.status)).toEqual([200, 200, 200]);
    expect(f.operations.filter(operation => operation === 'open')).toHaveLength(2);
  },
);

it('a write whose reply is lost stays unknown and is sent only once', async () => {
  const f = fixture();
  expect(await f.invoke(write)).toEqual({ value: true });
  f.loseReplies();
  expect(await f.invoke(write)).toEqual({ code: 'RESULT_UNKNOWN' });
  expect(f.submissions).toHaveLength(2);
});

it('shares a single replacement at the deadline even before the renewal timer runs', async () => {
  const f = fixture();
  await f.invoke(read);
  vi.setSystemTime(Date.now() + DOCUMENT_LIFETIME_MS);
  expect(await Promise.all([f.invoke(read), f.invoke(write)])).toEqual([{ value: true }, { value: true }]);
  expect(f.operations.filter(op => op === 'open')).toHaveLength(2);
  expect(f.submissions[1]!.ticket).not.toBe(f.submissions[0]!.ticket);
  expect(f.submissions[2]!.ticket).toBe(f.submissions[1]!.ticket);
});

it('shares one fresh registration on concurrent wake and rotates again on a second sleep', async () => {
  const f = fixture();
  expect(await f.invoke(read)).toEqual({ value: true });
  for (let i = 0; i < 2; i++) {
    vi.setSystemTime(Date.now() + DOCUMENT_LIFETIME_MS + 1);
    expect(await Promise.all([f.invoke(read), f.invoke(write)])).toEqual([{ value: true }, { value: true }]);
  }
  expect(f.operations.filter(op => op === 'open')).toHaveLength(3);
  expect(f.submissions).toHaveLength(5);
  expect(new Set(f.submissions.map(call => call.ticket)).size).toBe(3);
});

it('submits a write just once when its reply is lost after wake', async () => {
  const f = fixture();
  expect(await f.invoke(read)).toEqual({ value: true });
  await sleepPastExpiry();
  f.loseReplies();
  expect(await f.invoke(write)).toEqual({ code: 'RESULT_UNKNOWN' });
  expect(f.submissions.map(s => s.status)).toEqual([200, 200]);
  expect(f.submissions[1]!.ticket).not.toBe(f.submissions[0]!.ticket);
});

it('does not send a write on a rejected replacement and uses a new document on the next request', async () => {
  const f = fixture();
  await f.invoke(read);
  await sleepPastExpiry();
  f.rejectOpening();
  expect(await f.invoke(write)).toEqual({ code: 'PERMISSION_DENIED' });
  expect(f.submissions).toHaveLength(1);
  expect(f.operations.filter(op => op === 'open')).toHaveLength(2);
  expect(await f.invoke(write)).toEqual({ value: true });
  expect(f.submissions).toHaveLength(2);
});

it('does not reopen native authorization or a revoked page after expiry', async () => {
  const f = fixture();
  await f.invoke(read);
  await sleepPastExpiry();
  await expect(f.proxy.nativeAuthorization!(f.document)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  f.abort.abort();
  await f.invoke(write);
  expect(f.operations).toEqual(['open']);
  expect(f.submissions).toHaveLength(1);
});

it.each(['expired', 'denied'])('never replays a dispatched write when its reply is %s', async mode => {
  const f = fixture();
  if (mode === 'expired') f.delayReply();
  else f.rejectWrite();
  expect(await f.invoke(write)).toEqual({ code: mode === 'expired' ? 'RESULT_UNKNOWN' : 'PERMISSION_DENIED' });
  expect(f.submissions).toHaveLength(1);
  expect(f.operations).toEqual(['open']);
});

it('uses the replacement document for regional requests and accepts only its pushes', async () => {
  const f = fixture();
  const old = await f.proxy.openRegional!(f.document, f.target);
  await sleepPastExpiry();
  const link = await f.proxy.openRegional!(f.document, f.target);
  expect(() => old.control.assertCurrent()).toThrow();
  const [current] = f.active.keys();
  expect(current).not.toBe(f.document.id);
  const push = (document: string) => f.proxy.receiveRegional!('wechatBot:state-changed',
    { streamId: f.stream.id, document, value: { status: 'updated' } }, f.owner);
  expect(push(f.document.id)).toBe(false);
  expect(push(current!)).toBe(true);
  expect(f.target.frame.send).toHaveBeenCalledOnce();
  await expect(link.request({ ...f.owner, profile: 'test', realm: 'local', instance: 'peer' }, 'query', 'op', 1))
    .resolves.toBeNull();
});

it('waits for an in-flight renewal before sending and keeps the confirmed ticket', async () => {
  const renewal = Promise.withResolvers<void>();
  const f = fixture(renewal.promise);
  await f.invoke(read);
  await vi.advanceTimersByTimeAsync(DOCUMENT_LIFETIME_MS / 3);
  vi.setSystemTime(Date.now() + DOCUMENT_LIFETIME_MS * 2 / 3 + 1);
  const writeResult = f.invoke(write);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.operations).toEqual(['open', 'renew']);
  expect(f.submissions).toHaveLength(1);
  renewal.resolve();
  expect(await writeResult).toEqual({ value: true });
  expect(f.submissions.map(call => call.ticket)).toEqual([f.submissions[0]!.ticket, f.submissions[0]!.ticket]);
  expect(f.operations).toEqual(['open', 'renew']);
});

it.each(['fresh', 'wake', 'read-first', 'lost-reply'] as const)('exits local mode through the registered window (%s)', async mode => {
  const { requestWindowLocalMode } = await import('../host-window-adapters/m8LocalModeRequest.js');
  const f = fixture();
  f.owner.dataOwnerId = 'local-v1';
  expect(await f.invoke(read)).toEqual({ value: true });
  if (mode !== 'fresh') await sleepPastExpiry();
  if (mode === 'read-first') expect(await f.invoke(read)).toEqual({ value: true });
  const result = {
    mode: 'signed-out', owner: null, dataOwnerId: null, ownerGeneration: 2, canEnterApp: false,
    user: null, authenticated: false, isAuthenticated: false,
  };
  const client = {
    instanceId: 'host',
    request: vi.fn(async (path: string, body: { window?: string; stream?: string; document?: string; committed?: string } | null) => {
      if (path === '/api/auth/state') return result;
      if (body?.committed) return { instance: 'host', document: body.window, committed: true };
      if (body?.window) {
        expect(body.stream).toBe(f.stream.id);
        expect(f.active.has(body.window)).toBe(true);
        return { instance: 'host', document: body.window, ticket: 'mode-change' };
      }
      if (mode === 'lost-reply') throw new Error('reply lost');
      return { instance: 'host', document: body?.document, state: result };
    }),
  };
  const host = { instance: () => 'host', connectedClient: () => client, authClient: () => client };
  const source = { mode: 'local' as const, dataOwnerId: f.owner.dataOwnerId, ownerGeneration: 1 };
  const reply = await requestWindowLocalMode({} as IpcMainInvokeEvent, 'exit-local',
    { ...f.document, assertCurrent: vi.fn() }, host as unknown as Parameters<typeof requestWindowLocalMode>[3],
    () => source, doc => f.proxy.openLocalModeWindow!(doc));
  expect(reply).toEqual(result);
  const calls = client.request.mock.calls;
  const wireId = calls[0]![1]!.window;
  if (mode === 'fresh') expect(wireId).toBe(f.document.id);
  else expect(wireId).not.toBe(f.document.id);
  expect(calls.map(([, body]) => body).filter(body => body?.document)).toEqual([{ document: 'mode-change' }]);
  expect(calls).toHaveLength(mode === 'lost-reply' ? 4 : 2);
  if (mode === 'lost-reply') expect(calls[3]![1]).toEqual({ committed: 'mode-change', window: wireId });
});
