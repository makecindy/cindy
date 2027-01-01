import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createExecutorProof, type DelegatedExecutor, type EncryptedExecutor, type ExecutorEpoch,
  type ExecutorInventory, type ExecutorProofInputs, type ExecutorTarget, type ExecutorTransition,
} from './providerShareExecutorProofCore.js';

function stamp(shareId = 'share-a', revision = 1): ExecutorEpoch {
  return Object.freeze({ shareId, scope: 'scope-a', deviceId: 'owner-device', revision });
}

function target(key = 'a'): ExecutorTarget {
  return {
    memberId: 'member-' + key,
    guestDeviceId: 'guest-' + key,
    executorDeviceId: 'worker-' + key,
    generation: 'generation-' + key,
  };
}

function grant(key = 'a'): DelegatedExecutor {
  return {
    ...target(key), ownerDeviceId: 'owner-device', active: true,
    expiresAt: 2000, monotonicUntil: 1500, source: 'legacy',
  };
}

function proof(key = 'a'): EncryptedExecutor {
  return { ...grant(key), proofId: 'signed-' + key };
}

function current(key = 'a'): ExecutorTransition {
  return { ...target(key), state: 'current', source: 'legacy' };
}

function fixture() {
  const epoch = stamp();
  const state = {
    epoch: epoch as ExecutorEpoch | null, wall: 1000, mono: 500,
    private: [] as EncryptedExecutor[], linked: [] as EncryptedExecutor[],
    delegations: [grant()], transitions: [current()],
  };
  const rows = <T>(values: T[]): ExecutorInventory<T> => ({ epoch, rows: values, complete: true });
  const ports: ExecutorProofInputs = {
    epoch: id => state.epoch?.shareId === id ? state.epoch : null,
    private: () => rows(state.private),
    linked: () => rows(state.linked),
    delegations: () => rows(state.delegations),
    transitions: () => rows(state.transitions),
    wallTime: () => state.wall,
    monotonicTime: () => state.mono,
  };
  const api = createExecutorProof(ports);
  return { state, ports, api, source: () => api.executorProof('share-a') };
}

test('explicit legacy evidence joins every current executor without relying on order', () => {
  const { state, api, source } = fixture();
  assert.equal(source(), 'legacy');
  state.delegations.push(grant('b'));
  assert.equal(source(), 'unknown');
  state.transitions.unshift(current('b'));
  const decision = api.inspect('share-a');
  assert.equal(decision.source, 'legacy');
  assert.deepEqual([...decision.execution.members].sort(), ['member-a', 'member-b']);
  state.delegations.reverse();
  const next = api.inspect('share-a');
  assert.equal(next.source, 'legacy');
  assert.equal(next.execution.signature, decision.execution.signature);
  assert.equal(api.executorProof('share-b'), 'unknown');
});

test('all four complete current empty inventories prove an idle legacy share', () => {
  const { state, source } = fixture();
  state.transitions = [];
  state.delegations = [];
  assert.equal(source(), 'legacy');
  state.private.push(proof());
  assert.equal(source(), 'agent-net');
});

