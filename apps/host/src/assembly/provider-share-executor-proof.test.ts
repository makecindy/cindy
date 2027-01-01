import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ProviderShareOwned } from '@cindy/device-link';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  type ExecutorEpoch, type ExecutorProofInputs, type ExecutorTransition, type DelegatedExecutor,
} from '../agent/wave4/providerShareExecutorProofCore.js';
import type { ShareDispatch } from '../agent/wave4/providerShareProofDispatchCore.js';
import { createShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import { createHostShareExecutorProof, type HostShareExecutorProofInputs } from './provider-share-executor-proof.js';

const shareId = 'share-a';
const deviceId = 'owner-device';
const scope = 'runtime-a';
const target = {
  memberId: 'member-a', guestDeviceId: 'guest-a', executorDeviceId: 'worker-device', generation: 'generation-a',
};
const publish = { kind: 'publish', shareId } as const;
const page = { kind: 'import', shareId, cursor: 'page-two' } as const;
const jobs = [publish, page];

function owned(id = shareId): ProviderShareOwned {
  return {
    shareId: id, providerId: 'provider-a', providerLabel: 'A', hostDeviceId: deviceId,
    createdAt: '2026-12-01T00:00:00Z', requests: [],
    members: [{
      memberId: target.memberId, joinedAt: '2026-12-02T00:00:00Z', status: 'active',
      displayName: 'A', avatarUrl: null, region: 'global',
    }],
  };
}

function fixture() {
  const state = {
    owner: 'owner-a', ownerGeneration: 1, hold: 0, policy: 0, held: false, authenticated: true, boundary: false,
    scope: scope as string | null, device: deviceId as string | null, writer: true, delivery: true,
    rows: [owned()] as ProviderShareOwned[] | null,
    legacy: true, route: null as unknown, source: 'legacy' as ReturnType<HostShareExecutorProofInputs['lifecycle']['listSource']>,
    now: 100, mono: 100,
    epoch: Object.freeze({ shareId, deviceId, scope, revision: 1 }) as ExecutorEpoch,
    grants: [{
      ...target, ownerDeviceId: deviceId, source: 'legacy', active: true, expiresAt: 500, monotonicUntil: 500,
    }] as DelegatedExecutor[],
    changes: [{ ...target, source: 'legacy', state: 'current' }] as ExecutorTransition[],
  };
  const lease = {
    profile: 'profile',
    assertCurrent() { if (!state.writer) throw new Error('lease expired'); },
    assertDeliveryCurrent() { if (!state.delivery) throw new Error('retired'); },
  };
  const authority = createShareWriteAuthority({
    lease: () => lease,
    leaseProfile: () => 'profile',
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    shareScope: () => state.scope,
    holdGeneration: () => state.hold,
    policyGeneration: () => state.policy,
    isAuthenticated: () => state.authenticated,
    isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held,
  });
  const executors: ExecutorProofInputs = {
    epoch: id => state.epoch.shareId === id ? state.epoch : null,
    private: epoch => ({ epoch, complete: true, rows: [] }),
    linked: epoch => ({ epoch, complete: true, rows: [] }),
    delegations: epoch => ({ epoch, complete: true, rows: state.grants }),
    transitions: epoch => ({ epoch, complete: true, rows: state.changes }),
    wallTime: () => state.now,
    monotonicTime: () => state.mono,
  };
  const inputs: HostShareExecutorProofInputs = {
    authority, executors,
    lifecycle: { runtimeKey: () => state.scope, listSource: () => state.source },
    routes: () => ({ allowsLegacy: () => state.legacy, route: () => state.route }),
    deviceId: () => state.device,
    complete: () => state.rows,
  };
  const api = createHostShareExecutorProof(inputs);
  const calls: ShareDispatch[] = [];
  const start = async (item: ShareDispatch) => {
    calls.push(item);
    return 'ack';
  };
  function ticket(job: ShareDispatch) {
    const captured = api.prepare(job);
    assert.ok(captured);
    return captured;
  }
  return { api, inputs, state, authority, ticket, start, calls };
}

test('the proof assembly is consumed only by the cutover', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-executor-proof|createHostShareExecutorProof/.test(fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(users.sort(), ['provider-share-cutover.ts', 'provider-share-executor-proof.ts'].map(file => path.join('assembly', file)));
  assert.ok(findHostIpcEntry('provider-share:command'));
});

test('the executor proof port is scoped to one live owner device and share', () => {
  const { state, api } = fixture();
  const read = api.evidence.executorProof;
  assert.equal(read(shareId), 'legacy');
  assert.equal(read('other'), 'unknown');
  state.device = 'other';
  assert.equal(read(shareId), 'unknown');
  state.device = deviceId;
  state.scope = 'other';
  assert.equal(read(shareId), 'unknown');
  state.scope = scope;
  state.grants = [{ ...state.grants[0]!, source: 'linked' }];
  assert.equal(read(shareId), 'agent-net');
});

test('the existing gate needs positive route permission, an authoritative legacy list and a complete proof', () => {
  for (const allowed of [true, false]) {
    for (const route of [null, { encrypted: true }, undefined, false]) {
      for (const source of ['legacy', 'agent-net', 'unknown'] as const) {
        for (const executor of ['legacy', 'agent-net', 'unknown'] as const) {
          const { state, api } = fixture();
          state.legacy = allowed;
          state.route = route;
          state.source = source;
          state.changes = [{ ...state.changes[0]!, source: executor }];
          const expected = allowed && route === null && source === 'legacy' && executor === 'legacy';
          for (const job of jobs) assert.equal(!!api.prepare(job), expected);
        }
      }
    }
  }
});

type Harness = ReturnType<typeof fixture>;
type Change = (h: Harness) => void;
const changes: Record<string, Change> = {
  'route pin': h => { h.state.route = { encrypted: true }; },
  'route disabled': h => { h.state.legacy = false; },
  'missing route store': h => { h.inputs.routes = () => null; },
  'unreadable routes': h => { h.inputs.routes = () => { throw new Error('read failed'); }; },
  'unavailable list source': h => { h.state.source = 'unknown'; },
  'list switches to encrypted': h => { h.state.source = 'agent-net'; },
  'missing authoritative list': h => { h.state.rows = null; },
  'empty authoritative list': h => { h.state.rows = []; },
  'duplicate owner row': h => { h.state.rows = [owned(), owned()]; },
  'same id on another host': h => { h.state.rows = [{ ...owned(), hostDeviceId: 'other' }]; },
  'plugin share with harness': h => { h.state.rows = [{ ...owned(), providerId: 'acp-plugin:test:cli' }]; },
  'plugin share': h => { h.state.rows = [{ ...owned(), providerId: 'acp-plugin:test' }]; },
  'device unknown': h => { h.state.device = null; },
  'member paused': h => { h.state.rows![0]!.members[0]!.status = 'paused'; },
  'member removed': h => { h.state.rows![0]!.members = []; },
  'ambiguous membership': h => { h.state.rows![0]!.members.push(owned().members[0]!); },
  'linked origin now present': h => {
    h.inputs.executors.linked = epoch => ({
      epoch, complete: true, rows: [{ ...h.state.grants[0]!, proofId: 'linked' }],
    });
  },
  'private origin now present': h => {
    h.inputs.executors.private = epoch => ({
      epoch, complete: true, rows: [{ ...h.state.grants[0]!, proofId: 'private' }],
    });
  },
  'unavailable linked evidence': h => { h.inputs.executors.linked = () => null; },
  'delegation revoked': h => { h.state.grants = []; },
  'replacement pending': h => { h.state.changes = [{ ...target, state: 'granting', source: 'legacy' }]; },
  'wall expiry': h => { h.state.now = 500; },
  'monotonic expiry': h => { h.state.mono = 500; },
  'writer lease lost': h => { h.state.writer = false; },
  'owner sign-out': h => { h.state.authenticated = false; },
  'boundary pending': h => { h.state.boundary = true; },
  'runtime retired': h => { h.state.scope = null; },
  'hold': h => { h.state.held = true; },
  'shutdown': h => { h.authority.close(); },
};

for (const [name, change] of Object.entries(changes)) {
  test(name + ' refuses fresh and already queued publishes and imports', async () => {
    const h = fixture();
    const queued = jobs.map(h.ticket);
    change(h);
    for (const job of jobs) assert.equal(h.api.prepare(job), null);
    for (const ticket of queued) assert.deepEqual(await ticket.send(h.start), { status: 'denied' });
    assert.deepEqual(h.calls, []);
  });
}

const replacements: Record<string, Change> = {
  'same owner signs in again': h => { h.state.ownerGeneration++; },
  'short hold already released': h => { h.state.hold++; },
  'writer handoff': h => { h.authority.invalidate(); },
  'policy replaced': h => { h.state.policy++; },
  'routes switched away and back': h => { h.state.epoch = Object.freeze({ ...h.state.epoch }); },
  'same member rejoins': h => { h.state.rows![0]!.members[0]!.joinedAt = '2026-12-03T00:00:00Z'; },
  'share recreated': h => { h.state.rows![0]!.createdAt = '2026-12-03T00:00:00Z'; },
  'provider changed': h => { h.state.rows![0]!.providerId = 'provider-b'; },
  'expiry extended': h => { h.state.grants = [{ ...h.state.grants[0]!, expiresAt: 600 }]; },
  'new delegation for same executor': h => {
    h.state.grants = [{ ...h.state.grants[0]!, generation: 'next' }];
    h.state.changes = [{ ...h.state.changes[0]!, generation: 'next' }];
  },
};

for (const [name, replace] of Object.entries(replacements)) {
  test(name + ' requires reclassification, even when the new state is eligible', async () => {
    const h = fixture();
    const queued = jobs.map(h.ticket);
    replace(h);
    for (const ticket of queued) assert.equal((await ticket.send(h.start)).status, 'denied');
    assert.deepEqual(h.calls, []);
    assert.deepEqual(await h.ticket(publish).send(h.start), { status: 'delivered', value: 'ack' });
    assert.deepEqual(h.calls, [publish]);
  });
}

test('a different share can still send when its sibling is encrypted', async () => {
  const h = fixture();
  const other = 'other';
  const epoch = Object.freeze({ ...h.state.epoch, shareId: other });
  h.state.rows!.push(owned(other));
  h.inputs.executors.epoch = id => id === other ? epoch : h.state.epoch;
  h.inputs.routes = () => ({ allowsLegacy: () => true, route: id => id === other ? {} : null });
  assert.equal(h.api.prepare({ ...publish, shareId: other }), null);
  assert.equal((await h.ticket(publish).send(h.start)).status, 'delivered');
  assert.deepEqual(h.calls, [publish]);
});

test('a mutable caller cannot swap a queued item or its cursor', async () => {
  const h = fixture();
  const item: { kind: 'publish'; shareId: string } = { ...publish };
  const next = { ...page, cursor: 'two' };
  const a = h.ticket(item);
  const b = h.ticket(next);
  item.shareId = 'other';
  next.cursor = 'three';
  await a.send(h.start);
  await b.send(h.start);
  assert.deepEqual(h.calls, [publish, { ...page, cursor: 'two' }]);
  assert.ok(Object.isFrozen(h.calls[0]));
  assert.ok(Object.isFrozen(h.calls[1]));
});

test('a grant lost inside the final source read blocks the synchronous transport boundary', async () => {
  const h = fixture();
  const ticket = h.ticket(page);
  h.inputs.lifecycle.listSource = () => {
    h.authority.invalidate();
    return 'legacy';
  };
  assert.equal((await ticket.send(h.start)).status, 'denied');
  assert.equal(h.calls.length, 0);
});

test('a deadline reached during the final route read prevents the call', async () => {
  const h = fixture();
  const ticket = h.ticket(page);
  h.inputs.routes = () => ({
    allowsLegacy: () => true,
    route() { h.state.mono = 500; return null; },
  });
  assert.equal((await ticket.send(h.start)).status, 'denied');
  assert.equal(h.calls.length, 0);
});

test('a ticket cannot be retried or consumed concurrently', async () => {
  const h = fixture();
  const ticket = h.ticket(publish);
  const first = ticket.send(h.start);
  assert.equal(h.calls.length, 1);
  assert.equal((await ticket.send(h.start)).status, 'denied');
  assert.equal((await first).status, 'delivered');
  assert.equal(h.calls.length, 1);
});

test('a failed transport remains a failure and consumes the ticket', async () => {
  const h = fixture();
  const ticket = h.ticket(page);
  const error = new Error('transport unavailable');
  await assert.rejects(ticket.send(async () => { throw error; }), e => e === error);
  assert.equal((await ticket.send(h.start)).status, 'denied');
});

test('a successful send followed by authority retirement hides the late response', async () => {
  for (const job of jobs) {
    const h = fixture();
    const result = await h.ticket(job).send(async () => {
      h.state.delivery = false;
      return 'private';
    });
    assert.deepEqual(result, { status: 'stale' });
  }
});

test('hold alone does not discard the receipt of an already started operation', async () => {
  const h = fixture();
  const result = await h.ticket(page).send(async () => {
    h.state.held = true;
    h.state.hold++;
    return 'ack';
  });
  assert.deepEqual(result, { status: 'delivered', value: 'ack' });
});

test('an import page cannot authorize the next page or publish on a new route', async () => {
  const h = fixture();
  const first = h.ticket({ ...page, cursor: '' });
  const second = h.ticket(page);
  const queued = h.ticket(publish);
  const reply = await first.send(async () => {
    h.state.route = { encrypted: true };
    return 'cursor';
  });
  assert.deepEqual(reply, { status: 'stale' });
  assert.equal((await second.send(h.start)).status, 'denied');
  assert.equal((await queued.send(h.start)).status, 'denied');
  assert.equal(h.calls.length, 0);
});

test('delayed dispatch after roster restore rechecks each job, including writer handoff', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-proof-roster-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'owned.json');
  const h = fixture();
  const queued = jobs.map(h.ticket);
  const writing = fs.promises.writeFile(file, JSON.stringify(h.state.rows));
  h.authority.invalidate();
  await writing;
  h.state.rows = JSON.parse(await fs.promises.readFile(file, 'utf8')) as ProviderShareOwned[];
  for (const ticket of queued) assert.equal((await ticket.send(h.start)).status, 'denied');
  assert.deepEqual(h.calls, []);
  assert.equal((await h.ticket(page).send(h.start)).status, 'delivered');
});

