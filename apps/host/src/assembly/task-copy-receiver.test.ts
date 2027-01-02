import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import sync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import JSZip from 'jszip';
import { buildPeerAttachmentRef, TASK_MIGRATION_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createPeerAttachmentStore } from '../../../desktop/src/main/device-link/peerAttachmentStoreCore.js';
import { loadAgentInputQueueSnapshotState } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../../desktop/src/main/localDb/client/DbTransport.js';
import { buildPlainFile } from '../../../desktop/src/main/session-share/xdtshareCrypto.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { maxRepository } from '../../../desktop/src/main/task-migration/taskGitCore.js';
import { createRecoveryArchive } from '../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { captureRepository, localRepository } from '../agent/wave4/taskRepositoryCore.js';
import { inventoryProject, readOwned } from '../agent/wave4/taskWorkspaceCore.js';
import { taskImage, taskImageContent, taskImageHash, taskImagePath, taskImageRefs, taskImageUrl } from '../test-support/taskCopyImage.js';
import { checkTaskGit, prepareIndexRefresh, refreshTaskIndex, replaceStagedEntry, setupLocalTaskGit } from '../test-support/taskGitFixture.js';
import { createArrivalQueue } from '../test-support/taskArrivalQueue.js';
import { taskCopyHost as fixture, type TaskCopyHostOptions } from '../test-support/taskCopyHost.js';
import { until } from '../test-support/taskCopyLive.js';
import { captureTaskCopyReceiver } from './task-copy-receiver.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;

function target(f: Fixture) {
  const controller = new AbortController();
  const admission = {
    controllerDeviceId: 'peer', signal: controller.signal,
    assertWritable() { assert.equal(f.state.held, false); },
    assertDelivery() { controller.signal.throwIfAborted(); },
  };
  const invoke = (request: unknown, peer = 'peer', channel: string = TASK_MIGRATION_CHANNEL) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: peer, channel }, () => {
      const handler = captureTaskCopyReceiver(f.link) ?? assert.fail('receiver is not bound');
      return handler(request, admission);
    }) as Promise<{
      stage?: string; supported?: true; deviceId?: string;
      handoff?: { digest?: string; continuation?: 'pending' | 'accepted' };
    } & Record<string, unknown>>;
  const request = { id: randomUUID(), sourceSessionId: 'original', action: 'cancel-receive' };
  const journal = migrationScope();
  const file = path.join(journal.root, 'receipts', request.id + '.json');
  return { controller, admission, invoke, request, journal, file };
}

async function material(f: Fixture, options: { media?: number; peer?: string } = {}) {
  const inbox = path.join(f.account, 'peer-attachment-inbox');
  const store = createPeerAttachmentStore(() => ({ root: inbox, current: () => true }));
  async function upload(data: Buffer, peer = options.peer ?? 'peer') {
    const integrity = { size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
    const begin = await store.handlePeerAttachment(peer, { op: 'begin', ...integrity });
    assert.ok('ticket' in begin && begin.ticket);
    const ticket = begin.ticket;
    await store.handlePeerAttachment(peer, { op: 'write', ticket, offset: 0, data });
    await store.handlePeerAttachment(peer, { op: 'finish', ticket });
    return { ref: buildPeerAttachmentRef({ ...integrity, ticket }), ...integrity };
  }
  const workingDir = path.join(f.root, 'source-' + randomUUID());
  await fs.mkdir(workingDir);
  await fs.writeFile(path.join(workingDir, 'note.md'), 'example');
  const key = Buffer.alloc(32, 11);
  const archive = await createRecoveryArchive(workingDir, randomUUID(), f.root, key, '', Buffer.alloc(12, 12));
  const workspace = { version: 1, archive, key: key.toString('base64'), unpackedBytes: 7 };
  const manifest = Buffer.from(JSON.stringify(workspace));
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '1.0.0', platform: 'darwin', exportedAt: '2026-07-04T00:00:00.000Z',
    title: '会话', agentKind: 'acp', providerId: f.providerId, workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: [], activeSdkSessionId: null, exportFidelity: 'db-only', counts: { messages: 1, media: options.media ?? 0 },
    entries: [], transcripts: [],
  }));
  zip.file('session.json', JSON.stringify({ providerId: f.providerId, model: 'example', title: '会话', migrationSourceId: 'original' }));
  zip.file('messages.jsonl', JSON.stringify({ id: 'm', clientId: 'sample', role: 'user', content: '"hello"', createdAt: 1 }));
  zip.file('media-map.json', JSON.stringify({ entries: [] }));
  const files = {
    manifest: await upload(manifest), workspace: await upload(await fs.readFile(path.join(f.root, archive.file))),
    session: await upload(buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' }))),
  };
  return { files, workspace, upload };
}

async function incomingCopy(t: TestContext, options: TaskCopyHostOptions = {}) {
  const f = await fixture(t, {}, options);
  const endpoint = target(f);
  const { files, workspace, upload } = await material(f);
  const receive = { ...endpoint.request, action: 'receive', targetProject: null, files };
  const status = { ...endpoint.request, action: 'receipt' };
  const count = () => f.raw.prepare('SELECT id FROM sessions').all().length;
  const leftovers = async () => (await fs.readdir(endpoint.journal.root).catch(() => [] as string[]))
    .filter(name => /^(receiving|project)-/.test(name));
  return { ...f, ...endpoint, files, workspace, upload, receive, status, count, leftovers };
}

async function read(file: string) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function absent(file: string) {
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
}

