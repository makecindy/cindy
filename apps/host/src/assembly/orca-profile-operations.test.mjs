import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHostOrcaProfileOperations } from './orca-profile-operations.ts';
import { createOrcaUiAssignmentDispatchClaims } from '../../../desktop/src/main/maker-ipc/orcaUiAssignmentHistoryGate.ts';
import { executePreRunHook } from '../../../desktop/src/main/scheduler-host/pre-run-hook.ts';

const lease = { run: fn => fn(() => {}) };

test('admission is required for all eleven operations before resolving any runtime', () => {
  const commands = createHostOrcaProfileOperations(() => assert.fail('runtime accessed before admission'));
  assert.equal(Object.keys(commands).length, 11);
  for (const invoke of Object.values(commands)) assert.throws(() => invoke(), /lease required/);
});

test('Orca calls retain creation admission, assignment claims and terminal action conditions', async () => {
  const claims = createOrcaUiAssignmentDispatchClaims();
  const calls = [];
  const team = {
    projectOptions: async () => ({ fields: {}, remember: async () => calls.push('remember') }),
    assertLead: async () => calls.push('admit lead'),
    enableOrca: async (lead, options) => ({ lead, agent: options.workerAgent }),
    disableOrca: async lead => ({ lead }),
    createWorker: async body => (calls.push(body.label), { ok: true, workerId: 'w', workerSessionId: 'ws' }),
    captureAuthority: async () => ({ assertCurrent: async () => {} }),
    waitForLeadHistory: async () => true,
    runAssignmentOnce: claims.runOnce,
    sendToWorker: async ({ message }) => (calls.push(message), { ok: true }),
  };
  const worker = {
    idleWorker: async input => (calls.push(input), { ok: true }),
    archiveWorker: async input => (calls.push(input), { ok: true }), logInfo() {},
  };
  const commands = createHostOrcaProfileOperations(() => ({ team, worker }), lease);
  assert.deepEqual(await commands.enableOrca(null, 'lead', {}), { lead: 'lead', agent: 'claude-code' });
  assert.deepEqual(await commands.disableOrca('lead'), { lead: 'lead' });
  const created = await commands.createWorker(null, { leadSessionId: 'lead', role: 'review', label: 'worker' });
  assert.equal(created.workerSessionId, 'ws');
  assert.deepEqual(calls.splice(0), ['remember', 'admit lead', 'worker', 'remember']);
  const dispatch = () => commands.dispatchAssignment('lead', 'ws', 'review', 123, true);
  await Promise.all([dispatch(), dispatch()]);
  assert.equal(calls.length, 1);
  assert.match(calls.pop(), /snapshot_before_ms: 123/);
  team.waitForLeadHistory = async () => false;
  await assert.rejects(commands.dispatchAssignment('lead', 'ws', 'another', 124, true), /not queryable/);
  const body = { leadSessionId: 'lead', workerId: 'w' };
  await commands.acknowledgeDone(body);
  await commands.archiveWorker(body);
  assert.deepEqual(calls, [
    { callerLeadSessionId: 'lead', workerId: 'w', expectedStatus: 'done' },
    { callerLeadSessionId: 'lead', workerId: 'w' },
  ]);
});

