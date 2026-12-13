import '../../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { InvokeResultPayload } from '@cindy/device-link';
import { acquireHostAdmission, AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  beginAppSessionBoundary, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createParityServer } from '../../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { assembleHostReceivedShares } from '../../test-support/received-shares.js';
import { bindProviderShareOwner, type ProviderShareCaller } from './providerShareOwner.js';

const CATALOGS = 'maker:provider-share:received-catalogs';
const SET_NOTE = 'provider-share:set-received-note';
const NOTES_FILE = 'provider-share-received-notes.json';
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const ownerCatalog = (peer: string) => ({ ok: true, result: { providers: [{
  id: 'anthropic', name: 'Claude', connected: true, subscriptionAccount: { email: `owner@${peer}.invalid` },
}] } }) satisfies InvokeResultPayload;

const NOTE_PARAMS = [
  { type: 'object', properties: { dataOwnerId: { type: 'string', nullable: true, maxLength: 512 }, ownerGeneration: { type: 'number' } } },
  { type: 'string', maxLength: 128 },
  { type: 'string', maxLength: 10_000 },
];

function entry(channel: string, access: 'read' | 'write'): HostIpcEntry {
  return { channel, contractVersion: 1, audience: ['local'], access, sender: 'trusted-app-renderer',
    params: access === 'write' ? NOTE_PARAMS : [], result: access === 'write' ? { type: 'void' } : { type: 'json' } } as HostIpcEntry;
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-owner-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  fs.mkdirSync(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const notesA = ownerScopedUserDataPath(NOTES_FILE);
  const server = createParityServer();
  const received = assembleHostReceivedShares(t, server);
  let held = false;
  let cutover = true;
  let holdGeneration = 0;
  let holdReads = 0;
  let ownerReads = 0;
  let onHoldRead: ((read: number) => void) | undefined;
  let onOwnerRead: ((read: number) => void) | undefined;
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (!cutover) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const inner = occupancy.admission!;
  const lease = {
    profile: inner.profile,
    release: inner.release,
    assertDeliveryCurrent: inner.assertCurrent,
    assertCurrent() {
      inner.assertCurrent();
      if (held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
  };
  let successor: typeof lease | null = null;
  const device = {
    calls: [] as Array<{ peer: string; channel: string; args: unknown[] }>,
    answer: async (peer: string): Promise<InvokeResultPayload> => ownerCatalog(peer),
  };
  const notifications: unknown[] = [];
  let realm = 'global';
  let guestAttached = true;
  let invokeAttached = true;
  const source = bindProviderShareOwner(() => ({
    sessionControl: { profile: lease.profile, current: () => successor ?? lease },
    holdGeneration: () => { onHoldRead?.(++holdReads); return holdGeneration; },
    readOwner: () => { onOwnerRead?.(++ownerReads); return isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(); },
    authRealm: () => realm,
    ...(guestAttached ? { guest: received.guest } : {}),
    invokeShare: invokeAttached ? async (peer, channel, args, options) => {
      options?.preSend?.();
      device.calls.push({ peer, channel, args });
      return device.answer(peer);
    } : null,
    notesChanged: owner => { notifications.push(owner); },
  }));
  const replies: Array<() => boolean> = [];
  const call = (channel: typeof CATALOGS | typeof SET_NOTE, args: unknown[], ctx: Partial<ProviderShareCaller> = {}) =>
    source[channel](args, {
      owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal, callerDocument: 'doc-1',
      registerReplyCheck: check => { replies.push(check); }, ...ctx,
    });
  const switchAccount = () => {
    configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-b' });
    return () => configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  };
  return {
    source, server, guest: received.guest, device, notifications, replies, notesA, call, switchAccount,
    notes: (file = notesA) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null,
    async receive(rows: string[]) { server.reply({ rows }); await received.guest.refresh('test'); await settle(); },
    async start(rows: string[]) { server.reply({ rows }); received.guest.start(); await settle(); },
    detach(part: 'guest' | 'invoke') { if (part === 'guest') guestAttached = false; else invokeAttached = false; },
    observeHoldReads(hook: (read: number) => void) { holdReads = 0; onHoldRead = hook; },
    observeOwnerReads(hook: (read: number) => void) { ownerReads = 0; onOwnerRead = hook; },
    advanceHold() { holdGeneration++; },
    switchRealm() { realm = 'cn'; return () => { realm = 'global'; }; },
    setHold(value: boolean) { held = value; },
    invalidateCutover() { cutover = false; return () => { cutover = true; }; },
    releaseLease() { inner.release(); },
    replaceLease() { successor = { ...lease }; },
    swapLedger() {
      const ledger = path.join(fs.realpathSync.native(profile), WRITER_ADMISSION_LEDGER_FILE);
      fs.copyFileSync(ledger, ledger + '.swap');
      try { fs.renameSync(ledger + '.swap', ledger); }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
        fs.rmSync(ledger + '.swap', { force: true });
        context.skip('OS prevents replacement of the open SQLite ledger');
        inner.release();
      }
    },
  };
}

function routeFor(channel: string, access: 'read' | 'write', binding: HostIpcBinding) {
  const contract = entry(channel, access);
  const route = createHostIpcRoute({
    instanceId: 'host-a', entries: [contract], bindings: { [channel]: binding },
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {},
  });
  return async (args: unknown[], perturb: (request: { abort(): void; revokeDocument(): void }) => unknown) => {
    const controller = new AbortController();
    let authorized = true;
    const response = await route.handle({
      channel, caller: 'local-api:host-a', signal: controller.signal,
      headers: { 'x-cindy-host-instance': 'host-a', 'x-cindy-ipc-contract': hostIpcFingerprint(contract), [HOST_IPC_CALLER_DOCUMENT_HEADER]: 'doc-1' },
      body: { args, owner: getActiveDataOwnerPushStamp() },
      assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(typeof response.prepareReply, 'function');
    const finalize = await response.prepareReply();
    await perturb({ abort: () => controller.abort(), revokeDocument: () => { authorized = false; } });
    return finalize();
  };
}

const code = (expected: string) => (error: { code?: string }) => error.code === expected;

test('received catalogs come only from the controlled share device RPC, scrubbed, never from the synced summary', async t => {
  const f = await fixture(t);
  await f.start(['a', 'b']);
  assert.equal(f.guest.state(), 'confirmed');
  f.device.answer = async peer => peer === 'share:b'
    ? { ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } } : ownerCatalog(peer);
  const listed = await f.call(CATALOGS, []) as { ready: boolean; shares: Array<{ shareId: string; agentDeviceId: string; catalog: unknown }> };
  assert.equal(listed.ready, true);
  assert.deepEqual(f.device.calls.map(c => [c.peer, c.channel, c.args]), [['share:a', 'maker:provider:list', []], ['share:b', 'maker:provider:list', []]]);
  assert.deepEqual(listed.shares.map(s => [s.shareId, s.agentDeviceId]), [['a', 'share:a'], ['b', 'share:b']]);
  assert.deepEqual(listed.shares[0]!.catalog, { providers: [{ id: 'anthropic', name: 'Claude', connected: true }] });
  assert.deepEqual(listed.shares[1]!.catalog, { providers: [], providerContinuity: { stale: true, remainingMs: 0 } });
  assert.equal(f.replies.length, 2);
  assert.deepEqual(f.replies.map(check => check()), [true, true]);

  f.device.calls.length = 0;
  f.device.answer = async () => ({ ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'not offered' } });
  const failed = await f.call(CATALOGS, []) as { shares: Array<{ catalog: unknown }> };
  assert.deepEqual(failed.shares.map(s => s.catalog), [null, null]);

  f.device.calls.length = 0;
  const summaries = await f.call(CATALOGS, [{ includeCatalog: false }]) as { shares: Array<{ catalog: unknown; providerLabel: string }> };
  assert.deepEqual(f.device.calls, []);
  assert.deepEqual(summaries.shares.map(s => [s.providerLabel, s.catalog]), [['Anthropic', null], ['Anthropic', null]]);

  f.detach('invoke');
  const offline = await f.call(CATALOGS, []) as { shares: Array<{ catalog: unknown }> };
  assert.deepEqual(f.device.calls, []);
  assert.deepEqual(offline.shares.map(s => s.catalog), [null, null]);
});

test('without a Host guest, or before the received list is confirmed, nothing is asked and nothing is installable', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call(CATALOGS, []), { ready: false, shares: [] });
  f.detach('guest');
  assert.deepEqual(await f.call(CATALOGS, []), { ready: false, shares: [] });
  assert.deepEqual(f.device.calls, []);
});

