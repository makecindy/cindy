import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Maker } from '@cindy/maker-core';
import { HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { eq } from 'drizzle-orm';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { UtilityTextRequestOptions } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import { createHostAutoTitle, type HostAutoTitleDeps } from '../agent/auto-title.js';
import { makerTitlePromptAssembly as family } from '../assembly/maker-title-prompt.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'title-prompt-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  const owner = { dataOwnerId: 'owner-title', ownerGeneration: 1 };
  commitVolatileAppSession('cloud', owner.dataOwnerId, true);
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: owner.dataOwnerId,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, owner.dataOwnerId);
  t.after(() => { clearCurrentDbClient(); opened.db.close(); commitVolatileAppSession('signed-out', null, true); });
  await opened.drizzle.insert(sessions).values({ id: 'task', title: 'original', workingDir: profileDir,
    agentKind: 'cc', lastTurnEndedAt: 50, createdAt: 1, updatedAt: 50 });
  await opened.drizzle.insert(messages).values([
    { id: 'user', clientId: 'user', sessionId: 'task', role: 'user', content: 'Find the ledger', createdAt: 2 },
    { id: 'reply', clientId: 'reply', sessionId: 'task', role: 'assistant', content: 'I found the ledger', createdAt: 3 },
  ]);

  const calls: string[] = [];
  const statusTimes: number[] = [];
  const state = { generation: 0, pending: false, prepare: async () => {}, drain: async () => {} };
  const live = { isTurnRunning: () => true, getTurnGeneration: () => 1,
    onStatusChange: () => () => {}, onEvent: () => () => {} };
  const maker = { getSession: (id: string) => id === 'task' ? live : undefined } as unknown as Maker;
  const review = {
    settings: { readAuxiliaryModelSettings: () => ({ models: [] }) },
    chain: { getEffectiveAuxiliaryModelChain: () => ({ source: 'auto', candidates: [] }), getEffectiveAuxiliaryModelChainSnapshot: () => 'auto' },
    isOneShotRouteDisabled: async () => false,
    oneShot: { agentSupportsOneShot: () => false,
      async requestUtilityText(_maker: unknown, prompt: string, opts: UtilityTextRequestOptions) {
        await state.prepare();
        if (opts.beforeDispatch && !(await opts.beforeDispatch({ providerId: 'test', model: 'test', agentKind: 'codex' }))) {
          return { ok: false, attempts: [] };
        }
        calls.push(prompt);
        if (opts.source === 'working-status') statusTimes.push(performance.now());
        return { ok: true, text: opts.source === 'working-status' ? 'Checking files' : 'Inspect ledger' };
      },
    },
  } as unknown as ReturnType<HostAutoTitleDeps['getAutoReview']>;
  const titlePrompt = createHostAutoTitle({ getAutoReview: () => review, getMaker: () => maker, profileHoldReason: () => null,
    profileHoldGeneration: () => state.generation, hasEnabledUserMessageHookGhost: () => false, drainHistories: () => state.drain(),
    isSessionTurnPendingCompletion: () => state.pending, publish: () => assert.fail('suggestions must not publish'), resolveLocale: () => 'en' });
  const ctx = testAssemblyContext({ titlePrompt, profileDir, localDbAdmission: { readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => state.generation, assertWritable() {} } });
  const entries = HOST_IPC_FAMILIES[family.family];
  const route = createHostIpcRoute({ entries, instanceId: 'test', bindings: family.bind(ctx),
    readOwnerStamp: () => owner, assertWritable() {}, captureReplyScope: family.replyScope });
  function invoke(channel: string, raw: unknown, trustedNativeClient = true) {
    const entry = entries.find(it => it.channel === 'maker:' + channel)!;
    return route.handle({ channel: entry.channel, body: { args: [raw], owner: { ...owner } }, caller: 'local-api:test',
      trustedNativeClient, headers: { [HOST_INSTANCE_HEADER]: 'test', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } });
  }

  return { invoke, calls, statusTimes, state, opened, titlePrompt, owner, database };
}