test('Host receiver keeps copy caps without offering moves to desktop or unknown senders', async t => {
  const f = await fixture(t);
  const { invoke } = target(f);
  for (const request of [{ action: 'caps' }, { action: 'caps', peerMove: '1' }, { action: 'caps', peerMove: true }]) {
    assert.deepEqual(await invoke(request),
      { supported: true, deviceId: 'self', projects: [], agents: ['acp'], acpProviders: [f.providerId] });
  }
});

test('Host receiver offers plain ACP copies only and refuses other requests before reserving anything', async t => {
  const f = await fixture(t);
  const { invoke, request, journal } = target(f);
  assert.deepEqual(await invoke({ action: 'caps', peerMove: 1 }),
    { supported: true, deviceId: 'self', projects: [], taskMove: true, peerMove: 1, agents: ['acp'], acpProviders: [f.providerId] });
  const resources = { transferBytes: 1, unpackedBytes: 1, contextBytes: 1, manifestBytes: 1, repositoryBytes: 0, entries: 1 };
  assert.deepEqual(await invoke({ action: 'preflight', targetProject: null, resources }),
    { supported: true, deviceId: 'self', peerCopy: 1, peerMove: 1, peerProject: 1, peerMedia: 1 });
  assert.equal((await invoke({ action: 'preflight', targetProject: null, resources: { ...resources, repositoryBytes: 1 } })).peerMove, 1);
  await assert.rejects(invoke({ action: 'preflight', targetProject: null, resources: { ...resources, repositoryBytes: maxRepository + 1 } }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(invoke({ action: 'preflight', targetProject: f.root, resources }), /MIGRATION_TARGET_UNKNOWN/);
  await assert.rejects(invoke({ action: 'preflight', targetProject: null, resources: { ...resources, transcriptBytes: 1 } }), /MIGRATION_UNSUPPORTED/);
  for (const action of ['status', 'retry', 'cancel', 'move-info']) {
    await assert.rejects(invoke({ action, sessionId: 'task' }), /MIGRATION_UNSUPPORTED/);
  }
  await assert.rejects(invoke({ action: 'start', sessionId: 'task', targetDeviceId: 'self', targetProject: null }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(invoke(request, 'other'));
  await assert.rejects(invoke(request, 'peer', 'other'));
  assert.deepEqual(await fs.readdir(journal.root).catch(() => []), []);
});

test('Host receiver imports a peer-bound encrypted workspace and SQLite session exactly once', async t => {
  const f = await incomingCopy(t);
  const result = await f.invoke(f.receive);
  assert.equal(result.stage, 'active');
  assert.match(result.handoff?.digest ?? '', /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.invoke(f.receive), result);
  assert.deepEqual(await f.invoke(f.status), result);
  assert.equal(f.count(), 1);
  const record = f.journal.readIncoming(f.request.id)!;
  assert.equal(record.receiverDeviceId, 'self');
  assert.equal(path.dirname(record.workingDir), f.journal.root);
  assert.equal(await fs.readFile(path.join(record.workingDir, 'note.md'), 'utf8'), 'example');
  assert.deepEqual(f.raw.prepare('SELECT client_id FROM messages WHERE id=?').get(record.copyProof!.messageId), { client_id: 'sample' });
  assert.deepEqual(await f.invoke(f.request), result);
  assert.equal(f.journal.readIncoming(f.request.id)?.stage, 'active');
  assert.deepEqual(await f.leftovers(), [record.workingDir].map(dir => path.basename(dir)));
});

test('Host receiver refuses a copy that does not fit its memory budget before any journal, project or SQLite write, and imports it once it fits', async t => {
  const f = await incomingCopy(t);
  const resources = { transferBytes: 4096, unpackedBytes: 4096, contextBytes: 2048, manifestBytes: 2048, repositoryBytes: 0, entries: 1 };
  f.pinMemory(1024);
  await assert.rejects(f.invoke({ action: 'preflight', targetProject: null, resources }), /MIGRATION_NO_MEMORY/);
  await assert.rejects(f.invoke(f.receive), /MIGRATION_NO_MEMORY/);
  assert.deepEqual([f.count(), f.journal.readIncoming(f.request.id), await f.leftovers()], [0, null, []]);
  f.pinMemory(1024 ** 3);
  assert.equal((await f.invoke(f.receive)).stage, 'active');
  assert.equal(f.count(), 1);
});

test('Host receiver creates a copy in a fresh folder inside a listed existing project, never overwriting, and replays it once', async t => {
  const f = await incomingCopy(t);
  const project = path.join(f.root, 'existing-project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'note.md'), 'kept');
  const resources = { transferBytes: 1, unpackedBytes: 1, contextBytes: 1, manifestBytes: 1, repositoryBytes: 0, entries: 1 };
  await assert.rejects(f.invoke({ action: 'preflight', targetProject: project, resources }), /MIGRATION_TARGET_UNKNOWN/);
  f.raw.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(project, 1);
  assert.deepEqual((await f.invoke({ action: 'caps' })).projects, [project]);
  assert.equal((await f.invoke({ action: 'preflight', targetProject: project, resources })).peerProject, 1);
  await assert.rejects(f.invoke({ ...f.receive, targetProject: path.join(project, 'nested') }), /MIGRATION_TARGET_UNKNOWN/);
  const result = await f.invoke({ ...f.receive, targetProject: project });
  assert.equal(result.stage, 'active');
  assert.deepEqual(await f.invoke({ ...f.receive, targetProject: project }), result);
  await assert.rejects(f.invoke(f.receive), /MIGRATION_ID_CONFLICT/);
  const record = f.journal.readIncoming(f.request.id)!;
  assert.equal(path.dirname(record.workingDir), project);
  assert.match(path.basename(record.workingDir), /^cindy-[0-9a-f]{8}-/);
  assert.equal(record.selectedProject?.project, project);
  assert.equal(await fs.readFile(path.join(record.workingDir, 'note.md'), 'utf8'), 'example');
  assert.equal(await fs.readFile(path.join(project, 'note.md'), 'utf8'), 'kept');
  assert.deepEqual(f.raw.prepare('SELECT working_dir AS dir FROM sessions').all(), [{ dir: record.workingDir }]);
  assert.deepEqual(await f.leftovers(), []);
});

for (const event of ['rejected', 'hold'] as const) {
  test('Host receiver removes only its own files from an existing project after a ' + event + ' import and keeps user files', async t => {
    const f = await incomingCopy(t);
    const project = path.join(f.root, 'existing-project');
    await fs.mkdir(project);
    f.raw.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(project, 1);
    const original = f.client.tx;
    let calls = 0;
    f.client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
      if (name !== 'session.importShare' || ++calls > 1) return original(name, input, transfer, check);
      const dir = JSON.parse(sync.readFileSync(f.file, 'utf8')).workingDir;
      if (event === 'hold') { f.hold(); f.state.held = false; return original(name, input, transfer, check); }
      await fs.writeFile(path.join(dir, 'mine.md'), 'user');
      check!();
      throw new Error('SQLITE_CONSTRAINT');
    };
    const receive = { ...f.receive, targetProject: project };
    await assert.rejects(f.invoke(receive));
    const unsent = await read(f.file);
    assert.deepEqual([unsent.stage, unsent.commitPending, f.count()], ['receiving', false, 0]);
    if (event === 'hold') await fs.writeFile(path.join(unsent.workingDir, 'mine.md'), 'user');
    const next = target(f);
    const result = await next.invoke(receive);
    assert.equal(result.stage, 'active');
    const record = f.journal.readIncoming(f.request.id)!;
    assert.notEqual(record.workingDir, unsent.workingDir);
    assert.deepEqual([f.count(), calls], [1, 2]);
    assert.equal(await fs.readFile(path.join(unsent.workingDir, 'mine.md'), 'utf8'), 'user');
    assert.deepEqual((await fs.readdir(project)).sort(), [path.basename(record.workingDir), path.basename(unsent.workingDir)].sort());
  });
}

test('Host receiver deletes an untouched unsent copy from an existing project before retrying it', async t => {
  const f = await incomingCopy(t);
  const project = path.join(f.root, 'existing-project');
  await fs.mkdir(project);
  f.raw.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(project, 1);
  const original = f.client.tx;
  let calls = 0;
  f.client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
    if (name === 'session.importShare' && ++calls === 1) { f.hold(); f.state.held = false; }
    return original(name, input, transfer, check);
  };
  const receive = { ...f.receive, targetProject: project };
  await assert.rejects(f.invoke(receive));
  const unsent = await read(f.file);
  assert.equal(await fs.readFile(path.join(unsent.workingDir, 'note.md'), 'utf8'), 'example');
  assert.equal((await target(f).invoke(receive)).stage, 'active');
  assert.deepEqual(await fs.readdir(project), [path.basename(f.journal.readIncoming(f.request.id)!.workingDir)]);
});

test('Host receiver refuses task copies while this Host is preparing maintenance, before any write', async t => {
  let accepting = true;
  const f = await incomingCopy(t);
  const tracked: boolean[] = [];
  Object.assign(f.link, { trackTaskMigrationActivity(admit: boolean) {
    if (admit && !accepting) throw new Error('MIGRATION_HOST_NOT_READY');
    tracked.push(admit);
    return () => {};
  } });
  accepting = false;
  await assert.rejects(f.invoke(f.receive), /MIGRATION_HOST_NOT_READY/);
  assert.deepEqual([f.count(), await f.leftovers(), tracked], [0, [], []]);
  await absent(f.file);
  assert.equal((await f.invoke(f.request)).stage, 'cancelled');
  assert.deepEqual(tracked, [false]);
  accepting = true;
  assert.equal((await f.invoke(f.receive)).stage, 'cancelled');
  assert.equal(f.count(), 0);
});

test('Host receiver refuses unsupported copy content before any journal, project or SQLite write', async t => {
  const f = await incomingCopy(t);
  const changed = (files: Partial<typeof f.files> & Record<string, unknown>) => ({ ...f.receive, files: { ...f.files, ...files } });
  await assert.rejects(f.invoke(changed({ repository: f.files.manifest })), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke(changed({ transcripts: [f.files.manifest] })), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke({ ...f.receive, targetProject: f.root }), /MIGRATION_TARGET_UNKNOWN/);
  assert.deepEqual(await fs.readdir(f.journal.root).catch(() => []), []);
  const foreign = await f.upload(Buffer.from(JSON.stringify(f.workspace)), 'other');
  await assert.rejects(f.invoke(changed({ manifest: foreign })));
  const moved = async (move: unknown) => changed({ manifest: await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move }))) });
  await assert.rejects(f.invoke(await moved({ autoContinue: 'yes' })), /MIGRATION_INVALID_MANIFEST/);
  await assert.rejects(f.invoke(await moved({ autoContinue: false, sourceWorkingDir: '/elsewhere', prefs: {} })), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke(await moved({ autoContinue: true })), /MIGRATION_UNSUPPORTED/);
  const escaped = structuredClone(f.workspace);
  (escaped.archive.files as Record<string, unknown>)['../outside'] = (escaped.archive.files as Record<string, unknown>)['note.md'];
  await assert.rejects(f.invoke(changed({ manifest: await f.upload(Buffer.from(JSON.stringify(escaped))) })), /MIGRATION_INVALID_MANIFEST/);
  const media = await material(f, { media: 1 });
  await assert.rejects(f.invoke({ ...f.receive, files: media.files }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke({ ...f.receive, sourceSessionId: 'alien' }), /INCOMPLETE_CONTEXT/);
  f.harness.availability.state = 'unavailable';
  await assert.rejects(f.invoke(f.receive), /TARGET_MODEL_UNAVAILABLE/);
  assert.equal(f.count(), 0);
  assert.deepEqual(await f.leftovers(), []);
  await absent(f.file);
  assert.equal((await f.invoke(f.status)).stage, undefined);
  assert.equal((await f.invoke(f.request)).stage, 'cancelled');
  f.harness.availability.state = 'available';
  assert.equal((await f.invoke(f.receive)).stage, 'cancelled');
  assert.equal(f.count(), 0);
});

