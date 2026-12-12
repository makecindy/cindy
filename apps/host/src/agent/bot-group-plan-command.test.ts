import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  capturePlanCard, createPlanCommandGate, planChannels,
  type PlanCommandPorts, type PlanningRoom,
} from '../../../desktop/src/main/maker-ipc/botGroupPlanCommandCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';

const groupId = randomUUID();
const planId = randomUUID();
const sourceId = randomUUID();
const memberId = randomUUID();
const channels = Object.values(planChannels);
const fingerprints = {
  [planChannels.start]: 'start-v1', [planChannels.dismiss]: 'dismiss-v1',
  [planChannels.continue]: 'continue-v1', [planChannels.retry]: 'retry-v1', [planChannels.edit]: 'edit-v1',
};
const manifest = new Map(Object.entries(fingerprints));
const cases = [
  [planChannels.start, { action: 'start' }], [planChannels.dismiss, { action: 'dismiss' }],
  [planChannels.continue, { action: 'continue' }], [planChannels.retry, { action: 'retry' }],
  [planChannels.edit, { action: 'remove', position: 1 }],
] as const;

function latch() {
  let release!: () => void;
  const opened = new Promise<void>(resolve => { release = resolve; });
  return { opened, release };
}

function source(id = sourceId) {
  return { planId, sourceId: id, controller: new AbortController() };
}

function fixture() {
  const original = source();
  const state = {
    revision: 1, steps: ['one', 'two', 'three'], held: false, generation: 0, owner: 1,
    planning: { active: original, cancellations: new Map([[sourceId, {}]]) } as PlanningRoom,
    status: 'proposed' as 'proposed' | 'waiting', reads: 0,
    sent: [] as Array<Parameters<PlanCommandPorts['post']>[2]>, cancelled: [] as string[],
    accepted: [] as string[], cleanupErrors: [] as unknown[],
  };
  const ports: PlanCommandPorts = {
    captureAttachment() {
      const { generation, owner } = state;
      return () => generation === state.generation && owner === state.owner;
    },
    captureScope(room) {
      const { generation, owner } = state;
      return {
        writable: () => room === groupId && !state.held && generation === state.generation && owner === state.owner,
        canDeliver: () => owner === state.owner,
      };
    },
    async read(room, id) {
      assert.equal(room, groupId);
      assert.equal(id, planId);
      state.reads++;
      return { id, revision: state.revision, status: state.status, creator_id: memberId, steps: [], source_message_id: sourceId };
    },
    async authorize() { return { actorId: 'manager', botId: memberId }; },
    cleanup: () => ({
      room: () => state.planning, current: () => true,
      cancel: async (id, check) => { check(); state.cancelled.push(id); },
    }),
    async post(room, id, body, actor, check) {
      check();
      assert.equal(actor, 'manager');
      assert.equal(room, groupId);
      assert.equal(id, planId);
      state.sent.push(body);
      if (body.expectedRevision !== state.revision) throw new ChatResponseError('REVISION_CONFLICT', 409);
      state.revision++;
      state.accepted.push(body.operationId);
      if (body.action === 'remove') state.steps.splice(body.position!, 1);
    },
    cleanupFailed(error) { state.cleanupErrors.push(error); },
  };
  const gate = createPlanCommandGate(fingerprints, ports);
  const ticket = gate.attach('H0');
  const click = (selection: Parameters<typeof capturePlanCard>[2]) => capturePlanCard(ticket, { groupId, planId, revision: 1 }, selection)();
  return { state, ports, gate, ticket, click, original, enable: () => gate.negotiate(ticket, 'H0', manifest) };
}

