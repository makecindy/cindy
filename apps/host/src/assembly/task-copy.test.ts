import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import sync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  buildPeerAttachmentRef, DeviceLinkError, parsePeerAttachmentRef, TASK_MIGRATION_CHANNEL, TASK_MIGRATION_LOCAL_CHANNEL,
  type MigrationFile, type TaskMigrationRequest, type TaskMigrationView,
} from '@cindy/device-link';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { setSessionRouteLockImplementation } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { copyDigest } from '../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { acpProviderIdForHarness } from '@cindy/maker-core';
import { withCopyCleanup, type PendingCopy } from '../agent/wave4/taskCopyCleanupCore.js';
import { TaskCopyPeerDiscardError } from '../device-link/taskCopyPeerAttachmentCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createArrivalQueue } from '../test-support/taskArrivalQueue.js';
import { addTaskImage, taskImage, taskImageContent, taskImageHash, taskImagePath, taskImageUrl } from '../test-support/taskCopyImage.js';
import { checkTaskGit, prepareIndexRefresh, refreshTaskIndex, replaceStagedEntry, setupLocalTaskGit } from '../test-support/taskGitFixture.js';
import { taskCopyHost, type TaskCopyHostOptions } from '../test-support/taskCopyHost.js';
import { captureLinkLogs, copyMaintenance, startCopyLink, startCopyRelay, until } from '../test-support/taskCopyLive.js';
import { createTaskCopyPeerPool } from '../test-support/taskCopyPeerBundle.js';

let linkLogs = '';
const peerPool = createTaskCopyPeerPool();
test.before(async () => {
  linkLogs = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-copy-link-log-'));
  captureLinkLogs(linkLogs);
});
test.after(async () => {
  try {
    await peerPool.dispose();
  } finally {
    await fs.rm(linkLogs, { recursive: true, force: true });
  }
});

type Receive = Extract<TaskMigrationRequest, { action: 'receive' }>;

function fakePeer() {
  const providerId = acpProviderIdForHarness('example:agent');
  const stored = new Map<string, Buffer>();
  const state = {
    refusal: undefined as { action: 'caps' | 'preflight' | 'receive' | 'receipt' | 'cancel-receive'; error: object; stage?: 'receiving' | 'active' | 'unavailable' } | undefined,
    calls: [] as string[], uploads: 0, revoked: false, authGeneration: 1, loseReceive: false, dropReceive: false, failAfterFinish: 0, providers: [providerId], plan: {}, projects: [] as string[], taskMove: true as unknown, peerMove: 1 as unknown,
    onUpload: undefined as ((signal: AbortSignal, size: number, progress: (bytes: number) => void) => void | Promise<void>) | undefined,
    onInvoke: undefined as ((action: TaskMigrationRequest['action']) => void | Promise<void>) | undefined,
    onReceive: undefined as (() => Promise<void>) | undefined, received: undefined as Receive | undefined,
    bytes: undefined as Record<'session' | 'workspace' | 'manifest', Buffer> | undefined, cancelled: false, digest: '', verifiedDiscard: true, discardBlocked: false,
    capsError: undefined as Error | undefined, linkClosed: false,
  };
  const ok = (result: object) => ({ ok: true as const, result: { supported: true, deviceId: 'peer', ...result } });
  const join = (file: MigrationFile) => Buffer.concat(('parts' in file ? file.parts : [file]).map(part =>
    stored.get(parsePeerAttachmentRef(part.ref)!.ticket) ?? assert.fail('missing part')));
  const link = {
    captureRemoteAgentAccess(peer: string, readOnly: boolean) {
      assert.equal(peer, 'peer');
      assert.equal(readOnly, false);
      const capturedGeneration = state.authGeneration;
      const check = () => {
        if (state.revoked || state.authGeneration !== capturedGeneration) throw new Error('MIGRATION_ACCESS_REVOKED');
      };
      return Object.assign(check, { assertDeliveryCurrent() {
        check();
        if (state.linkClosed) throw createIpcError('PERMISSION_DENIED', 'Original connection closed');
      } });
    },
    async invokeTaskMigration(device: string, channel: string, [request]: [TaskMigrationRequest], options: { preSend(): void }) {
      assert.equal(device, 'peer');
      assert.equal(channel, TASK_MIGRATION_CHANNEL);
      options.preSend();
      state.calls.push(request.action);
      await state.onInvoke?.(request.action);
      const refusal = state.refusal;
      if (refusal?.action === request.action && refusal.stage !== 'active') return { ok: false as const, error: refusal.error };
      if (request.action === 'caps') {
        if (state.capsError) throw state.capsError;
        return ok({ copyEstimate: true, agents: ['acp'], acpProviders: state.providers, projects: state.projects,
          ...(state.taskMove !== undefined && { taskMove: state.taskMove }),
          ...(state.peerMove !== undefined && { peerMove: state.peerMove }) });
      }
      if (request.action === 'preflight') return ok(state.plan);
      if (request.action === 'receive') {
        assert.equal(state.cancelled, false);
        if (state.dropReceive) throw new Error('MIGRATION_TARGET_UNREACHABLE');
        state.received = request;
        state.bytes = { session: join(request.files.session), workspace: join(request.files.workspace), manifest: join(request.files.manifest) };
        await state.onReceive?.();
        if (state.loseReceive) throw new Error('MIGRATION_TARGET_UNREACHABLE');
        if (refusal?.action === 'receive') return { ok: false as const, error: refusal.error };
        return ok({ stage: 'active' });
      }
      if (request.action === 'receipt' || request.action === 'cancel-receive') {
        if (request.action === 'cancel-receive' && !state.received) state.cancelled = true;
        if (refusal?.stage === 'unavailable') return { ok: false as const, error: refusal.error };
        const pending = refusal?.stage === 'receiving' ? 'receiving' : undefined;
        const stage = state.received?.id === request.id ? 'active' : state.cancelled ? 'cancelled' : pending;
        const moved = stage === 'active' && !!JSON.parse(state.bytes!.manifest.toString()).move;
        return ok({ ...(stage && { stage }), handoff: {
          id: request.id, sourceDeviceId: 'self', sourceSessionId: request.sourceSessionId,
          ...(stage === 'active' && { digest: state.digest || copyDigest(state.received!) }), ...(moved && { move: true }),
        } });
      }
      return assert.fail('unexpected ' + request.action);
    },
    async uploadTaskMigrationFile(device: string, body: Buffer,
      options: { preSend(): void; signal: AbortSignal; beforeFinish?(ref: string): void; onProgress?(bytes: number): void }) {
      assert.equal(device, 'peer');
      options.preSend();
      state.uploads++;
      await state.onUpload?.(options.signal, body.length, bytes => options.onProgress?.(bytes));
      options.signal.throwIfAborted();
      const ticket = randomUUID();
      const ref = buildPeerAttachmentRef({ ticket, size: body.length, sha256: createHash('sha256').update(body).digest('hex') });
      stored.set(ticket, Buffer.from(body));
      options.beforeFinish?.(ref);
      if (state.uploads === state.failAfterFinish) throw new Error('MIGRATION_TRANSFER_FAILED');
      options.preSend();
      return ref;
    },
    async discardTaskMigrationFile(device: string, ref: string, options: { preSend(): void }) {
      assert.equal(device, 'peer');
      options.preSend();
      state.calls.push('discard');
      if (!state.verifiedDiscard || state.discardBlocked) {
        const parsed = parsePeerAttachmentRef(ref)!;
        throw new TaskCopyPeerDiscardError({
          code: state.discardBlocked ? 'MIGRATION_RELAY_BLOCKED' : 'MIGRATION_UNSUPPORTED',
          detail: state.discardBlocked ? 'private relay active' : 'no verifiedDiscard',
          retryable: false, outcome: 'failed', peerExpires: !state.discardBlocked,
          peerDeviceId: device, ref, ticket: parsed.ticket, sha256: parsed.sha256, size: parsed.size,
        });
      }
      stored.delete(parsePeerAttachmentRef(ref)!.ticket);
    },
  };
  return { link, remote: state, stored };
}

async function sourceHost(t: TestContext, f: Awaited<ReturnType<typeof taskCopyHost>>) {
  const project = path.join(f.root, 'source-project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'note.md'), 'example');
  const session = (id: string, extra: Record<string, unknown> = {}) => {
    const row = { id, title: 'Task', working_dir: project, project_dir: project, workspace_kind: 'project', model: 'example',
      agent_kind: 'acp', provider_id: f.providerId, status: 'active', source: 'desktop', created_at: 1, updated_at: 1, ...extra };
    f.raw.prepare('INSERT INTO sessions (' + Object.keys(row).join(',') + ') VALUES (' + Object.keys(row).map(() => '?').join(',') + ')')
      .run(...Object.values(row));
    f.raw.prepare('INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), id, randomUUID(), 'user', JSON.stringify('hello'), 1);
  };
  session('task');
  const disconnect = f.confirmations.connect('local-api:task-copy', () => true);
  t.after(disconnect);
  let documents = 0;
  function open() {
    const document = 'copy-window-' + ++documents;
    const handle = disconnect.registerDocument(document, getActiveDataOwnerPushStamp(), () => true) ?? assert.fail();
    return (device: string | null, request: object) => {
      const ctx = {
        caller: 'local' as const, callerDocument: document, nativeHostInstance: 'task-copy-host', owner: getActiveDataOwnerPushStamp(),
        signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
      };
      assert.equal(handle.bindAuthenticatedRequest(ctx), true);
      const operation = f.owners.capture(ctx as never)?.operation('deviceOps', TASK_MIGRATION_LOCAL_CHANNEL) ?? assert.fail();
      return operation([device, request]) as Promise<Record<string, unknown>>;
    };
  }
  const journal = migrationScope();
  const record = () => journal.read('task') as (Record<string, unknown> & { peerCleanup?: { files: unknown } }) | null;
  const start = { action: 'start', sessionId: 'task', targetDeviceId: 'peer', targetProject: null };
  return { ...f, project, session, open, record, start };
}

async function copyFixture(t: TestContext, options: TaskCopyHostOptions = {}) {
  const peer = fakePeer();
  return { ...await sourceHost(t, await taskCopyHost(t, peer.link, options)), ...peer };
}

async function runningTask(t: TestContext) {
  const peer = fakePeer();
  let queue!: ReturnType<typeof createArrivalQueue>;
  const host = await taskCopyHost(t, peer.link, { queue: (raw, lease) => {
    queue = createArrivalQueue(raw, [], { profile: lease.profile, current: () => lease });
    t.after(() => queue.dispose());
    return queue;
  } });
  host.maker.getSession = id => queue.maker.getSession(id);
  const f = { ...await sourceHost(t, host), ...peer };
  f.remote.plan = { peerCopy: 1, peerMove: 1, peerArrival: 1 };
  await queue.send('task', 'work', { agentKind: 'acp', workingDir: f.project }, {});
  const session = queue.maker.getSession('task') ?? assert.fail('no running turn');
  assert.equal(queue.isTurnRunning('task'), true);
  const call = f.open();
  const offer = async (whenRunning: 'wait' | 'stop') => {
    assert.deepEqual((await call(null, { action: 'move-info', sessionId: 'task' })).moveInfo, { running: true, bindings: [] });
    return call(null, { ...f.start, move: { autoContinue: false, whenRunning } });
  };
  const status = () => call(null, { action: 'status', sessionId: 'task' });
  const end = () => session.emit({ type: 'done' });
  return { ...f, queue, session, call, offer, status, end };
}

async function liveCopy(context: TestContext, mode = 'copy') {
  const t = lifoCleanup(context);
  const holder: { link?: Awaited<ReturnType<typeof startCopyLink>> } = {};
  const f = await sourceHost(t, await taskCopyHost(t, {}, { taskLink: () => holder.link, bindings: mode.split('+').includes('bound') }));
  const relay = await startCopyRelay(step => t.after(step));
  const { child, exit } = await peerPool.acquire(relay.url, mode);
  t.after(async () => {
    if (child.connected) child.disconnect();
    // real-wait: bound the forked peer Host's shutdown so a stuck child is killed instead of orphaned
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    try { assert.deepEqual(await exit, [0, null]); } finally { clearTimeout(timer); }
  });
  const [ready] = await Promise.race([once(child, 'message'), exit.then(code => assert.fail('peer exited ' + code))]);
  assert.notEqual(ready.pid, process.pid);
  const maintenance = copyMaintenance();
  holder.link = await startCopyLink(step => t.after(step), f.profile, 'self', relay.url, f.state, () => relay.events, maintenance.drain);
  await until(() => relay.devices.has('peer') && relay.devices.has('self'), 'relay pairing');
  const ask = async (op: string, id?: string) => {
    const reply = once(child, 'message');
    child.send({ op, id });
    return (await reply)[0] as {
      rows: Array<{ id: string; workingDir: string; content: string; clients: string }>; stage: string | null; commitPending: boolean | null;
      move: Record<string, unknown> | null; prompt: string | null; sent: string[];
      modes?: { permissionMode: string; planMode: number }; dispatched: { permissionMode?: string; planMode?: boolean }; project?: string;
      profile: string; media: string[];
    };
  };
  return { ...f, relay, ask, maintenance };
}

test('Host copies a plain ACP task into a real peer Host over Device Link and settles it exactly once', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  const call = f.open();
  assert.deepEqual((await call(null, { action: 'estimate', sessionId: 'task' })).estimate, { fileCount: 1, bytes: 7 });
  const caps = await call('peer', { action: 'caps' });
  assert.equal(caps.deviceId, 'peer');
  assert.equal(caps.taskMove, true);
  assert.deepEqual(caps.acpProviders, [f.providerId]);
  const result = await call(null, f.start);
  const id = result.targetSessionId as string;
  assert.deepEqual(result, { supported: true, deviceId: 'self', stage: 'complete', targetDeviceId: 'peer', targetSessionId: id });
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
  const peer = await f.ask('inspect', id);
  assert.equal(peer.stage, 'active');
  assert.deepEqual(peer.rows.map(row => row.id), [id]);
  assert.match(peer.rows[0].content, /hello/);
  assert.equal(await fs.readFile(path.join(peer.rows[0].workingDir, 'note.md'), 'utf8'), 'example');
  const saved = f.record()!;
  assert.equal(saved.stage, 'complete');
  assert.equal(saved.peerCleanup, undefined);
  assert.deepEqual(await f.open()(null, { action: 'status', sessionId: 'task' }), result);
  assert.equal((await f.ask('inspect', id)).rows.length, 1);
});

test('Host recovers a lost receive reply from a real peer Host by receipt without importing twice', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  f.relay.onResult = action => {
    if (action !== 'receive') return 'forward';
    f.relay.onResult = undefined;
    f.relay.devices.get('self')?.terminate();
    return 'drop';
  };
  await assert.rejects(f.open()(null, f.start));
  assert.equal(f.record()!.stage, 'transferring');
  await until(() => f.relay.devices.has('self'), 'source reconnect');
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  const settled = await call(null, { action: 'retry', sessionId: 'task' });
  assert.equal(settled.stage, 'complete');
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
  const peer = await f.ask('inspect', settled.targetSessionId as string);
  assert.equal(peer.stage, 'active');
  assert.equal(peer.rows.length, 1);
});