test('Host receiver imports a move without auto-continue with its arrival divider and reports it as a move', async t => {
  const f = await incomingCopy(t);
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: false } })));
  const result = await f.invoke({ ...f.receive, files: { ...f.files, manifest } });
  assert.equal(result.stage, 'active');
  assert.deepEqual(result.handoff, { id: f.request.id, sourceDeviceId: 'peer', sourceSessionId: 'original', digest: result.handoff?.digest, move: true });
  assert.deepEqual(await f.invoke(f.status), result);
  const record = f.journal.readIncoming(f.request.id)!;
  assert.deepEqual(record.move, { autoContinue: false, divided: true });
  assert.deepEqual(f.raw.prepare('SELECT id, role, agent_meta AS meta FROM messages WHERE client_id = ?').all('task-move:' + f.request.id + ':in'),
    [{ id: record.copyProof!.dividerId, role: 'assistant', meta: JSON.stringify({ taskMove: { direction: 'in', from: '', to: '' } }) }]);
  assert.equal(f.count(), 1);
});

function movedBindings(sourceWorkingDir: string) {
  return {
    autoContinue: false, sourceWorkingDir,
    bindings: {
      schedules: [{ id: 'weekly', sessionId: 'original', paused: false, input: {
        name: 'Weekly', prompt: 'check in', kind: 'cron', cronExpr: '0 9 * * 1', timezone: 'UTC', recurring: true, agentKind: 'acp',
        useWorktree: false, workspaceKind: 'project', workingDir: sourceWorkingDir, notify: { desktop: false, feishu: false },
      } }],
      goals: [{ sessionId: 'original', objective: 'ship it', status: 'active', budgetTokens: null, maxTurns: 5, noProgressLimit: 3,
        turnsUsed: 2, tokensUsed: 40, startedAt: 10 }],
    },
  };
}