test('revocation during a slow publish drops its receipt and prevents a queued import', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-proof-revoke-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = fixture();
  const a = h.ticket(publish);
  const b = h.ticket(page);
  const sent = a.send(async request => {
    await fs.promises.writeFile(path.join(dir, 'published.json'), JSON.stringify(request));
    return 'ack';
  });
  h.state.grants = [];
  assert.deepEqual(await sent, { status: 'stale' });
  assert.equal((await b.send(h.start)).status, 'denied');
  assert.deepEqual(h.calls, []);
});

test('expiry or replacement inside the last write check refuses the actual send', async () => {
  for (const change of [
    (h: Harness) => { h.state.now = 500; },
    (h: Harness) => { h.state.epoch = Object.freeze({ ...h.state.epoch }); },
  ]) {
    const h = fixture();
    let armed = false;
    h.inputs.authority = {
      capture() {
        const grant = h.authority.capture();
        return {
          ...grant,
          check() {
            grant.check();
            if (armed) change(h);
          },
        };
      },
    };
    const ticket = h.ticket(publish);
    h.inputs.lifecycle.listSource = () => {
      armed = true;
      return 'legacy';
    };
    assert.equal((await ticket.send(h.start)).status, 'denied');
    assert.deepEqual(h.calls, []);
  }
});

