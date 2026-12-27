import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  REMOTE_AGENT_CHANNEL, providerShareHostPeer, type InvokeResultPayload, type ProviderShareReceived, type RemoteAgentCaps,
} from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../desktop/src/shared/providerGroup.js';
import type { GuardedDeviceRead } from '../device-link/guarded-read.js';
import { createHostGroupStorage, type HostGroupWriterPolicy } from './provider-group-storage.js';
import { createHostGroupReshare } from './provider-group-reshare.js';

const profile = mkdtempSync(path.join(os.tmpdir(), 'host-group-reshare-'));
configureHostOwner({ userDataDir: profile, ownerId: 'group-reshare-owner', mode: 'cloud' });
test.after(() => rmSync(profile, { recursive: true, force: true }));

const lock = () => ownerScopedUserDataPath('subscription-dispatch.lock');
const groupFile = () => ownerScopedUserDataPath('provider-group-prefs.json');
const CAPS: RemoteAgentCaps = { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048, reshareConsent: true, reshareBatch: true };

function member(key: string, kind: ProviderGroupMember['kind'], agentDeviceId: string | null, extra: Partial<ProviderGroupMember> = {}): ProviderGroupMember {
  return { key, kind, agentDeviceId, providerId: 'anthropic', limit: 4, weight: 1, paused: false, ...extra };
}
const LOCAL = member('local', 'local', null);
const FROM_A = member('share:a1:anthropic', 'share', 'share:a1', { hostDeviceId: 'owner-mac' });
const FROM_B = member('share:b1:anthropic', 'share', 'share:b1', { hostDeviceId: 'old-mac' });
const config = (...members: ProviderGroupMember[]): ProviderGroupConfig => ({ strategy: 'expiring', autoSwitch: true, members });

function received(shareId: string, extra: Partial<ProviderShareReceived> = {}): ProviderShareReceived {
  return {
    shareId, memberId: 'me', providerId: 'anthropic', providerLabel: 'Claude', hostDeviceId: shareId === 'b1' ? 'new-mac' : 'owner-mac',
    deviceName: 'Mac', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
    status: 'active', hostOnline: true, hostCapable: true, ...extra,
  };
}

function policy() {
  let valid = true;
  const value: HostGroupWriterPolicy & { revoke(): void } = {
    check() { if (!valid) throw new Error('[PRECONDITION_FAILED] Host writer revoked'); },
    async withAvailabilityPolicyMutation(_providerId, task) { return task(); },
    revoke() { valid = false; },
  };
  return value;
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function gate() {
  return Object.assign(deferred<void>(), { entered: deferred<void>() });
}

function fixture(t: TestContext, options: { caps?: RemoteAgentCaps } = {}) {
  let active: ReturnType<typeof policy> | null = policy();
  const storage = createHostGroupStorage(() => active);
  const state = {
    owner: 'group-reshare-owner', boundary: false, now: 1_000_000,
    shares: [received('a1'), received('b1')] as ProviderShareReceived[],
    confirmed: new Set(['a1', 'b1']) as ReadonlySet<string> | null,
    fail: null as Error | null, hold: null as ReturnType<typeof gate> | null,
    accessCurrent: true, failComplete: false, captures: 0,
  };
  const listeners = new Set<() => void>();
  const scopeListeners = new Set<() => void>();
  const reads: GuardedDeviceRead[] = [];
  const revoked: string[] = [];
  const changed: string[] = [];
  const completions: Array<{ token: string; after: string | undefined }> = [];
  function create() {
    const reshare = createHostGroupReshare({
      storage: {
        ...storage,
        groups: {
          ...storage.groups,
          async completeProviderGroupReshareCleanup(device, token) {
            if (state.failComplete) { state.failComplete = false; throw new Error('disk busy'); }
            await storage.groups.completeProviderGroupReshareCleanup(device, token);
            completions.push({ token, after: storage.groups.listProviderGroupReshareCleanups()[device] });
          },
        },
      },
      ownerKey: () => state.owner,
      isBoundaryPending: () => state.boundary,
      received: {
        list: () => state.shares,
        confirmedIds: () => state.confirmed,
        onChanged: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      },
      onScopeChanged: listener => { scopeListeners.add(listener); return () => { scopeListeners.delete(listener); }; },
      shareDirectory: {
        captureShareGuestAccess: shareId => {
          state.captures++;
          const row = state.shares.find(share => share.shareId === shareId && share.status === 'active');
          if (!row) throw new Error('[ACCESS_REVOKED] share unavailable');
          return {
            shareId, memberId: row.memberId, hostDeviceId: row.hostDeviceId, accessEpoch: 1, refusal: 0,
            revocation: { state: 'current', stamp: 'stamp-' + shareId } as never,
            assertCurrent() { if (!state.accessCurrent) throw new Error('[ACCESS_REVOKED] share changed'); },
          };
        },
      },
      async read(read): Promise<InvokeResultPayload> {
        reads.push(read);
        read.assertCurrent();
        const request = read.args[0] as { op: string; entries?: unknown[] };
        const hold = state.hold;
        if (hold && request.op === 'reshare') { hold.entered.resolve(); await hold.promise; }
        if (state.fail) throw state.fail;
        read.assertCurrent();
        if (request.op === 'caps') return { ok: true, result: options.caps ?? CAPS };
        revoked.push(read.peer);
        return { ok: true, result: { entries: [] } };
      },
      changed: providerId => changed.push(providerId),
      now: () => state.now,
    });
    t.after(() => reshare.stop());
    return reshare;
  }
  const file = () => JSON.parse(readFileSync(groupFile(), 'utf8')) as { groups: Record<string, ProviderGroupConfig>; reshareCleanups?: Record<string, string> };
  const cleanups = () => storage.groups.listProviderGroupReshareCleanups();
  async function removeSharedWith(writer: ReturnType<typeof policy>): Promise<string> {
    const before = active;
    active = writer;
    try { return await removeShared(); } finally { active = before; }
  }
  async function removeShared(): Promise<string> {
    await storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A));
    await storage.groups.writeProviderGroup('anthropic', config(LOCAL));
    const token = cleanups()['share:a1'];
    assert.match(token ?? '', /^[0-9a-f-]{36}$/);
    return token!;
  }
  t.after(async () => {
    active = policy();
    await storage.groups.writeProviderGroup('anthropic', null);
    const left = cleanups();
    for (const [device, token] of Object.entries(left)) await storage.groups.completeProviderGroupReshareCleanup(device, token);
  });
  return {
    storage, state, reads, revoked, changed, completions, create, file, cleanups, removeShared, removeSharedWith,
    emitReceived: () => { for (const listener of listeners) listener(); },
    emitScope: () => { for (const listener of scopeListeners) listener(); },
    scopeListeners: () => scopeListeners.size,
    setPolicy(next: ReturnType<typeof policy> | null) { active = next; },
    policy: () => active,
  };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
