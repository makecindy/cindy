import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';
import { REMOTE_STARTUP_RESTART_RECOVERY_REASON } from '../../../../../desktop/src/main/maker-ipc/botCandidateRecovery.js';
import type { ExecutionRoute, ExecutionTurn } from './executionCore.js';
import { createProviderGroupSend, isStartupRecoveryRetry, type ProviderGroupExecutor } from './groupSendCore.js';

type Result = { accepted: boolean; reason?: string; outcome?: unknown };
type Settled = { kind: 'completed'; result: Result } | { kind: 'not-started'; error: unknown };

const LOCAL: ExecutionRoute = { providerId: 'local-a', agentDeviceId: null, memberKey: 'local' };
const DEVICE: ExecutionRoute = { providerId: 'mini-a', agentDeviceId: 'mini', memberKey: 'device:mini' };

function scripted(routes: ExecutionRoute[], seen: { turns: ExecutionTurn[]; settled: Settled[] }): ProviderGroupExecutor {
  return {
    async execute(turn, dispatch) {
      seen.turns.push(turn);
      let last: unknown;
      for (const route of routes) {
        const settled = await dispatch(route, () => {}) as Settled;
        seen.settled.push(settled);
        if (settled.kind === 'completed') return settled.result as never;
        last = settled.error;
      }
      throw last;
    },
  };
}

function subject(executor: ProviderGroupExecutor | null, row: Record<string, unknown> = {}, reserved: string[] = []) {
  return createProviderGroupSend({
    executor: () => executor,
    isGroupSession: (_id, providerId) => providerId !== 'plain',
    readRow: async () => ({ agentKind: 'cc', model: 'm', providerId: 'group', agentDeviceId: null, remoteHostId: null, sdkSessionId: null, ...row }) as never,
    runReserved: (sessionId, fn) => { reserved.push(sessionId); return fn(); },
  });
}

const attempt = (send: (route: ExecutionRoute, hooks: { beforeSend(): void; reserved(): void; failedStart(error: unknown): void }) => Promise<Result>, recovery = false) =>
  ({ sessionId: 's1', recovery, check() {}, send });

test('claims only group sessions with a live executor and no SSH host', () => {
  const executor = scripted([], { turns: [], settled: [] });
  assert.equal(subject(executor).claim('s1', { providerId: 'plain' }), null);
  assert.equal(subject(executor).claim('s1', { providerId: 'group', remoteHostId: 'ssh' }), null);
  assert.equal(subject(null).claim('s1', { providerId: 'group' }), null);
  assert.equal(subject(executor).claim('s1', { providerId: 'group' })?.executor, executor);
});

test('derives first, continue and retry from the stored native id and the recovery marker', async () => {
  for (const [row, recovery, phase] of [[{}, false, 'first'], [{ sdkSessionId: 'n1' }, false, 'continue'],
    [{ sdkSessionId: 'n1' }, true, 'retry'], [{}, true, 'retry']] as const) {
    const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
    const send = subject(scripted([LOCAL], seen), row);
    await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true }), recovery));
    assert.equal(seen.turns[0]?.phase, phase);
  }
  assert.equal(isStartupRecoveryRetry({ persistUserMessage: { autoResumeInfo: { reason: REMOTE_STARTUP_RESTART_RECOVERY_REASON } } }), true);
  assert.equal(isStartupRecoveryRetry({ persistUserMessage: { autoResume: true } }), false);
});

test('only device routes enter the device reservation', async () => {
  const reserved: string[] = [];
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const local = subject(scripted([LOCAL], seen), {}, reserved);
  await local.run(local.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.deepEqual(reserved, []);
  const device = subject(scripted([DEVICE], seen), {}, reserved);
  await device.run(device.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.deepEqual(reserved, ['s1']);
});

test('an unaccepted result is not started and, when nothing else works, the same result comes back', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const send = subject(scripted([LOCAL], seen));
  const failed: Result = { accepted: false, reason: 'LAZY_CREATE_FAILED', outcome: { code: 'LAZY_CREATE_FAILED', message: 'quota' } };
  const result = await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => failed));
  assert.equal(result, failed);
  const error = (seen.settled[0] as { error: Error & { code?: string } }).error;
  assert.equal(error.message, 'quota');
  assert.equal(error.code, 'LAZY_CREATE_FAILED');
});

test('the startup error with its signals is what the executor sees, and the result is still restored', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const send = subject(scripted([LOCAL], seen));
  const startup = Object.assign(new Error('limited'), { sdkError: 'rate_limit' });
  const failed: Result = { accepted: false, outcome: { message: 'LAZY_CREATE_FAILED: limited' } };
  const result = await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
    hooks.failedStart(startup);
    return failed;
  }));
  assert.equal(result, failed);
  assert.equal((seen.settled[0] as { error: unknown }).error, startup);
});

test('an action-required result keeps its reason so it is not treated as a member to switch away from', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const send = subject(scripted([LOCAL], seen));
  await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: false, outcome: { message: 'link', actionRequired: { action: 'x' } } })));
  assert.equal(((seen.settled[0] as { error: Error & { reason?: string } }).error).reason, ACP_ACTION_REQUIRED_REASON);
});

test('a throw before the vendor turn is reserved is not started; after reservation it propagates without a retry', async () => {
  const seen = { turns: [] as ExecutionTurn[], settled: [] as Settled[] };
  const early = new Error('spawn failed');
  const send = subject(scripted([LOCAL, DEVICE], seen));
  let calls = 0;
  const result = await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => {
    if (++calls === 1) throw early;
    return { accepted: true };
  }));
  assert.deepEqual(result, { accepted: true });
  assert.equal((seen.settled[0] as { error: unknown }).error, early);
  const late = new Error('stream dropped');
  const once = subject(scripted([LOCAL, DEVICE], { turns: [], settled: [] }));
  calls = 0;
  await assert.rejects(once.run(once.claim('s1', { providerId: 'group' })!, attempt(async (_route, hooks) => {
    calls++;
    hooks.reserved();
    throw late;
  })), error => error === late);
  assert.equal(calls, 1);
});

test('the executor own refusal is rethrown, not turned into a send result', async () => {
  const refusal = new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
  const send = subject({ async execute() { throw refusal; } });
  await assert.rejects(send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true }))), error => error === refusal);
});

test('reply checks registered by the executor decide whether the reply may be delivered', async () => {
  let allowed = true;
  const send = subject({ async execute(turn, dispatch) {
    turn.registerReplyCheck(() => allowed);
    const settled = await dispatch(LOCAL, () => {});
    return (settled as unknown as { result: never }).result;
  } });
  await send.run(send.claim('s1', { providerId: 'group' })!, attempt(async () => ({ accepted: true })));
  assert.equal(send.replyAllowed('s1'), true);
  allowed = false;
  assert.equal(send.replyAllowed('s1'), false);
  assert.equal(send.replyAllowed('other'), true);
});

test('a claim for another session is refused', async () => {
  const send = subject(scripted([LOCAL], { turns: [], settled: [] }));
  const claim = send.claim('s2', { providerId: 'group' })!;
  await assert.rejects(send.run(claim, attempt(async () => ({ accepted: true }))), /UNSUPPORTED_CAPABILITY/);
});
