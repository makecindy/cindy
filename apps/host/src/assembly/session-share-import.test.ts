import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import JSZip from 'jszip';
import { captureProjectRoot } from '@cindy/maker-core/project-root-identity';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { SESSION_SHARE_IMPORT_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/sessionShareImport.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated,
  ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../../desktop/src/main/localDb/client/DbTransport.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { consumeWritableDirectoryPickerGrants, issueWritableDirectoryPickerGrant } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { buildPlainFile, sealPayload } from '../../../desktop/src/main/session-share/xdtshareCrypto.js';
import { installSessionShareWindow, invokeSessionShareImport, pickSessionShareDirectory } from '../../../desktop/src/main/session-share/sessionShareWindowCore.js';
import { XDTSHARE_PLAIN_HEADER_LENGTH } from '../../../desktop/src/main/session-share/xdtshareFormat.pure.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostCodexThreadStorage } from '../agent/codex-thread-storage.js';
import { legacyCodexAccountHome } from '../../../desktop/src/main/maker-host/codex-account-path.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { sessionShareImport } from './session-share-import.js';
import { wireSessionShareImport } from './wiring/session-share-import.js';
import { createSessionControlAdmission } from './wiring/services.js';

const entries = SESSION_SHARE_IMPORT_IPC;
const lifetime = 'internal:document-lifetime';
const password = 'share-fixture-passphrase-7Q';
const channel = (action: string) => 'local-db:session-share:' + action;
type Reply = { status: number; result?: any; error?: { code?: string } };

async function bundle(encrypted: boolean) {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '1.0.0', platform: 'darwin', exportedAt: '2026-07-04T00:00:00.000Z',
    title: '分享会话', agentKind: 'cc', workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: [], activeSdkSessionId: null, exportFidelity: 'db-only', counts: { messages: 1, media: 1 }, entries: [], transcripts: [],
  }));
  zip.file('session.json', JSON.stringify({ model: 'example', title: '分享会话' }));
  zip.file('messages.jsonl', JSON.stringify({ id: 'm', clientId: 'original', role: 'user', content: '"hello"', createdAt: 1 }));
  zip.file('media-map.json', JSON.stringify({ entries: [{ url: 'xdt-file://source/doc.pdf', kind: 'loose', zipPath: 'media/doc.pdf' }] }));
  zip.file('media/doc.pdf', 'imported-attachment-bytes');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  return encrypted ? sealPayload(bytes, password) : buildPlainFile(bytes);
}