test('a share revoked while its device answers delivers zero catalogs', async t => {
  const f = await fixture(t);
  await f.start(['a', 'b']);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.device.answer = async peer => { await gate; return ownerCatalog(peer); };
  const pending = f.call(CATALOGS, []);
  await settle();
  assert.equal(f.device.calls.length, 2);
  await f.receive(['b']);
  release();
  await assert.rejects(pending, (error: { code?: string; message?: string }) =>
    error.code === 'PERMISSION_DENIED' && /Provider share changed/.test(error.message ?? ''));
  assert.deepEqual(f.guest.list().map(share => share.shareId), ['b']);
});

test('catalog reads refuse before any device RPC when hold, lease, account, document or signal changed', async t => {
  const f = await fixture(t);
  await f.start(['a']);
  for (const [label, perturb, expected] of [
    ['hold generation', () => f.advanceHold(), 'PRECONDITION_FAILED'],
    ['lease', () => f.setHold(true), 'PRECONDITION_FAILED'],
  ] as const) {
    f.observeHoldReads(read => { if (read === 2) perturb(); });
    await assert.rejects(f.call(CATALOGS, []), code(expected), label);
    f.observeHoldReads(() => {});
    f.setHold(false);
  }
  const controller = new AbortController();
  f.observeOwnerReads(read => { if (read === 2) controller.abort(); });
  await assert.rejects(f.call(CATALOGS, [], { signal: controller.signal }), (error: { name?: string }) => error.name === 'AbortError');
  let authorized = true;
  f.observeOwnerReads(read => { if (read === 2) authorized = false; });
  await assert.rejects(f.call(CATALOGS, [], {
    assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
  }), code('PERMISSION_DENIED'));
  let restore: (() => void) | undefined;
  f.observeOwnerReads(read => { if (read === 2) restore = f.switchAccount(); });
  await assert.rejects(f.call(CATALOGS, []), code('OWNER_CHANGED'));
  restore?.();
  f.observeOwnerReads(read => { if (read === 2) restore = f.switchRealm(); });
  await assert.rejects(f.call(CATALOGS, []), code('PRECONDITION_FAILED'));
  restore?.();
  f.observeOwnerReads(() => {});
  assert.deepEqual(f.device.calls, []);
});