test('trusted window title utilities share live Host history, owner and turn state', async t => {
  const { invoke, calls, statusTimes, state, opened, titlePrompt, owner } = await fixture(t);
  const title = { message: 'a new issue', agentKind: 'codex' };
  assert.equal((await invoke('generate-title', title, false)).status, 403);
  assert.deepEqual((await invoke('generate-title', title)).body.result, { title: 'Inspect ledger' });
  assert.match(calls[0], /a new issue/);
  assert.deepEqual((await invoke('regenerate-title', { sessionId: 'task' })).body.result, { title: 'Inspect ledger' });
  assert.match(calls[1], /Find the ledger/);
  assert.equal(opened.db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('task'), 'original');

  const predict = { sessionId: 'task', agentKind: 'claude-code', turnGen: 1, completionRevision: 50 };
  state.pending = true;
  assert.deepEqual((await invoke('predict-prompt', predict)).body.result, { prompt: null, retryable: true });
  state.pending = false;
  assert.deepEqual((await invoke('predict-prompt', { ...predict, cacheOnly: true })).body.result, { prompt: null });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.drain = () => { entered.resolve(); return release.promise; };
  const first = invoke('predict-prompt', predict);
  await entered.promise;
  const second = invoke('predict-prompt', predict);
  release.resolve();
  for (const r of await Promise.all([first, second])) assert.deepEqual(r.body.result, { prompt: 'Inspect ledger' });
  assert.equal(calls.length, 3);
  titlePrompt.observe({ type: 'turn_stopped', sessionId: 'task' });
  assert.deepEqual((await invoke('predict-prompt', predict)).body.result, { prompt: null });
  titlePrompt.observe({ type: 'status', sessionId: 'task', event: { type: 'status', data: { isRunning: true } } });
  assert.deepEqual((await invoke('predict-prompt', predict)).body.result, { prompt: 'Inspect ledger' });
  await invoke('predict-prompt', { sessionId: 'task', completionRevision: 50, cancel: true });
  assert.deepEqual((await invoke('predict-prompt', predict)).body.result, { prompt: null });

  const status = { sessionId: 'task', phase: 'reading-file', locale: 'en' };
  for (const r of await Promise.all([invoke('working-status', status), invoke('working-status', status)])) {
    assert.deepEqual(r.body.result, { text: 'Checking files' });
  }
  assert.equal(calls.length, 4);
  assert.equal((await invoke('working-status', { ...status, phase: 'invented' })).status, 400);
  assert.deepEqual((await invoke('working-status', { ...status, phase: 'reviewing-files' })).body.result, { text: 'Checking files' });
  assert.equal(statusTimes.length, 2);
  assert.ok(statusTimes[1] - statusTimes[0] >= 990);
  const reading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  state.drain = () => { reading.resolve(); return resume.promise; };
  const late = invoke('regenerate-title', { sessionId: 'task' });
  await reading.promise;
  state.generation++;
  owner.ownerGeneration++;
  resume.resolve();
  assert.equal((await late).status, 409);
  assert.equal(calls.length, 5);
});

test('hold generation alone invalidates prediction and status caches', async t => {
  const { invoke, calls, state } = await fixture(t);
  const prediction = { sessionId: 'task', completionRevision: 50, agentKind: 'claude-code', turnGen: 1 };
  const status = { sessionId: 'task', phase: 'reading-file', locale: 'en' };
  assert.deepEqual((await invoke('predict-prompt', prediction)).body.result, { prompt: 'Inspect ledger' });
  assert.deepEqual((await invoke('working-status', status)).body.result, { text: 'Checking files' });
  state.generation++;
  assert.deepEqual((await invoke('predict-prompt', { ...prediction, cacheOnly: true })).body.result, { prompt: null });
  assert.deepEqual((await invoke('working-status', status)).body.result, { text: 'Checking files' });
  assert.equal(calls.length, 3);
});