test('all five writes stay closed until this attachment has every fingerprint', async () => {
  const f = fixture();
  const missing = new Map(manifest);
  missing.delete(planChannels.edit);
  const wrong = new Map(manifest);
  wrong.set(planChannels.retry, 'old');
  let ticket = f.ticket;
  for (const instance of ['H0', 'H1']) {
    if (instance === 'H1') {
      ticket = f.gate.attach(instance);
      assert.equal(f.gate.negotiate(f.ticket, 'H0', manifest), false);
      assert.equal((await f.gate.invoke(planChannels.start, f.click({ action: 'start' }))).status, 'RESULT_UNKNOWN');
    }
    for (const partial of [missing, wrong]) {
      assert.equal(f.gate.negotiate(ticket, instance, partial), false);
      const before = f.state.reads;
      for (const [channel, selection] of cases) {
        await assert.rejects(f.gate.invoke(channel, capturePlanCard(ticket, { groupId, planId, revision: f.state.revision }, selection)()), /UNSUPPORTED_CAPABILITY/);
      }
      assert.equal(f.state.reads, before);
    }
    assert.equal(f.gate.negotiate(ticket, instance, manifest), true);
    const before = f.state.sent.length;
    for (const [channel, selection] of cases) {
      const cmd = capturePlanCard(ticket, { groupId, planId, revision: f.state.revision }, selection)();
      assert.equal((await f.gate.invoke(channel, cmd)).status, 'committed');
    }
    assert.equal(f.state.sent.length - before, 5);
  }
});

test('the clicked revision and operation survive reordering and duplicate delivery', async () => {
  const f = fixture();
  f.enable();
  const card = { groupId, planId, revision: 1 };
  const target = { action: 'remove' as const, position: 1 };
  const click = capturePlanCard(f.ticket, card, target);
  target.position = 0;
  card.revision = 2;
  f.state.revision = 2;
  const stale = click();
  assert.equal(stale.action === 'remove' && stale.position, 1);
  assert.notEqual(click().operationId, stale.operationId);
  for (let i = 0; i < 2; i++) await assert.rejects(f.gate.invoke(planChannels.edit, stale), /REVISION_CONFLICT/);
  assert.deepEqual(f.state.steps, ['one', 'two', 'three']);
  assert.equal(f.state.sent.length, 0);
  assert.equal(f.original.controller.signal.aborted, false);
  const current = capturePlanCard(f.ticket, card, { action: 'remove', position: 1 })();
  const replies = await Promise.all([f.gate.invoke(planChannels.edit, current), f.gate.invoke(planChannels.edit, current)]);
  assert.deepEqual(replies, Array(2).fill({ operationId: current.operationId, status: 'committed' }));
  assert.deepEqual(f.state.steps, ['one', 'three']);
  assert.deepEqual(f.state.sent, [{ action: 'remove', position: 1, expectedRevision: 2, operationId: current.operationId }]);
  await assert.rejects(f.gate.invoke(planChannels.edit, { ...current, position: 0 }), /INVALID_PARAMS/);
  await assert.rejects(f.gate.invoke(planChannels.start, current), /INVALID_PARAMS/);
});

