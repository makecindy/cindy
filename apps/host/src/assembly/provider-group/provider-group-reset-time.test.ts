import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { getDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import type { CodexAccountUsagePayload } from '../../../../desktop/src/main/usageBroadcasterCore.js';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../../../desktop/src/shared/providerShare.js';
import { claudeUsage, MINI, minicomputer, owner, providerGroupFixture } from '../../test-support/provider-group-fixture.js';
import { createHostUsageReset, hostCodexUsageLimit, type HostUsageResetSources } from './provider-group-reset-time.js';

const NOW = 1_800_000_000_000, RESET = 1_900_000_000_000;
const LIMIT = { message: 'limit reached', sdkError: 'rate_limit' };
const spent = { ...claudeUsage(100, 40), updatedAt: NOW };

async function open(t: TestContext, answer: (channel: string) => unknown = () => spent, taskUsage?: HostUsageResetSources['taskUsage']) {
  await providerGroupFixture(t);
  const calls: unknown[][] = [], notes: string[] = [];
  const state = { beforeDispatch: () => {} };
  const resetAt = createHostUsageReset({
    now: () => NOW,
    ...(taskUsage ? { taskUsage } : {}),
    usage: () => ({
      async readClaudeSubscription(...args: unknown[]) { calls.push(['local', ...args]); return spent; },
    }) as unknown as ReturnType<HostUsageResetSources['usage']>,
    deviceLink: () => ({
      async invokeRemoteAgent(deviceId, channel, args, options) {
        state.beforeDispatch();
        options.beforeDispatch();
        calls.push([deviceId, channel, ...args]);
        return channel === 'maker:provider:list'
          ? minicomputer(channel) as { ok: boolean; result?: unknown }
          : { ok: true, result: answer(channel) };
      },
    }),
    log: { info: message => { notes.push(message); } },
  });
  return { resetAt, calls, notes, state };
}

test('a limited task waits for the window of the account it runs on, here or on another computer of the owner', async t => {
  const f = await open(t, () => ({ ...spent, providerId: MINI.providerId }));
  assert.equal(await f.resetAt('s-local', LIMIT), RESET);
  assert.deepEqual(f.calls.splice(0), [['local', 'anthropic', { fresh: true }]]);
  assert.equal(await f.resetAt('s-moved', LIMIT), RESET);
  assert.deepEqual(f.calls.map(call => call.slice(0, 3)).at(-1), ['mini', 'maker:usage:claude-subscription', MINI.providerId]);
  assert.equal(f.calls.some(call => call[0] === 'local'), false);
  assert.equal(await f.resetAt('s-local', { ...LIMIT, providerGroupUsageLimit: { resetAtMs: 42 } } as typeof LIMIT), 42);
  assert.equal(await f.resetAt('missing', LIMIT), null);
});

for (const [family, agentKind, providerId, model, own] of [
  ['Claude', 'cc', 'anthropic', 'claude-fable-5-2', { claudeUsage: { ...spent, fiveHour: { ...spent.fiveHour!, resetsAt: RESET / 1000 + 600 } } }],
  ['ChatGPT', 'codex', 'openai', 'gpt-5.5', { codexUsage: { appServerBuckets: { codex: { updatedAt: NOW, limitId: 'codex', limitName: null,
    primary: { usedPercent: 100, windowMinutes: 300, resetsAt: RESET / 1000 + 600 }, secondary: null } }, webSnapshot: null } }],
] as const) {
  test(`a limited task bound to one of several ${family} accounts waits for that account's own window`, async t => {
    const asked: unknown[] = [];
    let answer: object | null = own;
    const f = await open(t, undefined, async (...args) => { asked.push(args); return answer as never; });
    await getDbClient().drizzle.insert(sessions).values({ id: 's-bound', title: 'bound', workingDir: '/work', agentKind, model, status: 'active',
      createdAt: 1, updatedAt: 1, providerId, sdkSessionId: 'native-1' });

    assert.equal(await f.resetAt('s-bound', LIMIT), RESET + 600_000);
    assert.deepEqual(asked, [[providerId, { sessionId: 's-bound', nativeSessionId: 'native-1' }]]);

    answer = null;
    assert.equal(await f.resetAt('s-bound', LIMIT), null);
    assert.deepEqual(f.calls, [], 'the usage of the whole connection is never read for a bound task');
  });
}

test('an answer about another account, a shared computer and an account change never supply a time', async t => {
  const f = await open(t, () => ({ ...spent, providerId: 'anthropic-ffffffff' }));
  assert.equal(await f.resetAt('s-moved', LIMIT), null);

  await getDbClient().drizzle.insert(sessions).values({
    id: 's-shared', title: 'shared', workingDir: '/work', agentKind: 'cc', model: 'claude-fable-5-2', status: 'active', createdAt: 1, updatedAt: 1,
    providerId: 'anthropic', agentDeviceId: PROVIDER_SHARE_AGENT_DEVICE_PREFIX + 'grant',
  });
  f.calls.length = 0;
  assert.equal(await f.resetAt('s-shared', LIMIT), null);
  assert.deepEqual(f.calls, []);

  t.after(() => commitVolatileAppSession('cloud', owner, true));
  f.state.beforeDispatch = () => commitVolatileAppSession('cloud', 'next-owner', true);
  assert.equal(await f.resetAt('s-moved', LIMIT), null);
  assert.deepEqual([f.calls, f.notes.length], [[], 1]);
});

test('Codex usage picks the bucket of the model and stays silent without a window', () => {
  const window = (usedPercent: number, resetsAt: number) => ({ usedPercent, resetsAt, windowMinutes: 300 });
  const payload = (value: object) => value as unknown as CodexAccountUsagePayload;
  assert.equal(hostCodexUsageLimit(null, 'codex', 'gpt-5.5', NOW), null);
  assert.equal(hostCodexUsageLimit(payload({}), 'codex', 'gpt-5.5', NOW), null);
  assert.deepEqual(hostCodexUsageLimit(payload({ primary: window(100, RESET / 1000), secondary: window(10, RESET / 1000 + 60) }), 'codex', 'gpt-5.5', NOW)?.resetAtMs, RESET);
  assert.equal(hostCodexUsageLimit(payload({ primary: window(100, RESET / 1000) }), 'claude-code', 'gpt-5.5', NOW), null);
  assert.equal(hostCodexUsageLimit(payload({ webSnapshot: { primary: window(100, RESET / 1000) } }), 'claude-code', 'gpt-5.5', NOW)?.limited, true);
});