test('Host receiver without binding owners refuses a move that carries schedules or a Goal before any write', async t => {
  const f = await incomingCopy(t);
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: movedBindings('/source/project') })));
  await assert.rejects(f.invoke({ ...f.receive, files: { ...f.files, manifest } }), /MIGRATION_UNSUPPORTED/);
  assert.deepEqual([f.count(), await f.leftovers()], [0, []]);
  await absent(f.file);
});

test('Host receiver restores moved schedules and a Goal once with binding owners and reports them in every receipt', async t => {
  const resources = { transferBytes: 1, unpackedBytes: 1, contextBytes: 1, manifestBytes: 1, repositoryBytes: 0, entries: 1 };
  const f = await incomingCopy(t, { bindings: true });
  assert.equal((await f.invoke({ action: 'preflight', targetProject: null, resources })).peerBindings, 1);
  const moved = async (move: unknown) => ({ ...f.receive, files: { ...f.files,
    manifest: await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move }))) } });
  const valid = movedBindings('/source/project');
  for (const move of [
    { ...valid, sourceWorkingDir: 'relative' }, { ...valid, bindings: { schedules: [], goals: [] } },
    { ...valid, bindings: { ...valid.bindings, goals: [{ ...valid.bindings.goals[0], sessionId: 'alien' }] } },
  ]) await assert.rejects(f.invoke(await moved(move)), /MIGRATION_INVALID_MANIFEST/);
  assert.equal(f.count(), 0);
  const result = await f.invoke(await moved(valid));
  assert.deepEqual([result.stage, result.restoredBindings], ['active', { schedules: ['weekly'], goals: ['original'] }]);
  const record = f.journal.readIncoming(f.request.id)!;
  assert.deepEqual(record.move, { ...valid, divided: true, restored: { schedules: ['weekly'], goals: ['original'] } });
  const schedules = () => f.raw.prepare('SELECT name, status, target_session_id AS target, working_dir AS dir FROM schedules').all();
  assert.deepEqual(schedules(), [{ name: 'Weekly', status: 'active', target: f.request.id, dir: record.workingDir }]);
  assert.deepEqual(f.raw.prepare('SELECT session_id AS id, status, last_reason AS reason FROM session_goals').all(),
    [{ id: f.request.id, status: 'paused', reason: 'paused: task moved to this computer' }]);
  assert.deepEqual(await f.invoke(f.status), result);
  assert.equal(schedules().length, 1);
});

