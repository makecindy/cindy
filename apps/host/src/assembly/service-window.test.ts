import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  HOST_IPC_ENTRIES, hostIpcFingerprint, hostIpcPath, type HostIpcEntry, type HostIpcHandlerContext,
} from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { startHostProfileCutover } from '../agent/production-cutover.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { PROVIDER_GROUP_COMMAND_IPC } from '../ipc-bindings/provider-group.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { acquireHostServiceLease } from '../runtime-lock.js';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWindowDocumentCapture } from './service-window.js';
import { createWave4ConfirmationsWiring } from './wave4-plugin-confirmations-window.js';

type Form = 'unattended' | 'standalone';
type Scope = { assertCurrent(): void } | null;
interface Reply { status: number; body: { ok?: boolean; result?: unknown; error?: string | { code?: string; message?: string } } }

const INSTANCE = 'service-window-fixture';
const GROUP = 'provider-group:command';
const SHARE = 'provider-share:command';
const ROSTER = 'provider-share:export-roster';
const LISTED = [GROUP, SHARE, ROSTER];
const READ_STATE = 'maker:bot-read-state';
const PATCH_META = 'local-db:sessions:patch-meta';
const SHARE_NOTE = 'provider-share:set-received-note';

const shareEntry = (channel: string, access: 'read' | 'write'): HostIpcEntry => ({
  channel, access, contractVersion: 1, audience: ['local'], nativeOnly: true, documentScope: 'connection',
  sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
});
const registered = (channel: string) => HOST_IPC_ENTRIES.find(entry => entry.channel === channel)!;
const entries: HostIpcEntry[] = [
  { ...PROVIDER_GROUP_COMMAND_IPC, nativeOnly: true, documentScope: 'connection' },
  shareEntry(SHARE, 'write'), shareEntry(ROSTER, 'read'),
  registered(SHARE_NOTE), registered(READ_STATE), registered(PATCH_META),
];
const REFUSED_ARGS: Record<string, unknown[]> = {
  [READ_STATE]: [{ action: 'snapshot', owner: { dataOwnerId: 'owner-a', generation: 1 } }],
  [PATCH_META]: ['session-a', { title: 'renamed' }],
  [SHARE_NOTE]: [{ dataOwnerId: 'owner-a', ownerGeneration: 1 }, 'share-a', 'note'],
};