function files(root: string): string[] {
  return readdirSync(root, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name));
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-share-import-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', 'global'), importSource = path.join(root, 'source');
  const project = path.join(root, 'project'), inbox = path.join(root, 'inbox');
  for (const dir of [profile, importSource, project, inbox]) await mkdir(dir, { recursive: true });
  const plain = path.join(inbox, 'plain.cindyshare'), sealed = path.join(inbox, 'sealed.cindyshare');
  await writeFile(plain, await bundle(false));
  await writeFile(sealed, await bundle(true));
  const state = { leaseCurrent: true, lose: false };
  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'pi', model: 'm', workingDir: root }),
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent: () => {}, admitLocalRoute: async () => {},
    hub: { publish() {} },
  } as never);
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => queue.isHeldForDesktop());
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(db);
  const tx = client.tx;
  client.tx = (async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
    const result = await tx(name, input, transfer as never, check);
    if (name === 'session.importShare' && state.lose) { state.lose = false; throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'receipt lost'); }
    return result;
  }) as typeof client.tx;
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });
  t.after(() => queue.dispose());
  const readOwner = getActiveDataOwnerPushStamp;
  const original = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(original.close);
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => queue.profileHoldGeneration() };
  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => queue.profileHoldReason(), maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(original);
  t.after(owners.retire);
  const events = createEventHub();
  const created: string[] = [];
  const hub = { ...events, publish(event: Parameters<typeof events.publish>[0]) {
    if (event.type === 'session_changed' && (event as { action?: string }).action === 'create') created.push(String(event.sessionId));
    return events.publish(event);
  } };
  const control = createSessionControlAdmission(occupancy.admission,
    () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(), onAppSessionInvalidated);
  t.after(() => control?.dispose());
  const services = { eventHub: hub, hostWriteRefusal: () => queue.profileHoldReason(), runtime: { owner: 'fixture' },
    currentGateway: () => null, listProviders: async () => ({ providers: [] }), profileDir: profile, captureWave4: owners.capture,
    admission: occupancy.admission, taskWriteAdmission: authority, inputQueue: queue, sessionControlAdmission: control,
    captureDocument: (req: never) => confirmations.captureDocument(req, readOwner, occupancy.admission),
    layout, agentGraph: null, hostLog: { warn() {}, info() {}, error() {}, debug() {} } };
  const wired = wireSessionShareImport(services as never);
  t.after(() => { wired.sessionShareImport.close(); wired.sessionShareExport.close(); });
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const route = createHostIpcRoute({ entries, instanceId, readOwnerStamp: readOwner,
    log: (event: { channel: string; detail?: string }) => { if (event.detail) mismatches.push(`${event.channel} ${event.detail}`); },
    assertWritable: authority.assertWritable, bindings: sessionShareImport.bind(wired as never) });
  const token = randomUUID();
  const server = createHostServer({ token, instanceId, ipcRoute: route, events, requiresNativeOwnerEvent, isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner, connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send), register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  const dialog = { next: plain as string | null, during: undefined as undefined | (() => void), opened: 0, parents: [] as object[],
    save: null as string | null, suggested: [] as string[] };
  const clock = { skew: 0 };
  let senders = 0;
  const windows = new Map<object, object>();
  installSessionShareWindow({
    window: event => (windows.get(event.sender) ?? null) as never, owner: () => JSON.stringify(readOwner()), fileTypeName: 'Share',
    now: () => Date.now() + clock.skew,
    dialog: { async showOpenDialog(parent) {
      dialog.opened++;
      dialog.parents.push(parent);
      dialog.during?.();
      return dialog.next ? { canceled: false, filePaths: [dialog.next] } : { canceled: true, filePaths: [] };
    }, async showSaveDialog(parent, options) {
      dialog.parents.push(parent);
      dialog.suggested.push(options.defaultPath ?? '');
      dialog.during?.();
      return dialog.save ? { canceled: false, filePath: dialog.save } : { canceled: true, filePath: '' };
    } },
  });
  async function window() {
    const owner = readOwner();
    const doc = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(), 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }), onError: ready.reject, onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); } });
    t.after(() => stream.stop());
    await ready.promise;
    const post = async (name: string, body: object): Promise<Reply> => {
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(name), {
        method: 'POST', headers: { ...headers, 'x-cindy-ipc-document': doc, 'content-type': 'application/json',
          'x-cindy-ipc-contract': hostIpcFingerprint(entries.find(e => e.channel === name) ?? entries[0]) },
        body: JSON.stringify({ ...body, owner }),
      });
      return { status: response.status, ...JSON.parse(await response.text()) };
    };
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.result;
    const direct = (action: string, input: object) => post(channel(action), { args: [input], documentTicket: ticket });
    const frame = { detached: false, parent: null, isDestroyed: () => false };
    const contents = { id: ++senders, mainFrame: frame, isDestroyed: () => false };
    const win = { isDestroyed: () => false, webContents: contents };
    const event = { sender: contents, senderFrame: frame } as unknown as Parameters<typeof invokeSessionShareImport>[0];
    const signal = new AbortController();
    const calls: string[] = [];
    windows.set(contents, win);
    const adapter = (action: string, input?: object, id = doc) => invokeSessionShareImport(event, { id, signal: signal.signal },
      channel(action), input === undefined ? [] : [input], async body => {
        calls.push(action);
        const reply = await direct(action, body as object);
        if (reply.status !== 200) throw Object.assign(new Error(reply.error?.code), { code: reply.error?.code });
        return reply.result;
      });
    return {
      doc, direct, calls, frame, contents,
      inspect: (input?: object) => adapter('inspect', input) as Promise<{ draftId: string; encrypted: boolean; preview?: unknown }>,
      commit: (input: object) => adapter('commit', input) as Promise<{ sessionId: string }>,
      export: (input: object) => adapter('export', input) as Promise<{ status: string; filePath?: string; mediaMissing?: number; missingTranscripts?: string[];
        mediaBytes?: number; limitBytes?: number }>,
      reloadedCommit: (input: object) => adapter('commit', input, randomUUID()),
      win,
      async grant(draftId: string, directory = project, id = doc) {
        const previous = dialog.next;
        dialog.next = directory;
        try { return await pickSessionShareDirectory(event, { id, signal: signal.signal }, draftId); } finally { dialog.next = previous; }
      },
      device: (action: string, input: object) => route.handle({ channel: channel(action), caller: 'device', headers, body: { args: [input], owner } }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
    };
  }
  const rows = () => client.query<{ id: string; working_dir: string | null }>("SELECT id, working_dir FROM sessions WHERE status != 'deleted'", []);
  return { state, db: db.db, queue, window, rows, project, plain, sealed, profile, root, dialog, created, clock };
}

