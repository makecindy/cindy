/*
 * Integration: Desktop proxy → loopback createHostServer → generic route and
 * production bindings → Host input queue and live session. The smallest
 * regression inputs are a held profile with a settling turn and a queued-only
 * task, plus an owner switch immediately after a live state read. No real SDK
 * process is needed; queue transitions and the owner database are production.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostIpcBindings } from './index.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';

const CHANNEL = 'maker:session:turn-active';
const ENTRY = findHostIpcEntry(CHANNEL);
const OWNER = 'batch5f-fixture-owner';

function fingerprint(root, dir = root) {
  return fs.readdirSync(dir).sort().flatMap(name => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    const meta = { path: path.relative(root, file), mode: stat.mode, mtime: stat.mtimeMs };
    if (stat.isDirectory()) return [meta, ...fingerprint(root, file)];
    const contents = stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file);
    return [{ ...meta, size: stat.size, sha: createHash('sha256').update(contents).digest('hex') }];
  });
}

async function harness(t) {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-turn-active-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  const signIn = ownerId => configureHostOwner({ userDataDir: profile, ownerId });
  signIn(OWNER);
  t.after(() => signIn(null));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle({ db, drizzle, dispose: async () => db.close() });
  setCurrentDbClient(dbClient, OWNER);
  t.after(async () => { clearCurrentDbClient(dbClient); await dbClient.dispose(); });

  const maker = createFakeMaker();
  const releaseHistory = Promise.withResolvers();
  const pendingAssistant = Promise.withResolvers();
  let reads = 0;
  const queue = createInputQueue({
    hub: createEventHub(),
    getMaker: () => maker,
    readSession: async id => {
      reads++;
      return { id, source: 'user', status: 'active', agentKind: 'claude-code', model: 'fixture-model',
        providerId: 'xd', workingDir: profile, permissionMode: 'ask', planModeEnabled: false };
    },
    readAuthorizationHistory: async () => [],
    persistMessage: async (_id, row) => {
      if (row.role === 'assistant') {
        pendingAssistant.resolve();
        await releaseHistory.promise;
      }
    },
    sent: () => {},
    admitLocalRoute: async () => {},
  });
  t.after(() => queue.dispose());
  t.after(() => releaseHistory.resolve());
  const done = Promise.withResolvers();
  const removeListener = maker.onSent(done.resolve);
  t.after(removeListener);

  let onLiveLookup;
  const assertWritable = () => {
    if (queue.isHeldForDesktop()) throw holdError('desktop owns the profile');
  };
  const bindings = createHostIpcBindings({
    skillhub: { getMaker: () => maker, getManagedSkillRoots: () => [] },
    taskProjections: {
      isTurnRunning: queue.isTurnRunning,
      isTurnContinuationPending: queue.isTurnContinuationPending,
      isLiveTurnRunning: id => {
        const running = queue.isLiveTurnRunning(id);
        onLiveLookup?.();
        return running;
      },
    },
  }, testAssemblyContext({ profileDir: profile, assertWritable }));
  const instanceId = 'batch5f-host';
  const token = 'fixture-only';
  const events = [];
  const route = createHostIpcRoute({
    instanceId, bindings, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable,
    log: event => events.push(event),
  });
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token, instanceId, probe: () => ({ runtime: { state: 'ready' } }),
    ipcRoute: route, isOwnerReady: () => true, getAuthState: auth,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const responses = [];
  let view = auth();
  const refreshed = Promise.withResolvers();
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`, instanceId, token,
    readOwner: () => view,
    applyAuthState: state => { view = state; refreshed.resolve(state); },
    fetch: async (url, options) => {
      const reply = await fetch(url, options);
      if (new URL(url).pathname === hostIpcPath(CHANNEL)) responses.push([reply.status, await reply.clone().json()]);
      return reply;
    },
  });
  return { profile, maker, queue, responses, events, refreshed: refreshed.promise,
    invoke: (...args) => proxy.invoke(ENTRY, args),
    seedRunning: async () => {
      await queue.enqueue('executor', { clientId: 'input-1', text: 'fixture' });
      await done.promise;
    },
    enterSettling: async () => {
      const live = maker.getSession('executor');
      live.emit({ type: 'text', data: { text: 'reply', isFinal: true } });
      live.emit({ type: 'done' });
      await pendingAssistant.promise;
      assert.equal(queue.isTurnSettling('executor'), true);
      assert.equal(live.isTurnRunning(), false);
    },
    readSessionCount: () => reads,
    switchOnLiveLookup: () => { onLiveLookup = () => { onLiveLookup = undefined; signIn('replacement-owner'); }; },
  };
}

test('turn-active reads settling or live turns through hold without changing the profile', { timeout: 45_000 }, async t => {
  const h = await harness(t);
  await h.seedRunning();
  assert.deepEqual(await h.invoke('executor'), { inTurn: true });

  await h.queue.setInteractionLock('queued-only', 'fixture', true);
  await h.queue.enqueue('queued-only', { clientId: 'queued-1', text: 'leave queued' });
  await h.queue.flushQueueSnapshots('queued-only');
  assert.equal(h.queue.hasPendingQueuedWork('queued-only'), true);
  const live = await h.maker.createSession({ id: 'live-sdk', agentKind: 'claude-code', workingDir: h.profile });
  live.running = true;
  await h.enterSettling();
  h.queue.holdForDesktop('desktop owns the profile');
  assert.equal(h.queue.isHeldForDesktop(), true);
  const before = fingerprint(h.profile);
  const reads = h.readSessionCount();

  assert.deepEqual(await h.invoke('executor'), { inTurn: true });
  assert.deepEqual(await h.invoke('live-sdk'), { inTurn: true });
  assert.deepEqual(await h.invoke('queued-only'), { inTurn: false });
  assert.deepEqual(await h.invoke('unknown'), { inTurn: false });
  await assert.rejects(h.invoke(''), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.invoke(42), { code: 'INVALID_PARAMS' });
  assert.equal(h.readSessionCount(), reads);
  assert.deepEqual(fingerprint(h.profile), before);
  assert.equal(h.events.some(event => event.outcome === 'result_mismatch'), false);
});

test('turn-active drops a live result after the ingress owner changes and refreshes Desktop', { timeout: 45_000 }, async t => {
  const h = await harness(t);
  const live = await h.maker.createSession({ id: 'previous-owner-task', agentKind: 'claude-code', workingDir: h.profile });
  live.running = true;
  h.switchOnLiveLookup();

  await assert.rejects(h.invoke(live.id), { code: 'OWNER_CHANGED' });
  assert.equal((await h.refreshed).dataOwnerId, 'replacement-owner');
  assert.equal(h.responses.length, 1);
  assert.equal(h.responses[0][0], 409);
  assert.equal(h.responses[0][1].error.code, 'owner_scope_changed');
});
