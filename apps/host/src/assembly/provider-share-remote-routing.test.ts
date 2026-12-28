import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PROVIDER_GROUP_REMOTE_CHANNEL, providerShareGuestPeer, sharedTaskGuestPeer } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createProviderShareMemberNotesStore } from '../../../desktop/src/main/device-link/providerShareMemberNotes.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import { createProviderGroupInbound } from '../agent/wave4/providerGroup/inboundCore.ts';
import { createShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.ts';
import { createHostShareWriter } from './provider-share-writer.ts';
import { createHostShareRemoteRouting, type HostShareRemoteRouting } from './provider-share-remote-routing.ts';

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const peer = 'laptop';
const context = (controllerDeviceId = peer) => ({ controllerDeviceId, channel: PROVIDER_GROUP_REMOTE_CHANNEL });
const manage = (action: string) => ({ action: 'manage-share', command: { action } });
const invitation = { action: 'receive-share', operation: 'accept', link: 'synthetic-invitation', extra: 'opaque' };
const note = manage('set-member-note');
type Check = () => void;
let sequence = 0;

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-routing-')));
  const user = 'remote-' + ++sequence;
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', user, true);
  const lifetime = new AbortController();
  const state = {
    local: 'self', same: true, epoch: 0, hold: 0, held: false, boundary: false, allowed: true, enabled: true, access: 0,
    before: async () => {}, after: async () => {}, refresh: async () => {},
  };
  const lease = { profile: root, assertCurrent() {} };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => root, ownerStamp: getActiveDataOwnerPushStamp,
    shareScope: () => user + state.hold, deliveryScope: () => user, holdGeneration: () => state.hold,
    isAuthenticated: () => true, isProfileHeld: () => state.held, isBoundaryPending: () => state.boundary, policyGeneration: () => 1,
  });
  const writer = createHostShareWriter({ authority, admission: () => lease, userDataDir: root });
  const file = ownerScopedUserDataPath('provider-share-member-notes.json');
  const notes = createProviderShareMemberNotesStore({ filePath: () => file, scopeKey: () => user });
  const changes: string[] = [], documents: AbortSignal[] = [], receives: unknown[] = [], effects: string[] = [];
  const checks: Check[] = [];
  const groupCalls: unknown[] = [];
  let docSeq = 0;
  const gate: NonNullable<HostShareRemoteRouting['gate']> = {
    inbound(sources) {
      return {
        handle(controller, raw) {
          const command = raw && typeof raw === 'object' ? (raw as { command?: unknown }).command : null;
          const action = command && typeof command === 'object' ? (command as { action?: unknown }).action : null;
          if (typeof action !== 'string') throw createIpcError('INVALID_PARAMS', 'Invalid manage command');
          if (!sources.peers.remoteControlEnabled() || !sources.peers.controllerAllowed(controller)) {
            throw createIpcError('PERMISSION_DENIED', 'Denied');
          }
          const stamp = sources.ownerStamp();
          if (!stamp?.dataOwnerId || !sources.owner()?.running()) throw createIpcError('PRECONDITION_FAILED', 'Owner unavailable');
          return (async () => {
            const finished = new AbortController();
            const registration = { connection: Symbol('manage'), document: `manage:${++docSeq}`, owner: stamp, signal: finished.signal };
            try {
              const port = sources.local(registration, action);
              if (!port) return undefined;
              const prepared = await port.prepare(command as Readonly<Record<string, unknown>>, {
                registration, signal: finished.signal, assertCurrent: () => port.assertCurrent(),
              });
              const result = 'result' in prepared ? prepared.result : await prepared.commit(() => port.assertCurrent());
              if (!sources.peers.controllerAllowed(controller)) throw createIpcError('PERMISSION_DENIED', 'Denied');
              if (action !== 'owned') sources.changed(stamp, action);
              return { result, respondedAt: Date.now() };
            } finally {
              finished.abort();
            }
          })();
        },
      };
    },
  };
  const inbound = createProviderGroupInbound({ readLocalReservePercent: () => 0, 
    lifetime: lifetime.signal, localDeviceId: () => state.local, sameAccount: () => true, captureController: () => () => true,
    readOwner: getActiveDataOwnerPushStamp, ownerKey: () => user, isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held, holdGeneration: () => state.hold, assertWritable: () => authority.assertCurrent(),
    isRemoteAllowed: () => true, readGroup: () => null, scope: () => null, now: () => 17,
    acceptReportedUsage: async () => true, async sessionGroup() { throw new Error('unexpected'); },
    management: { async read() { return ['candidate']; }, async write() { throw new Error('unexpected write'); } },
    continuity: { async handle(id, raw) { return { id, raw }; } },
  });
  const group = {
    ...inbound.handler,
    handle(id: string, raw: unknown) { groupCalls.push(raw); return inbound.handler.handle(id, raw); },
    decorateProviderList: (result: unknown) => [result], sharedGroupSize: () => 7,
  };
  const deps: HostShareRemoteRouting = {
    lifetime: lifetime.signal, group, gate, writer,
    localDeviceId: () => state.local, remoteControlEnabled: () => state.enabled, controllerAllowed: () => state.allowed,
    sameAccount: () => state.same, linkEpoch: () => state.epoch,
    captureController() {
      const pinned = state.access;
      return () => state.access === pinned;
    },
    command: {
      authority, writer, ownerStamp: getActiveDataOwnerPushStamp,
      guestReceive: {
        async receive(id, raw, check) {
          receives.push(raw);
          checks.push(check);
          await state.before();
          check();
          effects.push(id);
          await state.after();
          return { status: 'pending', requestId: id };
        },
      },
      lifecycle: { owner: () => ({ running: () => true, refresh: () => state.refresh(), complete: () => [] }) },
      local(registration, action) {
        documents.push(registration.signal);
        return {
          registration, assertCurrent() { assert.equal(registration.signal.aborted, false); },
          async prepare(_raw, scope) {
            scope.assertCurrent();
            if (action === 'owned') return { result: { ready: true, shares: [], includeUsage: false } };
            return { async commit(check: Check) {
              await state.before();
              check();
              if (action === 'set-member-note') {
                const receipt = await writer.transact(file, async tx => {
                  check();
                  await notes.set('member', 'Synthetic', tx.check);
                  tx.committed(true);
                  return true;
                });
                receipt.reply();
              }
              effects.push(action);
              await state.after();
              return { ok: true };
            } };
          },
        };
      },
    },
    changed(_stamp, action) { changes.push(action); },
  };
  const handler = createHostShareRemoteRouting(deps);
  const send = (raw: unknown, id = peer, ctx = context(id)) => runDeviceLinkInvokeContext(ctx, () => handler.handle(id, raw));
  const clean = () => {
    assert.deepEqual([effects, changes, groupCalls], [[], [], []]);
    assert.equal(fs.existsSync(file), false);
    assert.ok(documents.every(d => d.aborted));
  };
  t.after(async () => {
    lifetime.abort();
    await inbound.close();
    await writer.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { state, lifetime, authority, writer, deps, inbound, handler, send, clean, documents, checks, changes, receives, effects, groupCalls, notes, user };
}

test('remote routing stays dormant: no production importer, no host IPC entry, main and device-link untouched', () => {
  const importers = new Map<string, string[]>([
    ['provider-share-remote-routing', []],
    ['providerShareRemoteRoutingCore', []],
  ]);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const [name, found] of importers) {
          if (text.includes(name) && !file.endsWith(`${name}.ts`)) found.push(path.relative(src, file));
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(importers.get('provider-share-remote-routing'), []);
  assert.deepEqual(importers.get('providerShareRemoteRoutingCore'), [path.join('assembly', 'provider-share-remote-routing.ts')]);
  assert.equal(fs.readFileSync(path.join(src, 'main.ts'), 'utf8').includes('createHostShareRemoteRouting'), false);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('ordinary management and continuity stay with D8 and its original allowlist', async t => {
  const f = fixture(t);
  const read = { action: 'manage-group', command: { action: 'candidates', providerId: 'anthropic' } };
  assert.deepEqual(await f.send(read), { result: ['candidate'], respondedAt: 17 });
  const raw = { action: 'continuity-prepare' };
  assert.deepEqual(await f.send(raw), { id: peer, raw });
  for (const action of ['save', 'delete', 'list', 'account-remove']) {
    await assert.rejects(f.send({ action: 'manage-group', command: { action, providerId: 'anthropic' } }));
  }
  await assert.rejects(f.send({ action: 'bad-action' }));
  assert.equal(f.groupCalls.length, 7);
  assert.equal(f.groupCalls[0], read);
  assert.equal(f.groupCalls[1], raw);
  assert.deepEqual(await f.handler.decorateProviderList(42), [42]);
  assert.equal(f.handler.sharedGroupSize('provider'), 7);
  assert.deepEqual([f.documents, f.receives, f.effects], [[], [], []]);
  for (const input of [note, invitation]) {
    await assert.rejects(runDeviceLinkInvokeContext(context(), () => f.inbound.handler.handle(peer, input)), { code: 'PERMISSION_DENIED' });
  }
});

test('management port forwards owned reads and commits a note through a real writer exactly once', async t => {
  const f = fixture(t);
  const read = await f.send(manage('owned')) as { result: unknown; respondedAt: number };
  assert.deepEqual(read.result, { ready: true, shares: [], includeUsage: false });
  assert.ok(Number.isFinite(read.respondedAt));
  const reply = await f.send(note) as { result: unknown };
  assert.deepEqual(reply.result, { ok: true });
  assert.equal((await f.notes.readStrict()).member, 'Synthetic');
  assert.deepEqual(f.changes, ['set-member-note']);
  assert.deepEqual(f.effects, ['set-member-note']);
  assert.equal(f.documents.length, 2);
  assert.notEqual(f.documents[0], f.documents[1]);
  assert.ok(f.documents.every(signal => signal.aborted));
  assert.deepEqual([f.groupCalls, f.receives], [[], []]);
});

test('omitting the management gate fails closed without entering receive-share or group', async t => {
  const f = fixture(t);
  delete f.deps.gate;
  await assert.rejects(f.send(note), { code: 'PRECONDITION_FAILED' });
  f.clean();
  assert.deepEqual(f.receives, []);
  assert.deepEqual(await f.send(invitation), { status: 'pending', requestId: peer });
  assert.equal(f.receives.length, 1);
});

test('D1 gets the entire invitation only, responses stay per controller and checks expire in the original context', async t => {
  const f = fixture(t);
  const ctx = context();
  await runDeviceLinkInvokeContext(ctx, async () => {
    assert.deepEqual(await f.handler.handle(peer, invitation), { status: 'pending', requestId: peer });
    assert.throws(f.checks[0], { code: 'PRECONDITION_FAILED' });
    const status = { action: 'receive-share', operation: 'status', requestId: peer };
    assert.deepEqual(await f.send(status, 'second'), { status: 'pending', requestId: 'second' });
    assert.equal(f.receives[0], invitation);
    assert.equal(f.receives[1], status);
    assert.deepEqual([f.groupCalls, f.documents], [[], []]);
  });
});

for (const [label, input] of [['manage', note], ['receive', invitation]] as const) {
  test(label + ' rejects unverified or restricted peers before either port', async t => {
    const f = fixture(t);
    await assert.rejects(f.handler.handle(peer, input), { code: 'PERMISSION_DENIED' });
    await assert.rejects(f.send(input, peer, context('other')), { code: 'PERMISSION_DENIED' });
    await assert.rejects(f.send(input, peer, { ...context(), channel: 'other' }), { code: 'PERMISSION_DENIED' });
    for (const id of ['', 'self', providerShareGuestPeer('share', 'member', 'device'), sharedTaskGuestPeer('task', 'member', 'device')]) {
      await assert.rejects(f.send(input, id), { code: 'PERMISSION_DENIED' });
    }
    f.state.same = false;
    await assert.rejects(f.send(input), { code: 'PERMISSION_DENIED' });
    f.state.same = true;
    f.state.enabled = false;
    await assert.rejects(f.send(input), { code: 'PERMISSION_DENIED' });
    f.state.enabled = true;
    f.state.allowed = false;
    await assert.rejects(f.send(input), { code: 'PERMISSION_DENIED' });
    f.state.allowed = true;
    f.state.held = true;
    await assert.rejects(f.send(input), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual([f.documents, f.receives], [[], []]);
    f.clean();
  });

  for (const [reason, change] of Object.entries({
    unpair: (f: Fixture) => { f.state.same = false; },
    revoke: (f: Fixture) => { f.state.allowed = false; },
    regrant: (f: Fixture) => { f.state.access++; },
    relink: (f: Fixture) => { f.state.epoch++; },
    device: (f: Fixture) => { f.state.local = 'new-host'; },
    account: (_f: Fixture) => { commitVolatileAppSession('cloud', 'other-user', true); },
    aba: (f: Fixture) => { commitVolatileAppSession('cloud', 'other-user', true); commitVolatileAppSession('cloud', f.user, true); },
    boundary: (f: Fixture) => { f.state.boundary = true; },
    invalidate: (f: Fixture) => { f.authority.invalidate(); },
    teardown: (f: Fixture) => { f.lifetime.abort(); },
  })) {
    for (const stage of ['before', 'after'] as const) {
      test(label + ' refuses ' + reason + ' ' + stage + ' commit without replay', async t => {
        const f = fixture(t);
        f.state[stage] = async () => { change(f); };
        await assert.rejects(f.send(input));
        if (stage === 'before') f.clean();
        else {
          assert.deepEqual(f.effects, [label === 'manage' ? 'set-member-note' : peer]);
          assert.deepEqual(f.groupCalls, []);
        }
        assert.equal(f.receives.length, label === 'receive' ? 1 : 0);
        assert.equal(f.documents.length, label === 'manage' ? 1 : 0);
        assert.ok(f.documents.every(d => d.aborted));
      });
    }
  }

  for (const stage of ['before', 'after'] as const) {
    test(label + ' drops the old generation on handover ' + stage + ' commit', async t => {
      const f = fixture(t);
      f.state[stage] = async () => { assert.equal(await f.writer.handover({ confirmRetired: () => true }), 'handed'); };
      await assert.rejects(f.send(input), { code: 'PRECONDITION_FAILED' });
      assert.equal(f.writer.state().generation, 1);
      if (stage === 'before') f.clean();
      else assert.deepEqual(f.effects, [label === 'manage' ? 'set-member-note' : peer]);
      assert.deepEqual(f.groupCalls, []);
      assert.ok(f.documents.every(d => d.aborted));
    });
  }

  test(label + ' blocks a hold cycle before commit but delivers an already committed receipt', async t => {
    const f = fixture(t);
    f.state.before = async () => { f.state.hold++; };
    await assert.rejects(f.send(input), { code: 'PRECONDITION_FAILED' });
    f.clean();
    f.state.before = async () => {};
    f.state.after = async () => { f.state.held = true; f.state.hold++; };
    await f.send(input);
    assert.equal(f.effects.length, 1);
  });

  test(label + ' crops private details even for structured failures and never delegates on rejection', async t => {
    const f = fixture(t);
    f.state.before = async () => { throw createIpcError('INVALID_PARAMS', 'private-link', { cause: new Error('secret') }); };
    await assert.rejects(f.send(input), { code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] Remote provider share request failed' });
    f.state.before = async () => { throw new Error('[PERMISSION_DENIED] private-link'); };
    await assert.rejects(f.send(input), { code: 'SHARE_UNAVAILABLE', message: '[SHARE_UNAVAILABLE] Remote provider share request failed' });
    f.clean();
  });
}
type Fixture = ReturnType<typeof fixture>;

test('an unclaimed management result cannot enter the invitation or group path', async t => {
  const f = fixture(t);
  f.deps.gate = { inbound: () => ({ handle: () => undefined }) };
  await assert.rejects(f.send(note), { code: 'PRECONDITION_FAILED' });
  f.clean();
  assert.deepEqual(f.receives, []);
});

test('a later request on the same controller cannot reauthorize a suspended check', async t => {
  const f = fixture(t);
  const wait = Promise.withResolvers<void>();
  f.state.before = () => wait.promise;
  const ctx = context();
  await runDeviceLinkInvokeContext(ctx, async () => {
    const first = f.handler.handle(peer, invitation);
    f.state.access++;
    f.state.before = async () => {};
    await f.handler.handle(peer, invitation);
    wait.resolve();
    await assert.rejects(first, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(f.effects, [peer]);
    assert.throws(f.checks[0]);
    assert.throws(f.checks[1]);
  });
});

test('a server change with a pending local alias is never sent again', async t => {
  const f = fixture(t);
  let sent = 0;
  f.state.before = async () => { sent++; throw Object.assign(new Error('pending alias'), { code: 'SHARE_VAULT_ALIAS_PENDING' }); };
  await assert.rejects(f.send(manage('create-link')), { code: 'RESULT_UNKNOWN' });
  assert.equal(sent, 1);
  assert.deepEqual(f.receives, []);
  f.clean();
});