async function imported(f: Awaited<ReturnType<typeof fixture>>, a: Awaited<ReturnType<typeof f.window>>) {
  const { draftId } = await a.inspect();
  await a.grant(draftId);
  return (await a.commit({ draftId, workingDir: f.project })).sessionId;
}

async function code(promise: Promise<unknown>) {
  try { await promise; } catch (error) { return (error as { code?: string }).code ?? String(error); }
  return 'resolved';
}

test('a window imports the file it picked into the directory it picked, once', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const inspected = await a.inspect();
  assert.equal(inspected.encrypted, false);
  await a.grant(inspected.draftId);
  const done = await a.commit({ draftId: inspected.draftId, workingDir: f.project, draftPrefs: { model: 'example' } });
  assert.deepEqual(await f.rows(), [{ id: done.sessionId, working_dir: f.project }]);
  assert.ok(files(f.profile).some(file => readFileSync(file, 'utf8') === 'imported-attachment-bytes'));
  assert.deepEqual(await a.commit({ draftId: inspected.draftId, workingDir: f.project, draftPrefs: { model: 'example' } }), done);
  assert.deepEqual(f.created, [done.sessionId]);
  assert.equal((await f.rows()).length, 1);
});

test('canceling a second directory pick keeps the directory picked before', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const { draftId } = await a.inspect();
  assert.deepEqual(await a.grant(draftId), { success: true, path: f.project });
  assert.deepEqual(await a.grant(draftId, null as never), { success: true, path: null });
  const done = await a.commit({ draftId, workingDir: f.project });
  assert.deepEqual(await f.rows(), [{ id: done.sessionId, working_dir: f.project }]);
});

test('the encrypted draft opens only for the inspecting window and the password never reaches disk or logs', async t => {
  const f = await fixture(t);
  const output: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: never[]) => { output.push(String(chunk)); return write(chunk as never, ...rest); }) as typeof stream.write;
    t.after(() => { stream.write = write; });
  }
  f.dialog.next = f.sealed;
  const a = await f.window(), b = await f.window();
  const { draftId, encrypted } = await a.inspect();
  assert.equal(encrypted, true);
  for (const [action, input] of [['unlock', { draftId, password }], ['cancel', { draftId }], ['commit', { draftId }]] as const)
    assert.equal((await b.direct(action, input)).error?.code, 'PRECONDITION_FAILED', action);
  assert.equal((await a.direct('unlock', { draftId, password: 'wrong-passphrase' })).status === 200, false);
  const unlocked = await a.direct('unlock', { draftId, password });
  assert.equal(unlocked.status, 200, JSON.stringify(unlocked));
  assert.equal(unlocked.result.title, '分享会话');
  assert.notEqual((await a.device('unlock', { draftId, password })).status, 200);
  await a.grant(draftId);
  const done = await a.commit({ draftId, workingDir: f.project });
  assert.equal((await f.rows())[0]?.id, done.sessionId);
  assert.ok(!output.join('').includes(password));
  assert.ok(!files(f.root).some(file => readFileSync(file).includes(password)));
});