for (const lane of ['private', 'linked', 'delegations', 'transitions'] as const) {
  test(lane + ' cannot be assumed empty when an idle inventory is unavailable or stale', () => {
    const { ports, state, source } = fixture();
    state.transitions = [];
    state.delegations = [];
    ports[lane] = () => null;
    assert.equal(source(), 'unknown');
    ports[lane] = () => { throw new Error('timeout'); };
    assert.equal(source(), 'unknown');
    ports[lane] = epoch => ({ epoch, complete: false, rows: [] });
    assert.equal(source(), 'unknown');
    ports[lane] = () => ({ epoch: stamp(), complete: true, rows: [] });
    assert.equal(source(), 'unknown');
  });

  test(lane + ' missing, unavailable, partial or from another epoch cannot grant legacy', () => {
    const { ports, source } = fixture();
    const read = ports[lane];
    ports[lane] = () => null;
    assert.equal(source(), 'unknown');
    ports[lane] = () => { throw new Error('timeout'); };
    assert.equal(source(), 'unknown');
    ports[lane] = () => ({ complete: false, epoch: stamp(), rows: [] });
    assert.equal(source(), 'unknown');
    ports[lane] = () => ({ complete: true, epoch: stamp('share-b'), rows: [] });
    assert.equal(source(), 'unknown');
    ports[lane] = () => ({ complete: true, epoch: stamp(), rows: [] });
    assert.equal(source(), 'unknown');
    Object.assign(ports, { [lane]: (epoch: ExecutorEpoch) => ({ ...read(epoch), complete: false }) });
    assert.equal(source(), 'unknown');
  });

  test(lane + ' cannot splice a new runtime into an earlier read', () => {
    const { ports, source, state } = fixture();
    const read = ports[lane];
    Object.assign(ports, { [lane]: (epoch: ExecutorEpoch) => {
      const result = read(epoch);
      state.epoch = stamp();
      return result;
    } });
    assert.equal(source(), 'unknown');
  });
}

for (const lane of ['private', 'linked'] as const) {
  test(lane + ' positive proof dominates legacy even for a different member or incomplete sibling source', () => {
    const { state, ports, source } = fixture();
    state[lane].push(proof('other'));
    assert.equal(source(), 'agent-net');
    ports.delegations = () => null;
    assert.equal(source(), 'agent-net');
    ports.transitions = () => { throw new Error('unavailable'); };
    assert.equal(source(), 'agent-net');
  });

  test(lane + ' stale or incomplete proof is never equivalent to a confirmed empty index', () => {
    const { state, source } = fixture();
    for (const patch of [
      { active: false }, { proofId: '' }, { ownerDeviceId: 'other' }, { expiresAt: 1000 },
      { monotonicUntil: 500 }, { generation: '' }, { guestDeviceId: 'worker-a' },
    ]) {
      state[lane] = [{ ...proof(), ...patch }];
      assert.equal(source(), 'unknown');
    }
  });

  test(lane + ' delegation is positive encrypted evidence without a local proof hit', () => {
    const { state, source } = fixture();
    state.delegations.push({ ...grant('other'), source: lane });
    assert.equal(source(), 'agent-net');
  });
}

test('unsettled replacement, revocation or retirement never proves legacy', () => {
  const { state, source } = fixture();
  for (const phase of ['granting', 'revoking', 'retiring'] as const) {
    state.transitions = [{ ...current(), state: phase }];
    assert.equal(source(), 'unknown');
    state.transitions.push({ ...current('b'), state: phase, source: 'agent-net' });
    assert.equal(source(), 'agent-net');
  }
  state.transitions = [{ ...current(), source: 'unknown' }];
  assert.equal(source(), 'unknown');
});

test('old and new generations for one guest cannot jointly authorize the share', () => {
  const { state, source } = fixture();
  state.transitions.push({ ...current(), generation: 'next' });
  state.delegations.push({ ...grant(), generation: 'next' });
  assert.equal(source(), 'unknown');
  state.transitions.shift();
  state.delegations.pop();
  assert.equal(source(), 'unknown');
  state.delegations = [{ ...grant(), generation: 'next' }];
  assert.equal(source(), 'legacy');
});

test('duplicate grants do not cover a missing guest with equal cardinality', () => {
  const { state, source } = fixture();
  state.transitions.push(current('b'));
  state.delegations.push(grant());
  assert.equal(source(), 'unknown');
  state.delegations[1] = grant('b');
  assert.equal(source(), 'legacy');
});

test('one guest may use two executors, each covered by its own grant', () => {
  const { state, source } = fixture();
  const other = { executorDeviceId: 'second-executor', generation: 'generation-second' };
  state.transitions.push({ ...current(), ...other });
  assert.equal(source(), 'unknown');
  state.delegations.push({ ...grant(), ...other });
  assert.equal(source(), 'legacy');
  state.transitions.push({ ...current(), ...other, generation: 'generation-third' });
  state.delegations.push({ ...grant(), ...other, generation: 'generation-third' });
  assert.equal(source(), 'unknown');
});

