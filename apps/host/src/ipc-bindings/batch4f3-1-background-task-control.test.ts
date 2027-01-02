import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { controlPiSubagentRuns, listPiSubagentRuns, piSubagentRunRoot } from '@cindy/maker-core/pi-subagent-runs';
import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createHostPiSubagentControl } from '../agent/pi-subagent-control.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { hostBackgroundTaskReadSources } from '../assembly/maker-background-task-control.js';
import { assembleHostFamilies, createHostNativeOwnerEvents, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
const token = 'fixture-token';
const instanceId = 'fixture-host';
const RUN_PI = '11111111-1111-4111-8111-111111111111';
const RUN_FOREIGN = '22222222-2222-4222-8222-222222222222';
const RUN_DONE = '33333333-3333-4333-8333-333333333333';
const STOP = 'maker:agent-task:stop';
const CONTROL = 'maker:pi-subagent:control';
const TAIL = 'maker:background-task:output-tail';
const PROGRESS = 'maker:get-workflow-progress';

function runStatus(sessionId: string, runId: string, taskId: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1, runId, taskId, parentSessionId: sessionId, runnerInstanceId: 'fixture-runner', state: 'running',
    startedAt: 1, updatedAt: Date.now(), tasks: [{ childId: 'child-1', sessionId: 'child-session', agent: 'scout', status: 'running' }],
    ...extra,
  };
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

async function fixture(context: TestContext, withDb = false) {
  const t: TestContext = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4f3-1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const userData = path.join(root, 'user-data');
  let currentOwner = owner;
  let held = false;
  let draining = false;
  let holdGeneration = 0;
  let afterListRuns: (() => void) | undefined;
  let beforeControlRuns: (() => void) | undefined;
  let onLiveStop: (() => void) | undefined;
  let afterDetachedMiss: (() => void) | undefined;
  const stops: string[] = [];
  const resumes: unknown[] = [];
  const outputFile = (name: string) => path.join(root, 'out', name);
  fs.mkdirSync(path.join(root, 'out'));
  fs.writeFileSync(outputFile('bash-1.output'), 'hello\n');
  fs.writeFileSync(outputFile('bash-txt.txt'), 'hidden\n');
  const live = {
    agentKind: 'pi' as const,
    workDir: work,
    remoteHostId: null,
    agentDeviceId: null,
    listBackgroundTasks: () => [
      { taskId: 'bash-1', outputFile: outputFile('bash-1.output') },
      { taskId: 'bash-txt', outputFile: outputFile('bash-txt.txt') },
    ],
    findBackgroundTaskOutputFile: () => undefined,
    stopBackgroundTask: async (taskId: string) => { stops.push(taskId); onLiveStop?.(); },
    resumeBackgroundTask: async (taskId: string, message: string, childId: string | undefined, assertCurrent?: () => void) => {
      assertCurrent?.();
      resumes.push([taskId, message, childId]);
    },
  };
  const maker = {
    listActiveSessions: () => [
      { id: 'live', workDir: work, sdkSessionId: 'sdk-live' },
      { id: 'remote', workDir: work, sdkSessionId: 'sdk-live', remoteHostId: 'ssh-fixture' },
    ],
    getSession: (sessionId: string) => (sessionId === 'live' || sessionId === 'remote' ? live : undefined),
  };
  const runRoot = (sessionId: string) => piSubagentRunRoot(path.join(userData, 'pi-agent-home'), sessionId);
  const writeRun = (sessionId: string, runId: string, taskId: string, extra?: Record<string, unknown>) =>
    writeJson(path.join(runRoot(sessionId), runId, 'status.json'), runStatus(sessionId, runId, taskId, extra));
  writeRun('live', RUN_PI, 'pi-task');
  writeRun('live', RUN_DONE, 'done-task', { state: 'completed' });
  writeRun('detached', RUN_PI, 'pi-task');
  writeRun('detached', RUN_FOREIGN, 'foreign-task', { runtimeOwnerId: `${process.ppid}:fixture-other` });
  const controls = (sessionId: string, runId: string) => {
    const dir = path.join(runRoot(sessionId), runId, 'controls');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>) : [];
  };
  const acceptControls = (rootDir: string, runId: string) => {
    const dir = path.join(rootDir, runId, 'controls');
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).filter(file => file.endsWith('.json'))) {
      writeJson(path.join(rootDir, runId, 'control-receipts', name), { accepted: true });
    }
  };
  const piSubagent = createHostPiSubagentControl({
    getUserDataDir: () => userData,
    getLiveSession: sessionId => maker.getSession(sessionId),
    currentOwner: () => currentOwner,
    profileHoldGeneration: () => holdGeneration,
    profileHoldReason: () => (held ? 'fixture hold' : null),
    runtimeReady: () => true,
    boundaryPending: () => false,
    listRuns: async rootDir => {
      const runs = await listPiSubagentRuns(rootDir);
      afterListRuns?.();
      return runs;
    },
    controlRuns: async (rootDir, runId, action, options) => {
      beforeControlRuns?.();
      return controlPiSubagentRuns(rootDir, runId, action, { ...options, onMailboxWritesSettled: () => acceptControls(rootDir, runId) });
    },
  });
  let db: ReturnType<typeof createDbClientForHandle> | undefined;
  if (withDb) {
    const opened = await openOwnerDatabase({
      userDataDir: root, ownerId: owner.dataOwnerId, isPackaged: false,
      drizzleDir: hostRuntimeLayout().drizzleDir, sqliteVecExtPath: hostRuntimeLayout().sqliteVecPath,
    });
    t.after(() => { opened.db.close(); });
    opened.drizzle.insert(schema.sessions).values([
      { id: 'stored', createdAt: 1, updatedAt: 1, workingDir: work, sdkSessionId: 'sdk-stored' },
      { id: 'stored-remote', createdAt: 1, updatedAt: 1, workingDir: work, sdkSessionId: 'sdk-stored', remoteHostId: 'ssh-fixture' },
    ]).run();
    db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  }
  const { assertWritable } = createHostWriteAdmission(() => (held ? 'fixture hold' : null), () => draining);
  const assembly = testAssemblyContext({
    profileDir: root, assertWritable, profileHoldGeneration: () => holdGeneration,
    backgroundTaskControl: {
      piSubagent: {
        ...piSubagent,
        stopDetachedTask: async (sessionId: string, taskId: string) => {
          const stopped = await piSubagent.stopDetachedTask(sessionId, taskId);
          if (!stopped) afterDetachedMiss?.();
          return stopped;
        },
      },
      readSources: hostBackgroundTaskReadSources({
        maker: () => maker,
        db: () => { if (!db) throw new Error('DbClient not ready'); return db; },
        homeDir: () => home,
      }),
    },
  });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['maker-background-task-control'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['maker-background-task-control'], bindings,
    readOwnerStamp: () => currentOwner, assertWritable, captureReplyScope: createHostReplyScopes(assembly),
  });
  const server = createHostServer({
    token, instanceId, events: createEventHub(), isOwnerReady: () => true,
    profileHold: () => (held ? 'fixture hold' : null),
    readOwnerStamp: () => currentOwner, readSessionOwnerStamp: () => currentOwner,
    requiresNativeOwnerEvent: createHostNativeOwnerEvents(), ipcRoute: route,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, token, instanceId,
    readOwner: () => ({ ...owner, canEnterApp: true }), applyAuthState() {},
  });
  const workflow = (sdkSessionId: string, record: Record<string, unknown>) =>
    writeJson(path.join(home, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'), sdkSessionId, 'workflows', 'wf_1.json'), record);
  return {
    stops, resumes, controls, workflow,
    call: (channel: string, args: unknown[]) => proxy.invoke(findHostIpcEntry(channel)!, args),
    switchOwner: () => { currentOwner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    hold: () => { held = true; holdGeneration++; },
    drain: () => { draining = true; },
    bumpHoldGeneration: () => { holdGeneration++; },
    afterListRuns: (fn: () => void) => { afterListRuns = fn; },
    beforeControlRuns: (fn: () => void) => { beforeControlRuns = fn; },
    onLiveStop: (fn: () => void) => { onLiveStop = fn; },
    afterDetachedMiss: (fn: () => void) => { afterDetachedMiss = fn; },
  };
}

test('stop reaches the live session once and a detached Host run through its mailbox', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call(STOP, ['live', 'bash-1']), { ok: true });
  assert.deepEqual(f.stops, ['bash-1']);
  assert.deepEqual(await f.call(STOP, ['detached', 'pi-task']), { ok: true });
  assert.deepEqual(f.controls('detached', RUN_PI).map(request => request.action), ['stop']);
  assert.deepEqual(f.stops, ['bash-1']);
  await assert.rejects(f.call(STOP, ['live', '  ']), { code: 'INVALID_PARAMS' });
  assert.deepEqual(f.stops, ['bash-1']);
});