test('Host never reads a path that did not come from the original window picker', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const { size, dev, ino, ctimeNs } = await import('node:fs').then(fs => fs.statSync(f.plain, { bigint: true }));
  const selected = { document: a.doc, file: f.plain, dev: String(dev), ino: String(ino), size: String(size), ctime: String(ctimeNs) };
  assert.equal((await a.direct('inspect', { ticket: randomUUID(), selected })).error?.code, 'PRECONDITION_FAILED');
  const issued = (await a.direct('inspect', { start: true })).result.ticket;
  assert.equal((await b.direct('inspect', { ticket: issued, selected: { ...selected, document: b.doc } })).error?.code, 'PERMISSION_DENIED');
  assert.equal((await a.direct('inspect', { ticket: issued, selected })).error?.code, 'PRECONDITION_FAILED');
  const link = path.join(f.root, 'link.cindyshare');
  symlinkSync(f.plain, link);
  const second = (await a.direct('inspect', { start: true })).result.ticket;
  assert.equal((await a.direct('inspect', { ticket: second, selected: { ...selected, file: link } })).error?.code, 'PRECONDITION_FAILED');
  const third = (await a.direct('inspect', { start: true })).result.ticket;
  writeFileSync(f.plain, await bundle(false));
  assert.equal((await a.direct('inspect', { ticket: third, selected })).error?.code, 'PRECONDITION_FAILED');
  assert.equal(await code(a.inspect({ filePath: f.plain, selected })), 'INVALID_PARAMS');
  assert.equal(await code(a.inspect({ filePath: 'relative.cindyshare' })), 'INVALID_PARAMS');
  assert.equal(a.calls.length, 0);
  f.dialog.next = null;
  assert.deepEqual(await a.inspect({ filePath: f.plain }), { status: 'canceled' });
  f.dialog.next = f.plain;
  f.dialog.during = () => { (a.contents as { mainFrame: object }).mainFrame = { ...a.frame }; };
  assert.equal(await code(a.inspect()), 'PERMISSION_DENIED');
  assert.deepEqual(a.calls, ['inspect', 'inspect']);
  assert.notEqual((await a.device('inspect', { start: true })).status, 200);
});