async function startHost(context: TestContext, form: Form) {
  const t = lifoCleanup(context);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-service-window-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const lock = acquireHostServiceLease(profile);
  assert.ok(lock.held);
  t.after(() => lock.release());
  const occupancy = await startHostProfileCutover(profile, undefined, '', () => false, lock.release,
    form === 'unattended' ? lock : undefined);
  t.after(() => occupancy.release());
  assert.equal(occupancy.admission, null);

  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const readOwnerStamp = () => owner;
  const authority = { readOwnerStamp, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {} };
  let registrations = 0;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: INSTANCE, admission: () => occupancy.admission,
    heldReason: () => null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwnerStamp, lease),
  });
  const wiring = createWave4ConfirmationsWiring({
    current: () => true,
    bindConfirmations: owners.bindConfirmations,
    registerSessionWindow: (...args) => { registrations++; owners.registerSessionWindow(...args); },
    serviceAdmission: occupancy.serviceAdmission,
    groupRooms: { profile, realm: () => 'global', admission: () => occupancy.admission, groupEntry: () => null },
    admission: authority,
    lease: () => occupancy.admission,
    readOwnerStamp,
  });
  t.after(() => wiring.close());
  const { confirmations } = wiring;

  const ran: string[] = [], writes: string[] = [];
  const scopes: NonNullable<Scope>[] = [];
  let pause: { entered: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
  let held = false;
  const captureWindowDocument = createWindowDocumentCapture({
    sessionControl: () => occupancy.admission, confirmations: () => confirmations, heldReason: () => held, readOwnerStamp,
  });
  const capture = (ctx: HostIpcHandlerContext, channel: string): Scope => {
    if (channel === GROUP) return confirmations.captureDocument(ctx, readOwnerStamp, { assertCurrent() {} });
    return captureWindowDocument(ctx);
  };
  const bindings = Object.fromEntries(entries.map(({ channel }) => [channel, async (_args: readonly unknown[], ctx: HostIpcHandlerContext) => {
    ran.push(channel);
    const scope = capture(ctx, channel) ?? throwIpcError('PRECONDITION_FAILED', 'No window document');
    scopes.push(scope);
    assert.equal(owners.capture(ctx), null);
    scope.assertCurrent();
    if (pause) {
      pause.entered.resolve();
      await pause.resume.promise;
    }
    scope.assertCurrent();
    writes.push(channel);
    return { written: channel };
  }]));

  const token = randomUUID();
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ipcRoute = createHostIpcRoute({ instanceId: INSTANCE, entries, readOwnerStamp, assertWritable() {}, bindings });
  const server = createHostServer({
    instanceId: INSTANCE, token, ipcRoute, events: createEventHub(), nativeWindowPublicKey: publicKey,
    readSessionOwnerStamp: readOwnerStamp,
    connectController(caller: string, send: () => boolean) {
      const disconnect = confirmations.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (document: string, deliver: () => boolean) => disconnect.registerDocument(document, readOwnerStamp(), deliver),
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function openWindow(signed = true) {
    const stamp = { ...owner };
    const streamId = randomUUID();
    const headers = {
      authorization: `Bearer ${token}`, 'x-cindy-host-instance': INSTANCE, 'x-cindy-model-connection': streamId,
      'x-cindy-host-owner': stamp.dataOwnerId, 'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const stream = new AbortController();
    t.after(() => stream.abort());
    const events = await fetch(`${base}/events?protocol=2&confirmations=1`, { headers, signal: stream.signal });
    t.after(() => events.body?.cancel().catch(() => {}));
    assert.equal(events.status, 200);
    const challenge = events.headers.get('x-cindy-window-challenge');
    assert.ok(challenge);
    const time = Date.now().toString(16).padStart(12, '0');
    const document = `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
    async function post(channel: string, body: object, extra: Record<string, string> = {}): Promise<Reply> {
      const response = await fetch(base + hostIpcPath(channel), {
        method: 'POST',
        headers: { ...headers, ...extra, 'content-type': 'application/json', 'x-cindy-ipc-document': document },
        body: JSON.stringify({ owner: stamp, ...body }),
      });
      return { status: response.status, body: await response.json() as Reply['body'] };
    }
    const born = Date.now();
    const proof = ['cindy-window-open', 1, 2, INSTANCE, streamId, challenge, 1, document, born,
      stamp.dataOwnerId, stamp.ownerGeneration, 'main'];
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born, ...(signed ? { windowBinding: {
      version: 1, streamId, connectionGeneration: 1, documentId: document, ownerStamp: stamp, windowRole: 'main',
      proof: sign(null, Buffer.from(JSON.stringify(proof)), privateKey).toString('base64url'),
    } } : {}) });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    return {
      document,
      invoke: (channel: string, args: unknown[] = REFUSED_ARGS[channel] ?? [{}]) => post(channel, { args, documentTicket: ticket },
        { 'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(entry => entry.channel === channel)!) }),
      control: (operation: string) => post(DOCUMENT_LIFETIME_CONTROL, { operation, ticket, ...(operation === 'renew' ? { sent: Date.now() } : {}) }),
      closeStream: () => stream.abort(),
    };
  }

  return {
    profile, lock, occupancy, confirmations, openWindow, ran, writes, scopes,
    registrations: () => registrations,
    switchAccount() { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    setHeld(value: boolean) { held = value; },
    pauseNext() {
      const paused = pause = { entered: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
      return {
        entered: (reply: Promise<unknown>) => Promise.race([
          paused.entered.promise,
          reply.then(early => assert.fail(`answered before its write: ${JSON.stringify(early)}`)),
        ]),
        resume() { pause = undefined; paused.resume.resolve(); },
      };
    },
  };
}

const written = (channel: string) => ({ status: 200, body: { ok: true, result: { written: channel } } });

test('an unattended Host serves the group and share commands after another channel was refused on the same window', async t => {
  const host = await startHost(t, 'unattended');
  const window = await host.openWindow();
  for (const channel of [READ_STATE, PATCH_META, SHARE_NOTE]) assert.equal((await window.invoke(channel)).status, 403);
  assert.deepEqual(host.ran, []);
  for (const channel of LISTED) assert.deepEqual(await window.invoke(channel), written(channel));
  assert.equal((await window.control('renew')).status, 200);
  assert.deepEqual(await window.invoke(GROUP), written(GROUP));
  assert.deepEqual(host.writes, [...LISTED, GROUP]);
  assert.equal(host.registrations(), 0);
});

test('a window admitted for the group command stays closed to every other channel', async t => {
  const host = await startHost(t, 'unattended');
  const window = await host.openWindow();
  assert.deepEqual(await window.invoke(GROUP), written(GROUP));
  const refusals: Reply[] = [];
  for (const channel of [READ_STATE, PATCH_META, SHARE_NOTE, READ_STATE]) refusals.push(await window.invoke(channel));
  const standalone = await (await startHost(t, 'standalone')).openWindow();
  for (const [index, channel] of [READ_STATE, PATCH_META, SHARE_NOTE, READ_STATE].entries())
    assert.deepEqual(refusals[index], await standalone.invoke(channel));
  assert.deepEqual(refusals.map(reply => reply.status), [403, 403, 403, 403]);
  assert.deepEqual(await window.invoke(SHARE), written(SHARE));
  assert.deepEqual(host.ran, [GROUP, SHARE]);
});

test('channels outside the list answer exactly as on a Host without a service lock', async t => {
  const [unattended, standalone] = await Promise.all([startHost(t, 'unattended'), startHost(t, 'standalone')]);
  for (const first of [READ_STATE, PATCH_META]) {
    const order = [first, READ_STATE, PATCH_META, SHARE_NOTE];
    const replies = await Promise.all([unattended, standalone].map(async host => {
      const window = await host.openWindow();
      const answers: Reply[] = [];
      for (const channel of order) answers.push(await window.invoke(channel));
      return answers;
    }));
    assert.deepEqual(replies[0], replies[1]);
    assert.deepEqual(replies[0]!.map(reply => reply.status), [403, 403, 403, 403]);
  }
  assert.deepEqual(unattended.ran, []);
  assert.deepEqual(standalone.ran, []);
  const window = await standalone.openWindow();
  for (const channel of LISTED) assert.equal((await window.invoke(channel)).status, 403);
  assert.deepEqual(standalone.ran, []);
});

test('an unsigned window gets no service admission and other channels still reach their own refusal', async t => {
  for (const form of ['unattended', 'standalone'] as const) {
    const host = await startHost(t, form);
    const window = await host.openWindow(false);
    const refused = await window.invoke(PATCH_META);
    assert.equal(refused.status, 409);
    assert.deepEqual(host.ran, [PATCH_META]);
    if (form === 'standalone') continue;
    for (const channel of LISTED) assert.equal((await window.invoke(channel)).status, 403);
    assert.deepEqual(await window.invoke(PATCH_META), refused);
    assert.deepEqual(host.ran, [PATCH_META, PATCH_META]);
    assert.deepEqual(host.writes, []);
  }
});

test('a service window stays invisible to prompts, pushes and the window roster', async t => {
  const host = await startHost(t, 'unattended');
  const window = await host.openWindow();
  assert.deepEqual(await window.invoke(GROUP), written(GROUP));
  const { confirmations } = host;
  const registration = (host.scopes.at(-1) as unknown as { registration: Parameters<typeof confirmations.documentConnectionId>[0] }).registration;
  assert.equal(registration.document, window.document);
  assert.equal(registration.signal.aborted, false);
  assert.deepEqual(confirmations.captureDocuments().documents, []);
  assert.equal(confirmations.selectPromptDocument(), null);
  assert.equal(confirmations.documentWindowRole(window.document), undefined);
  assert.equal(confirmations.documentConnectionId(registration), null);
  assert.equal(confirmations.sendPromptToDocument(registration, 'ghosts:confirm-request', {}), false);
  assert.equal(confirmations.acceptsPluginUi(registration), false);
  assert.throws(() => confirmations.assertEndorsed(registration), /PERMISSION_DENIED/);
});

test('a held Host refuses the document without closing the service window', async t => {
  const host = await startHost(t, 'unattended');
  const window = await host.openWindow();
  host.setHeld(true);
  assert.equal((await window.invoke(SHARE)).status, 409);
  host.setHeld(false);
  assert.deepEqual(await window.invoke(SHARE), written(SHARE));
});

test('a capture-traffic window never receives service admission', () => {
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const confirmations = createHostConfirmations({ current: () => true, serviceAdmission: { assertCurrent() {} } });
  const send = Object.assign(() => true, { bindCaptureTrafficWindow: () => assert.fail('capture window was registered') });
  const handle = confirmations.connect('local', () => true).registerDocument('capture', owner, send);
  assert.ok(handle);
  const context: HostIpcHandlerContext = { caller: 'local', callerDocument: 'capture', nativeHostInstance: INSTANCE, owner,
    signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
  for (const channel of LISTED) assert.equal(handle.bindAuthenticatedRequest(context, channel), false);
  assert.equal(confirmations.serviceLease(context), null);
  assert.equal(confirmations.captureDocument(context, () => owner, { assertCurrent() {} }), null);
  confirmations.close();
});

type Host = Awaited<ReturnType<typeof startHost>>;
type Window = Awaited<ReturnType<Host['openWindow']>>;
const LOST: Record<string, (host: Host, window: Window) => unknown> = {
  'service lock released': host => host.lock.release(),
  'service lock file replaced': host => {
    fs.renameSync(host.lock.lockPath, `${host.lock.lockPath}.moved`);
    fs.writeFileSync(host.lock.lockPath, '');
  },
  'Host released the profile': host => host.occupancy.release(),
  'account switched': host => host.switchAccount(),
  'documents retired by the owner boundary': host => host.confirmations.retireDocuments(),
  'caller cancelled': host => host.confirmations.cancelCaller(`local-api:${INSTANCE}`),
  'window closed': (_host, window) => window.control('retire'),
};
for (const [name, lose] of Object.entries(LOST)) {
  const skip = process.platform === 'win32' && name === 'service lock file replaced';
  for (const channel of [GROUP, SHARE]) {
    test(`${channel} stops before its write once the ${name}`, { skip }, async t => {
      const host = await startHost(t, 'unattended');
      const window = await host.openWindow();
      const paused = host.pauseNext();
      const reply = window.invoke(channel);
      await paused.entered(reply);
      const scope = host.scopes.at(-1)!;
      assert.doesNotThrow(() => scope.assertCurrent());
      await lose(host, window);
      assert.throws(() => scope.assertCurrent());
      paused.resume();
      const refused = await reply;
      assert.ok(refused.status >= 400, JSON.stringify(refused));
      assert.ok((await window.invoke(channel)).status >= 400);
      assert.deepEqual(host.writes, []);
      assert.deepEqual(host.ran, [channel]);
    });
  }
}

test('closing the window stream retires its service document', async t => {
  const host = await startHost(t, 'unattended');
  const window = await host.openWindow();
  const paused = host.pauseNext();
  const reply = window.invoke(GROUP).catch(() => null);
  await paused.entered(reply);
  const scope = host.scopes.at(-1) as unknown as { signal: AbortSignal; assertCurrent(): void };
  const retired = once(scope.signal, 'abort');
  window.closeStream();
  await retired;
  assert.throws(() => scope.assertCurrent());
  paused.resume();
  await reply;
  assert.deepEqual(host.writes, []);
});