test('Host copies into an existing project on a real peer Host in a fresh folder and recovers a lost receive reply there once', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  const project = (await f.ask('project')).project ?? assert.fail('no project');
  assert.deepEqual((await f.open()('peer', { action: 'caps' })).projects, [project]);
  await assert.rejects(f.open()(null, { ...f.start, targetProject: project + '-gone' }), /MIGRATION_TARGET_UNKNOWN/);
  assert.deepEqual([f.record(), f.relay.actions.filter(action => action !== 'caps')], [null, []]);
  f.relay.onResult = action => {
    if (action !== 'receive') return 'forward';
    f.relay.onResult = undefined;
    f.relay.devices.get('self')?.terminate();
    return 'drop';
  };
  await assert.rejects(f.open()(null, { ...f.start, targetProject: project }));
  assert.deepEqual([f.record()!.stage, f.record()!.targetProject], ['transferring', project]);
  await until(() => f.relay.devices.has('self'), 'source reconnect');
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  const settled = await call(null, { action: 'retry', sessionId: 'task' });
  assert.equal(settled.stage, 'complete');
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
  const { rows } = await f.ask('inspect', settled.targetSessionId as string);
  assert.equal(rows.length, 1);
  assert.equal(path.dirname(rows[0].workingDir), project);
  assert.match(path.basename(rows[0].workingDir), /^cindy-[0-9a-f]{8}-/);
  assert.equal(await fs.readFile(path.join(rows[0].workingDir, 'note.md'), 'utf8'), 'example');
  assert.equal(await fs.readFile(path.join(project, 'note.md'), 'utf8'), 'kept');
});

test('Host refuses to start a copy while either real Host prepares maintenance, before any record or upload', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  f.maintenance.begin();
  await assert.rejects(f.open()(null, f.start), /MIGRATION_HOST_NOT_READY/);
  assert.deepEqual([f.record(), f.relay.actions], [null, []]);
  f.maintenance.end();
  await f.ask('maintain');
  await assert.rejects(f.open()(null, f.start), /MIGRATION_HOST_NOT_READY/);
  assert.deepEqual([f.record(), f.relay.actions.includes('receive'), (await f.ask('inspect')).rows], [null, false, []]);
  await f.ask('resume');
  assert.equal((await f.open()(null, f.start)).stage, 'complete');
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

for (const next of ['retry', 'cancel'] as const) {
  test('Host can ' + next + ' after a real peer Host definitely rolls back its import', { timeout: 120000 }, async t => {
    const f = await liveCopy(t);
    await f.ask('rollback-next-import');
    await assert.rejects(f.open()(null, f.start));
    const id = f.record()!.targetSessionId as string;
    const rolledBack = await f.ask('inspect', id);
    assert.deepEqual([rolledBack.stage, rolledBack.commitPending, rolledBack.rows.length], ['receiving', false, 0]);
    const call = f.open();
    assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
    const settled = await call(null, { action: next, sessionId: 'task' });
    const peer = await f.ask('inspect', id);
    if (next === 'retry') {
      assert.equal(settled.stage, 'complete');
      assert.deepEqual([peer.stage, peer.rows.length], ['active', 1]);
    } else {
      assert.equal(settled.stage, 'cancelled');
      assert.deepEqual([peer.stage, peer.rows.length], ['cancelled', 0]);
    }
    assert.equal(f.record()!.stage, settled.stage);
    assert.equal(f.relay.actions.filter(action => action === 'receive').length, next === 'retry' ? 2 : 1);
  });
}

test('Host distinguishes peer refusals before upload without exposing remote text', async t => {
  const f = await copyFixture(t);
  const call = f.open();
  for (const [error, code] of [
    [{ message: 'MIGRATION_NO_SPACE /private' }, 'MIGRATION_NO_SPACE'],
    [{ code: 'MIGRATION_NO_SPACE' }, 'MIGRATION_NO_SPACE'],
    [{ message: 'Error: MIGRATION_UNSUPPORTED' }, 'MIGRATION_UNSUPPORTED'],
    [{ message: 'private MIGRATION_NO_SPACE' }, 'MIGRATION_PEER_REJECTED'],
    [{ message: 'MIGRATION_PRIVATE_DETAIL' }, 'MIGRATION_PEER_REJECTED'],
  ] as const) {
    f.remote.refusal = { action: 'preflight', error };
    await assert.rejects(call(null, f.start), { message: '[PRECONDITION_FAILED] ' + code });
  }
  f.remote.refusal = { action: 'caps', error: { code: 'DEVICE_OFFLINE' } };
  await assert.rejects(call(null, f.start), /MIGRATION_TARGET_UNREACHABLE/);
  assert.deepEqual([f.remote.uploads, f.record()], [0, null]);
});

test('Host records a receive refusal only after an empty receipt and checks each resend', async t => {
  const f = await copyFixture(t);
  const call = f.open();
  const status = () => call(null, { action: 'status', sessionId: 'task' });
  const retry = () => call(null, { action: 'retry', sessionId: 'task' });
  f.remote.refusal = { action: 'receive', error: { message: 'MIGRATION_NO_SPACE /private' } };
  await assert.rejects(call(null, f.start), /MIGRATION_NO_SPACE$/);
  assert.equal((await status()).error, 'MIGRATION_NO_SPACE');
  assert.ok(f.record()?.peerCleanup);
  assert.equal(f.stored.size, 3);
  f.remote.refusal = { action: 'receive', error: { message: 'private detail' } };
  await assert.rejects(retry(), /MIGRATION_PEER_REJECTED$/);
  assert.equal((await status()).error, 'MIGRATION_PEER_REJECTED');
  f.remote.refusal = { action: 'receive', error: { message: 'MIGRATION_NO_SPACE' }, stage: 'active' };
  assert.equal((await retry()).stage, 'complete');
  assert.deepEqual([f.record()?.error, f.stored.size, f.remote.uploads], [undefined, 0, 3]);
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 3);
});

for (const stage of ['receiving', 'unavailable'] as const) {
  test('Host keeps the outcome uncertain after a receive refusal when the receipt is ' + stage, async t => {
    const f = await copyFixture(t);
    f.remote.refusal = { action: 'receive', error: { message: 'MIGRATION_NO_SPACE' }, stage };
    await assert.rejects(f.open()(null, f.start), /MIGRATION_OUTCOME_UNKNOWN$/);
    assert.equal(f.record()?.error, undefined);
    assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
    assert.ok(f.record()?.peerCleanup);
  });
}

test('Host cancels a refused move without resending or leaving a stale refusal', async t => {
  const f = await copyFixture(t);
  f.remote.plan = { peerCopy: 1, peerMove: 1 };
  f.remote.refusal = { action: 'receive', error: { message: 'MIGRATION_NO_SPACE' } };
  const call = f.open();
  await assert.rejects(call(null, { ...f.start, move: { autoContinue: false } }), /MIGRATION_NO_SPACE$/);
  const status = await call(null, { action: 'status', sessionId: 'task' });
  assert.deepEqual([status.moving, status.error, status.cancellable], [true, 'MIGRATION_NO_SPACE', true]);
  const result = await call(null, { action: 'cancel', sessionId: 'task' });
  assert.deepEqual([result.stage, result.error, f.record()?.error, f.stored.size], ['cancelled', undefined, undefined, 0]);
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
  assert.equal(f.remote.cancelled, true);
});

test('Host reports a lost connection during attachment upload without exposing link details', async t => {
  const f = await copyFixture(t);
  f.remote.onUpload = () => { throw Object.assign(new Error('private link details'), { code: 'LINK_NOT_OPEN' }); };
  await assert.rejects(f.open()(null, f.start), { message: '[PRECONDITION_FAILED] MIGRATION_TARGET_UNREACHABLE' });
  assert.equal(f.remote.calls.includes('receive'), false);
});

test('Host refuses every unsupported copy before writing a record or uploading a byte', async t => {
  const f = await copyFixture(t);
  const call = f.open();
  const refused = async (device: string | null, request: object, pattern = /MIGRATION_UNSUPPORTED/) =>
    assert.rejects(call(device, request), pattern);
  await refused(null, { ...f.start, targetProject: f.project }, /MIGRATION_TARGET_UNKNOWN/);
  f.remote.projects = [f.project];
  f.remote.plan = { peerCopy: 1, peerMove: 1 };
  await refused(null, { ...f.start, targetProject: f.project });
  assert.deepEqual([f.remote.received, f.remote.uploads, f.remote.calls.at(-1), f.record()], [undefined, 0, 'preflight', null]);
  f.remote.projects = [];
  f.remote.plan = {};
  f.remote.calls.length = 0;
  await refused(null, { ...f.start, targetDeviceId: 'self' });
  await refused(null, { action: 'move-project', sessionId: 'task', workingDir: null });
  await refused('peer', { action: 'estimate', sessionId: 'task' });
  await refused('peer', f.start);
  f.remote.providers = [];
  await refused(null, f.start);
  f.remote.providers = [f.providerId];
  f.raw.prepare("UPDATE messages SET content = ? WHERE session_id = 'task'").run(JSON.stringify('see cindy-media://blob/abc'));
  await refused(null, f.start);
  f.raw.prepare("UPDATE messages SET content = ? WHERE session_id = 'task'").run(JSON.stringify('hello'));
  f.raw.prepare("UPDATE sessions SET agent_kind = 'cc' WHERE id = 'task'").run();
  await refused(null, f.start);
  f.raw.prepare("UPDATE sessions SET agent_kind = 'acp', orca_role = 'lead' WHERE id = 'task'").run();
  await refused(null, f.start);
  f.raw.prepare("UPDATE sessions SET orca_role = NULL WHERE id = 'task'").run();
  await fs.mkdir(path.join(f.project, '.git'));
  await refused(null, f.start, /UNSUPPORTED/);
  await fs.rmdir(path.join(f.project, '.git'));
  f.busy.add('task');
  await refused(null, f.start, /MIGRATION_TASK_RUNNING/);
  assert.equal(f.remote.uploads, 0);
  assert.equal(f.remote.calls.includes('preflight'), false);
  assert.equal(f.record(), null);
  f.busy.delete('task');
  assert.equal((await call(null, f.start)).stage, 'complete');
});

async function pauseUpload(t: TestContext, move: boolean, stopAt: number) {
  const f = await copyFixture(t);
  f.remote.plan = { peerCopy: 1, peerMove: 1 };
  const paused = Promise.withResolvers<AbortSignal>();
  const resume = Promise.withResolvers<void>();
  f.remote.onUpload = signal => {
    if (f.remote.uploads !== stopAt) return;
    signal.addEventListener('abort', () => resume.resolve(), { once: true });
    paused.resolve(signal);
    return resume.promise;
  };
  setSessionRouteLockImplementation((id, work, stage, signal) => {
    if (f.remote.uploads === stopAt) resume.resolve();
    return withSendToSessionLock(id, work, stage, signal);
  });
  t.after(() => setSessionRouteLockImplementation(null));
  const request = { ...f.start, ...(move && { move: { autoContinue: false } }) };
  const sending = f.open()(null, request);
  const signal = await Promise.race([paused.promise, sending.then(() => assert.fail('upload did not pause'))]);
  return { f, request, signal, sending, resume };
}

for (const move of [false, true]) {
  test('Host cancels an in-flight ' + (move ? 'move' : 'copy') + ' before the peer can import it', async t => {
    const stopAt = move ? 2 : 1;
    const { f, signal, sending, resume } = await pauseUpload(t, move, stopAt);
    const call = f.open();
    try {
      const status = await call(null, { action: 'status', sessionId: 'task' }) as LiveStatus;
      assert.equal(status.cancellable, true);
      assert.equal(status.running, true);
      assert.equal(status.progress?.phase, 'sending');
      await assert.rejects(f.open()(null, { action: 'cancel', sessionId: 'task' }), /MIGRATION_ACCESS_REVOKED/);
      assert.equal(signal.aborted, false);
      const cleanup: unknown[] = [];
      f.remote.onInvoke = async action => {
        if (action !== 'receipt') return;
        const view = await call(null, { action: 'status', sessionId: 'task' });
        cleanup.push([view.running, view.cancelling, view.cancellable, view.progress]);
      };
      const cancel = call(null, { action: 'cancel', sessionId: 'task' });
      const [sent, cancelled] = await Promise.all([sending, cancel]);
      assert.equal(signal.aborted, true);
      assert.deepEqual([sent.stage, cancelled.stage, f.record()?.stage], ['cancelled', 'cancelled', 'cancelled']);
      assert.equal(cancelled.targetSessionId, status.targetSessionId);
      assert.deepEqual(cleanup, move ? [[true, true, undefined, undefined]] : []);
      assert.deepEqual(await call(null, { action: 'status', sessionId: 'task' }), cancelled);
      assert.deepEqual([f.remote.uploads, f.remote.received, f.stored.size], [stopAt, undefined, 0]);
      assert.equal(f.record()?.finalized, undefined);
      if (move) assert.deepEqual(f.remote.calls.slice(-3), ['receipt', 'cancel-receive', 'discard']);
    } finally {
      resume.resolve();
      await sending.catch(() => {});
    }
  });
}