test('rotation, switch offers, hooks and process termination retain their production checks', async t => {
  await import('../agent/scheduler.js');
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-orca-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let authorized = false;
  let rotations = 0;
  const terminations = [];
  const commands = createHostOrcaProfileOperations(() => ({
    rotate: { canUseGateway: () => authorized, rotate: async () => ++rotations, statusWithAccountTier: count => ({ count }) },
    isRemote: event => event === 'peer', switchOfferApplier: () => (id, offer) => [id, offer.model],
    schedule: { resolveSessionWorkDir: async () => root, pluginSkillProjection: () => undefined, executePreRunHook },
    terminate: { selfPid: 200, classify: () => 'codex', platform: 'win32', log: { info() {} },
      resolveAgentRegistration: () => ({ kind: 'codex', role: 'task-host', instanceId: 'fixture' }),
      ownershipScanSync: () => ({ rows: [{ pid: 201, ppid: 200, startIdentity: 'v1', cmdLineLower: 'codex' }] }),
      killTree: pid => (terminations.push(pid), true) },
  }), lease);
  await assert.rejects(commands.rotate(), /requires a Cindy account/);
  assert.equal(rotations, 0);
  authorized = true;
  assert.deepEqual(await commands.rotate(), { count: 1 });
  const offer = { sessionId: 'session', offer: { selection: { type: 'model', id: 'a' }, providerId: 'p', model: 'm', agentKind: 'pi' } };
  await assert.rejects(commands.applySwitchOffer('peer', offer), /only be applied locally/);
  assert.deepEqual(await commands.applySwitchOffer('local', offer), ['session', 'm']);
  const result = await commands.generatePreRunHook('local', { description: 'test', modelAgentDeviceId: 'remote' });
  assert.equal(result.attempts[0].reason, 'unsupported_transport');
  const script = path.join(root, 'test.cjs');
  await fs.writeFile(script, 'process.stdin.on("data", data => process.stdout.write(data));');
  const hook = await commands.testPreRunHook({ targetSessionId: 'session', command: 'cindy-node-script "' + script + '"' });
  assert.equal(hook.decision, 'run');
  assert.equal(JSON.parse(hook.stdout).workingDir, root);
  await assert.rejects(commands.terminateAgent({ pid: 201, processInstanceId: 'old' }), /not an agent process owned/);
  assert.deepEqual(terminations, []);
  assert.deepEqual(await commands.terminateAgent({ pid: 201, processInstanceId: 'fixture' }), { pid: 201, kind: 'codex' });
  assert.deepEqual(terminations, [201]);
});

function revocable(sources) {
  let current = true;
  const check = () => { if (!current) throw Error('lease revoked'); };
  return { commands: createHostOrcaProfileOperations(() => sources, { run: fn => fn(check) }),
    revoke: () => { current = false; }, check };
}

test('revocation during working directory resolution prevents the executor from being entered', async () => {
  let starts = 0;
  const { commands, revoke } = revocable({ schedule: {
    resolveSessionWorkDir: async () => { revoke(); return '/fixture'; },
    pluginSkillProjection: () => undefined, executePreRunHook: async () => { starts++; },
  } });
  await assert.rejects(commands.testPreRunHook({ targetSessionId: 's', command: 'fixture' }), /lease revoked/);
  assert.equal(starts, 0);
});

test('the original lease guards Worker creation and history after either awaited operation', async () => {
  for (const boundary of ['lead', 'create', 'remember']) {
    const writes = [];
    const { commands, revoke, check } = revocable({ team: {
      projectOptions: async () => ({ fields: {}, remember: async guard => {
        await Promise.resolve();
        if (boundary === 'remember') revoke();
        assert.equal(guard, check);
        guard();
        writes.push('history');
      } }),
      assertLead: async () => { if (boundary === 'lead') revoke(); },
      createWorker: async (_body, guard) => {
        writes.push('create');
        assert.equal(guard, check);
        if (boundary === 'create') revoke();
        return { ok: true, workerId: 'w', workerSessionId: 'ws' };
      },
    } });
    await assert.rejects(commands.createWorker(null, { leadSessionId: 'lead', label: 'worker', role: 'r' }), /lease revoked/);
    assert.deepEqual(writes, boundary === 'lead' ? [] : ['create'], boundary);
  }
});

test('leased recording and notification settle before returning and recheck before publishing', async () => {
  const pending = Promise.withResolvers();
  const writes = [];
  const guards = [];
  async function effect(guard, label) {
    guards.push(guard);
    await pending.promise;
    guard?.();
    writes.push(label);
  }
  const { commands, revoke, check } = revocable({ team: {
    projectOptions: async () => ({ fields: {}, remember: async () => { writes.push('history'); } }),
    enableOrca: async () => ({}),
    recordBotCollabLead: (_id, _lead, guard) => effect(guard, 'record'),
    notifyBotStartedCollab: (_info, guard) => effect(guard, 'notify'),
  } });
  let settled = false;
  const result = commands.enableOrca(null, 'lead', { leadBotId: 'bot' }).finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  const before = settled;
  revoke();
  pending.resolve();
  const outcome = await Promise.allSettled([result]);
  assert.equal(before, false);
  assert.deepEqual(guards, [check, check]);
  assert.equal(outcome[0].status, 'rejected');
  assert.deepEqual(writes, []);
});