test('a competing controller wins after the read without cancelling the original planner', { timeout: 5000 }, async t => {
  const f = fixture();
  f.enable();
  const dir = await mkdtemp(join(tmpdir(), 'plan-revision-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'revision');
  await writeFile(file, '1');
  const afterRead = latch();
  const submit = latch();
  const post = f.ports.post;
  f.ports.post = async (...args) => {
    afterRead.release();
    await submit.opened;
    f.state.revision = Number(await readFile(file, 'utf8'));
    return post(...args);
  };
  const local = f.click({ action: 'start' });
  const pending = f.gate.invoke(planChannels.start, local);
  await afterRead.opened;
  const mobile = randomUUID();
  await post(groupId, planId, { expectedRevision: 1, operationId: mobile, action: 'start' }, 'manager', () => {});
  await writeFile(file, String(f.state.revision));
  submit.release();
  await assert.rejects(pending, /REVISION_CONFLICT/);
  assert.deepEqual(f.state.sent.map(x => x.operationId), [mobile, local.operationId]);
  assert.deepEqual(f.state.accepted, [mobile]);
  assert.equal(f.original.controller.signal.aborted, false);
  assert.equal(f.state.planning.active, f.original);
  assert.deepEqual(f.state.cancelled, []);
});

test('only the confirmed source is cleaned, without consuming a later cancellation', { timeout: 5000 }, async () => {
  for (const replacement of ['already changed', 'new source in flight', 'same key in flight', 'none']) {
    const f = fixture();
    f.enable();
    const entered = latch(), resume = latch();
    const other = source(randomUUID());
    const next = {};
    const room = f.state.planning;
    if (replacement === 'already changed') {
      room.active = other;
      room.cancellations.set(other.sourceId, next);
    }
    f.ports.cleanup = () => ({
      room: () => room, current: () => true,
      cancel: async (id, check) => {
        check();
        assert.equal(f.state.accepted.length, 1);
        f.state.cancelled.push(id);
        if (replacement !== 'already changed') {
          entered.release();
          await resume.opened;
        }
      },
    });
    const command = f.click({ action: 'start' });
    const result = f.gate.invoke(planChannels.start, command);
    if (replacement !== 'already changed') {
      await entered.opened;
      if (replacement === 'new source in flight') {
        room.active = other;
        room.cancellations.set(other.sourceId, next);
      }
      if (replacement === 'same key in flight') room.cancellations.set(sourceId, next);
      resume.release();
    }
    assert.equal((await result).status, 'committed');
    assert.deepEqual(f.state.cancelled, replacement === 'already changed' ? [] : [sourceId]);
    assert.equal(f.original.controller.signal.aborted, replacement !== 'already changed');
    assert.equal(other.controller.signal.aborted, false);
    if (replacement === 'none') assert.equal(room.cancellations.size, 0);
    if (replacement === 'same key in flight') assert.equal(room.cancellations.get(sourceId), next);
    if (replacement.includes('source') || replacement === 'already changed') assert.equal(room.active, other);
    if (replacement === 'new source in flight') assert.equal(room.cancellations.get(other.sourceId), next);
  }
});

test('first admission pins the planner before a queued same-id rebuild', async () => {
  for (const replace of [false, true]) {
    const f = fixture();
    f.enable();
    const room = f.state.planning;
    const next = source(), entry = {};
    const command = f.click({ action: 'remove', position: 0 });
    const queued = Promise.resolve().then(() => {
      if (replace) {
        room.active = next;
        room.cancellations.set(sourceId, entry);
      }
    });
    const receipt = f.gate.invoke(planChannels.edit, command);
    assert.equal(room.active, f.original);
    assert.equal(f.state.reads, 0);
    await queued;
    const duplicate = f.gate.invoke(planChannels.edit, command);
    const expected = { operationId: command.operationId, status: 'committed' };
    assert.deepEqual(await Promise.all([receipt, duplicate]), [expected, expected]);
    assert.deepEqual(f.state.accepted, [command.operationId]);
    assert.equal(f.state.sent.length, 1);
    assert.deepEqual(f.state.cancelled, replace ? [] : [sourceId]);
    assert.equal(f.original.controller.signal.aborted, !replace);
    assert.equal(next.controller.signal.aborted, false);
    assert.equal(room.active, replace ? next : undefined);
    assert.equal(room.cancellations.get(sourceId), replace ? entry : undefined);
  }
});

test('an edit cleans only the planner and entry observed before the read and authorization', { timeout: 5000 }, async () => {
  for (const boundary of ['authorize', 'read'] as const) {
    for (const change of ['none', 'rebuild', 'controller', 'entry']) {
      const f = fixture();
      f.enable();
      const entered = latch(), release = latch();
      const pause = async () => { entered.release(); await release.opened; };
      if (boundary === 'read') {
        const read = f.ports.read;
        f.ports.read = async (...args) => { const plan = await read(...args); await pause(); return plan; };
      } else {
        const authorize = f.ports.authorize;
        f.ports.authorize = async (...args) => { await pause(); return authorize(...args); };
      }
      const a = f.click({ action: 'remove', position: 0 });
      const pending = f.gate.invoke(planChannels.edit, a);
      await entered.opened;
      const room = f.state.planning;
      const original = f.original.controller;
      if (change === 'rebuild') room.active = source();
      if (change === 'controller') f.original.controller = new AbortController();
      if (change === 'rebuild' || change === 'entry') room.cancellations.set(sourceId, {});
      const planner = room.active!, entry = room.cancellations.get(sourceId);
      release.release();
      assert.deepEqual(await pending, { operationId: a.operationId, status: 'committed' });
      assert.deepEqual(f.state.accepted, [a.operationId]);
      assert.deepEqual(f.state.cancelled, change === 'none' ? [sourceId] : [], boundary + '/' + change);
      assert.equal(original.signal.aborted, change === 'none');
      assert.equal(planner.controller.signal.aborted, change === 'none');
      assert.equal(room.active, change === 'none' ? undefined : planner);
      assert.equal(room.cancellations.get(sourceId), change === 'none' ? undefined : entry);
    }
  }
});

test('two accepted revisions claim a cancellation once per original entry', { timeout: 5000 }, async () => {
  for (const replace of [false, true]) {
    const f = fixture();
    f.enable();
    const room = f.state.planning;
    const firstCancel = latch(), settle = latch();
    f.ports.cleanup = () => ({
      room: () => room, current: () => true,
      cancel: async (id, check) => {
        check();
        f.state.cancelled.push(id);
        if (f.state.cancelled.length === 1) { firstCancel.release(); await settle.opened; }
      },
    });
    const a = f.click({ action: 'remove', position: 0 });
    const first = f.gate.invoke(planChannels.edit, a);
    await firstCancel.opened;
    if (replace) { room.active = source(); room.cancellations.set(sourceId, {}); }
    const b = capturePlanCard(f.ticket, { groupId, planId, revision: 2 }, { action: 'remove', position: 1 })();
    try {
      assert.deepEqual(await f.gate.invoke(planChannels.edit, b), { operationId: b.operationId, status: 'committed' });
      assert.deepEqual(f.state.accepted, [a.operationId, b.operationId]);
      assert.deepEqual(f.state.cancelled, replace ? [sourceId, sourceId] : [sourceId]);
    } finally { settle.release(); }
    assert.deepEqual(await first, { operationId: a.operationId, status: 'committed' });
    assert.equal(room.cancellations.size, 0);
    assert.equal(room.active, undefined);
  }
});

test('old ticket verification respects delivery authority without requiring a new write', async () => {
  const f = fixture();
  const a = f.click({ action: 'start' });
  f.gate.attach('H1');
  let allowed = false;
  f.ports.captureScope = () => ({ writable: () => false, canDeliver: () => allowed });
  await assert.rejects(f.gate.invoke(planChannels.start, a), /OWNER_CHANGED/);
  allowed = true;
  assert.deepEqual(await f.gate.invoke(planChannels.start, a), { operationId: a.operationId, status: 'RESULT_UNKNOWN' });
  assert.equal(f.state.reads, 0);
  assert.equal(f.state.sent.length, 0);
});

test('identical snapshots after restart cannot attribute a missing receipt to A', async () => {
  for (const arrived of [false, true]) {
    const f = fixture();
    f.enable();
    const a = f.click({ action: 'remove', position: 1 });
    const b = randomUUID();
    const realPost = f.ports.post;
    let sendsFromA = 0;
    f.ports.post = async (...args) => {
      sendsFromA++;
      if (arrived) await realPost(...args);
      else args[4]();
      throw new Error('connection lost');
    };
    const expected = { operationId: a.operationId, status: 'RESULT_UNKNOWN' };
    assert.deepEqual(await f.gate.invoke(planChannels.edit, a), expected);
    if (!arrived) await realPost(groupId, planId, { operationId: b, expectedRevision: 1, position: 1, action: 'remove' }, 'manager', () => {});
    assert.deepEqual(await f.gate.invoke(planChannels.edit, a), expected);
    const restarted = createPlanCommandGate(fingerprints, f.ports);
    restarted.negotiate(restarted.attach('H1'), 'H1', manifest);
    assert.deepEqual(await restarted.invoke(planChannels.edit, a), expected);
    assert.deepEqual(f.state.steps, ['one', 'three']);
    assert.equal(f.state.revision, 2);
    assert.equal(sendsFromA, 1);
    assert.deepEqual(f.state.accepted, [arrived ? a.operationId : b]);
    assert.deepEqual(f.state.cancelled, []);
    assert.equal(f.original.controller.signal.aborted, false);
  }
});

test('scope is checked at dispatch and again before delivery, including a completed hold cycle', { timeout: 5000 }, async () => {
  for (const boundary of ['hold before', 'reconnect before', 'hold after', 'owner after']) {
    const f = fixture();
    f.enable();
    const reached = latch(), release = latch();
    const post = f.ports.post;
    f.ports.post = async (...args) => {
      if (boundary.endsWith('after')) await post(...args);
      reached.release();
      await release.opened;
      if (boundary.endsWith('before')) await post(...args);
    };
    const call = f.gate.invoke(planChannels.start, f.click({ action: 'start' }));
    await reached.opened;
    if (boundary.startsWith('hold')) f.state.generation++;
    if (boundary.startsWith('owner')) f.state.owner++;
    if (boundary.startsWith('reconnect')) f.gate.attach('H1');
    release.release();
    if (boundary.endsWith('before')) await assert.rejects(call, /PRECONDITION_FAILED/);
    else if (boundary === 'owner after') await assert.rejects(call, /OWNER_CHANGED/);
    else assert.equal((await call).status, 'committed');
    assert.equal(f.state.accepted.length, boundary.endsWith('after') ? 1 : 0);
    assert.deepEqual(f.state.cancelled, []);
  }
});

test('channel schemas and write authority bind the actual operation, room and editor', async () => {
  const f = fixture();
  f.enable();
  const a = f.click({ action: 'start' });
  await assert.rejects(f.gate.invoke(planChannels.start, { ...a, position: 1 }));
  await assert.rejects(f.gate.invoke(planChannels.edit, { ...a, action: 'reassign', position: 1 }));
  await assert.rejects(f.gate.invoke(planChannels.start, { ...a, groupId: randomUUID() }), /PRECONDITION_FAILED/);
  const authorize = f.ports.authorize;
  f.ports.authorize = async () => { throw new Error('PERMISSION_DENIED'); };
  await assert.rejects(f.gate.invoke(planChannels.start, a), /PERMISSION_DENIED/);
  assert.equal(f.state.sent.length, 0);
  assert.equal(f.original.controller.signal.aborted, false);
  f.ports.authorize = authorize;
  f.state.status = 'waiting';
  const executionId = randomUUID();
  for (const selection of [{ action: 'dismiss' }, { action: 'reassign', position: 0, botId: 'external' },
    { action: 'skip', position: 1, executionId }] as const) {
    const command = capturePlanCard(f.ticket, { groupId, planId, revision: f.state.revision }, selection)();
    await f.gate.invoke(selection.action === 'dismiss' ? planChannels.dismiss : planChannels.edit, command);
  }
  assert.deepEqual(f.state.sent.map(b => [b.action, b.botId, b.executionId]), [
    ['stop', undefined, undefined], ['reassign', memberId, undefined], ['skip', undefined, executionId],
  ]);
  const stale = capturePlanCard(f.ticket, { groupId, planId, revision: f.state.revision }, { action: 'retry' })();
  f.state.generation++;
  assert.equal(f.gate.negotiate(f.ticket, 'H0', manifest), false);
  await assert.rejects(f.gate.invoke(planChannels.retry, stale), /PRECONDITION_FAILED/);
  assert.equal(f.state.sent.length, 3);
});

test('an accepted edit keeps its receipt if original source cleanup fails', async () => {
  const f = fixture();
  f.enable();
  f.ports.cleanup = () => ({
    room: () => f.state.planning, current: () => true,
    cancel: async () => { throw new Error('cancel unavailable'); },
  });
  f.ports.cleanupFailed = error => { f.state.cleanupErrors.push(error); throw new Error('diagnostics unavailable'); };
  const command = f.click({ action: 'remove', position: 0 });
  for (let i = 0; i < 2; i++) assert.equal((await f.gate.invoke(planChannels.edit, command)).status, 'committed');
  assert.equal(f.state.cleanupErrors.length, 1);
  assert.deepEqual(f.state.accepted, [command.operationId]);
});