test('Host receiver leaves a moved schedule whose folder climbs out of the moved project unrestored and maps the rest into the new folder', async t => {
  const f = await incomingCopy(t, { bindings: true });
  const valid = movedBindings('/source/project');
  const [weekly] = valid.bindings.schedules;
  const schedule = (id: string, name: string, dirs: Record<string, string>) => ({ ...weekly, id, input: { ...weekly.input, name, ...dirs } });
  const move = { ...valid, bindings: { goals: [], schedules: [
    weekly,
    schedule('nested', 'Nested', { workingDir: '/source/project/a/../b' }),
    schedule('escape', 'Escape', { workingDir: '/source/project/../../outside' }),
    schedule('parent', 'Parent', { inheritedProjectDir: '/source/project/..' }),
  ] } };
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move })));
  const result = await f.invoke({ ...f.receive, files: { ...f.files, manifest } });
  assert.deepEqual([result.stage, result.restoredBindings], ['active', { schedules: ['weekly', 'nested'], goals: [] }]);
  const record = f.journal.readIncoming(f.request.id)!;
  assert.deepEqual(f.raw.prepare('SELECT name, working_dir AS dir, inherited_project_dir AS inherited FROM schedules ORDER BY name').all(), [
    { name: 'Nested', dir: record.workingDir + '/a/../b', inherited: null },
    { name: 'Weekly', dir: record.workingDir, inherited: null },
  ]);
  assert.deepEqual(await f.invoke(f.status), result);
});

test('Host receiver delivers a journaled arrival continuation exactly once after its input queue restarts', async t => {
  const sent: string[] = [];
  let restart!: () => Promise<void>;
  let live!: ReturnType<typeof createArrivalQueue>;
  const f = await incomingCopy(t, { queue: (raw, lease) => {
    const start = () => createArrivalQueue(raw, sent, { profile: lease.profile, current: () => lease });
    live = start();
    restart = async () => { await live.dispose(); live = start(); };
    t.after(() => live.dispose());
    return new Proxy({}, { get: (_, key) => {
      const value = Reflect.get(live, key);
      return typeof value === 'function' ? value.bind(live) : value;
    } });
  } });
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: true } })));
  assert.equal((await f.invoke({ ...f.receive, files: { ...f.files, manifest } })).stage, 'active');
  const record = f.journal.readIncoming(f.request.id)!;
  const modes = f.raw.prepare('SELECT permission_mode AS permissionMode, plan_mode_enabled AS planMode FROM sessions WHERE id = ?');
  assert.deepEqual(modes.get(f.request.id), { permissionMode: 'ask', planMode: 0 });
  f.raw.prepare("UPDATE sessions SET permission_mode = 'acceptEdits', plan_mode_enabled = 1 WHERE id = ?").run(f.request.id);
  const busy = await live.maker.createSession({ id: f.request.id, agentKind: 'acp', workingDir: record.workingDir });
  busy.running = true;
  const enqueue = live.enqueue;
  live.enqueue = (async (...args: Parameters<typeof enqueue>) => {
    await enqueue(...args);
    throw new Error('synthetic crash after the continuation was queued');
  }) as typeof enqueue;
  await assert.rejects(f.invoke(f.status), /synthetic crash/);
  const clientId = 'task-move-continue:' + f.request.id;
  const queued = f.journal.readIncoming(f.request.id)!;
  assert.deepEqual([queued.move, sent], [{ autoContinue: true, divided: true }, []]);
  assert.match(queued.copyProof?.prompt ?? '', /moved from another computer to this computer/);
  assert.match(String((f.raw.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get(f.request.id) as { payload: string }).payload), new RegExp(clientId));
  await restart();
  const settled = await f.invoke(f.status);
  assert.deepEqual(settled.handoff, {
    id: f.request.id, sourceDeviceId: 'peer', sourceSessionId: 'original', digest: settled.handoff?.digest, move: true, continuation: 'accepted',
  });
  await until(() => sent.length > 0, 'restored continuation dispatch');
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(queued.copyProof!.prompt!));
  const { permissionMode, planMode } = live.maker.sessions.get(f.request.id)!.options;
  assert.deepEqual({ permissionMode, planMode }, { permissionMode: 'acceptEdits', planMode: true });
  assert.deepEqual(await f.invoke(f.status), settled);
  assert.deepEqual(f.raw.prepare("SELECT role FROM messages WHERE client_id = ?").all(clientId), [{ role: 'user' }]);
  assert.equal(sent.length, 1);
});

for (const revoke of ['disconnect', 'device', 'hold'] as const) {
  test('Host receiver stops an arrival continuation before SQLite commit when revoked mid-enqueue (' + revoke + ') and allows an authorized retry on the same live queue', async t => {
    const sent: string[] = [];
    let live!: ReturnType<typeof createArrivalQueue>;
    const f = await incomingCopy(t, { queue: (raw, lease) => {
      live = createArrivalQueue(raw, sent, { profile: lease.profile, current: () => lease });
      t.after(() => live.dispose());
      return live;
    } });
    const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: true } })));
    assert.equal((await f.invoke({ ...f.receive, files: { ...f.files, manifest } })).stage, 'active');

    const originalExec = f.client.exec.bind(f.client);
    let intercepted = false;
    f.client.exec = async (sql: string, params?: unknown[], preSend?: () => void) => {
      if (!intercepted && sql.includes('agent_input_queue_snapshots')) {
        intercepted = true;
        if (revoke === 'disconnect') f.controller.abort();
        if (revoke === 'device') f.session.epoch++;
        if (revoke === 'hold') f.hold();
      }
      return originalExec(sql, params, preSend);
    };

    await assert.rejects(f.invoke(f.status));
    assert.equal(intercepted, true);
    const clientId = 'task-move-continue:' + f.request.id;
    assert.equal(
      f.raw.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get(f.request.id),
      undefined,
    );
    assert.deepEqual(f.raw.prepare('SELECT role FROM messages WHERE client_id = ?').all(clientId), []);
    assert.equal(sent.length, 0);
    assert.equal(f.journal.readIncoming(f.request.id)!.move?.continued, undefined);
    const projectionAfterAbort = live.projection(f.request.id);
    assert.equal(projectionAfterAbort.pendingQueue.length, 0);
    assert.equal(projectionAfterAbort.error, null);

    f.state.held = false;
    const retry = target(f);
    const settled = await retry.invoke(f.status);
    assert.equal(settled.handoff?.continuation, 'accepted');
    await until(() => sent.length > 0, 'authorized arrival retry dispatch');
    assert.equal(sent.length, 1);
    assert.deepEqual(f.raw.prepare('SELECT role FROM messages WHERE client_id = ?').all(clientId), [{ role: 'user' }]);
  });
}