async function until(done: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  return done();
}
async function debounced(t: TestContext, trigger: () => void | Promise<void>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await trigger();
    t.mock.timers.tick(1_000);
  } finally {
    t.mock.timers.reset();
  }
}

async function startDrained(t: TestContext, reshare: { start(): void; sync(reason: string): Promise<void> }) {
  await debounced(t, () => reshare.start());
  await reshare.sync('startup-drained');
}

test('removing a shared computer through the Host revokes the reshare on its computer and then deletes the cleanup record', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  await f.removeShared();
  await reshare.sync('group');
  const peer = providerShareHostPeer('a1', 'owner-mac');
  assert.deepEqual(f.reads.map(read => [read.peer, read.channel, (read.args[0] as { op: string }).op]),
    [[peer, REMOTE_AGENT_CHANNEL, 'caps'], [peer, REMOTE_AGENT_CHANNEL, 'reshare']]);
  assert.deepEqual(f.reads[1]!.args, [{ op: 'reshare', entries: [] }]);
  assert.equal(f.reads[1]!.revocationStamp, 'stamp-a1');
  assert.deepEqual(f.revoked, [peer]);
  assert.deepEqual(f.cleanups(), {});
  assert.equal(f.file().reshareCleanups, undefined);
});

test('while a revocation is waiting on the shared computer the subscription writer stays free and the user can still save groups', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  const hold = f.state.hold = gate();
  const pass = reshare.sync('group');
  await hold.entered.promise;
  assert.equal(f.reads.at(-1)?.args[0] && (f.reads.at(-1)!.args[0] as { op: string }).op, 'reshare');
  assert.equal(existsSync(lock()), false, 'no writer lock is held during the remote call');
  const saved = await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, { ...LOCAL, key: 'local-2' } as ProviderGroupMember));
  assert.ok(saved, 'the group save went through');
  assert.equal(f.cleanups()['share:a1'], token);
  hold.resolve();
  await pass;
  assert.deepEqual(f.cleanups(), {});
});

test('a first remote failure leaves the record and the next pass after the backoff revokes and deletes it', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  f.state.fail = Object.assign(new Error('link closed'), { code: 'LINK_NOT_OPEN' });
  await reshare.sync('group');
  assert.equal(f.cleanups()['share:a1'], token);
  f.state.fail = null;
  await reshare.sync('poll');
  assert.equal(f.cleanups()['share:a1'], token, 'still inside the backoff window');
  f.state.now += 61_000;
  await reshare.sync('poll');
  assert.deepEqual(f.cleanups(), {});
});