for (const [mode, timeout, held] of [
  ['copy', 'receipt', false], ['move', 'cancel-receive', false], ['move', 'receipt', true],
] as const) {
  const outcome = held ? 'preserves the pending record while held' : 'cancels the upload locally and allows a fresh start';
  test('Host ' + outcome + ' when ' + timeout + ' times out during ' + mode + ' cancellation', async t => {
    const { f, request, signal, sending, resume } = await pauseUpload(t, mode === 'move', 2);
    f.remote.onInvoke = action => {
      if (action !== timeout) return;
      if (held) f.hold();
      throw Object.assign(new Error('peer timed out'), { code: 'INVOKE_TIMEOUT' });
    };
    try {
      const pending = f.record()!;
      assert.equal(Array.isArray(pending.peerCleanup?.files), true);
      const call = f.open();
      assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
      const cancel = call(null, { action: 'cancel', sessionId: 'task' });
      if (held) {
        await Promise.all([assert.rejects(sending), assert.rejects(cancel)]);
        assert.deepEqual(f.record(), pending);
      } else {
        const [sent, cancelled] = await Promise.all([sending, cancel]);
        assert.deepEqual([sent.stage, cancelled.stage, f.record()?.stage], ['cancelled', 'cancelled', 'cancelled']);
        assert.equal(f.record()?.peerCleanup, undefined);
      }
      assert.equal(signal.aborted, true);
      assert.equal(f.remote.calls.at(-1), timeout);
      assert.equal(f.remote.calls.includes('receive'), false);
      assert.equal(f.stored.size, 1);
      if (held) return;
      f.remote.onInvoke = undefined;
      assert.equal((await f.open()(null, request)).stage, 'complete');
    } finally {
      resume.resolve();
      await sending.catch(() => {});
    }
  });
}

test('Host never interrupts a receive already dispatched when cancellation arrives', async t => {
  const f = await copyFixture(t);
  const received = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  f.remote.onReceive = () => {
    received.resolve();
    return reply.promise;
  };
  setSessionRouteLockImplementation((id, work, stage, signal) => {
    if (f.remote.received) reply.resolve();
    return withSendToSessionLock(id, work, stage, signal);
  });
  t.after(() => setSessionRouteLockImplementation(null));
  const sending = f.open()(null, f.start);
  try {
    await Promise.race([received.promise, sending.then(() => assert.fail('receive did not pause'))]);
    const call = f.open();
    await call(null, { action: 'status', sessionId: 'task' });
    await assert.rejects(call(null, { action: 'cancel', sessionId: 'task' }), /MIGRATION_CANNOT_CANCEL/);
    assert.equal((await sending).stage, 'complete');
    assert.deepEqual([f.record()?.stage, f.remote.cancelled, f.stored.size], ['complete', false, 0]);
  } finally {
    reply.resolve();
    await sending.catch(() => {});
  }
});

test('Host cancels an interrupted upload by tombstoning the peer and discarding every issued part', async t => {
  const f = await copyFixture(t);
  f.remote.failAfterFinish = 2;
  await assert.rejects(f.open()(null, f.start), /MIGRATION_TRANSFER_FAILED/);
  const pending = f.record()!;
  assert.deepEqual(Array.isArray(pending.peerCleanup?.files) && pending.peerCleanup.files.length, 2);
  assert.equal(f.stored.size, 2);
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  assert.equal((await call(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
  assert.deepEqual(f.remote.calls.slice(-4), ['receipt', 'cancel-receive', 'discard', 'discard']);
  assert.equal(f.remote.cancelled, true);
  assert.equal(f.stored.size, 0);
  assert.equal(f.record()!.stage, 'cancelled');
});

type LiveStatus = Partial<TaskMigrationView>;

test('Host reports live phase, bytes and speed across every uploaded part, then drops them once the copy settles', async t => {
  const f = await copyFixture(t);
  await fs.writeFile(path.join(f.project, 'large.bin'), randomBytes(5 * 1024 ** 2));
  const watch = f.open();
  const status = () => watch(null, { action: 'status', sessionId: 'task' }) as Promise<LiveStatus>;
  let sent = 0;
  const totals = new Set<number>();
  const sending = async (bytes: number) => {
    const view = await status();
    assert.deepEqual([view.stage, view.running, view.cancellable, view.progress?.phase], ['transferring', true, true, 'sending']);
    assert.equal(view.progress!.sentBytes, bytes);
    assert.equal(view.progress!.bytesPerSecond > 0, bytes > 0);
    totals.add(view.progress!.totalBytes);
  };
  f.remote.onUpload = async (_signal, size, progress) => {
    await sending(sent);
    progress(Math.floor(size / 2));
    await sending(sent + Math.floor(size / 2));
    progress(1);
    await sending(sent + Math.floor(size / 2));
    progress(size * 2);
    sent += size;
    await sending(sent);
  };
  const finishing: LiveStatus[] = [];
  f.remote.onInvoke = async action => { if (action === 'receive' || action === 'receipt') finishing.push(await status()); };
  const result = await f.open()(null, f.start);
  assert.equal(result.stage, 'complete');
  assert.equal(f.remote.uploads, 4);
  assert.deepEqual([...totals], [sent]);
  assert.deepEqual(finishing.map(view => [view.running, view.cancellable, view.progress]), Array(2).fill(
    [true, undefined, { phase: 'finishing', sentBytes: sent, totalBytes: sent, bytesPerSecond: 0 }]));
  assert.deepEqual(await status(), result);
});

test('Host reports a new copy instead of the finished one it replaces, and drops live progress when it fails', async t => {
  const f = await copyFixture(t);
  const first = await f.open()(null, f.start);
  const watch = f.open();
  const status = () => watch(null, { action: 'status', sessionId: 'task' }) as Promise<LiveStatus>;
  let during: Awaited<ReturnType<typeof status>> | undefined;
  f.remote.onUpload = async () => { during = await status(); throw new Error('MIGRATION_TRANSFER_FAILED'); };
  await assert.rejects(f.open()(null, f.start), /MIGRATION_TRANSFER_FAILED/);
  assert.deepEqual([during?.stage, during?.running, during?.progress?.sentBytes], ['transferring', true, 0]);
  assert.notEqual(during?.targetSessionId, first.targetSessionId);
  assert.deepEqual(await status(), first);
});

test('Host offers a cancel between settlement attempts and hides it during retry and cancellation', async t => {
  const f = await copyFixture(t);
  f.remote.dropReceive = true;
  await assert.rejects(f.open()(null, f.start), /MIGRATION_TARGET_UNREACHABLE/);
  const watch = f.open();
  const seen: unknown[] = [];
  const see = async () => {
    const { stage, running, cancelling, cancellable, progress } = await watch(null, { action: 'status', sessionId: 'task' });
    seen.push([stage, running, cancelling, cancellable, progress]);
  };
  const idle = ['transferring', undefined, undefined, true, undefined];
  f.remote.onInvoke = action => action === 'receipt' ? see() : undefined;
  const call = f.open();
  for (const action of ['retry', 'cancel']) {
    await see();
    await call(null, { action: 'status', sessionId: 'task' });
    const settled = call(null, { action, sessionId: 'task' });
    if (action === 'retry') await assert.rejects(settled, /MIGRATION_TARGET_UNREACHABLE/);
    else assert.equal((await settled).stage, 'cancelled');
  }
  assert.deepEqual(seen, [
    idle, ['transferring', true, undefined, undefined, undefined], idle, ['transferring', undefined, true, undefined, undefined],
  ]);
});

test('Host cancels a copy locally once its peer cannot be reached, but never while the profile is held', async t => {
  const f = await copyFixture(t);
  f.remote.failAfterFinish = 2;
  await assert.rejects(f.open()(null, f.start), /MIGRATION_TRANSFER_FAILED/);
  const pending = f.record()!;
  f.remote.revoked = true;
  const held = f.open();
  assert.equal((await held(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  f.hold();
  await assert.rejects(held(null, { action: 'cancel', sessionId: 'task' }));
  assert.deepEqual(f.record(), pending);
  f.state.held = false;
  await assert.rejects(f.open()(null, { action: 'retry', sessionId: 'task' }));
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  await assert.rejects(call(null, { action: 'retry', sessionId: 'task' }), /ACCESS_REVOKED/);
  assert.deepEqual(f.record(), pending);
  const cancel = f.open();
  assert.equal((await cancel(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  assert.equal((await cancel(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
  assert.equal(f.record()!.stage, 'cancelled');
  assert.equal(f.record()!.peerCleanup, undefined);
  assert.equal(f.remote.calls.includes('cancel-receive'), false);
  assert.equal(f.stored.size, 2);
  f.remote.revoked = false;
  f.remote.failAfterFinish = 0;
  assert.equal((await f.open()(null, f.start)).stage, 'complete');
});

test('Host finishes copies to a peer without verified discard and leaves its parts to peer expiry', async t => {
  const f = await copyFixture(t);
  f.remote.verifiedDiscard = false;
  assert.equal((await f.open()(null, f.start)).stage, 'complete');
  assert.equal(f.record()!.stage, 'complete');
  assert.equal(f.record()!.peerCleanup, undefined);
  assert.deepEqual(f.remote.calls.slice(-2), ['receipt', 'discard']);
  assert.equal(f.stored.size, 3);
  f.stored.clear();
  f.remote.received = undefined;
  f.remote.failAfterFinish = f.remote.uploads + 2;
  await assert.rejects(f.open()(null, f.start), /MIGRATION_TRANSFER_FAILED/);
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  assert.equal((await call(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
  assert.deepEqual(f.remote.calls.slice(-3), ['receipt', 'cancel-receive', 'discard']);
  assert.equal(f.record()!.stage, 'cancelled');
  assert.equal(f.record()!.peerCleanup, undefined);
  f.remote.failAfterFinish = 0;
  f.remote.cancelled = false;
  assert.equal((await f.open()(null, f.start)).stage, 'complete');
});

test('Host sizes a copy by the task it captures, so a small memory budget refuses only copies that would not fit', async t => {
  const f = await copyFixture(t);
  f.pinMemory(40 * 1024 ** 2);
  assert.equal((await f.open()(null, f.start)).stage, 'complete');
  assert.equal(f.record()!.stage, 'complete');
  const uploads = f.remote.uploads;
  f.session('other');
  f.pinMemory(256);
  await assert.rejects(f.open()(null, { ...f.start, sessionId: 'other' }), /MIGRATION_NO_MEMORY/);
  assert.equal(f.remote.uploads, uploads);
});

test('Host keeps its peer cleanup progress when a relay policy blocks discard on a peer that still holds the parts', async t => {
  const f = await copyFixture(t);
  f.remote.discardBlocked = true;
  await assert.rejects(f.open()(null, f.start), /^Error: \[PRECONDITION_FAILED\] MIGRATION_RELAY_BLOCKED$/);
  const pending = f.record()!;
  assert.equal(pending.stage, 'transferring');
  assert.deepEqual([(pending.peerCleanup as { next?: number }).next, (pending.peerCleanup as { outcome?: string }).outcome], [0, 'complete']);
  assert.equal(f.stored.size, 3);
  f.remote.discardBlocked = false;
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  assert.equal((await call(null, { action: 'retry', sessionId: 'task' })).stage, 'complete');
  assert.equal(f.record()!.peerCleanup, undefined);
  assert.equal(f.stored.size, 0);
});

for (const event of ['hold', 'revoke', 'owner'] as const) {
  test('Host stops a copy on ' + event + ' before the next upload and leaves no record', async t => {
    const f = await copyFixture(t);
    f.remote.onUpload = () => {
      if (event === 'hold') f.hold();
      if (event === 'revoke') f.remote.revoked = true;
      if (event === 'owner') f.state.pending = true;
    };
    await assert.rejects(f.open()(null, f.start));
    assert.equal(f.remote.uploads, 1);
    assert.equal(f.remote.calls.includes('receive'), false);
    f.remote.onUpload = undefined;
    f.remote.revoked = false;
    f.state.held = false;
    f.state.pending = false;
    assert.equal(f.record(), null);
    assert.equal((await f.open()(null, f.start)).stage, 'complete');
  });
}

test('Host moves an idle ACP task into a real peer Host that resumes it on arrival, then closes the source once', { timeout: 120000 }, async t => {
  const f = await liveCopy(t, 'arrival');
  f.maker.getSession = id => id === 'task' ? { id, isTurnRunning: () => false } : undefined;
  f.raw.prepare("UPDATE sessions SET permission_mode = 'bypassPermissions', plan_mode_enabled = 1 WHERE id = 'task'").run();
  const call = f.open();
  const result = await call(null, { ...f.start, move: { autoContinue: true } });
  const id = result.targetSessionId as string;
  assert.deepEqual(result, { supported: true, deviceId: 'self', stage: 'complete', targetDeviceId: 'peer', targetSessionId: id, moving: true });
  assert.deepEqual(f.relay.actions.filter(action => action !== 'caps'), ['preflight', 'receive', 'receipt']);
  const peer = await f.ask('inspect', id);
  assert.deepEqual([peer.stage, peer.move], ['active', { autoContinue: true, divided: true, continued: true }]);
  assert.match(peer.prompt ?? '', /^This task was just moved from another computer/);
  assert.deepEqual([peer.modes, peer.dispatched], [{ permissionMode: 'ask', planMode: 0 }, { permissionMode: 'ask', planMode: false }]);
  assert.deepEqual(peer.rows.map(row => row.id), [id]);
  const clients = JSON.parse(peer.rows[0].clients) as string[];
  assert.ok(clients.includes('task-move:' + id + ':in'));
  assert.ok(clients.includes('task-move-continue:' + id));
  assert.equal(peer.sent.length, 1);
  assert.match(peer.sent[0], /This task was just moved from another computer to this computer \("Peer Host"\)/);
  const saved = f.record()!;
  assert.deepEqual([saved.stage, saved.finalized, saved.peerCleanup], ['complete', true, undefined]);
  const out = f.raw.prepare("SELECT agent_meta AS meta FROM messages WHERE session_id = 'task' AND client_id = ?").all('task-move:' + id + ':out');
  assert.deepEqual(out, [{ meta: JSON.stringify({ taskMove: { direction: 'out', from: '', to: '' } }) }]);
  assert.deepEqual(await f.open()(null, { action: 'status', sessionId: 'task' }), result);
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }), /MIGRATION_TASK_MOVED/);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
  assert.equal((await f.ask('inspect', id)).sent.length, 1);
});

test('Host recovers a lost arrival receipt from a real peer Host without importing or resuming twice', { timeout: 120000 }, async t => {
  const f = await liveCopy(t, 'arrival');
  f.relay.onResult = action => {
    if (action !== 'receipt') return 'forward';
    f.relay.onResult = undefined;
    f.relay.devices.get('self')?.terminate();
    return 'drop';
  };
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }));
  const pending = f.record()!;
  assert.deepEqual([pending.stage, pending.finalized], ['transferring', undefined]);
  const id = pending.targetSessionId as string;
  assert.equal(f.raw.prepare("SELECT client_id FROM messages WHERE session_id = 'task' AND client_id LIKE 'task-move:%'").all().length, 0);
  const arrived = await f.ask('inspect', id);
  assert.deepEqual([arrived.move?.continued, arrived.sent.length], [true, 1]);
  await f.ask('tamper', id);
  await fs.writeFile(path.join(f.project, 'note.md'), 'edited after the peer imported it');
  await until(() => f.relay.devices.has('self'), 'source reconnect');
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  const settled = await call(null, { action: 'retry', sessionId: 'task' });
  assert.deepEqual([settled.stage, settled.moving], ['complete', true]);
  assert.equal(f.record()!.finalized, true);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
  const peer = await f.ask('inspect', id);
  assert.deepEqual([peer.rows.length, peer.sent.length], [1, 1]);
  assert.equal(f.raw.prepare("SELECT client_id FROM messages WHERE session_id = 'task' AND client_id LIKE 'task-move:%'").all().length, 1);
});

test('Host retries an interrupted arrival on a real peer Host until the continuation is queued exactly once', { timeout: 120000 }, async t => {
  const f = await liveCopy(t, 'arrival');
  const retry = async () => {
    const call = f.open();
    assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
    return call(null, { action: 'retry', sessionId: 'task' });
  };
  await f.ask('fail-before');
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }));
  const id = f.record()!.targetSessionId as string;
  const accepted = await f.ask('inspect', id);
  assert.deepEqual([accepted.stage, accepted.move?.continued, accepted.sent], ['active', undefined, []]);
  const prompt = accepted.prompt ?? assert.fail('prompt was not journaled before queueing');
  assert.equal(f.record()!.finalized, undefined);
  await f.ask('fail-after');
  await assert.rejects(retry());
  const queued = await f.ask('inspect', id);
  assert.deepEqual([queued.move?.continued, queued.sent.length, queued.prompt], [undefined, 1, prompt]);
  const settled = await retry();
  assert.deepEqual([settled.stage, f.record()!.finalized], ['complete', true]);
  const peer = await f.ask('inspect', id);
  assert.deepEqual([peer.move?.continued, peer.sent.length], [true, 1]);
  assert.equal((JSON.parse(peer.rows[0].clients) as string[]).filter(client => client === 'task-move-continue:' + id).length, 1);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host moves without resuming to a real peer Host that cannot resume, and refuses an auto-continue move before uploading', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }), /MIGRATION_UNSUPPORTED/);
  assert.equal(f.record(), null);
  assert.deepEqual(f.relay.actions.filter(action => action !== 'caps'), ['preflight']);
  assert.deepEqual((await f.ask('inspect')).rows, []);
  const result = await f.open()(null, { ...f.start, move: { autoContinue: false } });
  assert.equal(result.stage, 'complete');
  const peer = await f.ask('inspect', result.targetSessionId as string);
  assert.deepEqual([peer.stage, peer.move, peer.sent], ['active', { autoContinue: false, divided: true }, []]);
  assert.ok((JSON.parse(peer.rows[0].clients) as string[]).includes('task-move:' + result.targetSessionId + ':in'));
  assert.equal(f.record()!.finalized, true);
});

type PeerBindings = {
  schedules: Array<{ id: string; name: string; status: string; target: string; workingDir: string | null; nextFireAt: number | null }>;
  goals: Array<{ sessionId: string; status: string; reason: string | null; objective: string }>;
  log: string[];
};

async function boundMove(context: TestContext, mode = 'bound') {
  const f = await liveCopy(context, mode);
  const owners = f.bindings ?? assert.fail('source has no binding owners');
  const seeded = await owners.seed('task');
  const local = () => ({
    schedules: (f.raw.prepare("SELECT name, status FROM schedules WHERE target_session_id = 'task' ORDER BY name").all() as
      Array<{ name: string; status: string }>).map(row => row.name + ':' + row.status),
    goal: f.raw.prepare("SELECT status, last_reason AS reason, objective FROM session_goals WHERE session_id = 'task'").get(),
  });
  const peer = async () => await f.ask('bindings') as unknown as PeerBindings;
  const loseReceipt = () => {
    f.relay.onResult = action => {
      if (action !== 'receipt') return 'forward';
      f.relay.onResult = undefined;
      f.relay.devices.get('self')?.terminate();
      return 'drop';
    };
  };
  const retry = async () => {
    await until(() => f.relay.devices.has('self'), 'source reconnect');
    const call = f.open();
    assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
    return call(null, { action: 'retry', sessionId: 'task' });
  };
  const untouched = ['Idle:paused', 'Once:active', 'Weekly:active'];
  return { ...f, owners, seeded, local, peer, loseReceipt, retry, untouched };
}

const shown = (bindings: unknown) => (bindings as Array<{ kind: string; name?: string; moves?: true }>)
  .map(binding => (binding.name ?? binding.kind) + (binding.moves ? '' : ':stays')).sort();

test('Host moves a task with its schedules and Goal into a real peer Host and removes or pauses them here only after the peer restored them', { timeout: 120000 }, async t => {
  const f = await boundMove(t, 'bound+arrival');
  f.maker.getSession = id => id === 'task' ? { id, isTurnRunning: () => false } : undefined;
  const info = (await f.open()(null, { action: 'move-info', sessionId: 'task' })).moveInfo as { bindings: unknown; blocked?: string };
  assert.deepEqual([shown(info.bindings), info.blocked], [['Idle', 'Once', 'Weekly', 'goal'], undefined]);
  f.loseReceipt();
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }));
  const pending = f.record()!;
  const id = pending.targetSessionId as string;
  assert.deepEqual([pending.stage, pending.finalized, pending.restoredBindings], ['transferring', undefined, undefined]);
  assert.deepEqual(f.local(), { schedules: f.untouched, goal: { status: 'active', reason: null, objective: 'ship it' } });
  const arrived = await f.peer();
  assert.deepEqual(arrived.schedules.map(row => [row.name, row.status, row.target]),
    [['Idle', 'paused', id], ['Once', 'active', id], ['Weekly', 'active', id]]);
  assert.equal(arrived.schedules[1].nextFireAt, f.seeded.pendingFireAt);
  assert.deepEqual(arrived.goals.map(goal => [goal.sessionId, goal.objective]), [[id, 'ship it']]);
  assert.ok(arrived.log.includes('goal-resume:' + id));
  assert.equal((await f.ask('inspect', id)).move?.continued, true);
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings), settled.pausedBindings], ['complete', ['Idle', 'Once', 'Weekly', 'goal'], undefined]);
  const saved = f.record()!;
  const restored = saved.restoredBindings as { schedules: string[]; goals: string[] };
  assert.deepEqual([saved.finalized, [...restored.schedules].sort(), restored.goals],
    [true, [f.seeded.weekly, f.seeded.once, f.seeded.idle].sort(), ['task']]);
  assert.deepEqual(f.local(), { schedules: [], goal: { status: 'paused', reason: 'paused: task moved to another computer', objective: 'ship it' } });
  assert.deepEqual(await f.open()(null, { action: 'status', sessionId: 'task' }), settled);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
  assert.equal((await f.peer()).schedules.length, 3);
});

