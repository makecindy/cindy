import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertRevocationCurrent, captureRevocation, deviceLinkRevocationKey, shareHostRevocationTarget, type DeviceLinkRevocationCapture,
} from '@cindy/maker-shared/device-link-revocation';

import { bindObservedSettings, createSettingsObservation } from './settingsObservationCore.ts';

const TARGET = shareHostRevocationTarget({ shareId: 'a', hostDeviceId: 'mac' });
const SHARE = deviceLinkRevocationKey(['share', 'a']);
const SCOPE = { ownerId: 'owner', profileKey: 'root' };

const DIGEST = 'a'.repeat(64);
type World = { version: string; digest: string; owner: string | null; root: string | null; hold: number; held: boolean; onDigest?: () => void };

function harness(hostInstance = 'host-1', shared?: World, committed?: (version: string | undefined) => void) {
  const world: World = shared ?? { version: 'v1', digest: DIGEST, owner: 'owner', root: 'root', hold: 0, held: false };
  const observation = createSettingsObservation({
    hostInstance, ownerId: () => world.owner, profileKey: () => world.root, holdGeneration: () => world.hold,
    held: () => world.held, fileVersion: () => world.version, committed,
    fileDigest(version) {
      world.onDigest?.();
      return version === world.version ? world.digest : undefined;
    },
  });
  const settings = () => ({ status: 'ready' as const, ...SCOPE, disabledControlDeviceIds: [], evidence: observation.evidence() });
  const reader = {
    capture: (target: typeof TARGET) => captureRevocation(target, settings(), SCOPE),
    assertCurrent: (capture: DeviceLinkRevocationCapture) => assertRevocationCurrent(capture, settings(), SCOPE),
  };
  const bound = bindObservedSettings(reader, observation, hostInstance);
  const live = new AbortController();
  let alive = true;
  const connection = { key: 'desktop-1', signal: live.signal, current: () => alive };
  const begin = (seq = 1, via = connection) =>
    observation.receive({ operation: 'open', observer: 'observer-1', seq }, via) as { epoch: string; seq: number };
  const attest = (epoch: string, seq: number, counts: Record<string, number> = {}, extra: object = {}, via = connection) =>
    observation.receive({ operation: 'attest', epoch, observer: 'observer-1', seq, version: world.version, digest: world.digest, counts, ...extra }, via);
  const open = (seq = 1, counts: Record<string, number> = { [SHARE]: 1 }) => {
    const opened = begin(seq);
    assert.deepEqual(attest(opened.epoch, seq, counts), opened);
    return opened;
  };
  const commit = (epoch: string, seq: number, counts: Record<string, number>, version = world.version, via = connection) =>
    observation.receive({ operation: 'commit', epoch, observer: 'observer-1', seq, version, counts }, via);
  return { world, observation, bound, live, connection, begin, attest, open, commit, drop: () => { alive = false; } };
}

function stamp(capture: DeviceLinkRevocationCapture) {
  assert.equal(capture.state, 'current');
  return capture.state === 'current' ? capture.stamp : '';
}

const UNKNOWN = { state: 'unknown', target: TARGET, reason: 'evidence-unavailable' };

test('an attested observation becomes evidence only for the observed file version and the current epoch', () => {
  const h = harness();
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  const unproven = h.begin(0);
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  assert.throws(() => h.commit(unproven.epoch, 1, { [SHARE]: 1 }), /PRECONDITION_FAILED/);
  assert.throws(() => h.attest(unproven.epoch, 0), /PRECONDITION_FAILED/);
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  const empty = h.begin(0);
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  assert.deepEqual(h.attest(empty.epoch, 0), empty);
  const baseline = h.bound.capture(TARGET);
  assert.match(stamp(baseline), new RegExp(empty.epoch));
  h.bound.assertCurrent(baseline);
  h.world.version = 'v2';
  assert.throws(() => h.bound.assertCurrent(baseline), /REVOCATION_UNKNOWN/);
  h.commit(empty.epoch, 1, { [SHARE]: 1 }, 'v2');
  assert.throws(() => h.bound.assertCurrent(baseline), /REVOCATION_UNKNOWN/);
  const first = h.bound.capture(TARGET);
  assert.match(stamp(first), new RegExp(empty.epoch));
  h.bound.assertCurrent(first);
  h.world.version = 'v3';
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  assert.throws(() => h.bound.assertCurrent(first), /REVOCATION_UNKNOWN/);
  h.commit(empty.epoch, 2, { [SHARE]: 1 }, 'v3');
  h.bound.assertCurrent(first);
  h.commit(empty.epoch, 3, { [SHARE]: 2 }, 'v3');
  assert.throws(() => h.bound.assertCurrent(first), /REVOCATION_UNKNOWN/);
  h.bound.assertCurrent(h.bound.capture(TARGET));
});