test('only local documents or same-account device tunnels may read catalogs; shared tasks are refused', async t => {
  const f = await fixture(t);
  await f.start(['a']);
  await assert.rejects(f.call(CATALOGS, [], { callerDocument: undefined }), code('PERMISSION_DENIED'));
  const tunnel = { controllerDeviceId: 'mini', channel: CATALOGS };
  await assert.rejects(runDeviceLinkInvokeContext({ ...tunnel, sharedTask: {} as never }, () => f.call(CATALOGS, [])), code('PERMISSION_DENIED'));
  assert.deepEqual(f.device.calls, []);
  const remote = await runDeviceLinkInvokeContext(tunnel, () => f.call(CATALOGS, [], { callerDocument: undefined })) as { shares: unknown[] };
  assert.equal(remote.shares.length, 1);
});

const LEASE_LOSSES = ['release', 'ledger', 'cutover', 'successor'] as const;

function loseLease(f: Awaited<ReturnType<typeof fixture>>, kind: typeof LEASE_LOSSES[number]) {
  if (kind === 'release') f.releaseLease();
  else if (kind === 'ledger') f.swapLedger();
  else if (kind === 'successor') f.replaceLease();
  else f.invalidateCutover();
}

test('the real route delivers a catalog while a same-account hold is active and withholds it after revocation, abort, document revoke or switch', async t => {
  const f = await fixture(t);
  await f.start(['a']);
  const send = routeFor(CATALOGS, 'read', f.source[CATALOGS] as HostIpcBinding);
  const delivered = await send([], () => { f.advanceHold(); f.setHold(true); });
  assert.equal(delivered.status, 200);
  assert.equal((delivered.body as { result: { shares: unknown[] } }).result.shares.length, 1);
  f.setHold(false);
  for (const [label, perturb] of [
    ['abort', (request: { abort(): void }) => request.abort()],
    ['document', (request: { revokeDocument(): void }) => request.revokeDocument()],
    ['revoked share', () => f.receive([])],
  ] as const) {
    const withheld = await send([], perturb as (request: { abort(): void; revokeDocument(): void }) => unknown);
    assert.notEqual(withheld.status, 200, label);
    assert.equal(withheld.body.ok, false, label);
  }
  await f.receive(['a']);
  let restore: (() => void) | undefined;
  const switched = await send([], () => { restore = f.switchAccount(); });
  restore?.();
  assert.equal(switched.status, 409);
  assert.deepEqual(switched.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
});

test('a prepared catalog reply is withheld once the admission is released, replaced by a successor, its ledger replaced or its cutover lost', async t => {
  for (const kind of LEASE_LOSSES) {
    await t.test(kind, async t => {
      const f = await fixture(t);
      await f.start(['a']);
      const send = routeFor(CATALOGS, 'read', f.source[CATALOGS] as HostIpcBinding);
      const withheld = await send([], () => { f.setHold(true); loseLease(f, kind); });
      assert.notEqual(withheld.status, 200, kind);
      assert.equal(withheld.body.ok, false, kind);
    });
  }
});

test('a received note is written to the original owner file by the real note writer and announced once', async t => {
  const f = await fixture(t);
  const owner = getActiveDataOwnerPushStamp();
  assert.equal(await f.call(SET_NOTE, [owner, ' share-1 ', '  Team key  ']), undefined);
  assert.deepEqual(f.notes(), { notes: { 'share-1': 'Team key' } });
  assert.deepEqual(f.notifications, [owner]);
  await f.call(SET_NOTE, [owner, 'share-1', '']);
  assert.equal(f.notes(), null);
  assert.equal(f.notifications.length, 2);
  assert.deepEqual(f.replies.map(check => check()), [true, true]);
});

test('invalid, foreign-owner, tunnelled or document-less note writes are refused with zero writes', async t => {
  const f = await fixture(t);
  const owner = getActiveDataOwnerPushStamp();
  for (const [label, run, expected] of [
    ['missing owner', () => f.call(SET_NOTE, [null, 'share-1', 'x']), 'INVALID_PARAMS'],
    ['owner-less stamp', () => f.call(SET_NOTE, [{ dataOwnerId: null, ownerGeneration: owner.ownerGeneration }, 'share-1', 'x']), 'INVALID_PARAMS'],
    ['stale stamp', () => f.call(SET_NOTE, [{ ...owner, ownerGeneration: owner.ownerGeneration - 1 }, 'share-1', 'x']), 'PRECONDITION_FAILED'],
    ['blank share', () => f.call(SET_NOTE, [owner, '  ', 'x']), 'INVALID_PARAMS'],
    ['long note', () => f.call(SET_NOTE, [owner, 'share-1', 'x'.repeat(10_000)]), 'INVALID_PARAMS'],
    ['no document', () => f.call(SET_NOTE, [owner, 'share-1', 'x'], { callerDocument: undefined }), 'PERMISSION_DENIED'],
    ['device tunnel', () => runDeviceLinkInvokeContext({ controllerDeviceId: 'mini', channel: SET_NOTE },
      () => f.call(SET_NOTE, [owner, 'share-1', 'x'])), 'PERMISSION_DENIED'],
  ] as const) {
    await assert.rejects(run(), code(expected), label);
  }
  assert.equal(f.notes(), null);
  assert.deepEqual(f.notifications, []);
});

test('lease loss, hold, account switch, boundary, abort or document revoke before the locked write leave zero writes', async t => {
  const f = await fixture(t);
  const scenarios: Array<[string, (signal: AbortController, revoke: () => void) => (() => void) | void, string]> = [
    ['hold generation', () => f.advanceHold(), 'PRECONDITION_FAILED'],
    ['lease', () => { f.setHold(true); return () => f.setHold(false); }, 'PRECONDITION_FAILED'],
    ['hold generation while waiting for the lock', () => { queueMicrotask(() => f.advanceHold()); }, 'PRECONDITION_FAILED'],
    ['account', () => f.switchAccount(), 'OWNER_CHANGED'],
    ['auth realm', () => f.switchRealm(), 'PRECONDITION_FAILED'],
    ['boundary', () => beginAppSessionBoundary(), 'OWNER_CHANGED'],
    ['abort', signal => signal.abort(), 'AbortError'],
    ['document', (_signal, revoke) => revoke(), 'PERMISSION_DENIED'],
  ];
  for (const [label, perturb, expected] of scenarios) {
    const owner = getActiveDataOwnerPushStamp();
    const controller = new AbortController();
    let authorized = true;
    const undo: { run?: (() => void) | void } = {};
    f.observeHoldReads(read => { if (read === 3) undo.run = perturb(controller, () => { authorized = false; }); });
    await assert.rejects(f.call(SET_NOTE, [owner, 'share-1', 'x'], {
      owner, signal: controller.signal,
      assertCallerAuthorized: () => { if (!authorized) throw createIpcError('PERMISSION_DENIED', 'Caller document revoked'); },
    }), (error: { code?: unknown; name?: string }) => (error.name === 'AbortError' ? error.name : error.code) === expected, label);
    f.observeHoldReads(() => {});
    undo.run?.();
    assert.equal(f.notes(), null, label);
    assert.equal(f.notes(ownerScopedUserDataPath(NOTES_FILE)), null, label);
  }
  assert.deepEqual(f.notifications, []);
});

test('after the note commits, a same-account hold still delivers but an account switch refuses without broadcasting', async t => {
  const f = await fixture(t);
  const owner = getActiveDataOwnerPushStamp();
  f.observeOwnerReads(read => { if (read === 5) { f.advanceHold(); f.setHold(true); } });
  assert.equal(await f.call(SET_NOTE, [owner, 'share-1', 'kept']), undefined);
  f.setHold(false);
  assert.deepEqual(f.notes(), { notes: { 'share-1': 'kept' } });
  assert.deepEqual(f.notifications, [owner]);

  let restore: (() => void) | undefined;
  f.observeOwnerReads(read => { if (read === 5) restore = f.switchAccount(); });
  await assert.rejects(f.call(SET_NOTE, [owner, 'share-2', 'late'], { owner }), code('OWNER_CHANGED'));
  const notesB = ownerScopedUserDataPath(NOTES_FILE);
  assert.notEqual(notesB, f.notesA);
  assert.equal(f.notes(notesB), null);
  restore?.();
  f.observeOwnerReads(() => {});
  assert.deepEqual(f.notes(), { notes: { 'share-1': 'kept', 'share-2': 'late' } });
  assert.equal(f.notifications.length, 1);
});

test('the real route delivers a note committed just before a same-account hold, announced once, and the original lease rechecks after release of the hold', async t => {
  const f = await fixture(t);
  const send = routeFor(SET_NOTE, 'write', f.source[SET_NOTE] as HostIpcBinding);
  f.observeOwnerReads(read => { if (read === 5) { f.advanceHold(); f.setHold(true); } });
  const delivered = await send([getActiveDataOwnerPushStamp(), 'share-1', 'a'], () => {});
  f.observeOwnerReads(() => {});
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(delivered.body.ok, true);
  assert.deepEqual(f.notes(), { notes: { 'share-1': 'a' } });
  assert.equal(f.notifications.length, 1);
  f.setHold(false);
  f.replies.length = 0;
  assert.equal(await f.call(SET_NOTE, [getActiveDataOwnerPushStamp(), 'share-1', 'b']), undefined);
  assert.deepEqual(f.replies.map(check => check()), [true]);
  for (const [label, perturb] of [
    ['abort', (request: { abort(): void }) => request.abort()],
    ['document', (request: { revokeDocument(): void }) => request.revokeDocument()],
  ] as const) {
    const withheld = await send([getActiveDataOwnerPushStamp(), 'share-1', label], perturb as (request: { abort(): void; revokeDocument(): void }) => void);
    assert.notEqual(withheld.status, 200, label);
    assert.equal(withheld.body.ok, false, label);
  }
  let restore: (() => void) | undefined;
  const switched = await send([getActiveDataOwnerPushStamp(), 'share-1', 'switch'], () => { restore = f.switchAccount(); });
  restore?.();
  assert.equal(switched.status, 409);
  assert.deepEqual(switched.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
});

test('a committed note reply is withheld once the admission is released, replaced by a successor, its ledger replaced or its cutover lost', async t => {
  for (const kind of LEASE_LOSSES) {
    await t.test(kind, async t => {
      const f = await fixture(t);
      const send = routeFor(SET_NOTE, 'write', f.source[SET_NOTE] as HostIpcBinding);
      const withheld = await send([getActiveDataOwnerPushStamp(), 'share-1', kind], () => { f.setHold(true); loseLease(f, kind); });
      assert.notEqual(withheld.status, 200, kind);
      assert.equal(withheld.body.ok, false, kind);
      assert.deepEqual(f.notes(), { notes: { 'share-1': kind } });
    });
  }
});