test('a new client epoch rejects a prepared reply and expires the prediction', async t => {
  const { invoke, owner, database, calls } = await fixture(t);
  const prediction = { sessionId: 'task', completionRevision: 50, agentKind: 'claude-code', turnGen: 1 };
  const response = await invoke('predict-prompt', prediction);
  assert.deepEqual(response.body.result, { prompt: 'Inspect ledger' });
  const finish = await response.prepareReply();
  assert.equal(finish().status, 200);
  setCurrentDbClient(database, owner.dataOwnerId);
  assert.equal(finish().status, 409);
  assert.deepEqual((await invoke('predict-prompt', { ...prediction, cacheOnly: true })).body.result, { prompt: null });
  assert.equal(calls.length, 1);
});

test('a mismatched database owner rejects title generation before dispatch', async t => {
  const { invoke, database, calls } = await fixture(t);
  setCurrentDbClient(database, 'other');
  const response = await invoke('generate-title', { message: 'new issue', agentKind: 'codex' });
  assert.equal(response.body.error?.code, 'OWNER_CHANGED');
  assert.equal(calls.length, 0);
});

test('returning to a phase cancelled during throttle shares one fresh dispatch', async t => {
  const { invoke, calls } = await fixture(t);
  const status = (phase: string) => invoke('working-status', { sessionId: 'task', phase, locale: 'en' });
  const expected = { text: 'Checking files' };
  assert.deepEqual((await status('reading-file')).body.result, expected);
  const waiting = status('reviewing-files');
  await Promise.resolve();
  assert.deepEqual((await status('reading-file')).body.result, expected);
  assert.deepEqual((await waiting).body.result, { text: null });
  assert.equal(calls.length, 1);
  for (const response of await Promise.all([status('reviewing-files'), status('reviewing-files')])) {
    assert.deepEqual(response.body.result, expected);
  }
  assert.equal(calls.length, 2);
});

test('scheduledModelBaseline projected agentKind passes both prediction gates and rejects retired baselines', async t => {
  const { invoke, calls, opened } = await fixture(t);
  const ccBaseline = JSON.stringify({
    scopeId: 'sched-1',
    agentKind: 'claude-code',
    model: 'claude-sonnet',
    providerId: 'anthropic',
    effort: null,
    fastMode: false,
  });
  await opened.drizzle.update(sessions).set({
    agentKind: 'acp',
    providerId: 'acp-plugin:dsh-acp:dsh',
    scheduledModelBaseline: ccBaseline,
  }).where(eq(sessions.id, 'task'));

  const staleRawDbRequest = { sessionId: 'task', agentKind: 'acp', turnGen: 1, completionRevision: 50 };
  const projectedRequest = { sessionId: 'task', agentKind: 'claude-code', turnGen: 1, completionRevision: 50 };

  assert.deepEqual((await invoke('predict-prompt', staleRawDbRequest)).body.result, { prompt: null });
  assert.equal(calls.length, 0);

  assert.deepEqual((await invoke('predict-prompt', projectedRequest)).body.result, { prompt: 'Inspect ledger' });
  assert.equal(calls.length, 1);

  await opened.drizzle.update(sessions).set({
    scheduledModelBaseline: null,
  }).where(eq(sessions.id, 'task'));

  assert.deepEqual((await invoke('predict-prompt', projectedRequest)).body.result, { prompt: null });
  assert.deepEqual((await invoke('predict-prompt', staleRawDbRequest)).body.result, { prompt: null });
  assert.equal(calls.length, 1);
});

for (const cleared of [false, true]) {
  test(`prediction rechecks a write before dispatch (cleared=${cleared})`, async t => {
    const { invoke, calls, state, opened } = await fixture(t);
    const request = { sessionId: 'task', agentKind: 'claude-code', turnGen: 1, completionRevision: 50 };
    state.prepare = async () => {
      await opened.drizzle.update(sessions).set({ updatedAt: 51, ...(cleared ? { clearedAt: 51 } : {}) })
        .where(eq(sessions.id, 'task'));
    };
    const first = await invoke('predict-prompt', request);
    assert.deepEqual(first.body.result, cleared ? { prompt: null } : { prompt: null, retryable: true });
    assert.equal(calls.length, 0);
    if (!cleared) {
      assert.deepEqual((await invoke('predict-prompt', request)).body.result, { prompt: 'Inspect ledger' });
      assert.equal(calls.length, 1);
    }
  });
}
