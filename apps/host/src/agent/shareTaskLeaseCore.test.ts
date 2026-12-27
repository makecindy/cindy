import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTypedError } from '../typed-error.mjs';
import { createShareTaskLease, sessionLeavingShare, type ShareTaskLeasePorts } from './shareTaskLeaseCore.ts';

type Handoff = ShareTaskLeasePorts['handoff'];
const route = { sessionId: 'task', agentDeviceId: 'share:abc', providerId: 'anthropic', agentKind: 'claude-code', model: 'opus' };
const code = (expected: string) => (error: unknown) => parseTypedError(error)?.code === expected;

function setup() {
  const state = { access: true, prepared: 0, taken: true, admits: true, left: [] as string[],
    admitted: [] as unknown[], handed: [] as string[], beforeHandoff() {} };
  const handoff = {
    admit(pick: Parameters<Handoff['admit']>[0], context: Parameters<Handoff['admit']>[1]) {
      state.admitted.push([pick.member.agentDeviceId, pick.member.providerId, context.sessionId, context.agentKind, context.model]);
      return state.admits ? { kind: 'share' } : { kind: 'refused' };
    },
    async handoff(sessionId: string, _admission: unknown, check: () => void) {
      state.beforeHandoff();
      check();
      state.handed.push(sessionId);
      return state.taken;
    },
    leave(sessionId: string) { state.left.push(sessionId); },
  } as unknown as Handoff;
  const lease = createShareTaskLease({
    handoff,
    async prepareAccess() {
      state.prepared++;
      return () => { if (!state.access) throw new Error('share access revoked'); };
    },
  });
  return { state, lease };
}

test('a shared task takes one place for its share, provider, engine and model, and reports when the place is unchanged', async () => {
  const f = setup();
  assert.equal(await f.lease.acquire(route, { check() {} }), true);
  assert.deepEqual(f.state.admitted, [['share:abc', 'anthropic', 'task', 'claude-code', 'opus']]);
  f.state.taken = false;
  assert.equal(await f.lease.acquire(route, { check() {} }), false);
  assert.equal(f.state.prepared, 2);
  f.lease.release('task');
  assert.deepEqual(f.state.left, ['task']);
});

test('a shared task without a provider, a place or current access never reaches the sharing computer', async () => {
  const f = setup();
  await assert.rejects(f.lease.acquire({ ...route, agentDeviceId: 'device-b' }, { check() {} }), code('INVALID_PARAMS'));
  await assert.rejects(f.lease.acquire({ ...route, providerId: null }, { check() {} }), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  assert.equal(f.state.prepared, 0);
  f.state.admits = false;
  await assert.rejects(f.lease.acquire(route, { check() {} }), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  f.state.admits = true;
  await assert.rejects(f.lease.acquire(route, { check() { throw new Error('turn ended'); } }), /turn ended/);
  await assert.rejects(f.lease.acquire(route, { signal: AbortSignal.abort(new Error('stopped')), check() {} }), /stopped/);
  f.state.beforeHandoff = () => { f.state.access = false; };
  await assert.rejects(f.lease.acquire(route, { check() {} }), /share access revoked/);
  assert.deepEqual(f.state.handed, []);
});

test('a task gives its place back when it ends or moves off the share, and keeps it otherwise', () => {
  const change = (patch?: object, action = 'update') => ({ type: 'session_changed', action, sessionId: 'task', patch });
  for (const leaving of [
    change(undefined, 'delete'), change({ status: 'archived' }), change({ status: 'deleted' }),
    change({ agentDeviceId: null }), change({ agentDeviceId: 'device-b' }),
  ]) assert.equal(sessionLeavingShare(leaving), 'task', JSON.stringify(leaving));
  for (const staying of [
    change(), change({ model: 'opus' }), change({ status: 'active' }), change({ agentDeviceId: 'share:def' }),
    { ...change({ agentDeviceId: null }), type: 'message_created' }, { ...change({ agentDeviceId: null }), sessionId: undefined },
  ]) assert.equal(sessionLeavingShare(staying), null, JSON.stringify(staying));
});

test('a shared task that fails to start gives its place back, and one that starts keeps it', async () => {
  const f = setup();
  assert.equal(await f.lease.start(route, { check() {} }, async () => 'running'), 'running');
  assert.deepEqual(f.state.left, []);
  await assert.rejects(f.lease.start(route, { check() {} }, async () => { throw new Error('tools unavailable'); }), /tools unavailable/);
  assert.deepEqual(f.state.left, ['task']);
  f.state.admits = false;
  let opened = false;
  await assert.rejects(f.lease.start(route, { check() {} }, async () => { opened = true; }), code('REMOTE_AGENT_SHARE_UNAVAILABLE'));
  assert.deepEqual([opened, f.state.left], [false, ['task']]);
});