test('Host prepares a move of a running task with an active Goal after stopping its turn so the Goal continues on the peer', async t => {
  let beforeGoalStop: ((id: string) => Promise<unknown> | undefined) | undefined;
  let running!: ReturnType<typeof createArrivalQueue>;
  const peer = fakePeer();
  const host = await taskCopyHost(t, peer.link, { bindings: true, queue: (raw, lease) => {
    running = createArrivalQueue(raw, [], { profile: lease.profile, current: () => lease }, {
      beforeGoalStop: id => beforeGoalStop?.(id),
    });
    t.after(() => running.dispose());
    return running;
  } });
  host.maker.getSession = id => running.maker.getSession(id);
  const f = { ...await sourceHost(t, host), ...peer };
  f.remote.plan = { peerCopy: 1, peerMove: 1, peerArrival: 1, peerBindings: 1 };
  const owners = f.bindings ?? assert.fail('source has no binding owners');
  await owners.seed('task');
  beforeGoalStop = id => owners.goals.settle(id, () => 'pause', 'paused: stopped by user', () => {});
  await running.send('task', 'work', { agentKind: 'acp', workingDir: f.project }, {});
  assert.equal(running.isTurnRunning('task'), true);
  const call = f.open();
  const info = await call(null, { action: 'move-info', sessionId: 'task' });
  assert.deepEqual([shown((info.moveInfo as { bindings: unknown }).bindings), (info.moveInfo as { blocked?: string }).blocked],
    [['Idle', 'Once', 'Weekly', 'goal'], undefined]);
  const started = await call(null, { ...f.start, move: { autoContinue: true, whenRunning: 'stop' } });
  assert.equal(started.waitingForTurn, true);
  await until(() => f.remote.received !== undefined, 'move reaches the peer');
  await until(() => f.remote.calls.includes('receipt'), 'move settles with the peer');
  const manifest = JSON.parse(f.remote.bytes!.manifest.toString()) as {
    move?: { bindings?: { goals?: Array<{ status: string }> } };
  };
  assert.deepEqual(manifest.move?.bindings?.goals?.map(goal => goal.status), ['active']);
  assert.ok(f.bindingLog.includes('goal-pause:task'));
});

test('Host keeps a moved Goal waiting when the peer Host fails to resume it once, and finishes only after a later receipt resumes it without resending the task input', { timeout: 120000 }, async t => {
  const f = await boundMove(t, 'bound+arrival');
  f.maker.getSession = id => id === 'task' ? { id, isTurnRunning: () => false } : undefined;
  await f.ask('fail-next-goal-resume');
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }));
  const id = f.record()!.targetSessionId as string;
  const waiting = await f.ask('inspect', id);
  const first = await f.peer();
  assert.deepEqual([waiting.stage, waiting.move?.continued, first.goals.map(goal => [goal.status, goal.reason])],
    ['active', undefined, [['paused', 'paused: task moved to this computer']]]);
  assert.deepEqual(first.log.filter(entry => entry.startsWith('goal-resume')), ['goal-resume-failed:' + id]);
  assert.deepEqual(f.local(), { schedules: f.untouched, goal: { status: 'active', reason: null, objective: 'ship it' } });
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings), settled.pausedBindings], ['complete', ['Idle', 'Once', 'Weekly', 'goal'], undefined]);
  const after = await f.peer();
  const done = await f.ask('inspect', id);
  assert.deepEqual(after.log.filter(entry => entry.startsWith('goal-resume')), ['goal-resume-failed:' + id, 'goal-resume:' + id]);
  assert.notEqual(after.goals[0].reason, 'paused: task moved to this computer');
  assert.equal(done.move?.continued, true);
  const row = done.rows.find(item => item.id === id)!;
  assert.equal((JSON.parse(row.clients) as string[]).filter(client => client === 'task-move-continue:' + id).length, 1);
  assert.deepEqual(f.local(), { schedules: [], goal: { status: 'paused', reason: 'paused: task moved to another computer', objective: 'ship it' } });
  assert.equal(after.schedules.length, 3);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host finishes a move whose moved Goal could not resume once the task was removed on the peer, and does not resume that Goal there', { timeout: 120000 }, async t => {
  const f = await boundMove(t, 'bound+arrival');
  f.maker.getSession = id => id === 'task' ? { id, isTurnRunning: () => false } : undefined;
  await f.ask('fail-next-goal-resume');
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }));
  const id = f.record()!.targetSessionId as string;
  assert.equal((await f.ask('inspect', id)).move?.continued, undefined);
  await f.ask('tamper', id);
  const settled = await f.retry();
  assert.equal(settled.stage, 'complete');
  const after = await f.peer();
  assert.deepEqual([after.goals.map(goal => [goal.status, goal.reason]), after.log.filter(entry => entry.startsWith('goal-resume'))],
    [[['paused', 'paused: task moved to this computer']], ['goal-resume-failed:' + id]]);
  assert.equal((await f.ask('inspect', id)).move?.continued, true);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host keeps a moved Goal waiting while the peer Goal owner is briefly away, and leaves a Goal the user paused there in the meantime alone', { timeout: 120000 }, async t => {
  const f = await boundMove(t, 'bound+arrival');
  f.maker.getSession = id => id === 'task' ? { id, isTurnRunning: () => false } : undefined;
  await f.ask('owners-away-after-goal-import');
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: true } }));
  const id = f.record()!.targetSessionId as string;
  assert.equal((await f.ask('inspect', id)).move?.continued, undefined);
  await assert.rejects(f.retry());
  const away = await f.peer();
  assert.deepEqual([away.goals.map(goal => [goal.status, goal.reason]), away.log.filter(entry => entry.startsWith('goal-resume'))],
    [[['paused', 'paused: task moved to this computer']], []]);
  assert.deepEqual(f.local(), { schedules: f.untouched, goal: { status: 'active', reason: null, objective: 'ship it' } });
  await f.ask('pause-goal', id);
  await f.ask('release');
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings)], ['complete', ['Idle', 'Once', 'Weekly', 'goal']]);
  const after = await f.peer();
  assert.deepEqual([after.goals.map(goal => [goal.status, goal.reason]), after.log.filter(entry => entry.startsWith('goal-resume')),
    after.log.filter(entry => entry.startsWith('goal-import')).length], [[['paused', 'paused: stopped by user']], [], 1]);
  const done = await f.ask('inspect', id);
  assert.equal(done.move?.continued, true);
  assert.equal((JSON.parse(done.rows.find(item => item.id === id)!.clients) as string[]).filter(client => client === 'task-move-continue:' + id).length, 1);
  assert.deepEqual(f.local(), { schedules: [], goal: { status: 'paused', reason: 'paused: task moved to another computer', objective: 'ship it' } });
  assert.equal(after.schedules.length, 3);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host keeps schedules and a Goal changed here after the move-out mark, and never lets source changes after the peer committed block finishing', { timeout: 120000 }, async t => {
  const f = await boundMove(t);
  f.loseReceipt();
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  assert.equal((await f.peer()).schedules.length, 3);
  await f.owners.edit(f.seeded.weekly, 'Weekly edited');
  await f.owners.add('task', 'Late');
  await f.owners.editGoal('task', 'ship it later');
  await fs.writeFile(path.join(f.project, 'note.md'), 'edited after the peer imported it');
  f.raw.prepare('INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), 'task', randomUUID(), 'user', JSON.stringify('later'), 2);
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings), settled.pausedBindings], ['complete', ['Idle', 'Once'], undefined]);
  assert.deepEqual(f.local(), { schedules: ['Late:active', 'Weekly edited:active'], goal: { status: 'active', reason: null, objective: 'ship it later' } });
  assert.equal(f.record()!.finalized, true);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host moves a task with a schedule into an existing project on a real peer Host and points the schedule at the new folder', { timeout: 120000 }, async t => {
  const f = await boundMove(t);
  await f.owners.add('task', 'Here', { workspaceKind: 'project', workingDir: f.project });
  const project = (await f.ask('project')).project ?? assert.fail('no project');
  const result = await f.open()(null, { ...f.start, targetProject: project, move: { autoContinue: false } });
  assert.deepEqual([result.stage, shown(result.movedBindings)], ['complete', ['Here', 'Idle', 'Once', 'Weekly', 'goal']]);
  const id = result.targetSessionId as string;
  const { rows } = await f.ask('inspect', id);
  assert.equal(path.dirname(rows[0].workingDir), project);
  const here = (await f.peer()).schedules.find(row => row.name === 'Here') ?? assert.fail('schedule did not arrive');
  assert.deepEqual([here.target, here.workingDir], [id, rows[0].workingDir]);
  assert.deepEqual(f.local().schedules, []);
});

