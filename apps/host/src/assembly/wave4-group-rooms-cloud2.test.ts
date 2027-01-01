import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { planChannels } from '../../../desktop/src/main/maker-ipc/botGroupPlanCommandCore.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createPlanFixture } from './wave4-group-rooms.fixture.js';

const { start, edit, dismiss, retry } = planChannels;
const input = ({ groupId, planId }: { groupId: string; planId: string }) => ({ groupId, planId });

test('plan writes bind the five native contracts to their own action and server revision', async t => {
  const entries = HOST_IPC_FAMILIES['wave4-group-rooms'];
  const plans = entries.filter(entry => entry.channel.startsWith('maker:bot-group:plan-'));
  assert.deepEqual(plans.map(entry => entry.channel), Object.values(planChannels).sort());
  for (const entry of plans) {
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.access, 'write');
    assert.equal(entry.awaitsAcceptedWork, true);
    assert.deepEqual(entry.audience, ['local']);
  }
  const f = await createPlanFixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  await Promise.all([a.start(), b.start()]);
  const base = input(f);
  const executionId = randomUUID();
  for (const [i, [action, channel]] of Object.entries(planChannels).entries()) {
    const page = i % 2 ? b : a;
    const payload = action === 'edit' ? { ...base, action: 'remove', position: 0 } : base;
    const response = await page.room(channel, payload);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.result, { ok: true });
    assert.equal(f.writes[i].action, action === 'edit' ? 'remove' : action);
    assert.equal(f.writes[i].expectedRevision, i + 1);
  }
  const reassign = await b.room(edit, { ...base, action: 'reassign', position: 1, botId: f.bots[0].externalId });
  assert.deepEqual(reassign.body.result, { ok: true });
  assert.equal(f.writes[5].botId, f.bots[0].id);
  assert.equal(f.writes[5].position, 1);
  const skip = await a.room(edit, { ...base, action: 'skip', position: 0, executionId });
  assert.deepEqual(skip.body.result, { ok: true });
  assert.equal(f.writes[6].executionId, executionId);
  assert.equal(f.writes.length, 7);
  assert.equal(new Set(f.writes.map(w => w.operationId)).size, 7);
  assert.equal(f.plan.revision, 8);
});

test('cross-window tickets, browser origins, missing streams and action overrides cannot dispatch', async t => {
  const f = await createPlanFixture(t);
  const a = await f.window('main'), b = await f.window('secondary');
  const [ticket] = await Promise.all([a.start(), b.start()]);
  for (const channel of Object.values(planChannels)) {
    const payload = channel === edit ? { ...input(f), action: 'remove', position: 0 } : input(f);
    const body = { args: [payload], documentTicket: ticket };
    assert.equal((await b.post(channel, body, a.doc.id)).status, 403);
    assert.equal((await a.post(channel, body, a.doc.id, '')).status, 403);
    assert.equal((await a.post(channel, body, a.doc.id, undefined, 'https://invalid.example')).status, 403);
    assert.equal((await f.device(channel, a.headers, body)).status, 403);
    assert.equal((await a.room(channel, { ...payload, action: channel === edit ? 'start' : 'remove' })).status, 400);
    assert.equal((await a.room(channel, { ...payload, expectedRevision: 123 })).status, 400);
  }
  assert.equal((await a.room(edit, { ...input(f), action: 'reassign', position: 0 })).status, 400);
  assert.equal((await a.room(edit, { ...input(f), action: 'remove', position: 0, botId: 'other' })).status, 400);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.writes, []);
});

test('plan authority requires execution access and an active executor', async t => {
  const f = await createPlanFixture(t);
  const a = await f.window('main');
  await a.start();
  const member = f.members[0];
  member.role = 'guest';
  member.guestAccess = 'chat';
  assert.notEqual((await a.room(start, input(f))).status, 200);
  assert.deepEqual(f.calls, ['/me', '/conversations/' + f.groupId + '/snapshot']);
  member.role = 'owner';
  member.guestAccess = 'none';
  f.stop();
  const answer = await a.room(retry, input(f));
  assert.notEqual(answer.body.result?.ok, true);
  assert.equal(f.calls.some(call => call.includes('/plans')), false);
  assert.deepEqual(f.writes, []);
});

test('hold immediately before plan dispatch blocks the mutation and further admission', async t => {
  const f = await createPlanFixture(t);
  const a = await f.window('main');
  await a.start();
  f.hooks.before = f.hold;
  assert.notEqual((await a.room(start, input(f))).status, 200);
  assert.ok(f.calls.includes('/conversations/' + f.groupId + '/plans?ids=' + f.planId));
  const count = f.calls.length;
  for (const channel of Object.values(planChannels)) {
    const payload = channel === edit ? { ...input(f), action: 'skip', position: 0 } : input(f);
    assert.notEqual((await a.room(channel, payload)).status, 200);
  }
  assert.equal(f.calls.length, count);
  assert.equal(f.writes.length, 0);
});

test('a lost plan receipt reports RESULT_UNKNOWN without resending the action', async t => {
  const f = await createPlanFixture(t);
  const a = await f.window('main');
  await a.start();
  f.hooks.after = () => { throw new Error('Lost plan response'); };
  const answer = await a.room(dismiss, input(f));
  assert.equal(answer.body.error?.code, 'RESULT_UNKNOWN', JSON.stringify(answer.body));
  assert.equal(f.writes.length, 1);
  assert.equal(f.plan.revision, 2);
});

for (const reason of ['hold', 'demotion', 'removal', 'disconnect', 'owner', 'generation', 'release', 'navigation'] as const)
  test('plan delivery after commit checks ' + reason, async t => {
    const f = await createPlanFixture(t);
    const a = await f.window('secondary');
    await a.start();
    f.hooks.after = async () => {
      switch (reason) {
        case 'hold': return f.hold();
        case 'demotion': return f.membershipChange(false);
        case 'removal': return f.membershipChange(true);
        case 'disconnect': return f.disconnect();
        case 'owner': return configureHostOwner({ userDataDir: f.profile, ownerId: 'other' });
        case 'generation': return configureHostOwner({ userDataDir: f.profile, ownerId: 'fixture' });
        case 'release': return f.releaseLease();
        case 'navigation': assert.equal((await a.retire()).status, 200);
      }
    };
    const answer = await a.room(start, input(f));
    assert.equal(f.writes.length, 1);
    assert.equal(f.plan.revision, 2);
    if (reason === 'hold') {
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.deepEqual(answer.body.result, { ok: true });
    } else {
      assert.notEqual(answer.status, 200);
      assert.equal(answer.body.result, undefined);
    }
  });