test('Host receiver does not unarchive or enqueue an arrival continuation if the session is archived before enqueue reads it', async t => {
  const sent: string[] = [];
  let live!: ReturnType<typeof createArrivalQueue>;
  const f = await incomingCopy(t, { queue: (raw, lease) => {
    live = createArrivalQueue(raw, sent, { profile: lease.profile, current: () => lease });
    t.after(() => live.dispose());
    return live;
  } });
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: true } })));
  assert.equal((await f.invoke({ ...f.receive, files: { ...f.files, manifest } })).stage, 'active');

  const originalEnqueue = live.enqueue.bind(live);
  let archived = false;
  live.enqueue = (async (...args: Parameters<typeof originalEnqueue>) => {
    if (!archived) {
      archived = true;
      f.raw.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(f.request.id);
    }
    return originalEnqueue(...args);
  }) as typeof live.enqueue;

  const first = await f.invoke(f.status);
  assert.equal(archived, true);
  assert.equal(first.handoff?.continuation, 'pending');
  assert.equal((f.raw.prepare('SELECT status FROM sessions WHERE id = ?').get(f.request.id) as { status: string }).status, 'archived');
  assert.equal(sent.length, 0);
  assert.equal(
    f.raw.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get(f.request.id),
    undefined,
  );
});

test('Host receiver refuses to resume a restored arrival queue if revoked while restoring from SQLite', async t => {
  const sent: string[] = [];
  let restart!: () => Promise<void>;
  let live!: ReturnType<typeof createArrivalQueue>;
  let restoreGate: (() => Promise<void>) | undefined;
  const f = await incomingCopy(t, { queue: (raw, lease) => {
    const start = () => createArrivalQueue(raw, sent, { profile: lease.profile, current: () => lease }, {
      loadQueueSnapshot: async (id, options) => {
        const snapshot = await loadAgentInputQueueSnapshotState(id, options);
        if (restoreGate) {
          const gate = restoreGate;
          restoreGate = undefined;
          await gate();
        }
        return snapshot;
      },
    });
    live = start();
    restart = async () => { await live.dispose(); live = start(); };
    t.after(() => live.dispose());
    return new Proxy({}, { get: (_, key) => {
      const value = Reflect.get(live, key);
      return typeof value === 'function' ? value.bind(live) : value;
    } });
  } });
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: true } })));
  assert.equal((await f.invoke({ ...f.receive, files: { ...f.files, manifest } })).stage, 'active');
  const record = f.journal.readIncoming(f.request.id)!;
  const busy = await live.maker.createSession({ id: f.request.id, agentKind: 'acp', workingDir: record.workingDir });
  busy.running = true;
  const enqueue = live.enqueue;
  live.enqueue = (async (...args: Parameters<typeof enqueue>) => {
    await enqueue(...args);
    throw new Error('synthetic crash after queueing');
  }) as typeof enqueue;
  await assert.rejects(f.invoke(f.status), /synthetic crash/);
  await restart();

  const restoreEntered = Promise.withResolvers<void>();
  const releaseRestore = Promise.withResolvers<void>();
  restoreGate = async () => {
    restoreEntered.resolve();
    await releaseRestore.promise;
  };
  const pending = f.invoke(f.status);
  await restoreEntered.promise;
  f.session.epoch++;
  releaseRestore.resolve();

  await assert.rejects(pending);
  assert.equal(sent.length, 0);
  assert.equal(f.journal.readIncoming(f.request.id)!.move?.continued, undefined);

  const settled = await target(f).invoke(f.status);
  assert.equal(settled.handoff?.continuation, 'accepted');
  await until(() => sent.length > 0, 'authorized resumed arrival dispatch');
  assert.equal(sent.length, 1);
});

test('Host receiver keeps restored arrival pending without marking continued when the session is archived before startup resume', async t => {
  const sent: string[] = [];
  let restart!: () => Promise<void>;
  let live!: ReturnType<typeof createArrivalQueue>;
  const f = await incomingCopy(t, { queue: (raw, lease) => {
    const start = () => createArrivalQueue(raw, sent, { profile: lease.profile, current: () => lease });
    live = start();
    restart = async () => { await live.dispose(); live = start(); };
    t.after(() => live.dispose());
    return new Proxy({}, { get: (_, key) => {
      const value = Reflect.get(live, key);
      return typeof value === 'function' ? value.bind(live) : value;
    } });
  } });
  const manifest = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: true } })));
  assert.equal((await f.invoke({ ...f.receive, files: { ...f.files, manifest } })).stage, 'active');
  const record = f.journal.readIncoming(f.request.id)!;
  const busy = await live.maker.createSession({ id: f.request.id, agentKind: 'acp', workingDir: record.workingDir });
  busy.running = true;
  const enqueue = live.enqueue;
  live.enqueue = (async (...args: Parameters<typeof enqueue>) => {
    await enqueue(...args);
    throw new Error('synthetic crash after queueing');
  }) as typeof enqueue;
  await assert.rejects(f.invoke(f.status), /synthetic crash/);
  await restart();

  f.raw.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(f.request.id);
  const blocked = await f.invoke(f.status);
  assert.equal(blocked.handoff?.continuation, 'pending');
  assert.equal(sent.length, 0);
  assert.equal(f.journal.readIncoming(f.request.id)!.move?.continued, undefined);

  f.raw.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(f.request.id);
  const settled = await target(f).invoke(f.status);
  assert.equal(settled.handoff?.continuation, 'accepted');
  await until(() => sent.length > 0, 'resumed arrival after unarchiving');
  assert.equal(sent.length, 1);
  assert.equal(f.journal.readIncoming(f.request.id)!.move?.continued, true);
});