test('Host keeps every binding here when the source is held while it settles them, and settles them once by retry', { timeout: 120000 }, async t => {
  const f = await boundMove(t);
  const schedules = f.owners.schedules;
  const settle = schedules.settle;
  schedules.settle = (id, decide, check) => {
    schedules.settle = settle;
    f.hold();
    return settle(id, decide, check);
  };
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  assert.deepEqual([f.record()!.stage, f.record()!.finalized], ['transferring', undefined]);
  assert.deepEqual(f.local(), { schedules: f.untouched, goal: { status: 'active', reason: null, objective: 'ship it' } });
  assert.equal((await f.peer()).schedules.length, 3);
  f.state.held = false;
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings)], ['complete', ['Idle', 'Once', 'Weekly', 'goal']]);
  assert.deepEqual(f.local().schedules, []);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host leaves a move unfinished when its scheduler is briefly not ready while settling, and deletes each arrived schedule exactly once by retry', { timeout: 120000 }, async t => {
  const f = await boundMove(t);
  const schedules = f.owners.schedules;
  const settle = schedules.settle;
  let calls = 0;
  schedules.settle = (id, decide, check) => {
    if (++calls < 2) return settle(id, decide, check);
    schedules.settle = settle;
    return Promise.reject(createIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready'));
  };
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  assert.deepEqual([f.record()!.stage, f.record()!.finalized, f.record()!.movedBindings], ['transferring', undefined, undefined]);
  const removed = () => f.bindingLog.filter(entry => entry.startsWith('remove:')).sort();
  assert.equal(removed().length, 1);
  assert.equal(f.local().schedules.length, 2);
  assert.deepEqual(f.local().goal, { status: 'active', reason: null, objective: 'ship it' });
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings), settled.pausedBindings], ['complete', ['Idle', 'Once', 'Weekly', 'goal'], undefined]);
  assert.deepEqual(removed(), [f.seeded.weekly, f.seeded.once, f.seeded.idle].map(id => 'remove:' + id).sort());
  assert.deepEqual(f.local(), { schedules: [], goal: { status: 'paused', reason: 'paused: task moved to another computer', objective: 'ship it' } });
  assert.equal(f.record()!.finalized, true);
  assert.equal((await f.peer()).schedules.length, 3);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host does not pause a schedule as failed when the peer scheduler is briefly not ready, and moves it once a later receipt restores it', { timeout: 120000 }, async t => {
  const f = await boundMove(t);
  await f.ask('unready-after-first-restore');
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  const id = f.record()!.targetSessionId as string;
  const partial = await f.ask('inspect', id);
  assert.deepEqual([partial.stage, partial.move?.restored, (await f.peer()).schedules.length], ['active', undefined, 1]);
  assert.deepEqual(f.local(), { schedules: f.untouched, goal: { status: 'active', reason: null, objective: 'ship it' } });
  await f.ask('release');
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings), settled.pausedBindings], ['complete', ['Idle', 'Once', 'Weekly', 'goal'], undefined]);
  const arrived = await f.peer();
  assert.deepEqual(arrived.schedules.map(row => [row.name, row.status, row.target]),
    [['Idle', 'paused', id], ['Once', 'active', id], ['Weekly', 'active', id]]);
  assert.deepEqual(f.local().schedules, []);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host keeps every binding here while a held peer Host has not restored them, and finishes once the peer restores them by receipt', { timeout: 120000 }, async t => {
  const f = await boundMove(t, 'bound');
  await f.ask('hold-next-restore');
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  const id = f.record()!.targetSessionId as string;
  const held = await f.ask('inspect', id);
  assert.deepEqual([held.stage, held.move?.restored, (await f.peer()).schedules], ['active', undefined, []]);
  assert.deepEqual(f.local(), { schedules: f.untouched, goal: { status: 'active', reason: null, objective: 'ship it' } });
  await f.ask('release');
  const settled = await f.retry();
  assert.deepEqual([settled.stage, shown(settled.movedBindings)], ['complete', ['Idle', 'Once', 'Weekly', 'goal']]);
  assert.equal((await f.peer()).schedules.length, 3);
  assert.deepEqual(f.local().schedules, []);
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 1);
});

test('Host refuses to move bindings to peers that cannot take them before any record or upload, and refuses shared or IM-bound tasks', async t => {
  const f = await copyFixture(t, { bindings: true });
  await f.bindings!.seed('task');
  const local = () => f.raw.prepare("SELECT status FROM schedules WHERE target_session_id = 'task' UNION ALL SELECT status FROM session_goals").all();
  const before = local();
  const move = { ...f.start, move: { autoContinue: false } };
  for (const plan of [{ peerCopy: 1, peerMove: 1 }, { peerMove: 1, peerBindings: 1 }, { peerCopy: 1, peerMove: 1, peerBindings: '1' }]) {
    f.remote.plan = plan;
    await assert.rejects(f.open()(null, move), /MIGRATION_UNSUPPORTED/);
  }
  assert.deepEqual([f.remote.uploads, f.remote.calls.includes('receive'), f.record(), local()], [0, false, null, before]);
  f.remote.plan = { peerCopy: 1, peerMove: 1, peerBindings: 1 };
  f.raw.prepare("INSERT INTO im_bindings (channel, bot_context_id, user_id, target_session_id) VALUES ('im', 'bot', 'user', 'task')").run();
  const info = (await f.open()(null, { action: 'move-info', sessionId: 'task' })).moveInfo as { bindings: unknown; blocked?: string };
  assert.deepEqual([shown(info.bindings), info.blocked], [['Idle', 'Once', 'Weekly', 'goal', 'im:stays'], 'MIGRATION_TASK_BOUND']);
  await assert.rejects(f.open()(null, move), /MIGRATION_TASK_BOUND/);
  f.raw.prepare('DELETE FROM im_bindings').run();
  assert.deepEqual([f.remote.uploads, f.record()], [0, null]);
  await assert.rejects(f.open()(null, move), /MIGRATION_OUTCOME_UNKNOWN/);
  assert.deepEqual([f.record()!.stage, f.record()!.finalized, local()], ['transferring', undefined, before]);
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
});

test('Host refuses moves to peers that do not negotiate them and moves outside this scope before any record or upload', async t => {
  const f = await copyFixture(t);
  const call = f.open();
  const caps = await call(null, { action: 'caps' });
  assert.equal(caps.taskMove, true);
  assert.equal((await call('peer', { action: 'caps' })).taskMove, true);
  assert.equal('peerMove' in await call('peer', { action: 'caps' }), false);
  f.remote.peerMove = undefined;
  assert.equal('taskMove' in await call('peer', { action: 'caps' }), false);
  for (const invalidPeerMove of [false, true, '1', 2]) {
    f.remote.peerMove = invalidPeerMove;
    assert.equal('taskMove' in await call('peer', { action: 'caps' }), false);
  }
  f.remote.peerMove = 1;
  f.remote.taskMove = undefined;
  assert.equal('taskMove' in await call('peer', { action: 'caps' }), false);
  for (const nonTrue of [false, 1, 'true']) {
    f.remote.taskMove = nonTrue;
    assert.equal('taskMove' in await call('peer', { action: 'caps' }), false);
  }
  f.remote.taskMove = true;
  const move = (extra: object = {}, autoContinue = true) => ({ ...f.start, move: { autoContinue }, ...extra });
  const refused = async (request: object, pattern = /MIGRATION_UNSUPPORTED/) => assert.rejects(f.open()(null, request), pattern);
  for (const plan of [{}, { peerCopy: 1 }, { peerCopy: 1, peerMove: 1 }, { peerMove: 1, peerArrival: 1 }, { peerCopy: '1', peerMove: 1, peerArrival: 1 }]) {
    f.remote.plan = plan;
    await refused(move());
  }
  f.remote.plan = { peerMove: 1 };
  await refused(move({}, false));
  assert.equal(f.remote.calls.filter(action => action === 'preflight').length, 6);
  assert.deepEqual([f.remote.uploads, f.remote.calls.includes('receive'), f.record()], [0, false, null]);
  f.remote.calls.length = 0;
  f.remote.plan = { peerCopy: 1, peerMove: 1, peerArrival: 1 };
  await refused({ ...f.start, move: { autoContinue: true, whenRunning: 'wait' } }, /MIGRATION_ACCESS_REVOKED/);
  await refused({ ...f.start, move: { autoContinue: false, whenRunning: 'stop' } }, /MIGRATION_ACCESS_REVOKED/);
  await refused(move({ targetProject: f.project }), /MIGRATION_TARGET_UNKNOWN/);
  f.raw.prepare("INSERT INTO schedules (id, target_session_id, status) VALUES ('schedule', 'task', 'paused')").run();
  assert.deepEqual((await f.open()(null, { action: 'move-info', sessionId: 'task' })).moveInfo,
    { running: false, bindings: [{ kind: 'schedule', moves: true }], blocked: 'MIGRATION_TASK_BOUND' });
  await refused(move(), /MIGRATION_TASK_BOUND/);
  f.raw.prepare("UPDATE schedules SET status = 'expired'").run();
  f.raw.prepare("INSERT INTO session_goals (session_id, status) VALUES ('task', 'active')").run();
  await refused(move(), /MIGRATION_TASK_BOUND/);
  f.raw.prepare("UPDATE session_goals SET status = 'complete'").run();
  f.raw.prepare("UPDATE messages SET content = ? WHERE session_id = 'task'").run(JSON.stringify('see cindy-media://blob/abc'));
  await refused(move());
  f.raw.prepare("UPDATE messages SET content = ? WHERE session_id = 'task'").run(JSON.stringify('hello'));
  await fs.mkdir(path.join(f.project, '.git'));
  await refused(move(), /UNSUPPORTED/);
  await fs.rmdir(path.join(f.project, '.git'));
  f.raw.prepare("UPDATE sessions SET orca_role = 'lead' WHERE id = 'task'").run();
  await refused(move());
  f.raw.prepare("UPDATE sessions SET orca_role = NULL, agent_kind = 'cc' WHERE id = 'task'").run();
  await refused(move());
  f.raw.prepare("UPDATE sessions SET agent_kind = 'acp' WHERE id = 'task'").run();
  f.busy.add('task');
  assert.deepEqual((await f.open()(null, { action: 'move-info', sessionId: 'task' })).moveInfo,
    { running: true, bindings: [], blocked: 'MIGRATION_TASK_RUNNING' });
  await refused(move(), /MIGRATION_TASK_RUNNING/);
  f.busy.delete('task');
  assert.deepEqual([f.remote.uploads, f.remote.calls.includes('preflight'), f.record()], [0, false, null]);
  assert.deepEqual((await f.open()(null, { action: 'move-info', sessionId: 'task' })).moveInfo, { running: false, bindings: [] });
});

test('Host omits taskMove from local caps while task link is unavailable', async t => {
  const unready = await sourceHost(t, await taskCopyHost(t, {}, { taskLink: () => null }));
  const caps = await unready.open()(null, { action: 'caps' });
  assert.deepEqual(caps, { supported: true, deviceId: 'self', copyEstimate: true });
});

async function interruptedMove(t: TestContext) {
  const f = await copyFixture(t);
  f.remote.plan = { peerCopy: 1, peerMove: 1 };
  f.remote.dropReceive = true;
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  assert.equal(f.record()!.stage, 'transferring');
  assert.equal(f.remote.received, undefined);
  f.remote.dropReceive = false;
  const retry = async () => {
    const call = f.open();
    await call(null, { action: 'status', sessionId: 'task' });
    return call(null, { action: 'retry', sessionId: 'task' });
  };
  return { ...f, retry };
}

for (const action of ['receipt', 'cancel-receive'] as const) {
  test('Host reports maintenance when the peer refuses ' + action + ' and keeps the move cancellable', async t => {
    const f = await interruptedMove(t);
    const pending = f.record()!;
    assert.equal(pending.targetProject, null);
    const call = f.open();
    const status = () => call(null, { action: 'status', sessionId: 'task' });
    const cancel = () => call(null, { action: 'cancel', sessionId: 'task' });
    f.remote.refusal = { action, error: { message: 'Error: MIGRATION_HOST_NOT_READY: private detail' } };
    assert.equal((await status()).cancellable, true);
    await assert.rejects(cancel(), { message: '[PRECONDITION_FAILED] MIGRATION_HOST_NOT_READY' });
    assert.equal(f.remote.calls.at(-1), action);
    assert.deepEqual(f.record(), pending);
    assert.equal(f.remote.cancelled, false);
    assert.equal(f.stored.size, 3);
    f.remote.refusal = { action, error: { message: 'private detail' } };
    assert.equal((await status()).cancellable, true);
    await assert.rejects(cancel(), { message: '[PRECONDITION_FAILED] MIGRATION_OUTCOME_UNKNOWN' });
    assert.deepEqual(f.record(), pending);
    f.remote.refusal = undefined;
    assert.equal((await status()).cancellable, true);
    assert.equal((await cancel()).stage, 'cancelled');
    assert.equal(f.stored.size, 0);
    assert.equal(f.remote.calls.filter(item => item === 'receive').length, 1);
  });
}

