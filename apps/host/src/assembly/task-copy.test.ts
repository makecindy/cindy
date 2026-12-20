import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import {
  buildPeerAttachmentRef, parsePeerAttachmentRef, TASK_MIGRATION_CHANNEL, TASK_MIGRATION_LOCAL_CHANNEL,
  type MigrationFile, type TaskMigrationRequest,
} from '@cindy/device-link';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { openPayload } from '../../../desktop/src/main/session-share/xdtshareCrypto.js';
import { copyDigest } from '../../../desktop/src/main/task-migration/copyReceiptCore.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { readPeerWorkspace } from '../../../desktop/src/main/task-migration/peerWorkspaceCore.js';
import { acpProviderIdForHarness } from '@cindy/maker-core';
import { TaskCopyPeerDiscardError } from '../device-link/taskCopyPeerAttachmentCore.js';
import { taskCopyHost } from '../test-support/taskCopyHost.js';

type Receive = Extract<TaskMigrationRequest, { action: 'receive' }>;

function fakePeer() {
  const providerId = acpProviderIdForHarness('example:agent');
  const stored = new Map<string, Buffer>();
  const state = {
    calls: [] as string[], uploads: 0, revoked: false, loseReceive: false, failAfterFinish: 0, providers: [providerId],
    onUpload: undefined as (() => void) | undefined, received: undefined as Receive | undefined,
    bytes: undefined as Record<'session' | 'workspace' | 'manifest', Buffer> | undefined, cancelled: false, digest: '', verifiedDiscard: true,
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
      if (!state.verifiedDiscard) {
        const parsed = parsePeerAttachmentRef(ref)!;
        throw new TaskCopyPeerDiscardError({
          code: 'MIGRATION_UNSUPPORTED', detail: 'no verifiedDiscard', retryable: false, outcome: 'failed',
          peerDeviceId: device, ref, ticket: parsed.ticket, sha256: parsed.sha256, size: parsed.size,
        });
      }
      stored.delete(parsePeerAttachmentRef(ref)!.ticket);
    },
  };
  return { link, remote: state, stored };
}

async function copyFixture(t: TestContext) {
  const peer = fakePeer();
  const f = await taskCopyHost(t, peer.link);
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
  return { ...f, ...peer, project, session, open, record, start };
}

test('Host copies a plain ACP task to a peer through the device operation and settles it exactly once', async t => {
  const f = await copyFixture(t);
  const call = f.open();
  assert.deepEqual(await call(null, { action: 'caps' }),
    { supported: true, deviceId: 'self', copyEstimate: true, agents: ['acp'], acpProviders: [f.providerId] });
  assert.deepEqual(await call('peer', { action: 'caps' }),
    { supported: true, deviceId: 'peer', copyEstimate: true, agents: ['acp'], acpProviders: [f.providerId] });
  assert.deepEqual((await call(null, { action: 'estimate', sessionId: 'task' })).estimate, { fileCount: 1, bytes: 7 });
  const result = await call(null, f.start);
  const id = f.remote.received!.id;
  assert.deepEqual(result, { supported: true, deviceId: 'self', stage: 'complete', targetDeviceId: 'peer', targetSessionId: id });
  assert.deepEqual(f.remote.calls.slice(-7), ['caps', 'preflight', 'receive', 'receipt', 'discard', 'discard', 'discard']);
  assert.equal(f.remote.uploads, 3);
  assert.equal(f.stored.size, 0);
  const workspace = readPeerWorkspace(f.remote.bytes!.manifest, false, id);
  assert.equal(workspace.unpackedBytes, 7);
  assert.equal(workspace.git, undefined);
  const zip = await JSZip.loadAsync(openPayload(f.remote.bytes!.session).zipBytes);
  assert.match(await zip.file('messages.jsonl')!.async('string'), /hello/);
  const saved = f.record()!;
  assert.equal(saved.stage, 'complete');
  assert.equal(saved.peerCleanup, undefined);
  assert.equal(saved.peerCopyDigest, copyDigest(f.remote.received!));
  assert.deepEqual(await f.open()(null, { action: 'status', sessionId: 'task' }), result);
  f.remote.received = undefined;
  const again = await f.open()(null, f.start);
  assert.equal(again.stage, 'complete');
  assert.notEqual(again.targetSessionId, id);
  assert.equal(f.remote.uploads, 6);
});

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

test('Host recovers a lost receive reply by receipt without uploading again', async t => {
  const f = await copyFixture(t);
  f.remote.loseReceive = true;
  await assert.rejects(f.open()(null, f.start), /MIGRATION_TARGET_UNREACHABLE/);
  const pending = f.record()!;
  assert.equal(pending.stage, 'transferring');
  assert.ok(pending.peerCleanup && !Array.isArray(pending.peerCleanup.files));
  assert.equal(f.stored.size, 3);
  const call = f.open();
  assert.equal((await call(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  await assert.rejects(f.open()(null, { action: 'retry', sessionId: 'task' }), /MIGRATION_ACCESS_REVOKED/);
  f.remote.digest = 'f'.repeat(64);
  await assert.rejects(call(null, { action: 'retry', sessionId: 'task' }), /MIGRATION_ID_CONFLICT/);
  assert.equal(f.stored.size, 3);
  f.remote.digest = '';
  const status = f.open();
  assert.equal((await status(null, { action: 'status', sessionId: 'task' })).cancellable, true);
  assert.equal((await status(null, { action: 'retry', sessionId: 'task' })).stage, 'complete');
  assert.equal(f.remote.uploads, 3);
  assert.equal(f.stored.size, 0);
  assert.equal(f.record()!.stage, 'complete');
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