function idle() {
  const h = fixture();
  h.state.grants = [];
  h.state.changes = [];
  return h;
}

test('an idle share can publish before any delegation and import after the last one is gone', async () => {
  const h = idle();
  h.state.rows![0]!.members = [];
  assert.deepEqual(await h.ticket(publish).send(h.start), { status: 'delivered', value: 'ack' });
  assert.deepEqual(h.calls, [publish]);
  const active = fixture();
  const oldPage = active.ticket(page);
  active.state.grants = [];
  active.state.changes = [];
  active.state.epoch = Object.freeze({ ...active.state.epoch, revision: 2 });
  assert.equal((await oldPage.send(active.start)).status, 'denied');
  assert.equal((await active.ticket(page).send(active.start)).status, 'delivered');
  assert.deepEqual(active.calls, [page]);
});

for (const lane of ['private', 'linked', 'delegations', 'transitions'] as const) {
  test('idle dispatch needs a complete current ' + lane + ' inventory', async () => {
    const h = idle();
    const tickets = jobs.map(h.ticket);
    h.inputs.executors[lane] = epoch => ({ epoch, complete: false, rows: [] });
    for (const ticket of tickets) assert.equal((await ticket.send(h.start)).status, 'denied');
    for (const job of jobs) assert.equal(h.api.prepare(job), null);
    assert.deepEqual(h.calls, []);
  });
}

test('idle tickets reject new encrypted evidence, a new delegation, a new epoch or a changed gate', async () => {
  const updates: Change[] = [
    h => { h.state.epoch = Object.freeze({ ...h.state.epoch }); },
    h => { h.state.route = { encrypted: true }; },
    h => { h.state.source = 'unknown'; },
    h => { h.state.rows = null; },
    h => { h.state.writer = false; },
    h => { h.state.changes = [{ ...target, state: 'granting', source: 'legacy' }]; },
    h => {
      const next = fixture();
      h.state.grants = next.state.grants;
      h.state.changes = next.state.changes;
    },
  ];
  for (const lane of ['private', 'linked'] as const) {
    updates.push(h => {
      const proof = { ...fixture().state.grants[0]!, proofId: 'new' };
      h.inputs.executors[lane] = epoch => ({ epoch, complete: true, rows: [proof] });
    });
  }
  for (const update of updates) {
    const h = idle();
    const tickets = jobs.map(h.ticket);
    update(h);
    for (const ticket of tickets) assert.equal((await ticket.send(h.start)).status, 'denied');
    assert.deepEqual(h.calls, []);
  }
});