test('a run owned by another live Cindy is refused without touching its mailbox', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.call(STOP, ['detached', 'foreign-task']), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(f.call(CONTROL, [{ sessionId: 'detached', taskId: 'foreign-task', action: 'steer', message: 'go' }]),
    { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.controls('detached', RUN_FOREIGN), []);
});

test('control steers an active run and resumes a finished run on its parent session', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call(CONTROL, [{ sessionId: 'live', taskId: 'pi-task', action: 'steer', message: 'go on' }]),
    { ok: true, controlled: 1 });
  assert.deepEqual(f.controls('live', RUN_PI).map(({ action, message }) => ({ action, message })), [{ action: 'steer', message: 'go on' }]);
  assert.deepEqual(await f.call(CONTROL, [{ sessionId: 'live', taskId: 'done-task', action: 'resume', message: 'again' }]),
    { ok: true, controlled: 1 });
  assert.deepEqual(f.resumes, [['done-task', 'again', undefined]]);
  await assert.rejects(f.call(CONTROL, [{ sessionId: 'live', taskId: 'pi-task', action: 'pause' }]), { code: 'INVALID_PARAMS' });
  assert.equal(f.controls('live', RUN_PI).length, 1);
});

test('a held profile refuses both writes before any side effect while reads keep answering', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.hold();
  await assert.rejects(f.call(STOP, ['live', 'bash-1']));
  await assert.rejects(f.call(CONTROL, [{ sessionId: 'live', taskId: 'pi-task', action: 'steer', message: 'go' }]));
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.controls('live', RUN_PI), []);
  assert.equal((await f.call(TAIL, ['live', 'bash-1']) as { ok: boolean }).ok, true);
});

