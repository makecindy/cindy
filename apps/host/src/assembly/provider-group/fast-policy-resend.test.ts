import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { groupFastPolicyStore } from '../../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createHostFastPolicyResend } from './fast-policy-resend.js';

const GROUP = { strategy: 'order', autoSwitch: true, members: [] } as const;
type Groups = Parameters<typeof createHostFastPolicyResend>[0]['groups'];

function harness(t: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fast-resend-'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'fast-resend-owner', true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const state = { groups: {} as Record<string, object>, opens: 0, open: true, readFails: false, warnings: [] as unknown[] };
  const resend = createHostFastPolicyResend({
    groups: { listProviderGroups() {
      if (state.readFails) throw Object.assign(new Error('unreadable'), { code: 'EIO' });
      return state.groups as ReturnType<Groups['listProviderGroups']>;
    } },
    open() { state.opens++; return state.open; },
    log: { warn(_message, meta) { state.warnings.push(meta); } },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => resend.stop());
  const opensAfter = (ms: number) => {
    const before = state.opens;
    t.mock.timers.tick(ms);
    return state.opens - before;
  };
  return { state, resend, opensAfter };
}

test('once the account is ready a computer with a group opens it by itself and keeps confirming it is open', t => {
  const { state, resend, opensAfter } = harness(t);
  state.groups = { anthropic: GROUP };
  assert.equal(opensAfter(60_000), 0, 'nothing runs before the account is ready');
  resend.start();
  assert.equal(state.opens, 0, 'the ready step itself opens nothing');
  assert.equal(opensAfter(5_000), 1);
  assert.equal(opensAfter(30_000), 1, 'an owner retired in between opens again');
});

test('a computer without a group and without undelivered updates opens nothing, until one of them appears', async t => {
  const { state, resend, opensAfter } = harness(t);
  resend.start();
  assert.equal(opensAfter(5_000) + opensAfter(30_000), 0);
  await groupFastPolicyStore.prepare('anthropic', false, ['mini'], () => {});
  assert.equal(opensAfter(30_000), 1, 'an update another computer has not confirmed yet is reason enough');
  await groupFastPolicyStore.acknowledge('anthropic', 'mini', 1, () => {});
  assert.equal(opensAfter(30_000), 0);
  state.groups = { anthropic: GROUP };
  assert.equal(opensAfter(30_000), 1);
});

test('a group that cannot open is retried ever more slowly and unreadable settings are only logged', t => {
  const { state, resend, opensAfter } = harness(t);
  state.groups = { anthropic: GROUP };
  state.open = false;
  resend.start();
  assert.deepEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000].map(opensAfter), Array(8).fill(1));
  state.readFails = true;
  assert.equal(opensAfter(300_000), 0);
  assert.deepEqual(state.warnings, [{ code: 'EIO' }]);
  state.readFails = false;
  state.open = true;
  assert.equal(opensAfter(300_000), 1);
  assert.equal(opensAfter(30_000), 1, 'back to the normal pace');
});

test('stopping ends it for good, also from inside an attempt, and a new account starts one timer only', t => {
  const { state, resend, opensAfter } = harness(t);
  state.groups = { anthropic: GROUP };
  resend.start();
  resend.start();
  assert.equal(opensAfter(5_000), 1);
  resend.stop();
  assert.equal(opensAfter(600_000), 0);
  const stopping = createHostFastPolicyResend({
    groups: { listProviderGroups: () => state.groups as ReturnType<Groups['listProviderGroups']> },
    open() { state.opens++; stopping.stop(); return true; },
  });
  stopping.start();
  assert.equal(opensAfter(600_000), 1);
});
