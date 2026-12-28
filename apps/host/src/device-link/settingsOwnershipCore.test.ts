import assert from 'node:assert/strict';
import test from 'node:test';

import { createSettingsObservation } from './settingsObservationCore.ts';
import { createSettingsOwnership, guardHostSettingWrites } from './settingsOwnershipCore.ts';

const DESKTOP = 4242;
const DIGEST = 'a'.repeat(64);

function owned(options: { gone?: boolean; rereadFails?: boolean } = {}) {
  const world = { gone: options.gone ?? false, rereadFails: options.rereadFails ?? false, rereads: 0 };
  const ownership = createSettingsOwnership({
    reread() {
      world.rereads++;
      if (world.rereadFails) throw new Error('synthetic unreadable settings');
    },
    desktopGone: witness => {
      assert.equal(witness.pid, DESKTOP);
      return world.gone;
    },
  });
  return { world, ownership };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

function fileStore() {
  const file = { value: 0, writes: 0 };
  const store = {
    updateDeviceLinkSetting: async (_key: string, updater: (current: number) => number, ...rest: unknown[]) => {
      const at = rest[1] as Promise<void> | undefined;
      await at;
      const next = updater(file.value);
      file.value = next;
      file.writes++;
      return next;
    },
  };
  return { file, store };
}

test('without an observation Host keeps writing exactly as before', async () => {
  const { ownership } = owned();
  assert.equal(ownership.state(), 'host');
  assert.equal(await ownership.hostWrite(async assertWritable => { assertWritable(); return 'written'; }), 'written');
  ownership.assertHostWritable();
  assert.equal(ownership.state(), 'host');
});

test('Host account activation respects Desktop settings ownership at commit', async () => {
  const { ownership } = owned();
  const slow = gate();
  const store = {
    async activateRemoteControlAccount(assertWritable = () => {}) {
      await slow.opened;
      assertWritable();
    },
  };
  const guarded = guardHostSettingWrites(store as never, ownership);
  const activation = guarded.activateRemoteControlAccount();
  const handover = ownership.begin({ pid: DESKTOP });
  slow.open();
  await assert.rejects(activation, /PRECONDITION_FAILED/);
  await handover.drained;
  handover.confirm();
  await assert.rejects(guarded.activateRemoteControlAccount(), /PRECONDITION_FAILED/);
});

test('a handover refuses new Host writes, aborts in-flight ones at their commit point and confirms only after they drain', async () => {
  const { ownership } = owned();
  const { file, store } = fileStore();
  const guarded = guardHostSettingWrites(store as never, ownership);
  const slow = gate();
  const inFlight = (guarded.updateDeviceLinkSetting as unknown as (...args: unknown[]) => Promise<number>)('remoteControlEnabled', () => 1, undefined, slow.opened);
  const handover = ownership.begin({ pid: DESKTOP });
  assert.equal(ownership.state(), 'handing-over');
  await assert.rejects(ownership.hostWrite(async () => 'late'), /PRECONDITION_FAILED/);
  assert.throws(() => handover.confirm(), /PRECONDITION_FAILED/);
  let drained = false;
  void handover.drained.then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  slow.open();
  await assert.rejects(inFlight, /PRECONDITION_FAILED/);
  await handover.drained;
  assert.equal(file.writes, 0);
  handover.confirm();
  assert.equal(ownership.state(), 'desktop');
  await assert.rejects(ownership.hostWrite(async () => 'late'), /PRECONDITION_FAILED/);
  assert.equal(file.writes, 0);
});

test('a Host write that cannot be fenced inside finishes before the handover is confirmed and never after', async () => {
  const { ownership } = owned();
  const slow = gate();
  const order: string[] = [];
  const write = ownership.hostWrite(async () => {
    await slow.opened;
    order.push('host-write');
  });
  const handover = ownership.begin({ pid: DESKTOP });
  const confirmed = handover.drained.then(() => {
    handover.confirm();
    order.push('confirmed');
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, []);
  slow.open();
  await write;
  await confirmed;
  assert.deepEqual(order, ['host-write', 'confirmed']);
});

test('an abnormal end keeps Host refused while the Desktop writer may live and recovers once it is gone', async () => {
  const { world, ownership } = owned();
  const handover = ownership.begin({ pid: DESKTOP });
  await handover.drained;
  handover.confirm();
  handover.release('abnormal');
  assert.equal(ownership.state(), 'fenced');
  assert.throws(() => ownership.assertHostWritable(), /PRECONDITION_FAILED/);
  await assert.rejects(ownership.hostWrite(async () => 'late'), /PRECONDITION_FAILED/);
  ownership.handback({ pid: DESKTOP + 1 });
  assert.equal(ownership.state(), 'fenced');
  assert.equal(world.rereads, 0);
  world.gone = true;
  assert.equal(ownership.state(), 'host');
  assert.equal(world.rereads, 1);
  ownership.assertHostWritable();
});

test('an explicit handback from the same Desktop restores Host writes after a fenced end', async () => {
  const { world, ownership } = owned();
  const handover = ownership.begin({ pid: DESKTOP });
  await handover.drained;
  handover.confirm();
  handover.release('abnormal');
  ownership.handback({ pid: DESKTOP });
  assert.equal(ownership.state(), 'host');
  assert.equal(world.rereads, 1);
});

test('a normal end rereads the Desktop file before Host may write and stays refused until the reread succeeds', async () => {
  const { world, ownership } = owned({ rereadFails: true });
  const handover = ownership.begin({ pid: DESKTOP });
  await handover.drained;
  handover.confirm();
  handover.release('normal');
  assert.equal(ownership.state(), 'fenced');
  assert.throws(() => ownership.assertHostWritable(), /PRECONDITION_FAILED/);
  world.rereadFails = false;
  assert.equal(ownership.state(), 'host');
  assert.ok(world.rereads >= 2);
});

test('competing handovers: a second begin waits for the first, a stale release cannot touch the newer one', async () => {
  const { ownership } = owned();
  const first = ownership.begin({ pid: DESKTOP });
  assert.throws(() => ownership.begin({ pid: DESKTOP }), /PRECONDITION_FAILED/);
  await first.drained;
  first.confirm();
  first.release('abnormal');
  const second = ownership.begin({ pid: DESKTOP });
  await second.drained;
  first.release('normal');
  assert.equal(ownership.state(), 'handing-over');
  assert.throws(() => first.confirm(), /PRECONDITION_FAILED/);
  second.confirm();
  assert.equal(ownership.state(), 'desktop');
  assert.throws(() => ownership.begin({ pid: 1 }), /PRECONDITION_FAILED/);
});

function observed(options: { pidAlive?: boolean } = {}) {
  const world = { version: 'v1', digest: DIGEST, gone: false, rereads: 0 };
  const ownership = createSettingsOwnership({ reread() { world.rereads++; }, desktopGone: () => world.gone });
  const observation = createSettingsObservation({
    hostInstance: 'host-1', ownerId: () => 'owner', profileKey: () => 'root', holdGeneration: () => 0, held: () => false,
    fileVersion: () => world.version, fileDigest: version => (version === world.version ? world.digest : undefined),
    ownership, pidAlive: () => options.pidAlive ?? true,
  });
  function connection(key = 'desktop-1') {
    const live = new AbortController();
    let normal = false;
    return {
      key, signal: live.signal, current: () => !live.signal.aborted, endedNormally: () => normal,
      end(how: 'normal' | 'abnormal') {
        normal = how === 'normal';
        live.abort();
      },
    };
  }
  const open = (via: ReturnType<typeof connection>, pid: number | null = DESKTOP) =>
    observation.receive({ operation: 'open', observer: 'observer-1', seq: 1, ...(pid === null ? {} : { pid }) }, via) as { epoch: string };
  const attest = (via: ReturnType<typeof connection>, epoch: string) =>
    observation.receive({ operation: 'attest', epoch, observer: 'observer-1', seq: 1, version: world.version, digest: world.digest, counts: {} }, via);
  return { world, ownership, observation, connection, open, attest };
}

test('an observation that will own settings must name a live Desktop process', () => {
  const h = observed();
  assert.throws(() => h.open(h.connection(), null), /PRECONDITION_FAILED/);
  assert.throws(() => h.observation.receive({ operation: 'open', observer: 'observer-1', seq: 1, pid: 1 }, h.connection()), /PRECONDITION_FAILED/);
  const dead = observed({ pidAlive: false });
  assert.throws(() => dead.open(dead.connection()), /PRECONDITION_FAILED/);
  assert.equal(h.ownership.state(), 'host');
});

test('attest waits for Host writes to drain and only then hands settings to Desktop', async () => {
  const h = observed();
  const via = h.connection();
  const slow = gate();
  const write = h.ownership.hostWrite(async () => { await slow.opened; });
  const { epoch } = h.open(via);
  const pending = Promise.resolve(h.attest(via, epoch));
  assert.equal(h.ownership.state(), 'handing-over');
  assert.equal(h.observation.evidence(), undefined);
  slow.open();
  await write;
  assert.deepEqual(await pending, { epoch, seq: 1 });
  assert.equal(h.ownership.state(), 'desktop');
  assert.ok(h.observation.evidence());
});

test('attest races: a file change, a close or a replacing open during the drain never leaves Desktop owning stale proof', async () => {
  const changed = observed();
  const a = changed.connection();
  const slowA = gate();
  const writeA = changed.ownership.hostWrite(async () => { await slowA.opened; });
  const first = changed.open(a);
  const proofA = Promise.resolve(changed.attest(a, first.epoch));
  changed.world.version = 'v2';
  slowA.open();
  await writeA;
  await assert.rejects(proofA, /PRECONDITION_FAILED/);
  assert.equal(changed.ownership.state(), 'host');

  const closed = observed();
  const b = closed.connection();
  const slowB = gate();
  const writeB = closed.ownership.hostWrite(async () => { await slowB.opened; });
  const second = closed.open(b);
  const proofB = Promise.resolve(closed.attest(b, second.epoch));
  assert.deepEqual(closed.observation.receive({ operation: 'close', epoch: second.epoch, handback: true }, b), { epoch: second.epoch, closed: true });
  assert.equal(closed.ownership.state(), 'fenced');
  slowB.open();
  await writeB;
  await assert.rejects(proofB, /PRECONDITION_FAILED/);
  assert.equal(closed.world.rereads, 0);
  assert.equal(closed.ownership.state(), 'host');
  assert.equal(closed.world.rereads, 1);

  const replaced = observed();
  const c = replaced.connection();
  const slowC = gate();
  const writeC = replaced.ownership.hostWrite(async () => { await slowC.opened; });
  const third = replaced.open(c);
  const proofC = Promise.resolve(replaced.attest(c, third.epoch));
  const d = replaced.connection('desktop-2');
  const fourth = replaced.open(d);
  assert.equal(replaced.ownership.state(), 'fenced');
  slowC.open();
  await writeC;
  await assert.rejects(proofC, /PRECONDITION_FAILED/);
  assert.deepEqual(await replaced.attest(d, fourth.epoch), { epoch: fourth.epoch, seq: 1 });
  assert.equal(replaced.ownership.state(), 'desktop');
});

test('a normal end of the window hands settings straight back, a broken link keeps Host refused until Desktop is gone', async () => {
  const normal = observed();
  const a = normal.connection();
  const first = normal.open(a);
  await normal.attest(a, first.epoch);
  assert.equal(normal.ownership.state(), 'desktop');
  a.end('normal');
  assert.equal(normal.ownership.state(), 'host');

  const broken = observed();
  const b = broken.connection();
  const second = broken.open(b);
  await broken.attest(b, second.epoch);
  b.end('abnormal');
  assert.equal(broken.ownership.state(), 'fenced');
  await assert.rejects(broken.ownership.hostWrite(async () => 'late'), /PRECONDITION_FAILED/);
  broken.world.gone = true;
  assert.equal(broken.ownership.state(), 'host');

  const retired = observed();
  const c = retired.connection();
  const third = retired.open(c);
  await retired.attest(c, third.epoch);
  retired.observation.retire();
  assert.equal(retired.ownership.state(), 'fenced');
  const again = retired.connection('desktop-2');
  const fourth = retired.open(again);
  await retired.attest(again, fourth.epoch);
  assert.deepEqual(retired.observation.receive({ operation: 'close', epoch: fourth.epoch, handback: true }, again), { epoch: fourth.epoch, closed: true });
  assert.equal(retired.ownership.state(), 'host');
});

test('a handover that fails before confirmation returns to the state it started from', async () => {
  const fresh = owned();
  const fromHost = fresh.ownership.begin({ pid: DESKTOP });
  await fromHost.drained;
  fromHost.release('normal');
  assert.equal(fresh.ownership.state(), 'host');

  const fenced = owned();
  const first = fenced.ownership.begin({ pid: DESKTOP });
  await first.drained;
  first.confirm();
  first.release('abnormal');
  const retry = fenced.ownership.begin({ pid: DESKTOP + 1 });
  await retry.drained;
  retry.release('normal');
  assert.equal(fenced.ownership.state(), 'fenced');
  assert.equal(fenced.world.rereads, 0);
  fenced.ownership.handback({ pid: DESKTOP + 1 });
  assert.equal(fenced.ownership.state(), 'fenced');
  fenced.world.gone = true;
  assert.equal(fenced.ownership.state(), 'host');
});

test('only a close that hands settings back restores Host, an error close or a close from another connection does not', async () => {
  const h = observed();
  const a = h.connection();
  const first = h.open(a);
  await h.attest(a, first.epoch);
  assert.deepEqual(h.observation.receive({ operation: 'close', epoch: first.epoch }, a), { epoch: first.epoch, closed: true });
  assert.equal(h.ownership.state(), 'fenced');

  const b = h.connection('desktop-2');
  const second = h.open(b);
  await h.attest(b, second.epoch);
  const other = h.connection('desktop-3');
  assert.deepEqual(h.observation.receive({ operation: 'close', epoch: second.epoch, handback: true }, other), { epoch: second.epoch, closed: true });
  assert.equal(h.ownership.state(), 'desktop');
  assert.deepEqual(h.observation.receive({ operation: 'close', epoch: second.epoch, handback: true }, b), { epoch: second.epoch, closed: true });
  assert.equal(h.ownership.state(), 'host');
  const d = h.connection('desktop-4');
  const fourth = h.open(d);
  await h.attest(d, fourth.epoch);
  assert.throws(() => h.observation.receive({ operation: 'close', epoch: fourth.epoch, handback: 'yes' }, d), /PRECONDITION_FAILED/);
  assert.equal(h.ownership.state(), 'fenced');

  const pending = observed();
  const c = pending.connection();
  const slow = gate();
  const write = pending.ownership.hostWrite(async () => { await slow.opened; });
  const third = pending.open(c);
  const proof = Promise.resolve(pending.attest(c, third.epoch));
  pending.observation.receive({ operation: 'close', epoch: third.epoch }, c);
  assert.equal(pending.ownership.state(), 'fenced');
  slow.open();
  await write;
  await assert.rejects(proof, /PRECONDITION_FAILED/);
  assert.equal(pending.ownership.state(), 'fenced');
});

function stalledWrite(h: ReturnType<typeof observed>) {
  const { file, store } = fileStore();
  const guarded = guardHostSettingWrites(store as never, h.ownership);
  const update = guarded.updateDeviceLinkSetting as unknown as (...args: unknown[]) => Promise<number>;
  const slow = gate();
  const stale = update('remoteControlEnabled', () => 1, undefined, slow.opened);
  return { file, update, slow, stale };
}

test('a window that closes normally while attest drains never lets the stalled Host write land after the handback reread', async () => {
  const h = observed();
  const { file, update, slow, stale } = stalledWrite(h);
  const via = h.connection();
  const { epoch } = h.open(via);
  const proof = Promise.resolve(h.attest(via, epoch));
  assert.equal(h.ownership.state(), 'handing-over');
  via.end('normal');
  assert.equal(h.ownership.state(), 'fenced');
  await assert.rejects(h.ownership.hostWrite(async () => 'early'), /PRECONDITION_FAILED/);
  file.value = 2;
  slow.open();
  await assert.rejects(stale, /PRECONDITION_FAILED/);
  await assert.rejects(proof, /PRECONDITION_FAILED/);
  assert.deepEqual([file.value, file.writes, h.world.rereads], [2, 0, 0]);
  assert.equal(h.ownership.state(), 'host');
  assert.equal(h.world.rereads, 1);
  assert.equal(await update('remoteControlEnabled', (current: number) => current + 1), 3);
});

test('a new observation started while the stalled Host write is still pending hands over only after that write is refused', async () => {
  const h = observed();
  const { file, slow, stale } = stalledWrite(h);
  const a = h.connection();
  const first = h.open(a);
  const proofA = Promise.resolve(h.attest(a, first.epoch));
  a.end('normal');
  const b = h.connection('desktop-2');
  const second = h.open(b);
  const proofB = Promise.resolve(h.attest(b, second.epoch));
  assert.equal(h.ownership.state(), 'handing-over');
  file.value = 2;
  slow.open();
  await assert.rejects(stale, /PRECONDITION_FAILED/);
  await assert.rejects(proofA, /PRECONDITION_FAILED/);
  assert.deepEqual(await proofB, { epoch: second.epoch, seq: 1 });
  assert.equal(h.ownership.state(), 'desktop');
  assert.deepEqual([file.value, file.writes], [2, 0]);
  h.observation.receive({ operation: 'close', epoch: second.epoch, handback: true }, b);
  assert.equal(h.ownership.state(), 'host');
  assert.equal(h.world.rereads, 1);
});

test('after an abnormal exit the stalled Host write stays out even once Desktop is gone, and Host rereads only after it settles', async () => {
  const h = observed();
  const { file, slow, stale } = stalledWrite(h);
  const via = h.connection();
  const { epoch } = h.open(via);
  const proof = Promise.resolve(h.attest(via, epoch));
  via.end('abnormal');
  assert.equal(h.ownership.state(), 'fenced');
  h.world.gone = true;
  assert.equal(h.ownership.state(), 'fenced');
  file.value = 2;
  slow.open();
  await assert.rejects(stale, /PRECONDITION_FAILED/);
  await assert.rejects(proof, /PRECONDITION_FAILED/);
  assert.deepEqual([file.value, file.writes, h.world.rereads], [2, 0, 0]);
  assert.equal(h.ownership.state(), 'host');
  assert.equal(h.world.rereads, 1);
});