test('two different guest devices may belong to the same member', () => {
  const { state, source } = fixture();
  state.transitions.push({ ...current('b'), memberId: 'member-a' });
  state.delegations.push({ ...grant('b'), memberId: 'member-a' });
  assert.equal(source(), 'legacy');
});

test('untrusted inventory identity, invalid times and revoked leases deny the entire share', () => {
  const { state, source } = fixture();
  for (const patch of [
    { memberId: 'member-b' }, { guestDeviceId: 'guest-b' }, { executorDeviceId: 'worker-b' },
    { generation: 'wrong' }, { active: false }, { ownerDeviceId: 'foreign' }, { expiresAt: NaN },
    { monotonicUntil: Infinity }, { monotonicUntil: -1 }, { expiresAt: 1000.5 },
  ]) {
    state.delegations = [{ ...grant(), ...patch }];
    assert.equal(source(), 'unknown', JSON.stringify(patch));
  }
});

test('the earliest executor deadline wins independently on both clocks', () => {
  const { state, api, source } = fixture();
  state.transitions.push(current('b'));
  state.delegations.push({ ...grant('b'), monotonicUntil: 1200, expiresAt: 2600 });
  state.wall = 1999;
  state.mono = 1199;
  const decision = api.inspect('share-a');
  assert.equal(decision.source, 'legacy');
  assert.equal(decision.execution.expiresAt, 2000);
  assert.equal(decision.execution.monotonicUntil, 1200);
  state.wall++;
  assert.equal(source(), 'unknown');
  state.wall = 800;
  state.mono++;
  assert.equal(api.current(decision.execution), false);
  assert.equal(source(), 'unknown');
});

test('expiry during the last inventory read cannot be reused', () => {
  const { state, ports, source } = fixture();
  const read = ports.transitions;
  ports.transitions = epoch => {
    const result = read(epoch);
    state.wall = 2000;
    return result;
  };
  assert.equal(source(), 'unknown');
});

test('missing or invalid clocks and interrupted reads degrade to unknown', () => {
  for (const clock of ['wallTime', 'monotonicTime'] as const) {
    const { ports, source } = fixture();
    ports[clock] = () => NaN;
    assert.equal(source(), 'unknown');
    ports[clock] = () => -1;
    assert.equal(source(), 'unknown');
    ports[clock] = () => { throw new Error('clock unavailable'); };
    assert.equal(source(), 'unknown');
  }
});

test('no mutable, unbound or foreign epoch is accepted, even with an otherwise complete index', () => {
  const { ports, api } = fixture();
  for (const epoch of [null, { ...stamp() }, stamp('share-b'), stamp('share-a', -1),
    Object.freeze({ ...stamp(), scope: '' }), Object.freeze({ ...stamp(), deviceId: ' ' })]) {
    ports.epoch = () => epoch;
    assert.equal(api.executorProof('share-a'), 'unknown');
  }
  ports.epoch = () => { throw new Error('no runtime'); };
  assert.equal(api.executorProof('share-a'), 'unknown');
});

test('a restored delegation index must be rebound to the current runtime', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'snapshot.json');
  const { state, ports, source } = fixture();
  const old = state.epoch;
  await fs.promises.writeFile(file, JSON.stringify(state.delegations));
  state.epoch = stamp('share-a', 2);
  const rows = JSON.parse(await fs.promises.readFile(file, 'utf8')) as DelegatedExecutor[];
  ports.delegations = () => ({ epoch: old!, complete: true, rows });
  assert.equal(source(), 'unknown');
  ports.private = ports.linked = epoch => ({ epoch, complete: true, rows: [] });
  ports.transitions = epoch => ({ epoch, complete: true, rows: state.transitions });
  assert.equal(source(), 'unknown');
  ports.delegations = epoch => ({ epoch, complete: true, rows });
  assert.equal(source(), 'legacy');
});