test('when the shared computer confirmed but deleting the record failed, the next pass resends the empty list and deletes it', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  f.state.failComplete = true;
  await reshare.sync('group');
  assert.equal(f.revoked.length, 1);
  assert.equal(f.cleanups()['share:a1'], token);
  f.state.now += 61_000;
  await reshare.sync('poll');
  assert.equal(f.revoked.length, 2, 'the revocation is simply repeated');
  assert.deepEqual(f.cleanups(), {});
});

test('after a Host restart the new executor picks the leftover record up at startup and finishes it', async t => {
  const f = fixture(t);
  const first = f.create();
  await startDrained(t, first);
  const token = await f.removeShared();
  f.state.fail = new Error('offline');
  await first.sync('group');
  first.stop();
  assert.equal(f.cleanups()['share:a1'], token);
  f.state.fail = null;
  assert.equal(f.revoked.length, 0);
  const second = f.create();
  await debounced(t, () => second.start());
  assert.equal(await until(() => f.completions.length > 0), true, 'the startup pass alone finished the record');
  assert.deepEqual(f.completions, [{ token, after: undefined }]);
  assert.deepEqual(f.cleanups(), {});
  assert.equal(f.revoked.length, 1);
});

test('a reply that arrives after the writer was handed over or the account changed writes nothing, and the next scope finishes the record', async t => {
  for (const change of ['writer', 'account', 'boundary'] as const) {
    const f = fixture(t);
    const reshare = f.create();
    await startDrained(t, reshare);
    const token = await f.removeShared();
    const hold = f.state.hold = gate();
    const pass = reshare.sync('group');
    await hold.entered.promise;
    const before = readFileSync(groupFile(), 'utf8');
    if (change === 'writer') f.setPolicy(policy());
    if (change === 'account') f.state.owner = 'someone-else';
    if (change === 'boundary') f.state.boundary = true;
    hold.resolve();
    await pass;
    assert.equal(readFileSync(groupFile(), 'utf8'), before, change);
    assert.equal(f.cleanups()['share:a1'], token, change);
    f.state.owner = 'group-reshare-owner';
    f.state.boundary = false;
    f.state.hold = null;
    await reshare.sync('resume');
    assert.deepEqual(f.cleanups(), {}, change);
    reshare.stop();
  }
});

test('an old reply never deletes the record of a newer removal of the same shared computer', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const older = await f.removeShared();
  const hold = f.state.hold = gate();
  const pass = reshare.sync('group');
  await hold.entered.promise;
  const newer = await f.removeShared();
  assert.notEqual(newer, older);
  hold.resolve();
  await pass;
  assert.equal(f.cleanups()['share:a1'], newer);
  assert.deepEqual(f.completions, [{ token: older, after: newer }]);
  f.state.hold = null;
  f.state.now += 61_000;
  await reshare.sync('poll');
  assert.deepEqual(f.cleanups(), {});
  assert.deepEqual(f.completions.map(item => item.token), [older, newer]);
});

test('a startup kick that lands while an old reply is in flight finishes the newer removal only through its own revocation', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const older = await f.removeShared();
  const hold = f.state.hold = gate();
  const pass = reshare.sync('group');
  await hold.entered.promise;
  const newer = await f.removeShared();
  await debounced(t, () => reshare.kick('startup'));
  hold.resolve();
  await pass;
  assert.deepEqual(f.completions, [{ token: older, after: newer }, { token: newer, after: undefined }]);
  assert.equal(f.revoked.length, 2, 'the newer removal was revoked again before its record was deleted');
  assert.deepEqual(f.cleanups(), {});
});

test('a paused share keeps its record without contacting the computer and finishes once the share is active again', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  f.state.shares = [received('a1', { status: 'paused' }), received('b1')];
  await reshare.sync('group');
  assert.equal(f.state.captures, 0, 'the paused computer is not even approached');
  assert.equal(f.reads.length, 0);
  assert.equal(f.cleanups()['share:a1'], token);
  f.state.shares = [received('a1'), received('b1')];
  f.emitReceived();
  await reshare.settled();
  await reshare.sync('received');
  assert.deepEqual(f.cleanups(), {});
});

test('a removed share keeps its record without contacting the computer', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  f.state.shares = [received('b1')];
  f.state.confirmed = new Set(['b1']);
  await reshare.sync('group');
  assert.equal(f.state.captures, 0, 'the removed computer is not even approached');
  assert.equal(f.reads.length, 0);
  assert.equal(f.cleanups()['share:a1'], token);
});