test('Host rechecks bindings before resending an interrupted move, and resends only once they are gone', async t => {
  const f = await interruptedMove(t);
  f.raw.prepare("INSERT INTO schedules (id, target_session_id, status) VALUES ('schedule', 'task', 'paused')").run();
  await assert.rejects(f.retry(), /MIGRATION_TASK_BOUND/);
  assert.equal(f.remote.received, undefined);
  assert.equal(f.record()!.stage, 'transferring');
  f.raw.prepare("UPDATE schedules SET status = 'expired'").run();
  f.raw.prepare("INSERT INTO session_goals (session_id, status) VALUES ('task', 'active')").run();
  await assert.rejects(f.retry(), /MIGRATION_TASK_BOUND/);
  assert.equal(f.remote.received, undefined);
  f.raw.prepare("UPDATE session_goals SET status = 'complete'").run();
  assert.equal((await f.retry()).stage, 'complete');
  assert.equal(f.remote.calls.filter(call => call === 'receive').length, 2);
  assert.equal(f.record()!.finalized, true);
});

test('Host keeps an interrupted move here when its source changed before the receive was resent', async t => {
  const f = await interruptedMove(t);
  f.raw.prepare('INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), 'task', randomUUID(), 'user', JSON.stringify('later'), 2);
  await assert.rejects(f.retry(), /MIGRATION_WORKSPACE_CHANGED/);
  assert.equal(f.remote.received, undefined);
  const call = f.open();
  await call(null, { action: 'status', sessionId: 'task' });
  assert.equal((await call(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
  assert.equal(f.remote.received, undefined);
  assert.equal(f.record()!.finalized, undefined);
  assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = 'task' AND client_id LIKE 'task-move:%'").get() as { n: number }).n, 0);
});

function bindDuringScan(t: TestContext, f: { client: { queryOne: (...args: never[]) => unknown }; raw: { prepare(sql: string): { run(...args: unknown[]): unknown } } }, from: number) {
  const original = f.client.queryOne.bind(f.client) as (sql: string, params?: unknown[]) => Promise<unknown>;
  let scans = 0;
  t.mock.method(f.client, 'queryOne', async (sql: string, params?: unknown[]) => {
    if (sql.includes('sum(length(CAST(content AS blob))') && ++scans >= from)
      f.raw.prepare("INSERT OR IGNORE INTO schedules (id, target_session_id, status) VALUES ('late', 'task', 'active')").run();
    return original(sql, params);
  });
  return () => scans;
}

test('Host checks bindings after scanning an interrupted move, so a binding added during the scan stops the resend', async t => {
  const f = await interruptedMove(t);
  bindDuringScan(t, f as never, 1);
  await assert.rejects(f.retry(), /MIGRATION_TASK_BOUND/);
  assert.equal(f.remote.received, undefined);
  assert.equal(f.record()!.finalized, undefined);
});

test('Host checks bindings after the last scan before its first receive, so a binding added during that scan keeps the task here', async t => {
  const f = await copyFixture(t);
  f.remote.plan = { peerCopy: 1, peerMove: 1 };
  const scans = bindDuringScan(t, f as never, 3);
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }), /MIGRATION_TASK_BOUND/);
  assert.ok(scans() >= 3);
  assert.equal(f.remote.received, undefined);
  assert.equal(f.record()?.finalized, undefined);
});

for (const whenRunning of ['wait', 'stop'] as const) {
  test('Host moves a running ACP task once its turn ' + (whenRunning === 'wait' ? 'ends on its own' : 'is stopped') + ', uploading nothing before', async t => {
    const f = await runningTask(t);
    const waiting = await f.offer(whenRunning);
    assert.deepEqual([waiting.stage, waiting.waitingForTurn, waiting.moving], ['preparing', true, true]);
    if (whenRunning === 'wait') {
      assert.equal(f.record()!.stage, 'preparing');
      assert.deepEqual([f.remote.uploads, f.remote.calls, f.session.aborted], [0, ['caps', 'preflight'], 0]);
      assert.deepEqual(await f.status(), { ...waiting, cancellable: true });
      f.end();
    }
    await until(() => f.record()?.stage === 'complete', 'move after the turn');
    assert.deepEqual([f.record()!.finalized, f.session.aborted, f.remote.calls.filter(action => action === 'receive').length],
      [true, whenRunning === 'stop' ? 1 : 0, 1]);
    assert.equal('peerWait' in f.record()!, false);
  });
}

test('Host turns a cancellable waiting move into a running one with progress once its turn ends', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  const waiting = await f.status() as LiveStatus;
  assert.deepEqual([waiting.waitingForTurn, waiting.running, waiting.cancellable, waiting.progress], [true, undefined, true, undefined]);
  const seen: LiveStatus[] = [];
  f.remote.onUpload = async () => { seen.push(await f.status()); };
  f.end();
  await until(() => f.record()?.stage === 'complete', 'move after the turn');
  assert.equal(seen.length, 3);
  for (const view of seen) {
    assert.deepEqual([view.stage, view.moving, view.running, view.waitingForTurn, view.cancellable, view.progress?.phase],
      ['transferring', true, true, undefined, true, 'sending']);
  }
});

test('Host cancels a move waiting for a running turn without contacting the peer, and keeps it here when new input arrives', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  await f.status();
  assert.deepEqual(await f.call(null, { action: 'cancel', sessionId: 'task' }),
    { supported: true, deviceId: 'self', stage: 'cancelled', targetDeviceId: 'peer', targetSessionId: f.record()!.targetSessionId, moving: true });
  f.end();
  await until(() => !f.queue.isTurnRunning('task'), 'turn end');
  assert.deepEqual([f.record()!.stage, f.remote.uploads, f.remote.calls], ['cancelled', 0, ['caps', 'preflight']]);
  await f.queue.send('task', 'again', { agentKind: 'acp', workingDir: f.project }, {});
  await f.offer('wait');
  f.session.emit({ type: 'done' });
  f.raw.prepare("INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES ('later', 'task', 'later', 'user', '\"more\"', 2)").run();
  await until(() => f.record()?.stage === 'cancelled', 'kept here');
  assert.deepEqual([f.record()!.error, f.remote.uploads, f.remote.calls.includes('receive')], ['MIGRATION_KEPT_HERE', 0, false]);
});

test('Host stops waiting when the profile is held and resumes the same waiting move by retry afterwards', async t => {
  const f = await runningTask(t);
  const waiting = await f.offer('wait');
  f.hold();
  f.state.held = false;
  // real-wait: the wait loop rechecks authority on its one-second fallback poll; nothing else signals a hold to it
  await new Promise(resolve => setTimeout(resolve, 1500));
  f.end();
  await until(() => !f.queue.isTurnRunning('task'), 'turn end');
  const call = f.open();
  const status = await call(null, { action: 'status', sessionId: 'task' });
  assert.deepEqual([status.stage, status.waitingForTurn, status.cancellable, f.remote.uploads], ['preparing', undefined, true, 0]);
  assert.equal(status.error, undefined);
  await assert.rejects(f.call(null, { action: 'retry', sessionId: 'task' }), /MIGRATION_ACCESS_REVOKED/);
  const settled = await call(null, { action: 'retry', sessionId: 'task' });
  assert.deepEqual([settled.stage, settled.targetSessionId], ['complete', waiting.targetSessionId]);
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
});

test('Host refuses an existing-project copy to a peer that lists the project but does not declare project support', async t => {
  const f = await copyFixture(t);
  f.remote.projects = ['/peer/project'];
  f.remote.plan = { peerCopy: 1, peerMove: 1, peerArrival: 1 };
  await assert.rejects(f.open()(null, { ...f.start, targetProject: '/peer/project' }), /MIGRATION_UNSUPPORTED/);
  f.remote.plan = { peerCopy: 1, peerMove: 1, peerProject: 1 };
  const settled = await f.open()(null, { ...f.start, targetProject: '/peer/project' });
  assert.equal(settled.stage, 'complete');
  assert.equal(f.remote.received?.targetProject, '/peer/project');
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
});

async function waitedOut(f: Awaited<ReturnType<typeof runningTask>>) {
  f.end();
  await until(() => !f.queue.isTurnRunning('task'), 'turn end');
  for (let i = 0; i < 200; i++) {
    const status = await f.status();
    if (!status.waitingForTurn && !status.running) return status;
    // real-wait: the watcher hands off to the move on its own after the turn; only its record shows when it has finished
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return assert.fail('waiting move never settled');
}

test('Host sends nothing for a waiting move that gained a binding while it waited, and moves it by retry once the binding is gone', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  f.raw.prepare("INSERT INTO schedules (id, target_session_id, status) VALUES ('schedule', 'task', 'paused')").run();
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, f.remote.uploads, f.remote.calls.includes('receive')], ['preparing', 0, false]);
  await assert.rejects(f.call(null, { action: 'retry', sessionId: 'task' }), /MIGRATION_TASK_BOUND/);
  assert.deepEqual([f.remote.uploads, f.record()!.stage], [0, 'preparing']);
  f.raw.prepare("UPDATE schedules SET status = 'expired'").run();
  const call = f.open();
  await call(null, { action: 'status', sessionId: 'task' });
  assert.equal((await call(null, { action: 'retry', sessionId: 'task' })).stage, 'complete');
  assert.deepEqual([f.remote.calls.filter(action => action === 'receive').length, f.record()!.finalized], [1, true]);
});

test('Host stops a waiting move with the dedicated remote-agent reason when the task switches to another computer’s agent', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  f.raw.prepare("UPDATE sessions SET agent_device_id = 'elsewhere' WHERE id = 'task'").run();
  f.end();
  await until(() => {
    const record = f.record();
    return !!record && (record.stage === 'cancelled' || 'peerWaitError' in record);
  }, 'waiting move failure');
  f.raw.prepare("UPDATE sessions SET agent_device_id = NULL WHERE id = 'task'").run();
  let status = await f.status();
  for (let i = 0; i < 200 && status.waitingForTurn; i++) {
    // real-wait: the watcher removes its in-memory wait marker right after saving the failure
    await new Promise(resolve => setTimeout(resolve, 10));
    status = await f.status();
  }
  assert.deepEqual([status.stage, status.error], ['cancelled', 'MIGRATION_REMOTE_AGENT_UNSUPPORTED']);
  assert.deepEqual([f.remote.uploads, f.remote.calls.includes('receive')], [0, false]);
});

test('Host checks bindings after scanning a waiting move once its turn ends, so a binding added during that scan uploads nothing', async t => {
  const f = await runningTask(t);
  await f.offer('stop');
  bindDuringScan(t, f as never, 1);
  const status = await waitedOut(f);
  assert.equal(status.error, 'MIGRATION_TASK_BOUND');
  assert.deepEqual([status.stage, f.remote.uploads, f.remote.calls.includes('receive'), f.record()!.finalized], ['preparing', 0, false, undefined]);
  await assert.rejects(f.call(null, { action: 'retry', sessionId: 'task' }), /MIGRATION_TASK_BOUND/);
  assert.equal(f.remote.uploads, 0);
});

test('Host keeps a waiting move here when its source changes while it uploads after the turn, before any receive', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  let edited = false;
  f.remote.onUpload = () => {
    if (edited) return;
    edited = true;
    f.raw.prepare("INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES ('edit', 'task', 'edit', 'assistant', '\"edit\"', 3)").run();
  };
  await waitedOut(f);
  assert.deepEqual([edited, f.remote.received, f.record()!.stage, f.record()!.finalized], [true, undefined, 'transferring', undefined]);
  assert.match(String(f.record()!.peerCopyDigest), /^unsent:/);
  let cancelled: Record<string, unknown> | undefined;
  for (let i = 0; i < 200 && !cancelled; i++) {
    const call = f.open();
    await call(null, { action: 'status', sessionId: 'task' });
    cancelled = await call(null, { action: 'cancel', sessionId: 'task' }).catch(error => {
      if (!/MIGRATION_TASK_BUSY/.test(String(error))) throw error;
      return undefined;
    });
    // real-wait: the failed upload still discards its parts on the peer in the background before the source lock frees
    if (!cancelled) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(cancelled?.stage, 'cancelled');
  assert.deepEqual([f.remote.received, f.remote.calls.includes('receive'), f.record()!.finalized], [undefined, false, undefined]);
  assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = 'task' AND client_id LIKE 'task-move:%'").get() as { n: number }).n, 0);
});

test('Host sends nothing while the peer refuses a waiting move for maintenance after the turn, and moves it once by retry afterwards', async t => {
  const f = await runningTask(t);
  const waiting = await f.offer('wait');
  let maintaining = true;
  f.remote.onUpload = () => { if (maintaining) throw new Error('MIGRATION_HOST_NOT_READY'); };
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, f.remote.received, f.record()!.finalized], ['preparing', undefined, undefined]);
  assert.deepEqual([status.error, status.cancellable], ['MIGRATION_HOST_NOT_READY', true]);
  maintaining = false;
  const call = f.open();
  assert.deepEqual(await call(null, { action: 'status', sessionId: 'task' }), status);
  const settled = await call(null, { action: 'retry', sessionId: 'task' });
  assert.deepEqual([settled.stage, settled.targetSessionId], ['complete', waiting.targetSessionId]);
  assert.equal(settled.error, undefined);
  assert.equal('peerWaitError' in f.record()!, false);
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
});

test('Host reports a peer going offline after a turn and clears the saved failure when the user keeps the task here', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  f.remote.capsError = new DeviceLinkError('NOT_CONNECTED', 'private connection detail');
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, status.cancellable, status.error], ['preparing', true, 'MIGRATION_TARGET_UNREACHABLE']);
  assert.equal(f.record()!.peerWaitError, status.error);
  assert.equal(JSON.stringify(f.record()).includes('private connection detail'), false);
  const cancelled = await f.call(null, { action: 'cancel', sessionId: 'task' });
  assert.deepEqual([cancelled.stage, cancelled.error, f.remote.uploads], ['cancelled', undefined, 0]);
  assert.equal('peerWaitError' in f.record()!, false);
  assert.deepEqual(f.remote.calls, ['caps', 'preflight', 'caps']);
});

test('Host keeps the task here with a reason when peer access is revoked while waiting', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  f.remote.revoked = true;
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, status.error, status.cancellable], ['cancelled', 'MIGRATION_ACCESS_REVOKED', undefined]);
  assert.equal('peerWait' in f.record()!, false);
  assert.equal('waitingForTurn' in f.record()!, false);
  assert.deepEqual([f.remote.calls, f.remote.uploads], [['caps', 'preflight'], 0]);
});