test('only the directory the window picked can receive the import', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const { draftId } = await a.inspect();
  assert.equal(await code(a.commit({ draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  assert.deepEqual(a.calls, ['inspect', 'inspect']);
  const { dev, ino } = await import('node:fs').then(fs => fs.statSync(f.root, { bigint: true }));
  const forged = { document: a.doc, path: f.project, dev: String(dev), ino: String(ino) };
  assert.notEqual((await a.direct('commit', { draftId, workingDir: f.project, directory: forged })).status, 200);
  const other = await a.inspect();
  const real = await import('node:fs').then(fs => fs.statSync(f.project, { bigint: true }));
  const proof = { document: b.doc, path: f.project, dev: String(real.dev), ino: String(real.ino) };
  assert.notEqual((await a.direct('commit', { draftId: other.draftId, workingDir: f.project, directory: proof })).status, 200);
  const last = await a.inspect();
  const root = await captureProjectRoot(realpathSync.native(f.project));
  const stale = { document: a.doc, path: f.project, dev: String(real.dev), ino: String(real.ino), canonical: root.canonical, ancestors: root.ancestors };
  const foreign = await a.inspect();
  assert.equal((await a.direct('commit', { draftId: foreign.draftId, workingDir: f.project, directory: { ...stale, document: b.doc } })).error?.code,
    'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  renameSync(f.project, f.project + '-moved');
  await mkdir(f.project);
  assert.equal((await a.direct('commit', { draftId: last.draftId, workingDir: f.project, directory: stale })).error?.code,
    'WRITABLE_DIRECTORY_TARGET_CHANGED');
  assert.deepEqual(await f.rows(), []);
});

test('a directory recreated under the picked name after the picker returned is never handed to Host', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const { draftId } = await a.inspect();
  await a.grant(draftId);
  renameSync(f.project, f.project + '-moved');
  await mkdir(f.project);
  assert.equal(await code(a.commit({ draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_TARGET_CHANGED');
  assert.deepEqual(a.calls, ['inspect', 'inspect']);
  assert.deepEqual(await f.rows(), []);
  await a.grant(draftId);
  const done = await a.commit({ draftId, workingDir: f.project });
  assert.deepEqual(await f.rows(), [{ id: done.sessionId, working_dir: f.project }]);
});

test('a directory pick never widens to another window, document, account or a later time', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const { draftId } = await a.inspect();
  const refused = async () => assert.equal(await code(a.commit({ draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  const opened = f.dialog.opened;
  assert.equal(await code(b.grant(draftId)), 'PERMISSION_DENIED');
  assert.equal(await code(a.grant(draftId, f.project, randomUUID())), 'PERMISSION_DENIED');
  assert.equal(await code(a.grant('unknown-draft')), 'PERMISSION_DENIED');
  assert.equal(f.dialog.opened, opened);
  await refused();
  await a.grant(draftId);
  assert.equal(await code(b.commit({ draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  assert.equal(await code(a.reloadedCommit({ draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  await a.grant(draftId);
  f.clock.skew = 6 * 60_000;
  await refused();
  f.clock.skew = 0;
  await a.grant(draftId);
  commitVolatileAppSession('cloud', 'successor', true);
  try {
    await refused();
    assert.equal(await code(a.grant(draftId)), 'PERMISSION_DENIED');
  } finally { commitVolatileAppSession('cloud', 'fixture', true); }
  assert.equal(await code(a.grant(draftId)), 'PERMISSION_DENIED');
  await refused();
  assert.deepEqual([a.calls, b.calls], [['inspect', 'inspect'], []]);
  assert.deepEqual(await f.rows(), []);
});

test('any window picks on itself, and a share pick and a general writable grant never stand in for each other', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const first = await a.inspect(), second = await b.inspect();
  await issueWritableDirectoryPickerGrant({ scopeId: first.draftId, senderId: a.contents.id, directory: f.project });
  assert.equal(await code(a.commit({ draftId: first.draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  const parents = f.dialog.parents.length;
  assert.deepEqual(await b.grant(second.draftId), { success: true, path: f.project });
  assert.deepEqual(f.dialog.parents.slice(parents), [b.win]);
  await assert.rejects(consumeWritableDirectoryPickerGrants({ scopeId: second.draftId, senderId: b.contents.id,
    requestedDirs: [f.project], previousDirs: [], checkOnly: true }));
  const done = await b.commit({ draftId: second.draftId, workingDir: f.project });
  assert.deepEqual(await f.rows(), [{ id: done.sessionId, working_dir: f.project }]);
  f.dialog.next = null;
  assert.deepEqual(await a.grant(first.draftId, null as never), { success: true, path: null });
  assert.equal(await code(a.commit({ draftId: first.draftId, workingDir: f.project })), 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
  assert.deepEqual(a.calls, ['inspect', 'inspect']);
});

test('replacing an earlier import is refused without touching the draft or existing tasks', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const { draftId } = await a.inspect();
  await a.grant(draftId);
  assert.equal(await code(a.commit({ draftId, workingDir: f.project, overwrite: true })), 'PRECONDITION_FAILED');
  assert.deepEqual(await f.rows(), []);
  const done = await a.commit({ draftId, workingDir: f.project });
  assert.equal((await f.rows()).length, 1);
  assert.ok(done.sessionId);
});

test('a lost commit reply is recovered by retrying the same choices without a second task', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const { draftId } = await a.inspect();
  await a.grant(draftId);
  f.state.lose = true;
  assert.notEqual(await code(a.commit({ draftId, workingDir: f.project })), 'resolved');
  const [{ id }] = await f.rows();
  assert.equal(await code(a.commit({ draftId, workingDir: f.project, useWorktree: true })), 'PRECONDITION_FAILED');
  assert.equal((await a.commit({ draftId, workingDir: f.project })).sessionId, id);
  assert.equal((await f.rows()).length, 1);
});

for (const reason of ['hold', 'reload', 'account', 'lease'] as const) {
  test('a draft cannot be committed after ' + reason, async t => {
    const f = await fixture(t);
    const a = await f.window();
    const { draftId } = await a.inspect();
    await a.grant(draftId);
    if (reason === 'hold') f.queue.holdForDesktop('held');
    if (reason === 'reload') assert.equal((await a.retire()).status, 200);
    if (reason === 'account') commitVolatileAppSession('cloud', 'successor', true);
    if (reason === 'lease') f.state.leaseCurrent = false;
    const refused = await a.direct('commit', { draftId, workingDir: f.project });
    assert.notEqual(refused.status, 200, JSON.stringify(refused));
    if (reason === 'account') commitVolatileAppSession('cloud', 'fixture', true);
    if (reason === 'hold') {
      f.queue.releaseDesktopHold();
      const resumed = await a.inspect();
      await a.grant(resumed.draftId);
      assert.ok((await a.commit({ draftId: resumed.draftId, workingDir: f.project })).sessionId);
      assert.equal((await f.rows()).length, 1);
      if (process.env.CINDY_TEST_SLOW_FS === '1') {
        const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
        assert.ok(trace && trace.first.some(ms => ms > 0));
        t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
      }
    } else {
      assert.deepEqual(await f.rows(), []);
    }
    if (reason === 'reload') {
      const b = await f.window();
      assert.notEqual((await b.direct('commit', { draftId, workingDir: f.project })).status, 200);
    }
  });
}

test('a window exports a task to the file it chose, and the exported file imports again', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const sessionId = await imported(f, a);
  f.dialog.save = path.join(f.root, 'inbox', 'exported.cshare');
  const done = await a.export({ sessionId, password, excludeMedia: false });
  assert.deepEqual([done.status, done.filePath, done.mediaMissing], ['ok', f.dialog.save, 0]);
  assert.deepEqual(f.dialog.suggested, ['分享会话.cshare']);
  assert.equal(readFileSync(f.dialog.save).includes('imported-attachment-bytes'), false);
  f.dialog.next = f.dialog.save;
  const { draftId, encrypted } = await a.inspect();
  assert.equal(encrypted, true);
  const unlocked = await a.direct('unlock', { draftId, password });
  assert.deepEqual([unlocked.status, unlocked.result?.title], [200, '分享会话']);
  assert.deepEqual(readdirSync(path.join(f.root, 'inbox')).filter(name => name.endsWith('.tmp')), []);
});

for (const account of ['shared', 'additional']) {
  test(`a Codex task exports the native history of its ${account} account without a running agent`, async t => {
    const f = await fixture(t);
    const a = await f.window();
    const sessionId = await imported(f, a);
    const thread = '04111111-2222-4333-8444-555555555551';
    const name = `rollout-2026-07-04T00-00-00-${thread}.jsonl`;
    const history = JSON.stringify({ timestamp: '2026-07-04T00:00:00.000Z', type: 'session_meta',
      payload: { id: thread, timestamp: '2026-07-04T00:00:00.000Z', cwd: f.project } }) + '\n';
    const accountHome = (id: string) => legacyCodexAccountHome(f.profile, 'fixture', id);
    const home = account === 'shared' ? path.join(f.profile, 'codex-home') : accountHome('second');
    const folder = path.join(home, 'sessions', '2026', '07', '04');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, name), history);
    if (account === 'additional') await createHostCodexThreadStorage({ profileDir: f.profile, check() {}, accounts: { codexAccountHome: accountHome } })
      .deps.recordCodexThreadLocation(thread, home, path.join(folder, name));
    f.db.prepare("UPDATE sessions SET agent_kind = 'codex', sdk_session_id = ? WHERE id = ?").run(thread, sessionId);
    f.dialog.save = path.join(f.root, 'inbox', 'codex.cshare');
    const done = await a.export({ sessionId });
    assert.deepEqual([done.status, done.missingTranscripts], ['ok', []]);
    const zip = await JSZip.loadAsync(readFileSync(f.dialog.save).subarray(XDTSHARE_PLAIN_HEADER_LENGTH));
    assert.equal(await zip.file(`transcripts/codex/${name}`)?.async('string'), history);
  });
}

test('a task exports to a folder the file system does not allow to be held open', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const sessionId = await imported(f, a);
  const folder = path.join(f.root, 'write-only');
  await mkdir(folder);
  f.dialog.save = path.join(folder, 'task.cshare');
  await chmod(folder, 0o300);
  try { assert.equal((await a.export({ sessionId })).status, 'ok'); }
  finally { await chmod(folder, 0o700); }
  assert.ok(readFileSync(f.dialog.save).length > 0);
});

test('a task too large to export reports its size to the window and writes nothing', async t => {
  const f = await fixture(t);
  const a = await f.window();
  const sessionId = await imported(f, a);
  const attachment = files(f.profile).find(name => readFileSync(name).equals(Buffer.from('imported-attachment-bytes')));
  assert.ok(attachment);
  await truncate(attachment, 300 * 1024 * 1024);
  f.db.prepare('UPDATE messages SET content = ? WHERE session_id = ?').run(JSON.stringify(`xdt-file://local/?path=${encodeURIComponent(attachment)}`), sessionId);
  f.dialog.save = path.join(f.root, 'inbox', 'large.cshare');
  const done = await a.export({ sessionId });
  assert.deepEqual([done.status, done.mediaBytes, done.limitBytes], ['oversize', 300 * 1024 * 1024, 256 * 1024 * 1024]);
  assert.equal(existsSync(f.dialog.save), false);
});

test('an export without its original window choice writes nothing', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  const sessionId = await imported(f, a);
  const folder = path.join(f.root, 'exports');
  await mkdir(folder);
  const file = path.join(folder, 'task.cshare');
  const { dev, ino } = await import('node:fs').then(fs => fs.statSync(folder, { bigint: true }));
  const target = { document: a.doc, file, dev: String(dev), ino: String(ino) };
  const begin = async () => (await a.direct('export', { start: true, sessionId })).result.ticket;
  assert.equal((await a.direct('export', { ticket: randomUUID(), target })).error?.code, 'PRECONDITION_FAILED');
  assert.equal((await b.direct('export', { ticket: await begin(), target: { ...target, document: b.doc } })).error?.code, 'PERMISSION_DENIED');
  assert.equal((await a.direct('export', { start: true, sessionId: 'missing' })).error?.code, 'NOT_FOUND');
  assert.notEqual((await a.device('export', { start: true, sessionId })).status, 200);
  assert.deepEqual(await a.export({ sessionId }), { status: 'canceled' });
  f.dialog.save = file;
  f.dialog.during = () => { (a.contents as { mainFrame: object }).mainFrame = { ...a.frame }; };
  assert.equal(await code(a.export({ sessionId })), 'PERMISSION_DENIED');
  (a.contents as { mainFrame: object }).mainFrame = a.frame;
  const ticket = await begin();
  renameSync(folder, folder + '-moved');
  await mkdir(folder);
  assert.equal((await a.direct('export', { ticket, target })).error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual([readdirSync(folder), readdirSync(folder + '-moved')], [[], []]);
});