for (const [event, recoveries] of [
  ['hold', ['retry', 'cancel']], ['disconnect', ['retry', 'cancel']], ['rejected', ['retry', 'cancel']],
  ['account', ['none']], ['device', ['none']], ['database', ['none']],
] as const) {
  for (const recovery of recoveries) {
    test('Host receiver settles a definite SQLite rollback on ' + event + (recovery === 'none' ? ' as unsent' : ' so the sender can ' + recovery), async t => {
      const f = await incomingCopy(t);
      const original = f.client.tx;
      let calls = 0;
      f.client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
        calls++;
        assert.equal(name, 'session.importShare');
        if (calls > 1) return original(name, input, transfer, check);
        if (event === 'rejected') {
          check!();
          assert.equal(JSON.parse(sync.readFileSync(f.file, 'utf8')).commitPending, true);
          throw new Error('SQLITE_CONSTRAINT');
        }
        if (event === 'hold') { f.hold(); f.state.held = false; }
        if (event === 'disconnect') f.controller.abort();
        if (event === 'account') f.switchOwner('synthetic-b');
        if (event === 'device') f.session.epoch++;
        if (event === 'database') setCurrentDbClient(f.client, f.owner.dataOwnerId!);
        return original(name, input, transfer, check);
      };
      await assert.rejects(f.invoke(f.receive));
      assert.equal(calls, 1);
      assert.equal(f.count(), 0);
      const unsent = await read(f.file);
      assert.equal(unsent.stage, 'receiving');
      assert.equal(unsent.commitPending, false);
      assert.ok(!(await fs.readdir(f.journal.root)).some(name => name.startsWith('receiving-')));
      if (recovery === 'none') return;
      const next = target(f);
      assert.equal((await next.invoke(f.status)).stage, undefined);
      if (recovery === 'cancel') {
        assert.equal((await next.invoke(f.request)).stage, 'cancelled');
        assert.equal((await next.invoke(f.receive)).stage, 'cancelled');
        assert.equal((await next.invoke(f.status)).stage, 'cancelled');
        assert.equal(calls, 1);
        assert.equal(f.count(), 0);
        assert.deepEqual(await f.leftovers(), []);
        return;
      }
      const result = await next.invoke(f.receive);
      assert.equal(result.stage, 'active');
      assert.deepEqual(await next.invoke(f.status), result);
      assert.deepEqual(await next.invoke(f.request), result);
      assert.equal(calls, 2);
      assert.equal(f.count(), 1);
      const record = f.journal.readIncoming(f.request.id)!;
      assert.notEqual(record.workingDir, unsent.workingDir);
      assert.equal(await fs.readFile(path.join(record.workingDir, 'note.md'), 'utf8'), 'example');
      assert.deepEqual(await f.leftovers(), [path.basename(record.workingDir)]);
    });
  }
}

test('Host receiver keeps an unknown SQLite outcome pending and refuses retry and cancel', async t => {
  const f = await incomingCopy(t);
  let calls = 0;
  f.client.tx = async (_name: string, _input: unknown, _transfer?: unknown[], check?: () => void) => {
    calls++;
    check!();
    throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'synthetic lost reply');
  };
  await assert.rejects(f.invoke(f.receive), { code: DB_TRANSPORT_OUTCOME_UNKNOWN });
  assert.equal(calls, 1);
  assert.equal(f.count(), 0);
  const pending = await read(f.file);
  assert.equal(pending.stage, 'receiving');
  assert.equal(pending.commitPending, true);
  assert.deepEqual(await f.leftovers(), [path.basename(pending.workingDir)]);
  const next = target(f);
  assert.equal((await next.invoke(f.status)).stage, 'receiving');
  await assert.rejects(next.invoke(f.request), /CANNOT_CANCEL/);
  await assert.rejects(next.invoke(f.receive), /CANNOT_CANCEL/);
  assert.equal(calls, 1);
  assert.deepEqual(await read(f.file), pending);
  assert.deepEqual(await f.leftovers(), [path.basename(pending.workingDir)]);
});

test('Host receiver holds the incoming lock through SQL and reconciles a lost reply without a second import', async t => {
  const f = await incomingCopy(t);
  const original = f.client.tx;
  let calls = 0;
  f.client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
    calls++;
    await assert.rejects(target(f).invoke(f.status), /TARGET_BUSY/);
    await assert.rejects(target(f).invoke(f.receive), /TARGET_BUSY/);
    const result = await original(name, input, transfer, check);
    f.controller.abort();
    return result;
  };
  await assert.rejects(f.invoke(f.receive));
  assert.equal(f.count(), 1);
  const pending = f.journal.readIncoming(f.receive.id)!;
  assert.equal(pending.stage, 'receiving');
  const next = target(f);
  const id = pending.copyProof!.messageId;
  f.raw.prepare("UPDATE messages SET id='foreign' WHERE id=?").run(id);
  await assert.rejects(next.invoke(f.status), /CONFLICT/);
  f.raw.prepare("UPDATE messages SET id=? WHERE id='foreign'").run(id);
  await fs.rename(pending.workingDir, pending.workingDir + '.old');
  await fs.mkdir(pending.workingDir);
  await assert.rejects(next.invoke(f.status), /CONFLICT/);
  await fs.rmdir(pending.workingDir);
  await fs.rename(pending.workingDir + '.old', pending.workingDir);
  next.admission.assertDelivery = () => {
    if (JSON.parse(sync.readFileSync(f.file, 'utf8')).stage === 'active' && !f.state.held) f.hold();
  };
  const receipt = await next.invoke(f.status);
  assert.equal(f.state.held, true);
  assert.equal(receipt.stage, 'active');
  f.state.held = false;
  next.admission.assertDelivery = () => {};
  assert.deepEqual(await next.invoke(f.receive), receipt);
  assert.deepEqual(await next.invoke(f.status), receipt);
  assert.equal(calls, 1);
  assert.equal(f.count(), 1);
});