test('an account write drain refuses both writes at the route although the Pi port would admit them', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.drain();
  await assert.rejects(f.call(STOP, ['live', 'bash-1']), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(f.call(CONTROL, [{ sessionId: 'live', taskId: 'pi-task', action: 'steer', message: 'go' }]),
    { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.controls('live', RUN_PI), []);
});

test('W1: an owner switch or hold just before the mailbox write leaves the mailbox empty', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.beforeControlRuns(f.switchOwner);
  await assert.rejects(f.call(STOP, ['detached', 'pi-task']));
  assert.deepEqual(f.controls('detached', RUN_PI), []);
  const g = await fixture(t);
  g.beforeControlRuns(g.hold);
  await assert.rejects(g.call(CONTROL, [{ sessionId: 'live', taskId: 'pi-task', action: 'steer', message: 'go' }]));
  assert.deepEqual(g.controls('live', RUN_PI), []);
});

test('W2: an owner switch while listing runs stops nothing on the live session', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.afterListRuns(f.switchOwner);
  await assert.rejects(f.call(STOP, ['live', 'bash-1']));
  assert.deepEqual(f.stops, []);
});

test('W4: an owner switch after the detached lookup misses stops nothing on the live session', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.afterDetachedMiss(f.switchOwner);
  await assert.rejects(f.call(STOP, ['live', 'bash-1']));
  assert.deepEqual(f.stops, []);
});

test('W3: a hold that begins after the stop ran does not answer success, and the stop is not repeated', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.onLiveStop(f.bumpHoldGeneration);
  await assert.rejects(f.call(STOP, ['live', 'bash-1']), { code: 'OWNER_CHANGED' });
  assert.deepEqual(f.stops, ['bash-1']);
});

test('a request stamped for the previous account reaches no port', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  f.switchOwner();
  await assert.rejects(f.call(STOP, ['live', 'bash-1']), { code: 'OWNER_CHANGED' });
  await assert.rejects(f.call(CONTROL, [{ sessionId: 'detached', taskId: 'pi-task', action: 'stop' }]), { code: 'OWNER_CHANGED' });
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.controls('detached', RUN_PI), []);
});

test('output tail reads only local .output files of live sessions', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const tail = await f.call(TAIL, ['live', 'bash-1']) as Record<string, unknown>;
  assert.deepEqual({ ...tail, ageMs: typeof tail.ageMs }, { ok: true, text: 'hello\n', size: 6, ageMs: 'number', truncated: false });
  assert.deepEqual(await f.call(TAIL, ['remote', 'bash-1']), { ok: false, reason: 'unavailable' });
  assert.deepEqual(await f.call(TAIL, ['live', 'bash-txt']), { ok: false, reason: 'forbidden' });
  assert.deepEqual(await f.call(TAIL, ['live', '']), { ok: false, reason: 'forbidden' });
  assert.deepEqual(await f.call(TAIL, ['', 'bash-1']), { ok: false, reason: 'forbidden' });
});

test('workflow progress reads live sessions and falls back to the stored session row', { timeout: 8000 }, async t => {
  const f = await fixture(t, true);
  f.workflow('sdk-live', { taskId: 'wf-task', runId: 'run-live', status: 'running', workflowName: 'Live' });
  f.workflow('sdk-stored', { taskId: 'wf-task', runId: 'run-stored', status: 'completed' });
  assert.deepEqual(await f.call(PROGRESS, ['live', 'wf-task']),
    { runId: 'run-live', workflowName: 'Live', status: 'running', phases: [], agents: [] });
  assert.equal(await f.call(PROGRESS, ['remote', 'wf-task']), null);
  assert.deepEqual(await f.call(PROGRESS, ['stored', 'wf-task']), { runId: 'run-stored', status: 'completed', phases: [], agents: [] });
  assert.equal(await f.call(PROGRESS, ['stored-remote', 'wf-task']), null);
  assert.equal(await f.call(PROGRESS, ['stored', '']), null);
  assert.equal(await f.call(PROGRESS, ['missing', 'wf-task']), null);
});