test('an observation needs a locked attestation and a native connection that is still the same', () => {
  const h = harness();
  h.begin(1);
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  const { epoch } = h.open();
  const before = h.bound.capture(TARGET);
  stamp(before);
  assert.throws(() => h.commit(epoch, 2, { [SHARE]: 1 }, 'v1', { ...h.connection, key: 'desktop-2' }), /PRECONDITION_FAILED/);
  assert.throws(() => h.bound.assertCurrent(before), /REVOCATION_UNKNOWN/);
  assert.throws(() => h.commit(epoch, 2, { [SHARE]: 1 }), /PRECONDITION_FAILED/);
  for (const end of ['abort', 'drop'] as const) {
    const next = harness();
    next.open();
    const capture = next.bound.capture(TARGET);
    stamp(capture);
    if (end === 'abort') next.live.abort(); else next.drop();
    assert.throws(() => next.bound.assertCurrent(capture), /REVOCATION_UNKNOWN/);
    assert.deepEqual(next.bound.capture(TARGET), UNKNOWN);
    assert.throws(() => next.open(), /PRECONDITION_FAILED/);
  }
});

for (const change of ['skip', 'late', 'repeat', 'regress', 'foreign', 'malformed', 'owner', 'root', 'hold', 'held', 'reopen', 'close'] as const) {
  test('an observation rejects the old approval after ' + change + ' until reopened', () => {
    const h = harness();
    const { epoch } = h.open(4, { [SHARE]: 3 });
    const old = h.bound.capture(TARGET);
    stamp(old);
    const message = { operation: 'commit', epoch, observer: 'observer-1', version: 'v1', counts: { [SHARE]: 3 } };
    const refuse = (raw: object) => assert.throws(() => h.observation.receive(raw, h.connection), /PRECONDITION_FAILED/);
    if (change === 'skip') refuse({ ...message, seq: 6 });
    if (change === 'late') refuse({ ...message, seq: 3 });
    if (change === 'repeat') refuse({ ...message, seq: 4 });
    if (change === 'regress') refuse({ ...message, seq: 5, counts: { [SHARE]: 2 } });
    if (change === 'foreign') refuse({ ...message, seq: 5, epoch: 'other' });
    if (change === 'malformed') refuse({ ...message, seq: 5, counts: { [SHARE]: -1 } });
    if (change === 'owner') h.world.owner = 'other';
    if (change === 'root') h.world.root = 'moved';
    if (change === 'hold') h.world.hold++;
    if (change === 'held') h.world.held = true;
    if (change === 'reopen') assert.notEqual(h.open(4, { [SHARE]: 3 }).epoch, epoch);
    if (change === 'close') assert.deepEqual(h.observation.receive({ operation: 'close', epoch }, h.connection), { epoch, closed: true });
    assert.throws(() => h.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
    if (change !== 'reopen') assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
    if (change === 'owner') h.world.owner = 'owner';
    if (change === 'root') h.world.root = 'root';
    if (change === 'held') h.world.held = false;
    assert.throws(() => h.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
    assert.deepEqual(h.bound.capture(TARGET), change === 'reopen' ? h.bound.capture(TARGET) : UNKNOWN);
    assert.throws(() => h.commit(epoch, 5, { [SHARE]: 3 }), /PRECONDITION_FAILED/);
    const reopened = h.open(5, { [SHARE]: 3 });
    const fresh = h.bound.capture(TARGET);
    assert.notEqual(stamp(fresh), stamp(old));
    assert.match(stamp(fresh), new RegExp(reopened.epoch));
    h.bound.assertCurrent(fresh);
    assert.throws(() => h.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
  });
}

for (const flaw of ['missing', 'digest', 'version', 'raced', 'behind', 'repeat', 'epoch', 'connection', 'observer', 'malformed'] as const) {
  test('an attestation with ' + flaw + ' leaves the observation unproven and refuses later proof on that epoch', () => {
    const h = harness();
    const opened = h.begin(3);
    const refuse = (run: () => unknown) => assert.throws(run, /PRECONDITION_FAILED/);
    if (flaw === 'missing') refuse(() => h.commit(opened.epoch, 4, {}));
    if (flaw === 'digest') refuse(() => h.attest(opened.epoch, 3, {}, { digest: 'b'.repeat(64) }));
    if (flaw === 'version') refuse(() => h.attest(opened.epoch, 3, {}, { version: 'v0' }));
    if (flaw === 'raced') {
      h.world.onDigest = () => { h.world.version = 'v9'; };
      refuse(() => h.attest(opened.epoch, 3, {}, { version: 'v1' }));
      h.world.onDigest = undefined;
      h.world.version = 'v1';
    }
    if (flaw === 'behind') refuse(() => h.attest(opened.epoch, 2));
    if (flaw === 'repeat') {
      h.attest(opened.epoch, 3);
      stamp(h.bound.capture(TARGET));
      refuse(() => h.attest(opened.epoch, 3));
    }
    if (flaw === 'epoch') refuse(() => h.attest('other', 3));
    if (flaw === 'connection') refuse(() => h.attest(opened.epoch, 3, {}, {}, { ...h.connection, key: 'desktop-2' }));
    if (flaw === 'observer') refuse(() => h.attest(opened.epoch, 3, {}, { observer: 'observer-2' }));
    if (flaw === 'malformed') refuse(() => h.attest(opened.epoch, 3, {}, { digest: 'A'.repeat(64) }));
    assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
    refuse(() => h.attest(opened.epoch, 3));
    assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
    const fresh = h.open(3, {});
    assert.notEqual(fresh.epoch, opened.epoch);
    h.bound.assertCurrent(h.bound.capture(TARGET));
  });
}

test('opening carries no proof of its own and a restarted Desktop observer starts unproven', () => {
  const h = harness();
  for (const extra of [{ version: 'v1' }, { counts: {} }, { digest: DIGEST }, { epoch: 'e' }]) {
    assert.throws(() => h.observation.receive({ operation: 'open', observer: 'observer-1', seq: 2, ...extra }, h.connection),
      /PRECONDITION_FAILED/);
  }
  const first = h.open(2, { [SHARE]: 1 });
  const old = h.bound.capture(TARGET);
  stamp(old);
  const restarted = h.observation.receive({ operation: 'open', observer: 'observer-2', seq: 0 }, h.connection) as { epoch: string };
  assert.notEqual(restarted.epoch, first.epoch);
  assert.deepEqual(h.bound.capture(TARGET), UNKNOWN);
  assert.throws(() => h.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
  h.observation.receive({ operation: 'attest', epoch: restarted.epoch, observer: 'observer-2', seq: 0, version: 'v1', digest: DIGEST, counts: {} },
    h.connection);
  const fresh = h.bound.capture(TARGET);
  assert.notEqual(stamp(fresh), stamp(old));
  assert.throws(() => h.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
  h.bound.assertCurrent(fresh);
});

test('a restarted Host never accepts an approval or commit from the previous Host', () => {
  const before = harness('host-1');
  const { epoch } = before.open();
  const old = before.bound.capture(TARGET);
  stamp(old);
  const after = harness('host-2', before.world);
  assert.throws(() => after.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
  assert.throws(() => after.commit(epoch, 2, { [SHARE]: 1 }), /PRECONDITION_FAILED/);
  after.open();
  const fresh = after.bound.capture(TARGET);
  assert.notEqual(stamp(fresh), stamp(old));
  assert.throws(() => after.bound.assertCurrent(old), /REVOCATION_UNKNOWN/);
  const [, oldEpoch, inner] = JSON.parse(stamp(old)) as [string, string, string];
  assert.throws(() => after.bound.assertCurrent({ state: 'current', target: TARGET, stamp: JSON.stringify(['host-2', oldEpoch, inner]) }),
    /REVOCATION_UNKNOWN/);
});

test('closed and unknown captures keep the underlying settings verdict', () => {
  const h = harness();
  h.open();
  const closed = captureRevocation(TARGET, { status: 'ready', ...SCOPE, disabledControlDeviceIds: ['share:a'] }, SCOPE);
  assert.equal(closed.state, 'closed');
  assert.throws(() => h.bound.assertCurrent(closed), /REVOCATION_UNKNOWN|TARGET_CLOSED/);
  assert.throws(() => h.bound.assertCurrent({ state: 'current', target: TARGET, stamp: 'not-json' }), /REVOCATION_UNKNOWN/);
});

test('each confirmed commit is announced with its file version, and approval, interruption or withdrawal as possibly missed changes', () => {
  const seen: Array<string | undefined> = [];
  const h = harness('host-1', undefined, version => { seen.push(version); });
  const take = () => seen.splice(0);
  h.observation.retire();
  const opened = h.begin();
  assert.deepEqual(take(), []);
  h.attest(opened.epoch, 1);
  assert.deepEqual(take(), [undefined]);
  h.world.version = 'v2';
  h.commit(opened.epoch, 2, {});
  h.world.version = 'v3';
  h.commit(opened.epoch, 3, {});
  assert.deepEqual(take(), ['v2', 'v3']);
  assert.throws(() => h.commit(opened.epoch, 5, {}), /PRECONDITION_FAILED/);
  assert.deepEqual(take(), [undefined]);
  assert.throws(() => h.commit(opened.epoch, 4, {}), /PRECONDITION_FAILED/);
  assert.deepEqual(take(), []);

  const ends: Record<string, (epoch: string) => void> = {
    replaced: () => { h.begin(3); },
    closed: epoch => { h.observation.receive({ operation: 'close', epoch, handback: true }, h.connection); },
    withdrawn: () => { h.observation.retire(); },
    held: () => { h.world.hold++; h.observation.evidence(); },
    malformed: () => { assert.throws(() => h.observation.receive({ operation: 'unknown' }, h.connection)); },
    disconnected: () => { h.live.abort(); h.observation.current(); },
  };
  for (const [name, end] of Object.entries(ends)) {
    const { epoch } = h.open(3);
    take();
    end(epoch);
    assert.deepEqual(take(), [undefined], name);
    h.observation.retire();
    take();
  }
});

test('repeated opens on the same connection signal remove retired abort listeners', () => {
  const abort = new AbortController();
  let added = 0;
  let removed = 0;
  const signal = {
    get aborted() { return abort.signal.aborted; },
    addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) {
      if (type === 'abort') added += 1;
      abort.signal.addEventListener(type, listener, options);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) {
      if (type === 'abort') removed += 1;
      abort.signal.removeEventListener(type, listener, options);
    },
  } as unknown as AbortSignal;
  const observation = createSettingsObservation({
    hostInstance: 'host-1',
    ownerId: () => 'owner-1',
    profileKey: () => 'profile-1',
    holdGeneration: () => 1,
    held: () => false,
    fileVersion: () => 'v1',
    fileDigest: () => DIGEST,
    ownership: {
      begin: () => ({ drained: Promise.resolve(), confirm() {}, release() {} }),
      handback() {},
    },
  });
  const connection = { key: 'conn-1', signal, current: () => true };
  for (let i = 0; i < 12; i++) {
    const { epoch } = observation.receive({ operation: 'open', observer: 'obs-1', seq: i, pid: process.pid }, connection) as { epoch: string };
    observation.receive({ operation: 'close', epoch }, connection);
  }
  assert.equal(added, 12);
  assert.equal(removed, 12);
});