test('a confirmed share that is gone is removed from the group with its bindings and a cleanup record, and host changes are recorded', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
  f.state.shares = [received('b1')];
  f.state.confirmed = new Set(['b1']);
  f.state.fail = new Error('offline');
  f.emitReceived();
  await reshare.settled();
  const written = f.file();
  assert.deepEqual(written.groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_B.key]);
  assert.equal(written.groups.anthropic?.members.find(item => item.key === FROM_B.key)?.hostDeviceId, 'new-mac');
  assert.match(written.reshareCleanups?.['share:a1'] ?? '', /^[0-9a-f-]{36}$/);
  assert.ok(f.changed.includes('anthropic'));
});

test('no member is removed while the received list is not fully confirmed or the account changes mid-prune', async t => {
  const cases: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    'still starting': f => { f.state.confirmed = null; },
    'disconnected': f => { f.state.confirmed = null; f.state.shares = []; },
    'a region is unavailable': f => { f.state.confirmed = null; f.state.shares = [received('b1')]; },
    'account switching': f => { f.state.confirmed = new Set(['b1']); f.state.shares = [received('b1')]; f.state.boundary = true; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const f = fixture(t);
    const reshare = f.create();
    await startDrained(t, reshare);
    await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
    arrange(f);
    f.emitReceived();
    await reshare.settled();
    assert.deepEqual(f.file().groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_A.key, FROM_B.key], name);
    assert.equal(f.cleanups()['share:a1'], undefined, name);
    reshare.stop();
  }
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
  f.state.shares = [received('b1')];
  let calls = 0;
  f.state.confirmed = new Proxy(new Set(['b1']), {
    get(target, key, receiver) {
      if (key === 'has' && ++calls === 3) { f.state.owner = 'someone-else'; f.state.confirmed = null; }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  f.emitReceived();
  await reshare.settled();
  assert.deepEqual(f.file().groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_A.key, FROM_B.key], 'account changed during the prune');
  assert.equal(f.cleanups()['share:a1'], undefined);
  reshare.stop();
});

test('without the owner-side snapshot the executor grants nothing, reports no update need and no summary', async t => {
  const f = fixture(t, { caps: { ...CAPS, reshareConsent: undefined } });
  const reshare = f.create();
  await startDrained(t, reshare);
  await f.removeShared();
  await reshare.sync('group');
  assert.ok(f.reads.length > 0, 'the cleanup asked the computer and learned it is outdated');
  assert.equal(reshare.allows('share:a1', 'k'.repeat(32)), false);
  assert.equal(reshare.needsUpdate('share:a1'), false);
  assert.equal(reshare.summary('anthropic', 'share:a1'), null);
  assert.ok(f.cleanups()['share:a1'], 'an outdated computer keeps the record');
});

test('nothing runs or writes before start, without a Host writer, or after stop', async t => {
  const f = fixture(t);
  const reshare = f.create();
  const token = await f.removeShared();
  await reshare.sync('early');
  assert.equal(f.reads.length, 0);
  reshare.start();
  f.setPolicy(null);
  await reshare.sync('no-writer');
  assert.equal(f.reads.length, 0);
  f.setPolicy(policy());
  reshare.stop();
  f.emitReceived();
  await reshare.sync('stopped');
  assert.equal(f.reads.length, 0);
  assert.equal(f.cleanups()['share:a1'], token);
});

test('a pass started from work queued inside a finished Host writer section still finishes the cleanup', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  f.state.fail = new Error('offline');
  await reshare.sync('group');
  assert.equal(f.cleanups()['share:a1'], token);
  f.state.fail = null;
  f.state.now += 61_000;
  let later!: Promise<void>;
  await f.storage.withWriter(async () => { later = new Promise(resolve => setImmediate(resolve)).then(() => reshare.sync('saved')); });
  await later;
  assert.deepEqual(f.cleanups(), {}, 'the pass that inherited the finished writer section deleted the record');
  assert.equal(f.revoked.length, 1);
});

test('a Host that gets the writer only after start picks the pending cleanup up once the scope change is announced', async t => {
  const f = fixture(t);
  f.setPolicy(null);
  const reshare = f.create();
  reshare.start();
  await f.removeSharedWith(policy());
  await settle();
  assert.equal(f.reads.length, 0);
  f.setPolicy(policy());
  await debounced(t, () => f.emitScope());
  assert.equal(await until(() => Object.keys(f.cleanups()).length === 0 && !existsSync(lock())), true);
  assert.equal(f.revoked.length, 1);
  reshare.stop();
  assert.equal(f.scopeListeners(), 0);
});