test('Host retains a retryable maintenance refusal from the capability check after a stopped turn', async t => {
  const f = await runningTask(t);
  await f.offer('stop');
  f.remote.refusal = { action: 'caps', error: { message: 'Error: MIGRATION_HOST_NOT_READY: private detail' } };
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, status.error, status.cancellable], ['preparing', 'MIGRATION_HOST_NOT_READY', true]);
  assert.deepEqual([f.session.aborted, f.remote.uploads], [1, 0]);
  assert.equal(JSON.stringify(f.record()).includes('private detail'), false);
});

test('Host can retry a waiting move when the original link closes but control remains authorized', async t => {
  const f = await runningTask(t);
  const waiting = await f.offer('wait');
  f.remote.linkClosed = true;
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, status.error, f.remote.uploads], ['preparing', 'MIGRATION_TARGET_UNREACHABLE', 0]);
  f.remote.linkClosed = false;
  const moved = await f.call(null, { action: 'retry', sessionId: 'task' });
  assert.deepEqual([moved.stage, moved.targetSessionId, moved.error], ['complete', waiting.targetSessionId, undefined]);
  assert.equal(f.remote.calls.filter(action => action === 'receive').length, 1);
});

test('Host lets the user retry a background move after an unknown failure without exposing the raw error', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  f.remote.onUpload = () => { throw new Error('MIGRATION_PRIVATE_INFO: /private/path'); };
  const status = await waitedOut(f);
  assert.deepEqual([status.stage, status.error, status.cancellable], ['preparing', 'MIGRATION_TRANSFER_FAILED', true]);
  assert.equal(JSON.stringify(f.record()).includes('PRIVATE_INFO'), false);
  const journal = migrationScope();
  const record = journal.read('task')!;
  journal.save(Object.assign(record, { peerWaitError: 'MIGRATION_PRIVATE_INFO' }));
  await assert.rejects(f.status(), /MIGRATION_ACCESS_REVOKED/);
});

test('Host discards a late background error if the saved waiting record has been replaced', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  const journal = migrationScope();
  const saved = journal.read('task')!;
  f.remote.onUpload = () => {
    journal.save(saved);
    throw new Error('MIGRATION_HOST_NOT_READY');
  };
  const status = await waitedOut(f);
  assert.deepEqual([f.remote.uploads, status.stage, status.error], [1, 'preparing', undefined]);
  assert.deepEqual(f.record(), saved);
});

