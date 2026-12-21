import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  buildPeerAttachmentRef, parsePeerAttachmentRef, TASK_MIGRATION_CHANNEL, TASK_MIGRATION_LOCAL_CHANNEL,
  type MigrationFile, type TaskMigrationRequest,
} from '@cindy/device-link';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { copyDigest } from '../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { acpProviderIdForHarness } from '@cindy/maker-core';
import { TaskCopyPeerDiscardError } from '../device-link/taskCopyPeerAttachmentCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { taskCopyHost } from '../test-support/taskCopyHost.js';
import { captureLinkLogs, startCopyLink, startCopyRelay, until } from '../test-support/taskCopyLive.js';

let linkLogs = '';
test.before(async () => {
  linkLogs = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-copy-link-log-'));
  captureLinkLogs(linkLogs);
});
test.after(() => fs.rm(linkLogs, { recursive: true, force: true }));

type Receive = Extract<TaskMigrationRequest, { action: 'receive' }>;

function fakePeer() {
  const providerId = acpProviderIdForHarness('example:agent');
  const stored = new Map<string, Buffer>();
  const state = {
    calls: [] as string[], uploads: 0, revoked: false, loseReceive: false, failAfterFinish: 0, providers: [providerId],
    onUpload: undefined as (() => void) | undefined, received: undefined as Receive | undefined,
    bytes: undefined as Record<'session' | 'workspace' | 'manifest', Buffer> | undefined, cancelled: false, digest: '', verifiedDiscard: true, discardBlocked: false,
  };
  const ok = (result: object) => ({ ok: true as const, result: { supported: true, deviceId: 'peer', ...result } });
  const join = (file: MigrationFile) => Buffer.concat(('parts' in file ? file.parts : [file]).map(part =>
    stored.get(parsePeerAttachmentRef(part.ref)!.ticket) ?? assert.fail('missing part')));
  const link = {
    captureRemoteAgentAccess(peer: string, readOnly: boolean) {
      assert.equal(peer, 'peer');
      assert.equal(readOnly, false);
      return () => { if (state.revoked) throw new Error('MIGRATION_ACCESS_REVOKED'); };
    },
    async invokeTaskMigration(device: string, channel: string, [request]: [TaskMigrationRequest], options: { preSend(): void }) {
      assert.equal(device, 'peer');
      assert.equal(channel, TASK_MIGRATION_CHANNEL);
      options.preSend();
      state.calls.push(request.action);
      if (request.action === 'caps') return ok({ copyEstimate: true, agents: ['acp'], acpProviders: state.providers, taskMove: true });
      if (request.action === 'preflight') return ok({});
      if (request.action === 'receive') {
        assert.equal(state.cancelled, false);
        state.received = request;
        state.bytes = { session: join(request.files.session), workspace: join(request.files.workspace), manifest: join(request.files.manifest) };
        if (state.loseReceive) throw new Error('MIGRATION_TARGET_UNREACHABLE');
        return ok({ stage: 'active' });
      }
      if (request.action === 'receipt' || request.action === 'cancel-receive') {
        if (request.action === 'cancel-receive' && !state.received) state.cancelled = true;
        const stage = state.received?.id === request.id ? 'active' : state.cancelled ? 'cancelled' : undefined;
        return ok({ ...(stage && { stage }), handoff: {
          id: request.id, sourceDeviceId: 'self', sourceSessionId: request.sourceSessionId,
          ...(stage === 'active' && { digest: state.digest || copyDigest(state.received!) }),
        } });
      }
      return assert.fail('unexpected ' + request.action);
    },
    async uploadTaskMigrationFile(device: string, body: Buffer, options: { preSend(): void; beforeFinish?(ref: string): void }) {
      assert.equal(device, 'peer');
      options.preSend();
      state.uploads++;
      state.onUpload?.();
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
          code: 'MIGRATION_UNSUPPORTED', detail: state.discardBlocked ? 'private relay active' : 'no verifiedDiscard',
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

async function copyFixture(t: TestContext) {
  const peer = fakePeer();
  return { ...await sourceHost(t, await taskCopyHost(t, peer.link)), ...peer };
}

async function liveCopy(context: TestContext) {
  const t = lifoCleanup(context);
  const holder: { link?: Awaited<ReturnType<typeof startCopyLink>> } = {};
  const f = await sourceHost(t, await taskCopyHost(t, {}, { taskLink: () => holder.link }));
  const relay = await startCopyRelay(step => t.after(step));
  const child = fork(new URL('../test-support/task-copy-peer.ts', import.meta.url), [relay.url], {
    cwd: new URL('../../', import.meta.url),
    execArgv: [
      ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
      '--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    ],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    // real-wait: bound the forked peer Host's shutdown so a stuck child is killed instead of orphaned
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    try { assert.deepEqual(await exit, [0, null]); } finally { clearTimeout(timer); }
  });
  const [ready] = await Promise.race([once(child, 'message'), exit.then(code => assert.fail('peer exited ' + code))]);
  assert.notEqual(ready.pid, process.pid);
  holder.link = await startCopyLink(step => t.after(step), f.profile, 'self', relay.url, f.state, () => relay.events);
  await until(() => relay.devices.has('peer') && relay.devices.has('self'), 'relay pairing');
  const ask = async (op: string, id?: string) => {
    const reply = once(child, 'message');
    child.send({ op, id });
    return (await reply)[0] as { rows: Array<{ id: string; workingDir: string; content: string }>; stage: string | null; commitPending: boolean | null };
  };
  return { ...f, relay, ask };
}

test('Host copies a plain ACP task into a real peer Host over Device Link and settles it exactly once', { timeout: 120000 }, async t => {
  const f = await liveCopy(t);
  const call = f.open();
  assert.deepEqual((await call(null, { action: 'estimate', sessionId: 'task' })).estimate, { fileCount: 1, bytes: 7 });
  const caps = await call('peer', { action: 'caps' });
  assert.equal(caps.deviceId, 'peer');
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

test('Host refuses every unsupported copy before writing a record or uploading a byte', async t => {
  const f = await copyFixture(t);
  const call = f.open();
  const refused = async (device: string | null, request: object, pattern = /MIGRATION_UNSUPPORTED/) =>
    assert.rejects(call(device, request), pattern);
  await refused(null, { ...f.start, move: { autoContinue: false } });
  await refused(null, { ...f.start, targetProject: f.project });
  await refused(null, { ...f.start, targetDeviceId: 'self' });
  await refused(null, { action: 'move-info', sessionId: 'task' });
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

test('Host sizes a copy by the task it captures, so low free memory refuses only copies that would not fit', async t => {
  const f = await copyFixture(t);
  const freemem = t.mock.method(os, 'freemem', () => 160 * 1024 ** 2);
  assert.equal((await f.open()(null, f.start)).stage, 'complete');
  assert.equal(f.record()!.stage, 'complete');
  const uploads = f.remote.uploads;
  f.session('other');
  freemem.mock.mockImplementation(() => 1024);
  await assert.rejects(f.open()(null, { ...f.start, sessionId: 'other' }), /MIGRATION_NO_MEMORY/);
  assert.equal(f.remote.uploads, uploads);
});

test('Host keeps its peer cleanup progress when a relay policy blocks discard on a peer that still holds the parts', async t => {
  const f = await copyFixture(t);
  f.remote.discardBlocked = true;
  await assert.rejects(f.open()(null, f.start), /private relay active/);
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
