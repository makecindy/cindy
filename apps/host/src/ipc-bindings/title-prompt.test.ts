import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Maker } from '@cindy/maker-core';
import { HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { UtilityTextRequestOptions } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import { createHostAutoTitle, type HostAutoTitleDeps } from '../agent/auto-title.js';
import { makerTitlePromptAssembly as family } from '../assembly/maker-title-prompt.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

test('trusted window title utilities share live Host history, owner and turn state', async t => {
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
  let generation = 0;
  let pending = false;
  let drain = async () => {};
  const live = { isTurnRunning: () => true, getTurnGeneration: () => 1,
    onStatusChange: () => () => {}, onEvent: () => () => {} };
  const maker = { getSession: (id: string) => id === 'task' ? live : undefined } as unknown as Maker;
  const review = {
    settings: { readAuxiliaryModelSettings: () => ({ models: [] }) },
    chain: { getEffectiveAuxiliaryModelChain: () => ({ source: 'auto', candidates: [] }), getEffectiveAuxiliaryModelChainSnapshot: () => 'auto' },
    isOneShotRouteDisabled: async () => false,
    oneShot: { agentSupportsOneShot: () => false,
      async requestUtilityText(_maker: unknown, prompt: string, opts: UtilityTextRequestOptions) {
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
    profileHoldGeneration: () => generation, hasEnabledUserMessageHookGhost: () => false, drainHistories: () => drain(),
    isSessionTurnPendingCompletion: () => pending, publish: () => assert.fail('suggestions must not publish'), resolveLocale: () => 'en' });
  const ctx = testAssemblyContext({ titlePrompt, profileDir, localDbAdmission: { readOwnerStamp: () => owner,
    isOwnerBoundaryPending: () => false, profileHoldGeneration: () => generation, assertWritable() {} } });
  const entries = HOST_IPC_FAMILIES[family.family];
  const route = createHostIpcRoute({ entries, instanceId: 'test', bindings: family.bind(ctx),
    readOwnerStamp: () => owner, assertWritable() {}, captureReplyScope: family.replyScope });
  function invoke(channel: string, raw: unknown, trustedNativeClient = true) {
    const entry = entries.find(it => it.channel === 'maker:' + channel)!;
    return route.handle({ channel: entry.channel, body: { args: [raw], owner: { ...owner } }, caller: 'local-api:test',
      trustedNativeClient, headers: { [HOST_INSTANCE_HEADER]: 'test', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) } });
  }

  const title = { message: 'a new issue', agentKind: 'codex' };
  assert.equal((await invoke('generate-title', title, false)).status, 403);
  assert.deepEqual((await invoke('generate-title', title)).body.result, { title: 'Inspect ledger' });
  assert.match(calls[0], /a new issue/);
  assert.deepEqual((await invoke('regenerate-title', { sessionId: 'task' })).body.result, { title: 'Inspect ledger' });
  assert.match(calls[1], /Find the ledger/);
  assert.equal(opened.db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get('task'), 'original');

  const predict = { sessionId: 'task', agentKind: 'claude-code', turnGen: 1, completionRevision: 50 };
  pending = true;
  assert.deepEqual((await invoke('predict-prompt', predict)).body.result, { prompt: null, retryable: true });
  pending = false;
  assert.deepEqual((await invoke('predict-prompt', { ...predict, cacheOnly: true })).body.result, { prompt: null });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  drain = () => { entered.resolve(); return release.promise; };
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
  drain = () => { reading.resolve(); return resume.promise; };
  const late = invoke('regenerate-title', { sessionId: 'task' });
  await reading.promise;
  generation++;
  owner.ownerGeneration++;
  resume.resolve();
  assert.equal((await late).status, 409);
  assert.equal(calls.length, 5);
});
