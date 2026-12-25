import { HOST_IPC_ROUTE_DOCUMENT_POLICY } from '@cindy/maker-shared/host-ipc-native-internal';
import { expect, it } from 'vitest';
import type { WebContents } from 'electron';
import { hostIpcFingerprint, VIEWER_RELAY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../host-ipc-proxy';
import { RemoteViewerConnection } from '../connection';
import { DEFAULT_VIEWER_PREFERENCES } from '../../../shared/remoteDesktopViewer';
import { createViewerRelay } from '../hostRelayCore';

function harness() {
  const sender = { isDestroyed: () => false } as WebContents;
  const owner = { dataOwnerId: 'synthetic', ownerGeneration: 5, canEnterApp: true };
  const connection = new AbortController();
  const page = new AbortController();
  const document = { id: 'viewer-1', signal: page.signal };
  const calls: unknown[] = [];
  const stream = { id: 'stream-1', instance: 'host-1', signal: connection.signal, owner: { ...owner } };
  const proxy = createHostIpcProxy({
    instanceId: stream.instance, baseUrl: 'http://127.0.0.1:41234', token: 'synthetic',
    documentPolicy: HOST_IPC_ROUTE_DOCUMENT_POLICY, modelConnection: () => stream, readOwner: () => ({ ...owner }),
    isOwnerBoundaryPending: () => false, applyAuthState: () => {},
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/control/ipc-manifest')) return Response.json({
        protocol: 1, instanceId: stream.instance,
        entries: [{ channel: VIEWER_RELAY_IPC.channel, fingerprint: hostIpcFingerprint(VIEWER_RELAY_IPC) }],
      });
      if (url.includes(encodeURIComponent('internal:document-lifetime')))
        return Response.json({ ok: true, result: 'viewer-ticket' });
      expect(url).toContain(encodeURIComponent(VIEWER_RELAY_IPC.channel));
      calls.push({ ...JSON.parse(String(init?.body)), headers: init?.headers });
      return Response.json({ ok: true, result: { ok: true, result: { screens: [] } } });
    },
  });
  const relay = createViewerRelay(() => proxy, target => target === sender ? document : undefined);
  return { calls, page, owner, connection, invoke: () => relay(sender, 'peer', { op: 'screens' }, () => {}) };
}

it('negotiates the native viewer relay on the original document through the Desktop proxy', async () => {
  const f = harness();
  await expect(f.invoke()).resolves.toEqual({ ok: true, result: { screens: [] } });
  expect(f.calls).toMatchObject([{ documentTicket: 'viewer-ticket', args: ['peer', { op: 'screens' }] }]);
  expect(JSON.stringify(f.calls)).toContain('viewer-1');
  expect(JSON.stringify(f.calls)).toContain('stream-1');
});

it.each(['document', 'connection', 'owner'])('rejects a stale viewer %s before sending', async boundary => {
  const f = harness();
  if (boundary === 'document') f.page.abort();
  if (boundary === 'connection') f.connection.abort();
  if (boundary === 'owner') f.owner.ownerGeneration++;
  await expect(f.invoke()).rejects.toThrow();
  expect(f.calls).toHaveLength(0);
});

it('compensates a late attached start with exit locking through the original document', async () => {
  const sender = { isDestroyed: () => false } as WebContents;
  const doc = { id: 'original', signal: new AbortController().signal };
  const sent: unknown[] = [];
  let finish!: (result: unknown) => void;
  const client = {
    invoke: async (_entry: unknown, args: unknown[], original: unknown) => {
      expect(original).toBe(doc);
      sent.push(args);
      const { op } = args[1] as { op: string };
      if (op === 'start') return new Promise(resolve => { finish = resolve; });
      return { ok: true, result: { lockOnExit: true } };
    },
  };
  const relay = createViewerRelay(() => client, () => doc);
  const connection = new RemoteViewerConnection({
    owner: () => 'owner',
    request: async (device, message, check, cancel) => {
      const reply = await relay(sender, device, message, check, cancel);
      if (!reply.ok) throw new Error(reply.error.message);
      return reply.result;
    },
    readClipboard: () => '', writeClipboard: () => {},
    preferences: () => ({ ...DEFAULT_VIEWER_PREFERENCES, lockOnExit: true }),
  });
  connection.bind({ deviceId: 'old', name: 'Old' });
  connection.setActive(true);
  const generation = connection.generation;
  await connection.request(generation, { op: 'capabilities' });
  const pending = connection.request(generation, { op: 'start', displayId: 'screen' });
  connection.close(generation);
  finish({ ok: true, result: { lease: 'late-lease' } });
  expect(await pending).toEqual({ ok: false, code: 'DESKTOP_STOPPED' });
  expect(sent.at(-1)).toEqual(['old', { op: 'stop', lease: 'late-lease', lockScreen: true }]);
});

it('releases all cancelled media waits before Host replies without retiring the document', async () => {
  const sender = { isDestroyed: () => false } as WebContents;
  const doc = { id: 'viewer', signal: new AbortController().signal };
  const cancel = new AbortController();
  const late: Array<(error: Error) => void> = [];
  const proxy = {
    invoke: async () => late.length < 12
      ? new Promise<unknown>((_, reject) => late.push(reject))
      : { ok: true, result: { screens: [] } },
  };
  const relay = createViewerRelay(() => proxy, () => doc);
  const waits = Array.from({ length: 12 }, () => relay(sender, 'peer', { op: 'offer' }, () => {}, cancel.signal));
  const settled = Promise.allSettled(waits);
  cancel.abort();
  const first = await Promise.race([settled, new Promise(resolve => setImmediate(() => resolve('blocked')))]);
  for (const reject of late) reject(new Error('late failure'));
  expect(first).toEqual(waits.map(() => ({ status: 'rejected', reason: cancel.signal.reason })));
  expect(doc.signal.aborted).toBe(false);
  await expect(relay(sender, 'peer', { op: 'screens' }, () => {})).resolves.toMatchObject({ ok: true });
});