async function assetCopy(t: TestContext, options: { image?: Buffer; git?: boolean; move?: boolean } = {}) {
  const f = await incomingCopy(t);
  const { git = true, move = true, image = taskImage } = options;
  const source = path.join(f.root, 'asset-source');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'note.md'), 'example');
  if (git) {
    setupLocalTaskGit(source);
    prepareIndexRefresh(source, 'unchanged');
  }
  const stage = await fs.mkdtemp(path.join(f.root, 'asset-stage-'));
  const repo = git ? await captureRepository(source, localRepository(source)!, stage, f.request.id, () => {}, readOwned) : undefined;
  const key = Buffer.alloc(32, 7);
  const archive = await createRecoveryArchive(source, randomUUID(), stage, key, '', Buffer.alloc(12, 8));
  const { bytes } = await inventoryProject(source, () => {});
  const workspace = { version: 1, archive, key: key.toString('base64'), unpackedBytes: bytes,
    ...(move && { move: { autoContinue: false } }), ...(repo && { git: repo.git }) };
  const zipPath = 'media/blobs/1-' + taskImageHash + '.png';
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '1.0.0', platform: 'darwin', exportedAt: '2026-07-04T00:00:00.000Z',
    title: '会话', agentKind: 'acp', providerId: f.providerId, workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: [], activeSdkSessionId: null, exportFidelity: 'db-only', counts: { messages: 1, media: 1 }, entries: [], transcripts: [],
  }));
  zip.file('session.json', JSON.stringify({ providerId: f.providerId, model: 'example', title: '会话', migrationSourceId: 'original' }));
  zip.file('messages.jsonl', JSON.stringify({ id: 'm', clientId: 'sample', role: 'user', content: taskImageContent, createdAt: 1 }));
  zip.file('media-map.json', JSON.stringify({ entries: [{
    url: taskImageUrl, scheme: 'cindy-media', kind: 'blob', filename: taskImageHash + '.png', zipPath,
  }] }));
  zip.file(zipPath, image);
  const files = {
    manifest: await f.upload(Buffer.from(JSON.stringify(workspace))),
    workspace: await f.upload(await fs.readFile(path.join(stage, archive.file))),
    session: await f.upload(buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' }))),
    ...(repo && { repository: await f.upload(repo.repository) }),
  };
  return { ...f, source, repo, receive: { ...f.receive, files } };
}

test('Host receiver restores a moved task with its Git history and image, then keeps answering receipts after the task is used here', async t => {
  const f = await assetCopy(t);
  const result = await f.invoke(f.receive);
  assert.deepEqual([result.stage, result.handoff],
    ['active', { id: f.request.id, sourceDeviceId: 'peer', sourceSessionId: 'original', digest: result.handoff?.digest, move: true }]);
  const record = f.journal.readIncoming(f.request.id)!;
  const dir = record.workingDir;
  checkTaskGit(f.source, dir);
  assert.equal(await fs.readFile(path.join(dir, 'note.md'), 'utf8'), 'example');
  assert.deepEqual([taskImageRefs(f.raw, f.request.id), record.copyProof?.images?.refs.length], [[taskImageHash], 1]);
  const blob = taskImagePath(f.profile);
  assert.deepEqual(await fs.readFile(blob), taskImage);
  assert.deepEqual(await f.invoke(f.status), result);
  refreshTaskIndex(dir, 'unchanged');
  assert.deepEqual(await f.invoke(f.status), result);
  for (const change of ['mode', 'content'] as const) {
    replaceStagedEntry(dir, change);
    assert.deepEqual(await f.invoke(f.status), result);
  }
  await fs.writeFile(blob, Buffer.alloc(taskImage.length));
  f.raw.prepare('UPDATE messages SET content = ? WHERE session_id = ? AND client_id = ?').run('"gone"', f.request.id, 'sample');
  assert.deepEqual(await f.invoke(f.status), result);
  assert.deepEqual([f.count(), f.journal.readIncoming(f.request.id)], [1, record]);
});

for (const fault of ['image', 'bundle', 'copy'] as const) {
  test('Host receiver removes the restored project and imports nothing when the incoming ' + fault + ' is rejected', async t => {
    const f = await assetCopy(t, { ...(fault === 'image' && { image: Buffer.alloc(taskImage.length) }), move: fault !== 'copy' });
    if (fault === 'bundle') {
      const damaged = Buffer.from(f.repo!.repository);
      damaged[damaged.length - 1] ^= 1;
      f.receive.files.repository = await f.upload(damaged);
    }
    await assert.rejects(f.invoke(f.receive), fault === 'image' ? /MIGRATION_ID_CONFLICT/ : /MIGRATION_INVALID_MANIFEST/);
    assert.deepEqual([f.count(), f.raw.prepare('SELECT count(*) FROM media_refs').pluck().get(), await f.leftovers()], [0, 0, []]);
    await absent(f.file);
    assert.equal((await f.invoke(f.request)).stage, 'cancelled');
  });
}