test('a scope retired by a writer handover hands the pending cleanup to the next scope without an outside call', async t => {
  const f = fixture(t);
  const reshare = f.create();
  await startDrained(t, reshare);
  const token = await f.removeShared();
  const hold = f.state.hold = gate();
  const pass = reshare.sync('group');
  await hold.entered.promise;
  f.setPolicy(policy());
  f.state.hold = null;
  await debounced(t, async () => {
    hold.resolve();
    await pass;
    assert.equal(f.cleanups()['share:a1'], token);
    await settle();
  });
  assert.equal(await until(() => Object.keys(f.cleanups()).length === 0 && !existsSync(lock())), true);
});

test('a received change while nobody holds the writer is replayed from the confirmed snapshot once the writer comes back', async t => {
  const f = fixture(t);
  const reshare = f.create();
  reshare.start();
  await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
  f.setPolicy(null);
  f.state.shares = [received('b1')];
  f.state.confirmed = new Set(['b1']);
  f.state.fail = new Error('offline');
  f.emitReceived();
  await reshare.settled();
  assert.deepEqual(f.file().groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_A.key, FROM_B.key], 'no writer, no write');
  f.setPolicy(policy());
  f.emitScope();
  await settle();
  await reshare.settled();
  const written = f.file();
  assert.deepEqual(written.groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_B.key], 'the gone share is removed after the handover');
  assert.equal(written.groups.anthropic?.members.find(item => item.key === FROM_B.key)?.hostDeviceId, 'new-mac', 'the host is recorded');
});

test('a replay that starts after an account switch reads only the new account and never writes the old snapshot', async t => {
  const f = fixture(t);
  const reshare = f.create();
  reshare.start();
  await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
  f.setPolicy(null);
  f.state.shares = [received('b1')];
  f.state.confirmed = new Set(['b1']);
  f.emitReceived();
  await reshare.settled();
  f.state.owner = 'next-account';
  f.state.shares = [received('a1'), received('b1')];
  f.state.confirmed = null;
  f.setPolicy(policy());
  f.emitScope();
  await settle();
  await reshare.settled();
  assert.deepEqual(f.file().groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_A.key, FROM_B.key],
    'the old account removal never reaches the new account');
});

test('a replay with an unconfirmed received set removes nobody', async t => {
  const f = fixture(t);
  const reshare = f.create();
  reshare.start();
  await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
  const before = readFileSync(groupFile(), 'utf8');
  f.setPolicy(null);
  f.state.shares = [];
  f.state.confirmed = null;
  f.emitReceived();
  f.setPolicy(policy());
  f.emitScope();
  await settle();
  await reshare.settled();
  assert.equal(readFileSync(groupFile(), 'utf8'), before, 'nothing is written while the received set is unconfirmed');
});

test('a received change that lands while a prune is running runs one more pass afterwards', async t => {
  const f = fixture(t);
  const reshare = f.create();
  reshare.start();
  await f.storage.groups.writeProviderGroup('anthropic', config(LOCAL, FROM_A, FROM_B));
  f.state.fail = new Error('offline');
  let calls = 0;
  f.state.confirmed = new Proxy(new Set(['a1', 'b1']), {
    get(target, key, receiver) {
      if (key === 'has' && ++calls === 3) {
        f.state.shares = [received('b1')];
        f.state.confirmed = new Set(['b1']);
        f.emitReceived();
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  f.emitReceived();
  await reshare.settled();
  await settle();
  await reshare.settled();
  assert.deepEqual(f.file().groups.anthropic?.members.map(item => item.key), [LOCAL.key, FROM_B.key],
    'the change seen mid-prune is applied by the follow-up pass');
});

test('the group reshare executor stays dormant until the cutover package', () => {
  assert.equal(HOST_IPC_ENTRIES.some(item => /reshare/i.test(item.channel)), false);
  const hostSrc = path.join(import.meta.dirname, '..');
  const dormant = [
    path.join('assembly', 'provider-group-reshare.ts'),
    path.join('agent', 'wave4', 'providerGroup', 'reshareExecutorCore.ts'),
    path.join('assembly', 'provider-group-owner.ts'),
  ];
  const users = readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support'))
    .filter(file => !dormant.includes(file))
    .filter(file => /(provider-group-reshare|reshareExecutorCore)(\.[jt]s)?['"]|createHostGroupReshare/.test(readFileSync(path.join(hostSrc, file), 'utf8').replace(/^import type [^;]+;$/gm, '')));
  assert.deepEqual(users, []);
});