test('Host keeps a waiting move here when its receive was lost after the turn and the source changed before the retry', async t => {
  const f = await runningTask(t);
  await f.offer('wait');
  f.remote.dropReceive = true;
  await waitedOut(f);
  await until(() => f.remote.calls.includes('receive'), 'lost receive');
  assert.deepEqual([f.record()!.stage, f.remote.received], ['transferring', undefined]);
  f.remote.dropReceive = false;
  f.raw.prepare("INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES ('after', 'task', 'after', 'assistant', '\"after\"', 9)").run();
  let refused: unknown;
  for (let i = 0; i < 200 && !refused; i++) {
    const call = f.open();
    await call(null, { action: 'status', sessionId: 'task' });
    refused = await call(null, { action: 'retry', sessionId: 'task' }).then(
      () => assert.fail('resent a changed move'),
      error => /MIGRATION_TASK_BUSY/.test(String(error)) ? undefined : error,
    );
    // real-wait: the lost receive still settles in the background before the source lock frees
    if (!refused) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.match(String(refused), /MIGRATION_WORKSPACE_CHANGED/);
  assert.deepEqual([f.remote.received, f.remote.calls.filter(action => action === 'receive').length], [undefined, 1]);
  const cancel = f.open();
  await cancel(null, { action: 'status', sessionId: 'task' });
  assert.equal((await cancel(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
  assert.deepEqual([f.remote.received, f.record()!.finalized], [undefined, undefined]);
});

test('Host copies an authorized image into a real peer Host, then moves the task with its image and local Git history', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  await addTaskImage(f.raw, 'task');
  const copied = await f.open()(null, f.start);
  assert.equal(copied.stage, 'complete');
  const copy = await f.ask('inspect', copied.targetSessionId as string);
  assert.deepEqual([copy.stage, copy.media, copy.rows.find(row => row.id === copied.targetSessionId)?.content.includes(taskImageContent)],
    ['active', [taskImageHash], true]);
  assert.deepEqual(await fs.readFile(taskImagePath(copy.profile)), taskImage);
  setupLocalTaskGit(f.project);
  await assert.rejects(f.open()(null, f.start), /UNSUPPORTED/);
  const moved = await f.open()(null, { ...f.start, move: { autoContinue: false } });
  assert.deepEqual([moved.stage, moved.moving, f.record()!.finalized], ['complete', true, true]);
  const peer = await f.ask('inspect', moved.targetSessionId as string);
  const row = peer.rows.find(item => item.id === moved.targetSessionId) ?? assert.fail('move was not imported');
  assert.deepEqual([peer.stage, peer.media, row.content.includes(taskImageContent)], ['active', [taskImageHash], true]);
  checkTaskGit(f.project, row.workingDir);
  assert.equal(await fs.readFile(path.join(row.workingDir, 'note.md'), 'utf8'), 'example');
  assert.equal(f.relay.actions.filter(action => action === 'receive').length, 2);
});

for (const fault of ['old-peer', 'foreign', 'missing', 'modified', 'revoked', 'replaced'] as const) {
  test('Host sends no receive for a copy whose image is ' + fault, async t => {
    const f = await copyFixture(t);
    f.remote.plan = fault === 'old-peer' ? { peerCopy: 1, peerMove: 1 } : { peerMedia: 1 };
    await addTaskImage(f.raw, 'task');
    const file = taskImagePath(f.profile);
    if (fault === 'missing') await fs.unlink(file);
    if (fault === 'modified') await fs.writeFile(file, Buffer.alloc(taskImage.length));
    if (fault === 'foreign') f.raw.exec("UPDATE media_refs SET ref_id = 'other', origin_session_id = 'other'");
    const midway = fault === 'revoked' || fault === 'replaced';
    let uploads = 0;
    f.remote.onUpload = () => {
      if (++uploads > 1) return;
      if (fault === 'revoked') f.raw.exec('DELETE FROM media_refs');
      if (fault === 'replaced') {
        sync.renameSync(file, file + '.old');
        sync.copyFileSync(file + '.old', file);
      }
    };
    await assert.rejects(f.open()(null, f.start),
      fault === 'old-peer' || fault === 'missing' ? /MIGRATION_UNSUPPORTED/ : /MIGRATION_ID_CONFLICT/);
    assert.deepEqual([uploads, f.remote.received, f.remote.calls.includes('preflight')], [midway ? 1 : 0, undefined, fault === 'old-peer' || midway]);
    if (!midway) return assert.equal(f.record(), null);
    const aborted = f.record()!;
    assert.deepEqual([aborted.stage, Array.isArray(aborted.peerCleanup?.files)], ['transferring', true]);
    const call = f.open();
    assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
    assert.equal((await call(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
    assert.deepEqual([f.remote.received, f.remote.calls.filter(action => action === 'discard').length], [undefined, 1]);
  });
}

test('Host resends an interrupted Git move after only its index cache was refreshed, never after its staged content changed', async t => {
  const f = await copyFixture(t);
  setupLocalTaskGit(f.project);
  prepareIndexRefresh(f.project, 'note.md');
  f.remote.plan = { peerCopy: 1, peerMove: 1 };
  f.remote.dropReceive = true;
  await assert.rejects(f.open()(null, { ...f.start, move: { autoContinue: false } }));
  f.remote.dropReceive = false;
  const pending = f.record()!;
  assert.equal(pending.stage, 'transferring');
  assert.match(JSON.stringify(pending.peerGit), /"recovery":"[a-f0-9]{64}"/);
  assert.deepEqual(Object.keys(pending.peerCleanup!.files as object).sort(), ['manifest', 'repository', 'session', 'workspace']);
  const retry = async () => {
    const call = f.open();
    assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
    return call(null, { action: 'retry', sessionId: 'task' });
  };
  refreshTaskIndex(f.project, 'note.md');
  for (const change of ['mode', 'content'] as const) {
    const restore = replaceStagedEntry(f.project, change);
    await assert.rejects(retry(), /MIGRATION_ID_CONFLICT/);
    assert.deepEqual([f.remote.received, f.record()], [undefined, pending]);
    restore();
  }
  const settled = await retry();
  assert.deepEqual([settled.stage, f.record()!.finalized], ['complete', true]);
  assert.deepEqual(f.remote.received?.files.repository, (pending.peerCleanup!.files as Receive['files']).repository);
  assert.deepEqual(f.remote.calls.filter(action => action === 'receive'), ['receive', 'receive']);
});

async function interruptedImage(t: TestContext, move: boolean, lose: 'dropReceive' | 'loseReceive' = 'dropReceive', image = true) {
  const f = await copyFixture(t);
  f.remote.plan = move ? { peerCopy: 1, peerMove: 1, peerMedia: 1 } : { peerMedia: 1 };
  if (image) await addTaskImage(f.raw, 'task');
  f.remote[lose] = true;
  await assert.rejects(f.open()(null, { ...f.start, ...(move && { move: { autoContinue: false } }) }));
  f.remote[lose] = false;
  const pending = f.record()!;
  assert.deepEqual([pending.stage, pending.peerImages, f.remote.received === undefined], ['transferring', image ? [taskImageUrl] : [], lose === 'dropReceive']);
  const act = async (action: 'retry' | 'cancel') => {
    const call = f.open();
    assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
    return call(null, { action, sessionId: 'task' });
  };
  const receives = () => f.remote.calls.filter(action => action === 'receive').length;
  return { ...f, pending, act, receives };
}

for (const move of [false, true]) {
  const kind = move ? 'move' : 'copy';
  test('Host never resends the receive of an interrupted ' + kind + ' whose image grant was revoked, and still cancels it', async t => {
    const f = await interruptedImage(t, move);
    f.raw.exec('DELETE FROM media_refs');
    await assert.rejects(f.act('retry'), /MIGRATION_ID_CONFLICT/);
    assert.deepEqual([f.receives(), f.remote.received, f.record()], [1, undefined, f.pending]);
    assert.equal((await f.act('cancel')).stage, 'cancelled');
    assert.deepEqual([f.receives(), f.remote.received, f.remote.cancelled, f.stored.size], [1, undefined, true, 0]);
    assert.deepEqual([f.record()!.stage, f.record()!.finalized], ['cancelled', undefined]);
  });

  test('Host settles an interrupted ' + kind + ' its peer already received by receipt, even after the image grant was revoked', async t => {
    const f = await interruptedImage(t, move, 'loseReceive');
    f.raw.exec('DELETE FROM media_refs');
    await fs.writeFile(taskImagePath(f.profile), Buffer.alloc(taskImage.length));
    const settled = await f.act('retry');
    assert.deepEqual([settled.stage, f.receives(), f.record()!.finalized], ['complete', 1, move || undefined]);
  });

  test('Host resends the receive of an interrupted ' + kind + ' once while its image is unchanged and still granted', async t => {
    const f = await interruptedImage(t, move);
    const settled = await f.act('retry');
    assert.deepEqual([settled.stage, f.receives(), f.record()!.finalized], ['complete', 2, move || undefined]);
    assert.deepEqual(f.remote.received?.files, f.pending.peerCleanup!.files);
  });
}

for (const fault of ['missing', 'modified', 'unreferenced'] as const) {
  test('Host never resends the receive of an interrupted copy whose image is ' + fault, async t => {
    const f = await interruptedImage(t, false);
    const file = taskImagePath(f.profile);
    if (fault === 'missing') await fs.unlink(file);
    if (fault === 'modified') await fs.writeFile(file, Buffer.alloc(taskImage.length));
    if (fault === 'unreferenced') f.raw.prepare("UPDATE messages SET content = ? WHERE session_id = 'task'").run(JSON.stringify('hello'));
    await assert.rejects(f.act('retry'), /MIGRATION_ID_CONFLICT/);
    assert.deepEqual([f.receives(), f.remote.received, f.record()], [1, undefined, f.pending]);
    assert.equal((await f.act('cancel')).stage, 'cancelled');
    assert.equal(f.receives(), 1);
  });
}

for (const image of [true, false]) {
  test('Host ' + (image ? 'refuses' : 'still resends') + ' the receive of an interrupted copy recorded before resends checked images, ' +
    (image ? 'while its task references an image' : 'when its task has none'), async t => {
    const f = await interruptedImage(t, false, 'dropReceive', image);
    const { peerImages: _images, peerCleanup, ...rest } = f.pending as unknown as PendingCopy;
    migrationScope().save(withCopyCleanup(rest, f.owner.dataOwnerId!, peerCleanup!));
    if (!image) {
      assert.equal((await f.act('retry')).stage, 'complete');
      return assert.equal(f.receives(), 2);
    }
    await assert.rejects(f.act('retry'), /MIGRATION_ID_CONFLICT/);
    assert.deepEqual([f.receives(), f.remote.received], [1, undefined]);
    assert.equal((await f.act('cancel')).stage, 'cancelled');
    assert.equal(f.receives(), 1);
  });
}

function duringImageRead(t: TestContext, profile: string, change: () => void) {
  const open = fs.open;
  const image = path.basename(taskImagePath(profile));
  let reads = 0;
  t.mock.method(fs, 'open', (...args: Parameters<typeof fs.open>) => {
    if (typeof args[0] === 'string' && path.basename(args[0]) === image && !reads++) change();
    return Reflect.apply(open, fs, args);
  });
  return () => reads;
}

for (const move of [false, true]) {
  const kind = move ? 'move' : 'copy';
  test('Host never resends the receive of an interrupted ' + kind + ' whose image reference is removed while the resend reads it', async t => {
    const f = await interruptedImage(t, move);
    const reads = duringImageRead(t, f.profile, () =>
      f.raw.prepare("UPDATE messages SET content = ? WHERE session_id = 'task'").run(JSON.stringify('hello')));
    await assert.rejects(f.act('retry'), /MIGRATION_ID_CONFLICT/);
    assert.deepEqual([reads(), f.receives(), f.remote.received, f.record()], [1, 1, undefined, f.pending]);
    assert.equal((await f.act('cancel')).stage, 'cancelled');
    assert.deepEqual([f.receives(), f.remote.cancelled, f.record()!.finalized], [1, true, undefined]);
  });
}

for (const [change, code] of [['message', 'WORKSPACE_CHANGED'], ['workspace', 'WORKSPACE_CHANGED'], ['binding', 'TASK_BOUND']] as const) {
  test('Host never resends the receive of an interrupted move whose source ' + change + ' changes while the resend reads its image', async t => {
    const f = await interruptedImage(t, true);
    const reads = duringImageRead(t, f.profile, () => {
      if (change === 'message') f.raw.prepare('INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), 'task', randomUUID(), 'user', JSON.stringify('more'), 2);
      if (change === 'workspace') sync.writeFileSync(path.join(f.project, 'note.md'), 'example changed');
      if (change === 'binding') f.raw.prepare("INSERT INTO schedules (id, target_session_id, status) VALUES ('schedule', 'task', 'paused')").run();
    });
    await assert.rejects(f.act('retry'), new RegExp('MIGRATION_' + code));
    assert.deepEqual([reads(), f.receives(), f.remote.received, f.record()], [1, 1, undefined, f.pending]);
    assert.equal((await f.act('cancel')).stage, 'cancelled');
    assert.deepEqual([f.receives(), f.remote.cancelled, f.record()!.finalized], [1, true, undefined]);
  });
}

test('Host allows cancelling a waiting move and settles it to MIGRATION_KEPT_HERE when held or normal queued input arrives', async t => {
  await t.test('cancels a waiting move while a held queued input is present', async st => {
    const cancelledFixture = await runningTask(st);
    await cancelledFixture.offer('wait');
    await cancelledFixture.queue.enqueue('task', { clientId: 'held-cancel', text: 'held-cancel', createOpts: { agentKind: 'acp', workingDir: cancelledFixture.project } });
    await cancelledFixture.queue.setHold('task', 'held-cancel');
    assert.ok(cancelledFixture.raw.prepare("SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'task'").get());
    const runningStatus = await cancelledFixture.status();
    assert.deepEqual([runningStatus.stage, runningStatus.waitingForTurn, runningStatus.cancellable], ['preparing', true, true]);
    const cancelled = await cancelledFixture.call(null, { action: 'cancel', sessionId: 'task' });
    assert.deepEqual([cancelled.stage, cancelledFixture.remote.uploads, cancelledFixture.remote.calls], ['cancelled', 0, ['caps', 'preflight']]);
    cancelledFixture.end();
    await until(() => !cancelledFixture.queue.isTurnRunning('task'), 'cancelled fixture turn end');
  });

  await t.test('settles a waiting move with a held queued input when the turn ends', async st => {
    const heldEndFixture = await runningTask(st);
    await heldEndFixture.offer('wait');
    await heldEndFixture.queue.enqueue('task', { clientId: 'held-end', text: 'held-end', createOpts: { agentKind: 'acp', workingDir: heldEndFixture.project } });
    await heldEndFixture.queue.setHold('task', 'held-end');
    heldEndFixture.end();
    await until(() => heldEndFixture.record()?.stage === 'cancelled', 'held queued input settles waiting move at turn end');
    assert.deepEqual(
      [heldEndFixture.record()!.error, heldEndFixture.remote.uploads, heldEndFixture.remote.calls],
      ['MIGRATION_KEPT_HERE', 0, ['caps', 'preflight']],
    );
  });

  await t.test('settles a waiting move with a held queued input to MIGRATION_KEPT_HERE even when peer access is revoked', async st => {
    const heldFixture = await runningTask(st);
    await heldFixture.offer('wait');
    await heldFixture.queue.enqueue('task', { clientId: 'held-keep', text: 'held-keep', createOpts: { agentKind: 'acp', workingDir: heldFixture.project } });
    await heldFixture.queue.setHold('task', 'held-keep');
    heldFixture.remote.revoked = true;
    await until(() => heldFixture.record()?.stage === 'cancelled', 'held queued input settles waiting move on revocation');
    assert.deepEqual(
      [heldFixture.record()!.error, heldFixture.remote.uploads, heldFixture.remote.calls],
      ['MIGRATION_KEPT_HERE', 0, ['caps', 'preflight']],
    );
    const heldStatus = await heldFixture.status();
    assert.deepEqual([heldStatus.stage, heldStatus.error], ['cancelled', 'MIGRATION_KEPT_HERE']);
    heldFixture.end();
    await until(() => !heldFixture.queue.isTurnRunning('task'), 'held fixture turn end');
  });

  await t.test('settles a waiting move with multiple queued inputs to MIGRATION_KEPT_HERE', async st => {
    const multiFixture = await runningTask(st);
    await multiFixture.offer('wait');
    await multiFixture.queue.enqueue('task', { clientId: 'queued-1', text: 'queued-1', createOpts: { agentKind: 'acp', workingDir: multiFixture.project } });
    await multiFixture.queue.enqueue('task', { clientId: 'queued-2', text: 'queued-2', createOpts: { agentKind: 'acp', workingDir: multiFixture.project } });
    assert.equal((await multiFixture.status()).cancellable, true);
    multiFixture.remote.revoked = true;
    multiFixture.end();
    await until(() => multiFixture.record()?.stage === 'cancelled', 'multiple queued inputs settle waiting move');
    assert.deepEqual(
      [multiFixture.record()!.error, multiFixture.remote.uploads, multiFixture.remote.calls],
      ['MIGRATION_KEPT_HERE', 0, ['caps', 'preflight']],
    );
    await until(() => multiFixture.session.sent.includes('queued-1'), 'queued turn 2 started');
    multiFixture.end();
    await until(() => multiFixture.session.sent.includes('queued-2'), 'queued turn 3 started');
    multiFixture.end();
    await until(() => !multiFixture.queue.isTurnRunning('task'), 'queued turn 3 end');
  });

  await t.test('allows status and retry to settle persisted queued input while still blocking estimate and start', async st => {
    const persistedFixture = await runningTask(st);
    await persistedFixture.offer('wait');
    persistedFixture.hold();
    persistedFixture.state.held = false;
    persistedFixture.end();
    await until(() => !persistedFixture.queue.isTurnRunning('task'), 'persisted fixture turn end');
    for (let i = 0; i < 200; i++) {
      if (!(await persistedFixture.open()(null, { action: 'status', sessionId: 'task' })).waitingForTurn) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal((await persistedFixture.open()(null, { action: 'status', sessionId: 'task' })).waitingForTurn, undefined);
    persistedFixture.raw.prepare(
      'INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)',
    ).run('task', JSON.stringify([{
      clientId: 'persisted-only',
      text: 'later',
      persistedContent: 'later',
      chatMessage: { id: 'persisted-msg', role: 'user', content: 'later', createdAt: Date.now() },
      createOpts: { agentKind: 'acp', workingDir: persistedFixture.project },
      enqueuedAt: Date.now(),
    }]), Date.now());
    persistedFixture.remote.revoked = true;
    await assert.rejects(persistedFixture.open()(null, { action: 'estimate', sessionId: 'task' }), /MIGRATION_TASK_QUEUED/);
    await assert.rejects(persistedFixture.open()(null, persistedFixture.start), /MIGRATION_TASK_QUEUED/);
    const call = persistedFixture.open();
    const persistedStatus = await call(null, { action: 'status', sessionId: 'task' });
    assert.deepEqual([persistedStatus.stage, persistedStatus.cancellable], ['preparing', true]);
    const retried = await call(null, { action: 'retry', sessionId: 'task' });
    assert.deepEqual(
      [retried.stage, retried.error, persistedFixture.remote.uploads, persistedFixture.remote.calls],
      ['cancelled', 'MIGRATION_KEPT_HERE', 0, ['caps', 'preflight']],
    );
    persistedFixture.raw.prepare("UPDATE sessions SET status = 'archived' WHERE id = 'task'").run();
    await assert.rejects(persistedFixture.open()(null, { action: 'status', sessionId: 'task' }), /MIGRATION_TASK_UNSUPPORTED/);
  });

  await t.test('cancels a waiting move across auth generation changes without contacting the peer', async st => {
    const reauthFixture = await runningTask(st);
    await reauthFixture.offer('wait');
    reauthFixture.remote.authGeneration += 1;
    const reauthStatus = await waitedOut(reauthFixture);
    assert.deepEqual(
      [reauthStatus.stage, reauthStatus.error, reauthStatus.cancellable, reauthFixture.remote.uploads, reauthFixture.remote.calls],
      ['cancelled', 'MIGRATION_ACCESS_REVOKED', undefined, 0, ['caps', 'preflight']],
    );
  });

  await t.test('detects mid-turn peer revocation without waiting for the turn to end', async st => {
    const midTurnRevokeFixture = await runningTask(st);
    await midTurnRevokeFixture.offer('wait');
    midTurnRevokeFixture.remote.revoked = true;
    await until(() => midTurnRevokeFixture.record()?.stage === 'cancelled', 'mid-turn revocation cancels waiting move');
    assert.deepEqual(
      [midTurnRevokeFixture.record()!.error, midTurnRevokeFixture.remote.uploads, midTurnRevokeFixture.remote.calls],
      ['MIGRATION_ACCESS_REVOKED', 0, ['caps', 'preflight']],
    );
    midTurnRevokeFixture.end();
    await until(() => !midTurnRevokeFixture.queue.isTurnRunning('task'), 'mid-turn revoke fixture turn end');
  });

  await t.test('keeps a waiting move retryable when the original link closes during post-turn capability check', async st => {
    const disconnectHandoffFixture = await runningTask(st);
    const waitingDisconnect = await disconnectHandoffFixture.offer('wait');
    disconnectHandoffFixture.remote.onInvoke = action => {
      if (action === 'caps' && !disconnectHandoffFixture.remote.linkClosed) {
        disconnectHandoffFixture.remote.linkClosed = true;
        disconnectHandoffFixture.remote.onInvoke = undefined;
      }
    };
    const disconnectStatus = await waitedOut(disconnectHandoffFixture);
    assert.deepEqual(
      [disconnectStatus.stage, disconnectStatus.error, disconnectStatus.cancellable, disconnectHandoffFixture.remote.uploads],
      ['preparing', 'MIGRATION_TARGET_UNREACHABLE', true, 0],
    );
    disconnectHandoffFixture.remote.linkClosed = false;
    const disconnectMoved = await disconnectHandoffFixture.call(null, { action: 'retry', sessionId: 'task' });
    assert.deepEqual([disconnectMoved.stage, disconnectMoved.targetSessionId, disconnectMoved.error],
      ['complete', waitingDisconnect.targetSessionId, undefined]);
  });

  for (const badPayload of ['{corrupt', '[null]']) {
    await t.test('keeps a waiting move retryable for corrupt snapshot ' + badPayload, async st => {
      const corruptFixture = await runningTask(st);
      await corruptFixture.offer('wait');
      corruptFixture.raw.prepare(
        'INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)',
      ).run('task', badPayload, Date.now());
      const savedProviders = [...corruptFixture.remote.providers];
      corruptFixture.remote.providers = [];
      const corruptStatus = await waitedOut(corruptFixture);
      assert.deepEqual(
        [corruptStatus.stage, corruptStatus.error, corruptStatus.cancellable, corruptFixture.remote.uploads, corruptFixture.remote.calls],
        ['preparing', 'MIGRATION_TASK_QUEUED', true, 0, ['caps', 'preflight']],
      );
      corruptFixture.remote.providers = savedProviders;
      corruptFixture.raw.prepare("DELETE FROM agent_input_queue_snapshots WHERE session_id = 'task'").run();
      const corruptRetried = await corruptFixture.call(null, { action: 'retry', sessionId: 'task' });
      assert.equal(corruptRetried.stage, 'complete');
    });
  }
});

for (const mutation of [
  { label: 'title', sql: "UPDATE sessions SET title = 'Renamed during outage' WHERE id = 'task'" },
  { label: 'model', sql: "UPDATE sessions SET model = 'claude-opus-4-6' WHERE id = 'task'" },
  { label: 'effort', sql: "UPDATE sessions SET effort = 'high' WHERE id = 'task'" },
  { label: 'permission_mode', sql: "UPDATE sessions SET permission_mode = 'acceptEdits' WHERE id = 'task'" },
  { label: 'partial cleared_at', sql: "UPDATE sessions SET cleared_at = 0 WHERE id = 'task'" },
  { label: 'full cleared_at', sql: "UPDATE sessions SET cleared_at = 9999999999999 WHERE id = 'task'" },
] as const) {
  test('Host refuses to resend an interrupted move when exported session metadata changes (' + mutation.label + ')', async t => {
    const f = await interruptedMove(t);
    f.raw.prepare(mutation.sql).run();
    await assert.rejects(f.retry(), /MIGRATION_WORKSPACE_CHANGED/);
    assert.equal(f.remote.received, undefined);
    const call = f.open();
    await call(null, { action: 'status', sessionId: 'task' });
    assert.equal((await call(null, { action: 'cancel', sessionId: 'task' })).stage, 'cancelled');
    assert.equal(f.remote.received, undefined);
    assert.equal(f.record()!.finalized, undefined);
  });
}

test('Host still resends an interrupted move when only non-exported session bookkeeping columns change', async t => {
  const f = await interruptedMove(t);
  f.raw.prepare(
    "UPDATE sessions SET updated_at = 999999, pinned_at = 123456, inbox_handled_at = 123456, list_preview = 'cached', notifications_muted = 1 WHERE id = 'task'",
  ).run();
  assert.equal((await f.retry()).stage, 'complete');
  assert.equal(f.remote.calls.filter(call => call === 'receive').length, 2);
  assert.equal(f.record()!.finalized, true);
});

test('Host refuses an interrupted move cleanly if the session row disappears during revision scan', async t => {
  const f = await interruptedMove(t);
  const original = f.client.queryOne.bind(f.client) as (sql: string, params?: unknown[]) => Promise<unknown>;
  let deleted = false;
  t.mock.method(f.client, 'queryOne', async (sql: string, params?: unknown[]) => {
    if (!deleted && sql.includes('cleared_at AS clearedAt')) {
      deleted = true;
      f.raw.prepare("DELETE FROM sessions WHERE id = 'task'").run();
    }
    return original(sql, params);
  });
  await assert.rejects(f.retry(), /MIGRATION_WORKSPACE_CHANGED/);
  assert.equal(deleted, true);
  assert.equal(f.remote.received, undefined);
});
