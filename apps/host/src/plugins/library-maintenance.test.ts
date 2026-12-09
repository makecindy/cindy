import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { ghostInstallApprovalToken, type GhostLibraryOp } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { resolveBetterSqliteNativeBinding } from '../../../desktop/src/main/localDb/betterSqliteFactory.ts';
import { createGhostExecutionPipe } from '../../../desktop/src/main/cindy-brain/executionPipe.ts';
import { LibraryBindingStore } from '../../../desktop/src/main/cindy-brain/libraryBinding.ts';
import { createLibraryDbCore, type SqliteDatabaseConstructor } from '../../../desktop/src/main/cindy-brain/libraryDbCore.ts';
import { LibrarySqlService } from '../../../desktop/src/main/cindy-brain/librarySqlService.ts';
import { LibraryStagingStore } from '../../../desktop/src/main/cindy-brain/libraryStaging.ts';
import { LibraryVault } from '../../../desktop/src/main/cindy-brain/libraryVault.ts';
import { GhostLibrarySlot, libraryBlobRelPath, type GhostLibrarySlotDeps } from '../../../desktop/src/main/cindy-brain/librarySlot.ts';
import { createLibraryDrainEndpoint, holdBothLibrarySlots } from '../../../desktop/src/main/cindy-brain/libraryDrain.ts';
import {
  authorizeLibraryWindow, DesktopLibraryWindows, type LibraryDocument, type LibraryWindowPorts,
} from '../../../desktop/src/main/cindy-brain/libraryWindowRoute.ts';

const desktopRequire = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgAB5Sfe/AAAAABJRU5ErkJggg==';
const content = Buffer.from([0, 254, 4, 13, 10]);
const operation = { operationId: 'relocate-7', generation: 7, ids: ['painter', 'new-painter'] };
const atGeneration = (generation: number) => generation === operation.generation;
const unused = (): never => { throw new Error('Unexpected fixture port'); };

function profile(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-library-core-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function installation(t: TestContext, customParent?: string) {
  const root = profile(t);
  const options = { userDataDir: root, ownerId: LOCAL_DATA_OWNER_ID };
  configureGhostSnapshotProcess(createSnapshotProcess);
  const parent = createHostGhostManager(options);
  const manifest = { schemaVersion: 3, minCindyVersion: '0.1.61', id: 'painter', name: 'Painter',
    kind: 'chip', version: '1.0.0', entry: 'main.js', library: true,
    tools: [{ name: 'paint', description: 'fixture', parameters: { type: 'object' } }] };
  const result = await parent.install(await writeTestCindyPackage(path.join(root, 'painter.cindy'), manifest, { 'main.js': '' }),
    { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in result, JSON.stringify(result));
  const id = installedGhostStoragePart(result.ghost);
  parent.disposeNotificationIndex();
  const manager = createHostGhostManager(options);
  t.after(() => manager.disposeNotificationIndex());
  let ghost = manager.list().find(item => installedGhostStoragePart(item) === id);
  assert.ok(ghost?.enabled);
  assert.equal(ghost.approval?.state, 'approved');
  assert.equal(ghostInstallApprovalToken(ghost.approval), ghostInstallApprovalToken(result.ghost.approval));
  const library = (key: string) => path.join(root, 'library', key);
  const bindingStore = new LibraryBindingStore({ getFile: () => path.join(root, 'bindings.json'),
    getManagedRoots: () => [root], getDefaultRoot: library });
  if (customParent) {
    const configured = await bindingStore.setBinding(id, customParent);
    assert.ok(configured.ok, JSON.stringify(configured));
  }
  let now = 1000;
  const deps: GhostLibrarySlotDeps = {
    getGhost: key => key === id ? ghost! : null,
    bindingStore,
    getDefaultRoot: library, captureOwnerScope: () => 'owner',
    createVault: d => new LibraryVault(d), createSqlService: d => new LibrarySqlService(d),
    workerScriptPath: unused, betterSqliteModulePath: unused, getDiskFreeBytes: async () => 1024 ** 4,
    now: () => now += 100_000,
  };
  const legacy = new GhostLibrarySlot(deps);
  const opened = await legacy.handleLibraryRequest(id, { op: 'open' });
  assert.ok(opened.ok && opened.op === 'open');
  const written = await legacy.handleLibraryRequest(id, { op: 'write', path: 'work.bin',
    content: content.toString('base64'), encoding: 'base64' });
  assert.ok(written.ok, JSON.stringify(written));
  await legacy.disposeAll();
  const doc: LibraryDocument = { document: 'original-document', window: 'original-window', owner: 'owner',
    hostInstance: 'original-host', connection: 'original-connection', pluginId: id, installation: ghost.dir,
    approval: ghostInstallApprovalToken(ghost.approval), generation: 7, libraryGeneration: opened.libraryGeneration!,
    libraryIdentity: opened.libraryIdentity! };
  const replaceApproval = () => {
    assert.ok(ghost);
    ghost = { ...ghost, approval: { state: 'approved', revision: randomUUID() } };
    return ghostInstallApprovalToken(ghost.approval);
  };
  return { root, id, deps, doc, replaceApproval,
    source: path.join(customParent ? path.join(customParent, id) : library(id), 'work.bin') };
}

async function routed(t: TestContext, customParent?: string, assembly: 'desktop' | 'split' | 'combined' | 'no-revoke' = 'desktop') {
  const f = await installation(t, customParent);
  const desktop = new DesktopLibraryWindows();
  const revokedSessions: string[] = [];
  const readonlySessions: string[] = [];
  const deps: GhostLibrarySlotDeps = { ...f.deps };
  if (assembly === 'split' || assembly === 'combined') {
    deps.invalidateLibraryReadonly = sessionId => { revokedSessions.push(sessionId); };
  }
  const endpoint = createLibraryDrainEndpoint({ ...deps, ...(assembly === 'split' ? { windowManager: desktop } : {}) }, atGeneration,
    assembly === 'desktop' || assembly === 'combined' ? desktop : undefined);
  const destination = path.join(f.root, 'export.bin');
  const state = { current: true, focused: true, grant: '', clipboard: Buffer.alloc(0), revealed: [] as string[],
    dialogs: [] as string[], writes: 0, cancelled: false };
  const pixels = (bytes: Buffer) => {
    const start = bytes.indexOf('IDAT');
    return inflateSync(bytes.subarray(start + 4, start + 4 + bytes.readUInt32BE(start - 4))).subarray(1);
  };
  const ports: LibraryWindowPorts = {
    assertCurrent() { if (!state.current) throw new Error('Document disappeared'); },
    showItemInFolder(file) { state.revealed.push(file); },
    async showSaveDialog(name) { state.dialogs.push(name); return state.cancelled ? null : destination; },
    writeClipboardPng(bytes) { state.writes++; state.clipboard = Buffer.from(pixels(bytes)); },
    decodePngPixels: pixels, readClipboardPixels: () => state.clipboard,
    isFocused: () => state.focused,
    async grantReadonly(root, check) {
      check();
      state.grant = root;
      return { isGranted: () => state.grant === root, revoke: () => { state.grant = ''; } };
    },
  };
  const dispatch = (request: Record<string, unknown>, change?: (doc: LibraryDocument) => LibraryDocument, doc = f.doc) => {
    const pipe = createGhostExecutionPipe({ dispatcher: unused, download: unused, node: unused, files: unused,
      fetch: unused, warn: unused, library: async (id, payload) => desktop.request(doc, request, ports, ticket => {
        const window = authorizeLibraryWindow(ticket, captured => {
          assert.deepEqual(captured, doc);
          ports.assertCurrent();
        }, (target, action) => {
          if (action.op === 'readonly') readonlySessions.push(action.sessionId);
          return desktop.deliver({ ...target, document: change?.(target.document) ?? target.document }, action);
        });
        return endpoint.library(id, payload, window);
      }) });
    return pipe(f.id, { type: 'library-request', ...request }, () => state.current)!;
  };
  return { ...f, endpoint, desktop, ports, destination, state, dispatch, revokedSessions, readonlySessions };
}

test('an approved installation reopens its artwork and routes native effects to the requesting document', async t => {
  const f = await routed(t);
  const open = await f.dispatch({ op: 'open' });
  assert.ok(open && typeof open === 'object' && 'authorizedReadonly' in open && open.authorizedReadonly);
  assert.equal(f.state.grant, path.dirname(f.source));
  f.state.focused = false;
  assert.equal((await f.dispatch({ op: 'status' }) as {authorizedReadonly: boolean}).authorizedReadonly, false);
  assert.equal(f.state.grant, '');
  assert.deepEqual(await f.dispatch({ op: 'reveal', path: 'work.bin' }), { ok: true, op: 'reveal', path: 'work.bin' });
  assert.deepEqual(f.state.revealed, [f.source]);
  assert.deepEqual(await f.dispatch({ op: 'saveAs', path: 'work.bin', name: '../export.bin' }),
    { ok: true, op: 'saveAs', path: 'work.bin', cancelled: false, bytes: content.length });
  assert.deepEqual(f.state.dialogs, ['export.bin']);
  assert.ok(fs.existsSync(f.destination));
  assert.deepEqual(fs.readFileSync(f.destination), content);
  assert.deepEqual(await f.dispatch({ op: 'clipboardWrite', encoding: 'base64', content: png }),
    { ok: true, op: 'clipboardWrite', bytes: Buffer.from(png, 'base64').length });
  assert.deepEqual(f.state.clipboard, Buffer.from([0]));
  assert.equal(f.state.writes, 1);
  f.ports.readClipboardPixels = () => Buffer.from([1]);
  assert.equal((await f.dispatch({ op: 'clipboardWrite', encoding: 'base64', content: png }) as {ok: boolean}).ok, false);
});

test('cancel, replaced source, lost document and changed destination window leave the existing export intact', async t => {
  const f = await routed(t);
  fs.writeFileSync(f.destination, 'existing');
  f.state.cancelled = true;
  assert.deepEqual(await f.dispatch({ op: 'saveAs', path: 'work.bin' }), { ok: true, op: 'saveAs', cancelled: true });
  assert.equal((await f.dispatch({ op: 'reveal', path: 'work.bin' }, doc => ({ ...doc, window: 'later' })) as {ok:boolean}).ok, false);
  assert.deepEqual(f.state.revealed, []);

  f.ports.showSaveDialog = async () => {
    fs.renameSync(f.source, f.source + '.old');
    fs.writeFileSync(f.source, 'different');
    return f.destination;
  };
  assert.equal((await f.dispatch({ op: 'saveAs', path: 'work.bin' }) as {ok:boolean}).ok, false);
  f.ports.showSaveDialog = async () => { f.state.current = false; return f.destination; };
  await assert.rejects(f.dispatch({ op: 'saveAs', path: 'work.bin' }), /disappeared/);
  assert.equal(fs.readFileSync(f.destination, 'utf8'), 'existing');
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('.cindy-saveas-')), false);
});

test('a replayed clipboard callback and mismatched PNG cannot produce another native write', async t => {
  const f = await routed(t);
  const request = { op: 'clipboardWrite', content: png };
  await f.desktop.request(f.doc, request, f.ports, async ticket => {
    const window = authorizeLibraryWindow(ticket, () => {}, (target, action) => f.desktop.deliver(target, action));
    await window.clipboardWrite(Buffer.from(png, 'base64'));
    await assert.rejects(window.clipboardWrite(Buffer.from(png, 'base64')), /expired/);
  });
  await f.desktop.request(f.doc, request, f.ports, async ticket => {
    const window = authorizeLibraryWindow(ticket, () => {}, (target, action) => f.desktop.deliver(target, action));
    await assert.rejects(window.clipboardWrite(Buffer.from('other')), /changed/);
  });
  assert.equal(f.state.writes, 1);
});

test('an active native SQLite cursor keeps the handle owned until a later strict close succeeds', async t => {
  const root = profile(t);
  const file = path.join(root, 'works.sqlite');
  let native!: Database.Database;
  class Captured extends Database {
    constructor(filename: string, options?: Database.Options) { super(filename, options); native = this; }
  }
  const sql = new LibrarySqlService({ workerScriptPath: unused, betterSqliteModulePath: unused,
    inProcessCtor: Captured as unknown as SqliteDatabaseConstructor,
    createCore: DatabaseCtor => createLibraryDbCore({ DatabaseCtor, nativeBinding: resolveBetterSqliteNativeBinding() }) });
  assert.ok((await sql.open(file)).ok);
  const cursor = native.prepare('SELECT 1 UNION ALL SELECT 2').iterate();
  assert.equal(cursor.next().done, false);
  await assert.rejects(sql.disposeStrict());
  assert.equal(native.open, true);
  cursor.return?.();
  await sql.disposeStrict();
  assert.equal(native.open, false);
});

test('a worker business failure blocks the drain until a close receipt and actual worker exit', async t => {
  const root = profile(t);
  const workerFile = path.join(root, 'worker.mjs');
  const wrapper = path.join(root, 'driver.cjs');
  const log = path.join(root, 'close-attempts');
  const esbuild = desktopRequire('esbuild') as typeof import('esbuild');
  await esbuild.build({ entryPoints: [fileURLToPath(new URL('../../../desktop/src/main/cindy-brain/libraryDbWorker.ts', import.meta.url))],
    outfile: workerFile, bundle: true, platform: 'node', format: 'esm', target: 'node22' });
  fs.writeFileSync(wrapper, [
    "const fs = require('node:fs');",
    "const { threadId } = require('node:worker_threads');",
    'const log = ' + JSON.stringify(log) + ';',
    'module.exports = class extends require(' + JSON.stringify(desktopRequire.resolve('better-sqlite3')) + ') {',
    '  close() {',
    "    const first = !fs.existsSync(log); fs.appendFileSync(log, threadId + '\\n');",
    "    if (first) throw new Error('close interrupted');",
    '    super.close();',
    '  }',
    '};',
  ].join('\n'));
  const terminate = Worker.prototype.terminate;
  const exited: number[] = [];
  t.mock.method(Worker.prototype, 'terminate', async function (this: Worker) {
    const code = await terminate.call(this);
    exited.push(this.threadId);
    return code;
  });
  const sql = new LibrarySqlService({ workerScriptPath: () => workerFile, betterSqliteModulePath: () => wrapper,
    betterSqliteNativeBinding: resolveBetterSqliteNativeBinding });
  t.after(() => sql.dispose());
  assert.ok((await sql.open(path.join(root, 'works.sqlite'))).ok);
  await assert.rejects(sql.disposeStrict(), /close was not confirmed/);
  await sql.disposeStrict();
  assert.deepEqual(exited, [-1]);
  const attempts = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.notEqual(attempts[0], '0');
});

test('an existing in-library directory alias supports reveal and saveAs in both slots', async t => {
  const f = await routed(t);
  const root = path.dirname(f.source);
  fs.mkdirSync(path.join(root,'original'));
  fs.renameSync(f.source,path.join(root,'original','old.bin'));
  fs.symlinkSync('original',path.join(root,'alias'),'dir');
  fs.symlinkSync(f.root,path.join(root,'outside'),'dir');
  fs.writeFileSync(path.join(f.root,'private.bin'),'private');
  const legacy = new GhostLibrarySlot({ ...f.deps, showItemInFolder: f.ports.showItemInFolder,
    showSaveDialog: async () => ({ canceled: false, filePath: f.destination }) });
  t.after(() => legacy.disposeAll());
  const relative = 'alias/old.bin';
  for (const op of ['reveal','saveAs']) {
    const request = { op,path: relative };
    const expected = await legacy.handleLibraryRequest(f.id,request);
    assert.ok(expected.ok && 'path' in expected && expected.path === relative);
    if (op === 'saveAs') fs.unlinkSync(f.destination);
    assert.deepEqual(await f.dispatch(request),expected);
    const outside = await f.dispatch({ op,path: 'outside/private.bin' }) as { ok: boolean };
    assert.equal(outside.ok,false);
  }
  assert.deepEqual(fs.readFileSync(f.destination),content);
  assert.equal(fs.realpathSync(f.state.revealed[1]!),path.join(root,'original','old.bin'));
});

test('failed database initialization retains native close responsibility across drain retries', async t => {
  const f = await installation(t);
  const handles: Database.Database[] = [];
  let blocked = true;
  class Damaged extends Database {
    constructor(filename: string, options?: Database.Options) {
      super(filename,options);
      handles.push(this);
    }
    override close() {
      if (blocked) throw new Error('native close busy');
      return super.close();
    }
  }
  const slot = createLibraryDrainEndpoint({ ...f.deps, createSqlService(d) {
    return new LibrarySqlService({ ...d, inProcessCtor: Damaged as unknown as SqliteDatabaseConstructor,
      createCore: DatabaseCtor => createLibraryDbCore({ DatabaseCtor,nativeBinding: resolveBetterSqliteNativeBinding() }) });
  } },atGeneration);
  const request = { op: 'db.open', dbPath: 'broken.sqlite' };
  fs.writeFileSync(path.join(path.dirname(f.source),'broken.sqlite'),'corrupt database'.repeat(40));
  assert.equal((await slot.library(f.id,request)).ok,false);
  assert.equal(handles.length,1);
  assert.equal(handles[0]!.open,true);
  const hold = slot.hold({ ...operation,ids: [f.id] });
  await assert.rejects(hold.drain(AbortSignal.timeout(5000)),/native close busy/);
  assert.throws(() => hold.release());
  assert.equal((await slot.library(f.id,request)).ok,false);
  blocked = false;
  await hold.drain(AbortSignal.timeout(5000));
  assert.equal(handles[0]!.open,false);
  hold.release();
  assert.equal((await slot.library(f.id,request)).ok,false);
  assert.equal(handles.length,2);
  assert.equal(handles[1]!.open,false);
});

test('a rejected grant is withdrawn and a late refusal cannot revoke the next attempt', async t => {
  const f = await routed(t);
  async function attempt(overlap: boolean) {
    let valid = true;
    await assert.rejects(f.desktop.request(f.doc,{ op: 'open' },f.ports,async ticket => {
      const window = authorizeLibraryWindow(ticket,() => { if (!valid) throw new Error('generation changed'); },
        async (target,action) => {
          const reply = await f.desktop.deliver(target,action);
          if (action.op === 'readonly') {
            assert.equal(f.state.grant,path.dirname(f.source));
            valid = false;
            if (overlap) await f.dispatch({ op: 'open' });
          }
          return reply;
        });
      try { return await window.readonly(path.dirname(f.source), 'rejected-session'); }
      catch (error) {
        assert.equal(f.state.grant,overlap ? path.dirname(f.source) : '');
        throw error;
      }
    }),/generation changed/);
  }
  await assert.rejects(f.desktop.request(f.doc,{ op: 'status' },f.ports,async ticket => {
    await f.desktop.deliver(ticket,{ op: 'readonly',root: path.dirname(f.source), sessionId: 'lost-reply-session' });
    throw new Error('reply lost');
  }),/reply lost/);
  assert.equal(f.state.grant,'');
  await attempt(false);
  assert.equal(f.state.grant,'');
  await attempt(true);
  assert.equal(f.state.grant,path.dirname(f.source));
});

test('a living worker that drops a close receipt accepts another attempt under the same hold', async t => {
  const f = await installation(t);
  const file = path.join(f.root,'worker.cjs');
  fs.writeFileSync(file,[
    "const {parentPort} = require('node:worker_threads');",
    "let first;",
    "parentPort.on('message', m => {",
    "  if (m.op === 'closeAllStrict' && !first) { first = m.id; parentPort.postMessage({first}); return; }",
    "  if (m.op === 'closeAllStrict' && first > 0) {",
    "    parentPort.postMessage({id:first,result:{ok:true,closedAll:true}}); first = -1;",
    "    parentPort.postMessage({id:m.id,result:{ok:false}}); return;",
    "  }",
    "  parentPort.postMessage({id:m.id,result:{ok:true,opened:true,closedAll:true}});",
    "});",
  ].join('\n'));
  const cancel = new AbortController();
  const post = Worker.prototype.postMessage;
  let worker: Worker | undefined;
  let attempts = 0;
  t.mock.method(Worker.prototype,'postMessage',function(this: Worker,message: {op: string}) {
    if (!worker) {
      worker = this;
      this.on('message',m => { if (m.first) cancel.abort(); });
    }
    if (message.op === 'closeAllStrict') attempts++;
    return post.call(this,message);
  });
  t.after(async () => { if (worker && worker.threadId !== -1) await worker.terminate(); });
  const slot = createLibraryDrainEndpoint({ ...f.deps,workerScriptPath: () => file,betterSqliteModulePath: () => '' },atGeneration);
  assert.ok((await slot.library(f.id,{ op: 'db.open',dbPath: 'works.sqlite' })).ok);
  const hold = slot.hold({ ...operation,ids: [f.id] });
  await assert.rejects(hold.drain(cancel.signal));
  assert.throws(() => hold.release());
  await assert.rejects(hold.drain(AbortSignal.timeout(3000)),/not confirmed/);
  assert.throws(() => hold.release());
  await hold.drain(AbortSignal.timeout(3000));
  assert.equal(attempts,3);
  assert.equal(worker?.threadId,-1);
  hold.release();
});

test('revocation during a pending readonly grant keeps it closed while the outer reply is delayed', async t => {
  const f = await routed(t);
  const entered = deferred();
  const completeGrant = deferred();
  const completeReply = deferred();
  const observed = deferred();
  let oldPermission = false;
  let completed = false;
  const ports: LibraryWindowPorts = { ...f.ports, async grantReadonly() {
    entered.resolve();
    await completeGrant.promise;
    oldPermission = true;
    return { isGranted: () => oldPermission, revoke: () => { oldPermission = false; } };
  } };
  const outer = f.desktop.request(f.doc,{ op: 'open' },ports,async ticket => {
    const delivery = f.desktop.deliver(ticket,{ op: 'readonly',root: path.dirname(f.source), sessionId: 'pending-session' });
    await entered.promise;
    f.desktop.invalidateLibraryReadonly('pending-session');
    completeGrant.resolve();
    await delivery.catch(() => {});
    observed.resolve();
    await completeReply.promise;
    return { ok: false };
  }).finally(() => { completed = true; });
  await observed.promise;
  try {
    assert.equal(completed,false);
    assert.equal(oldPermission,false);
    await f.dispatch({ op: 'open' });
    assert.equal(f.state.grant,path.dirname(f.source));
  } finally {
    completeReply.resolve();
    await outer;
  }
  assert.equal(f.state.grant,path.dirname(f.source));
});

test('an early readonly revocation matches the document and cannot disturb a later window request', async t => {
  const f = await routed(t);
  const root = path.dirname(f.source);
  await f.desktop.request(f.doc,{ op: 'open' },f.ports,async ticket => {
    await f.desktop.deliver(ticket,{ op: 'revokeReadonly' });
    await f.dispatch({ op: 'open' });
    await assert.rejects(f.desktop.deliver(ticket,{ op: 'readonly',root, sessionId: 'old-session' }));
    assert.equal(f.state.grant,root);
  });
  await f.desktop.request(f.doc,{ op: 'open' },f.ports,async ticket => {
    await f.desktop.deliver({ ...ticket, document: { ...ticket.document, installation: 'different' } },{ op: 'revokeReadonly' });
    const result = await f.desktop.deliver(ticket,{ op: 'readonly',root, sessionId: 'new-session' });
    assert.deepEqual(result,{ op: 'readonly',granted:true });
    return { ok:true,authorizedReadonly:true };
  });
  assert.equal(f.state.grant,root);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const assembly of ['desktop', 'split'] as const) {
  test(`${assembly} drain invalidates native tickets and readonly grants before waiting`, { timeout: 10_000 }, async t => {
    const f = await routed(t, undefined, assembly);
    await f.dispatch({ op: 'open' });
    assert.equal(f.state.grant, path.dirname(f.source));
    const entered = deferred();
    const resume = deferred();
    f.ports.showSaveDialog = async () => {
      entered.resolve();
      await resume.promise;
      return f.destination;
    };
    const request = { op: 'saveAs', path: 'work.bin' };
    let ticketIsLive = () => false;
    const saving = f.desktop.request(f.doc, request, f.ports, ticket => {
      ticketIsLive = () => f.desktop.ownsTicket(ticket);
      return f.endpoint.library(f.id, request,
        authorizeLibraryWindow(ticket, () => {}, (target, action) => f.desktop.deliver(target, action)));
    });
    await entered.promise;
    assert.equal(ticketIsLive(), true);
    const hold = f.endpoint.hold({ ...operation, ids: [f.id] });
    const draining = hold.drain(new AbortController().signal);
    try {
      assert.throws(() => hold.assertDrained());
      assert.deepEqual({ grant: f.state.grant, ticket: ticketIsLive() }, { grant: '', ticket: false });
    } finally {
      resume.resolve();
      await draining;
      hold.release();
    }
    assert.equal((await saving).ok, false);
    assert.equal(fs.existsSync(f.destination), false);
  });
}

test('both slots block staging and wait for the original prepare before granting maintenance', async t => {
  const f = await installation(t);
  const entered = deferred();
  const finish = deferred();
  let creates = 0;
  let pause = true;
  const deps: GhostLibrarySlotDeps = { ...f.deps,
    prepareRequest: () => { if (pause) { entered.resolve(); return finish.promise; } },
    createStagingStore(d) { creates++; return new LibraryStagingStore(d); },
  };
  const first = createLibraryDrainEndpoint(deps, atGeneration);
  const second = createLibraryDrainEndpoint(deps, atGeneration);
  const begin = { op: 'staging.begin', taskId: 'upload', sourceRevision: '1', totalBytes: 0 };
  const pending = second.library(f.id, begin);
  await entered.promise;
  const operationHere = { ...operation, ids: [f.id, 'other'] };
  const hold = holdBothLibrarySlots(operationHere, first, second);
  const abort = new AbortController();
  const drain = hold.drain(abort.signal);
  abort.abort();
  await assert.rejects(drain);
  assert.throws(() => hold.release());
  for (const slot of [first, second]) {
    for (const op of ['staging.begin', 'staging.chunk', 'staging.commit', 'staging.release', 'db.open', 'writeBegin']) {
      assert.equal((await slot.library(f.id, { op })).ok, false);
    }
  }
  finish.resolve();
  assert.equal((await pending).ok, false);
  assert.equal(creates, 0);
  assert.deepEqual(await hold.drain(), operationHere);
  hold.release();
  const next = holdBothLibrarySlots(operationHere, first, second);
  assert.throws(() => hold.assertDrained());
  assert.throws(() => hold.release());
  assert.equal((await first.library(f.id, begin)).ok, false);
  await next.drain();
  next.release();
  pause = false;
  await second.library(f.id, begin);
  assert.equal(creates, 1);
});

test('a failed staging close keeps the actual store and both gates for retry', async t => {
  const f = await installation(t);
  let attempts = 0;
  let stores = 0;
  const entered = deferred();
  const finish = deferred();
  class UnavailableVault extends LibraryVault {
    override async invalidateStrict() {
      attempts++;
      if (attempts === 1) { entered.resolve(); await finish.promise; throw new Error('staging close failed'); }
      return super.invalidateStrict();
    }
  }
  const deps: GhostLibrarySlotDeps = { ...f.deps, createStagingStore(d) {
    stores++;
    return new LibraryStagingStore({ ...d, createVault: v => new UnavailableVault(v) });
  } };
  let live = true;
  const desktop = createLibraryDrainEndpoint(deps, () => live);
  const host = createLibraryDrainEndpoint(deps, () => live);
  const request = { op: 'staging.list' };
  assert.ok((await desktop.library(f.id, request)).ok);
  const hold = holdBothLibrarySlots({ ...operation, ids: [f.id] }, desktop, host);
  const first = hold.drain();
  await entered.promise;
  assert.equal((await desktop.library(f.id, request)).ok, false);
  finish.resolve();
  await assert.rejects(first, /staging close failed/);
  assert.throws(() => hold.assertDrained());
  assert.equal((await host.library(f.id, request)).ok, false);
  await hold.drain();
  assert.equal(stores, 1);
  assert.equal(attempts, 2);
  live = false;
  assert.throws(() => hold.release(), /expired/);
});

test('a failed strict close of an active upload blocks both drain and writes until retry', async t => {
  const f = await routed(t);
  const started = await f.endpoint.library(f.id, { op: 'writeBegin', path: 'stream.bin', totalBytes: 1 });
  assert.ok(started.ok && 'op' in started && started.op === 'writeBegin', JSON.stringify(started));
  const { streamId } = started;
  let staged: string | undefined;
  const unlink = fs.promises.unlink;
  const failCleanup = t.mock.method(fs.promises, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
    if (typeof file === 'string' && path.basename(file) === `${streamId}.stream`) {
      staged = file;
      throw new Error('upload cleanup failed');
    }
    return unlink(file);
  });
  const hold = f.endpoint.hold({ ...operation, ids: [f.id] });
  await assert.rejects(hold.drain(AbortSignal.timeout(15_000)));
  assert.ok(staged);
  assert.throws(() => hold.assertDrained());
  assert.throws(() => hold.release());
  assert.equal((await f.endpoint.library(f.id, { op: 'writeChunk', streamId, seq: 1, content: 'X' })).ok, false);
  assert.equal((await f.endpoint.library(f.id, { op: 'writeCommit', streamId })).ok, false);
  assert.equal(fs.statSync(staged).size, 0);
  assert.equal(fs.existsSync(path.join(path.dirname(f.source), 'stream.bin')), false);
  failCleanup.mock.restore();
  await hold.drain(AbortSignal.timeout(15_000));
  assert.equal(fs.existsSync(staged), false);
  hold.release();
});

test('a grant must exist in the original session and leaving the document revokes it', async t => {
  const f = await routed(t);
  const check = async () => (await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly;
  assert.equal(await check(), true);
  f.desktop.invalidateDocument(f.doc);
  assert.equal(f.state.grant, '');
  assert.equal(await check(), true);
  const hold = f.endpoint.hold({ ...operation, ids: [f.id] });
  await hold.drain(AbortSignal.timeout(5000));
  assert.equal(f.state.grant, '');
  hold.release();
  f.ports.grantReadonly = async () => ({ isGranted: () => false, revoke() {} });
  assert.equal(await check(), false);
});

test('a stale library session revokes the routed window grant before returning unavailable', async t => {
  const root = profile(t);
  const customParent = path.join(root, 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly, true);
  assert.equal(f.state.grant, path.dirname(f.source));
  fs.renameSync(customParent, path.join(root, 'offline'));
  const status = await f.endpoint.library(f.id, { op: 'status' });
  assert.ok(status.ok && 'op' in status && status.op === 'status');
  assert.equal(status.state, 'unavailable');
  assert.equal(status.reason, 'disk-missing');
  assert.equal(status.authorizedReadonly, false);
  assert.equal(f.state.grant, '');
});

test('a plain read revokes readonly access when the root is unavailable but not when one file is missing', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  const root = path.dirname(f.source);
  const missing = await f.endpoint.library(f.id, { op: 'read', path: 'missing.bin' });
  assert.ok(!missing.ok && missing.errorCode === 'NOT_FOUND');
  assert.equal(f.state.grant, root);

  fs.renameSync(root, path.join(customParent, 'offline'));
  const unavailable = await f.endpoint.library(f.id, { op: 'read', path: 'work.bin' });
  assert.ok(!unavailable.ok && unavailable.errorCode === 'LIBRARY_UNAVAILABLE');
  assert.equal(f.state.grant, '', 'read must revoke before returning root unavailability');
});

test('panel file resolution revokes readonly access only when the library root is unavailable', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  const root = path.dirname(f.source);
  assert.equal(await f.endpoint.resolvePanelFilePath(f.id, 'missing.bin'), null);
  assert.equal(f.state.grant, root);

  fs.renameSync(root, path.join(customParent, 'offline'));
  assert.equal(await f.endpoint.resolvePanelFilePath(f.id, 'work.bin'), null);
  assert.equal(f.state.grant, '');
});

for (const recursive of [false, true]) {
  test(`listing with recursive=${recursive} distinguishes a missing folder from an unavailable library root`, async t => {
    const customParent = path.join(profile(t), 'custom');
    const f = await routed(t, customParent);
    assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
    const root = path.dirname(f.source);
    const missing = await f.endpoint.library(f.id, { op: 'list', path: 'missing', recursive });
    assert.ok(missing.ok && 'op' in missing && missing.op === 'list');
    assert.deepEqual(missing.entries, []);
    assert.equal(f.state.grant, root);

    fs.renameSync(root, path.join(customParent, 'offline'));
    const unavailable = await f.endpoint.library(f.id, { op: 'list', path: 'missing', recursive });
    assert.ok(!unavailable.ok && unavailable.errorCode === 'LIBRARY_UNAVAILABLE');
    assert.equal(f.state.grant, '');
  });
}

test('status cannot restore a readonly grant after the library root is lost', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  fs.renameSync(path.dirname(f.source), path.join(customParent, 'offline'));
  const read = await f.endpoint.library(f.id, { op: 'read', path: 'work.bin' });
  assert.ok(!read.ok && read.errorCode === 'LIBRARY_UNAVAILABLE');
  assert.equal(f.state.grant, '');
  const status = await f.dispatch({ op: 'status' });
  assertUnavailableWithoutGrant(status);
  assert.equal(f.state.grant, '');
});

function assertUnavailableWithoutGrant(result: unknown): void {
  assert.ok(result && typeof result === 'object' && 'ok' in result);
  assert.ok(!('authorizedReadonly' in result && result.authorizedReadonly === true));
  if (result.ok) assert.ok('state' in result && result.state === 'unavailable');
  else assert.ok('errorCode' in result && result.errorCode === 'LIBRARY_UNAVAILABLE', JSON.stringify(result));
}

test('routed library entrypoints revoke on root loss and never replay the revoked readonly epoch', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent, 'split');
  const root = path.dirname(f.source);
  const offline = path.join(customParent, 'offline');
  const serving = GhostLibrarySlot.prototype.handleLibraryRequest;
  let slot: GhostLibrarySlot | undefined;
  t.mock.method(GhostLibrarySlot.prototype, 'handleLibraryRequest', function (this: GhostLibrarySlot, ...args: Parameters<typeof serving>) {
    slot = this;
    return serving.apply(this, args);
  });
  const open = async () => {
    assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
    assert.equal(f.state.grant, root);
  };
  await open();
  const ack = await stageArtwork(f);
  const stream = await f.endpoint.library(f.id, { op: 'writeBegin', path: 'stream.bin', totalBytes: 1,
    sha256: createHash('sha256').update('X').digest('hex') });
  assert.ok(stream.ok && 'op' in stream && stream.op === 'writeBegin');
  const streamId = stream.streamId;
  const requests = {
    open: {}, status: {}, read: { path: 'work.bin' }, write: { path: 'new.bin', content: 'X' },
    writeBegin: { path: 'other.bin', totalBytes: 0 }, writeChunk: { streamId, seq: 0, content: 'X' },
    writeCommit: { streamId }, writeAbort: { streamId }, list: {}, stat: { path: 'work.bin' },
    mkdir: { path: 'new' }, delete: { path: 'work.bin' }, rename: { from: 'work.bin', to: 'new.bin' },
    'db.open': { dbPath: 'works.sqlite' }, 'db.exec': { dbPath: 'works.sqlite', sql: 'SELECT 1' },
    'db.batch': { dbPath: 'works.sqlite', statements: [] }, 'db.migrate': { dbPath: 'works.sqlite', targetVersion: 1, steps: [] },
    'db.backup': { dbPath: 'works.sqlite' }, 'db.check': { dbPath: 'works.sqlite' },
    'db.userVersion': { dbPath: 'works.sqlite' }, reveal: { path: 'work.bin' }, saveAs: { path: 'work.bin' },
    'staging.release': ack,
  } satisfies Record<Exclude<GhostLibraryOp, 'capabilities' | 'clipboardWrite' | 'staging.begin' | 'staging.chunk' |
    'staging.commit' | 'staging.list' | 'staging.read' | 'staging.abort'>, Record<string, unknown>>;
  const reconnected = { ...f.doc, document: 'new-document', window: 'new-window', connection: 'new-connection' };
  const cases: Array<{ name: string; invoke(): Promise<unknown>; check(result: unknown): void }> = [
    ...Object.entries(requests).map(([op, payload]) => ({ name: op,
      invoke: () => f.dispatch({ ...payload, op }), check: assertUnavailableWithoutGrant })),
    { name: 'recursive list', invoke: () => f.dispatch({ op: 'list', path: 'absent', recursive: true }), check: assertUnavailableWithoutGrant },
    { name: 'panel', invoke: () => f.endpoint.resolvePanelFilePath(f.id, 'work.bin'), check: result => assert.equal(result, null) },
    { name: 'overview', invoke: () => { assert.ok(slot); return slot.readOverviewSnapshot(f.id, root); }, check: result => {
      if (result !== null) assert.ok(typeof result === 'object' && 'state' in result && result.state === 'unavailable');
    } },
    { name: 'import', invoke: () => f.endpoint.importStream(f.id, { path: 'import.bin', assertCurrent() {},
      source: (async function* () { yield content; })() }), check: assertUnavailableWithoutGrant },
    { name: 'reconnect open', invoke: () => f.dispatch({ op: 'open' }, undefined, reconnected), check: assertUnavailableWithoutGrant },
    { name: 'reconnect status', invoke: () => f.dispatch({ op: 'status' }, undefined, reconnected), check: assertUnavailableWithoutGrant },
  ];
  for (const { name, invoke, check } of cases) {
    await t.test(name, async () => {
      const prior = f.readonlySessions.at(-1);
      assert.ok(prior);
      const grants = f.readonlySessions.length;
      fs.renameSync(root, offline);
      try {
        for (const phase of ['root lost', 'already revoked']) {
          const result = await invoke();
          assert.equal(f.state.grant, '', phase);
          assert.equal(f.readonlySessions.length, grants, phase);
          assert.equal(f.revokedSessions.at(-1), prior, phase);
          check(result);
        }
      } finally {
        fs.renameSync(offline, root);
      }
      assertUnavailableWithoutGrant(await f.dispatch({ op: 'status' }, undefined, reconnected));
      assert.equal(f.state.grant, '');
      await open();
      assert.notEqual(f.readonlySessions.at(-1), prior);
      f.desktop.invalidateLibraryReadonly(prior);
      assert.equal(f.state.grant, root);
    });
  }
  await t.test('vault initialization after installation approval replacement', async () => {
    const aborted = await f.endpoint.library(f.id, { op: 'writeAbort', streamId });
    assert.ok(aborted.ok && 'op' in aborted && aborted.op === 'writeAbort' && aborted.aborted, JSON.stringify(aborted));
    const prior = f.readonlySessions.at(-1);
    const grants = f.readonlySessions.length;
    const doc = { ...reconnected, approval: f.replaceApproval() };
    fs.renameSync(root, offline);
    for (const phase of ['root lost', 'already revoked']) {
      assertUnavailableWithoutGrant(await f.dispatch({ op: 'open' }, undefined, doc));
      assert.equal(f.state.grant, '', phase);
      assert.equal(f.readonlySessions.length, grants, phase);
      assert.ok(prior && f.revokedSessions.includes(prior), phase);
    }
  });
});

test('the readonly issuance gate probes the root again after status has read ready', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  const status = LibraryVault.prototype.status;
  t.mock.method(LibraryVault.prototype, 'status', async function (this: LibraryVault) {
    const result = await status.call(this);
    assert.ok(result.ok && result.state === 'ready');
    fs.renameSync(path.dirname(f.source), path.join(customParent, 'offline'));
    return result;
  });
  assertUnavailableWithoutGrant(await f.dispatch({ op: 'status' }));
  assert.equal(f.state.grant, '');
  assert.equal(f.readonlySessions.length, 1);
});

test('routed readonly issuance requires a usable root and a live epoch through native delivery', async t => {
  const entries = [
    { name: 'open', op: 'open', reconnect: false },
    { name: 'status', op: 'status', reconnect: false },
    { name: 'reconnect open', op: 'open', reconnect: true },
    { name: 'reconnect status', op: 'status', reconnect: true },
  ];
  for (const { name, op, reconnect } of entries) {
    for (const scenario of ['unreadable root', 'untraversable root', 'revoked epoch', 'root lost during delivery']) {
      await t.test(`${name}: ${scenario}`, async t => {
        const customParent = path.join(profile(t), 'custom');
        const f = await routed(t, customParent, 'split');
        const root = path.dirname(f.source);
        const offline = path.join(customParent, 'offline');
        const doc = reconnect ? { ...f.doc, document: 'new-document', window: 'new-window', connection: 'new-connection' } : f.doc;
        assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
        const original = f.readonlySessions.at(-1);
        const issue = () => f.dispatch({ op }, undefined, doc);

        if (scenario === 'unreadable root' || scenario === 'untraversable root') {
          const unreadable = scenario === 'unreadable root';
          const mode = fs.statSync(root).mode & 0o777;
          fs.chmodSync(root, unreadable ? 0o111 : 0o666);
          try {
            const denied = unreadable ? fs.constants.R_OK : fs.constants.X_OK;
            const canAccess = await fs.promises.access(root, denied).then(() => true, () => false);
            if (canAccess) {
              const originalAccess = fs.promises.access;
              t.mock.method(fs.promises, 'access', async (target: fs.PathLike, mode?: number) => {
                if (target === root && ((mode ?? 0) & denied) !== 0) {
                  throw Object.assign(new Error('Library root permission denied'), { code: 'EACCES' });
                }
                return originalAccess(target, mode);
              });
            }
            assertUnavailableWithoutGrant(await issue());
            assert.deepEqual(f.readonlySessions, [original]);
          } finally {
            fs.chmodSync(root, mode);
          }
        } else if (scenario === 'revoked epoch') {
          fs.renameSync(root, offline);
          try {
            assertUnavailableWithoutGrant(await f.dispatch({ op: 'read', path: 'work.bin' }));
            assert.equal(f.state.grant, '');
          } finally {
            fs.renameSync(offline, root);
          }
          const result = await issue();
          if (op === 'open') {
            assert.equal((result as { authorizedReadonly?: boolean }).authorizedReadonly, true);
            assert.notEqual(f.readonlySessions.at(-1), original);
            assert.ok(original);
            f.desktop.invalidateLibraryReadonly(original);
            assert.equal(f.state.grant, root);
            return;
          }
          assertUnavailableWithoutGrant(result);
          assert.deepEqual(f.readonlySessions, [original]);
        } else {
          const grant = f.ports.grantReadonly;
          f.ports.grantReadonly = async (target, check) => {
            const handle = await grant(target, check);
            assert.ok(handle?.isGranted());
            fs.renameSync(root, offline);
            return handle;
          };
          assertUnavailableWithoutGrant(await issue());
          assert.deepEqual(f.readonlySessions, [original, original]);
        }
        assert.equal(f.state.grant, '');
        assert.equal(f.revokedSessions.at(-1), original);
      });
    }
  }
});

test('writeChunk revokes on root loss during append but preserves the grant for a missing stream path', async t => {
  for (const scenario of ['library root lost', 'library root replaced', 'library root restored', 'only stream path missing']) {
    await t.test(scenario, async t => {
      const customParent = path.join(profile(t), 'custom');
      const f = await routed(t, customParent, 'split');
      const root = path.dirname(f.source);
      assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
      const started = await f.endpoint.library(f.id, { op: 'writeBegin', path: 'stream.bin', totalBytes: 1 });
      assert.ok(started.ok && 'op' in started && started.op === 'writeBegin');
      const open = fs.promises.open;
      const offline = path.join(customParent, 'offline');
      let moved = false;
      t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        const [file, flags] = args;
        if (typeof file === 'string' && flags === 'a' && path.basename(file) === `${started.streamId}.stream`) {
          fs.renameSync(scenario === 'only stream path missing' ? path.dirname(file) : root, offline);
          moved = true;
          if (scenario === 'library root replaced') fs.mkdirSync(root);
          if (scenario === 'library root restored') {
            return open(...args).finally(() => fs.renameSync(offline, root));
          }
        }
        return open(...args);
      });
      const result = await f.endpoint.library(f.id, { op: 'writeChunk', streamId: started.streamId, seq: 1, content: 'X' });
      assert.ok(moved);
      if (scenario === 'library root lost' || scenario === 'library root replaced') {
        assert.ok(!result.ok && result.errorCode === 'LIBRARY_UNAVAILABLE', JSON.stringify(result));
        assert.equal(f.state.grant, '');
        assert.deepEqual(f.revokedSessions, f.readonlySessions);
      } else {
        assert.ok(!result.ok && result.errorCode === 'NOT_FOUND');
        assert.equal(f.state.grant, root);
        assert.deepEqual(f.revokedSessions, []);
      }
    });
  }
});

test('a late root observation cannot revoke a freshly reopened readonly epoch', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent, 'split');
  const root = path.dirname(f.source);
  const offline = path.join(customParent, 'offline');
  const open = () => f.dispatch({ op: 'open' }) as Promise<{ authorizedReadonly?: boolean }>;
  assert.equal((await open()).authorizedReadonly, true);
  const previous = f.readonlySessions.at(-1);
  const observed = deferred();
  const resume = deferred();
  const probeRoot = LibraryVault.prototype.probeRoot;
  t.mock.method(LibraryVault.prototype, 'probeRoot', async function (this: LibraryVault) {
    const failure = await probeRoot.call(this);
    observed.resolve();
    await resume.promise;
    return failure;
  }, { times: 1 });
  fs.renameSync(root, offline);
  const read = () => f.endpoint.library(f.id, { op: 'read', path: 'work.bin' });
  const delayed = read();
  await observed.promise;
  try {
    assertUnavailableWithoutGrant(await read());
    assert.equal(f.state.grant, '');
    fs.renameSync(offline, root);
    assert.equal((await open()).authorizedReadonly, true);
    assert.notEqual(f.readonlySessions.at(-1), previous);
  } finally {
    resume.resolve();
    assertUnavailableWithoutGrant(await delayed);
  }
  assert.equal(f.state.grant, root);
  assert.equal(f.revokedSessions.at(-1), previous);
});

test('a different directory at the old root cannot reuse cached ready to get a grant', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  const root = path.dirname(f.source);
  fs.renameSync(root, path.join(customParent, 'offline'));
  fs.mkdirSync(root);
  assertUnavailableWithoutGrant(await f.dispatch({ op: 'status' }));
  assert.equal(f.state.grant, '');
  assert.equal(f.readonlySessions.length, 1);
});

test('a library root lost during save as revokes readonly access without exporting', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  f.ports.showSaveDialog = async () => {
    fs.renameSync(path.dirname(f.source), path.join(customParent, 'offline'));
    return f.destination;
  };
  const result = await f.dispatch({ op: 'saveAs', path: 'work.bin' });
  assert.ok(result && typeof result === 'object' && 'ok' in result && !result.ok &&
    'errorCode' in result && result.errorCode === 'LIBRARY_UNAVAILABLE');
  assert.equal(f.state.grant, '');
  assert.equal(fs.existsSync(f.destination), false);
});

test('only the registered window manager can issue a readonly grant and strict close revokes it', async t => {
  const f = await routed(t);
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  const root = path.dirname(f.source);
  assert.equal(f.state.grant, root);

  const other = new DesktopLibraryWindows();
  const doc = { ...f.doc, connection: 'replacement-connection', document: 'replacement-document' };
  let otherRoot = '';
  const request = { op: 'open' };
  const result = await other.request(doc, request, { ...f.ports, async grantReadonly(target, check) {
    check();
    otherRoot = target;
    return { isGranted: () => otherRoot === target, revoke: () => { otherRoot = ''; } };
  } }, ticket => f.endpoint.library(f.id, request,
    authorizeLibraryWindow(ticket, () => {}, (target, action) => other.deliver(target, action))));
  assert.ok(result.ok && 'op' in result && result.op === 'open');

  const hold = f.endpoint.hold({ ...operation, ids: [f.id] });
  await hold.drain(AbortSignal.timeout(5000));
  hold.release();
  assert.equal(f.state.grant, '');
  assert.equal(otherRoot, '', 'no grant from an unregistered manager may survive strict close');
  assert.equal(result.authorizedReadonly, false);
});

test('strict close issues a fresh readonly identity for the same library and approval', async t => {
  const f = await routed(t, undefined, 'split');
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly, true);
  assert.equal((await f.dispatch({ op: 'status' }) as { authorizedReadonly: boolean }).authorizedReadonly, true);
  const [first, refreshed] = f.readonlySessions;
  assert.ok(first);
  assert.equal(refreshed, first);
  const hold = f.endpoint.hold({ ...operation, ids: [f.id] });
  await hold.drain(AbortSignal.timeout(5000));
  assert.equal(f.state.grant, '');
  assert.deepEqual(f.revokedSessions, [first]);
  hold.release();
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly, true);
  assert.notEqual(f.readonlySessions.at(-1), first);
  f.desktop.invalidateLibraryReadonly(first);
  assert.equal(f.state.grant, path.dirname(f.source));
});

async function stageArtwork(f: Awaited<ReturnType<typeof routed>>) {
  const body = Buffer.from(png, 'base64');
  const sha256 = createHash('sha256').update(body).digest('hex');
  const relative = libraryBlobRelPath(sha256, 'png');
  const begin = await f.endpoint.library(f.id, { op: 'staging.begin', taskId: 'corrupt-library',
    sourceRevision: 'revision', totalBytes: body.length, sha256, mime: 'image/png', recovery: {} });
  assert.ok(begin.ok && 'op' in begin && begin.op === 'staging.begin', JSON.stringify(begin));
  const stagingId = begin.stagingId;
  assert.ok((await f.endpoint.library(f.id, { op: 'staging.chunk', stagingId, seq: 1, content: png, encoding: 'base64' })).ok);
  assert.ok((await f.endpoint.library(f.id, { op: 'staging.commit', stagingId })).ok);
  assert.ok((await f.endpoint.library(f.id, { op: 'write', path: relative, content: png, encoding: 'base64' })).ok);
  return { stagingId, path: relative, sha256, bytes: body.length,
    libraryGeneration: f.doc.libraryGeneration, libraryIdentity: f.doc.libraryIdentity };
}

test('a corrupt library fails staging release, retains the staged bytes and revokes the existing grant', async t => {
  const customParent = path.join(profile(t), 'custom');
  const f = await routed(t, customParent);
  const open = await f.dispatch({ op: 'open' });
  assert.ok(open && typeof open === 'object' && 'authorizedReadonly' in open && open.authorizedReadonly);
  assert.equal(f.state.grant, path.dirname(f.source));
  const ack = await stageArtwork(f);
  fs.writeFileSync(path.join(path.dirname(f.source), '.cindy-library', 'meta.json'), '{}');
  const failure = await f.endpoint.library(f.id, { op: 'staging.release', ...ack });
  assert.ok(!failure.ok && failure.errorCode === 'LIBRARY_UNAVAILABLE', JSON.stringify(failure));
  assert.equal(f.state.grant, '');
  const retained = await f.endpoint.library(f.id, { op: 'staging.read', stagingId: ack.stagingId });
  assert.ok(retained.ok && 'op' in retained && retained.op === 'staging.read');
  assert.equal(retained.content, png);
});

for (const assembly of ['split', 'combined'] as const) {
  test(`closing a stale session revokes the real grant and calls the supplied port in ${assembly} assembly`, async t => {
    const root = profile(t);
    const customParent = path.join(root, 'custom');
    const f = await routed(t, customParent, assembly);
    assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly, true);
    assert.equal(f.state.grant, path.dirname(f.source));
    fs.renameSync(customParent, path.join(root, 'offline'));
    const status = await f.endpoint.library(f.id, { op: 'status' });
    assert.ok(status.ok && 'op' in status && status.op === 'status' && status.state === 'unavailable');
    assert.equal(f.state.grant, '');
    assert.ok(f.readonlySessions[0]);
    assert.deepEqual(f.revokedSessions, f.readonlySessions);
  });
}

test('an endpoint without a readonly revocation port does not issue a routed grant', async t => {
  const f = await routed(t, undefined, 'no-revoke');
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly, false);
  assert.equal(f.state.grant, '');
});

test('closing an older approval revokes its grant without cancelling the first open under the replacement approval', async t => {
  const f = await routed(t, undefined, 'combined');
  assert.equal((await f.dispatch({ op: 'open' }) as { authorizedReadonly: boolean }).authorizedReadonly, true);
  const approval = f.replaceApproval();
  const doc = { ...f.doc, approval, document: 'replacement-document' };
  const closing = deferred();
  const finishClose = deferred();
  const disposeStrict = LibrarySqlService.prototype.disposeStrict;
  t.mock.method(LibrarySqlService.prototype, 'disposeStrict', async function(this: LibrarySqlService, signal?: AbortSignal) {
    closing.resolve();
    await finishClose.promise;
    await disposeStrict.call(this, signal);
  });
  let firstFocusCheck = true;
  f.ports.isFocused = () => {
    if (firstFocusCheck) assert.equal(f.state.grant, '');
    firstFocusCheck = false;
    return true;
  };
  const opened = f.dispatch({ op: 'open' }, undefined, doc);
  await closing.promise;
  try {
    assert.equal(f.state.grant, '');
    assert.equal(f.readonlySessions.length, 1);
  } finally {
    finishClose.resolve();
  }
  assert.equal((await opened as { authorizedReadonly?: boolean }).authorizedReadonly, true);
  assert.equal(f.state.grant, path.dirname(f.source));
  const [previous, replacement] = f.readonlySessions;
  assert.ok(previous && replacement);
  assert.notEqual(previous, replacement);
  assert.deepEqual(f.revokedSessions, [previous]);
  f.desktop.invalidateLibraryReadonly(previous);
  assert.equal(f.state.grant, path.dirname(f.source));
});

test('a session invalidated before delivery cannot install a late grant or cancel a matching replacement request', async t => {
  const f = await routed(t);
  const root = path.dirname(f.source);
  const entered = deferred();
  const release = deferred();
  const previous = f.desktop.request(f.doc, { op: 'open' }, f.ports, async ticket => {
    entered.resolve();
    await release.promise;
    await assert.rejects(f.desktop.deliver(ticket, { op: 'readonly', root, sessionId: 'previous' }), /grant revoked/);
    return { ok: false };
  });
  await entered.promise;
  try {
    await f.desktop.request(f.doc, { op: 'open' }, f.ports, async ticket => {
      f.desktop.invalidateLibraryReadonly('previous');
      const reply = await f.desktop.deliver(ticket, { op: 'readonly', root, sessionId: 'replacement' });
      assert.deepEqual(reply, { op: 'readonly', granted: true });
      return { ok: true, authorizedReadonly: true };
    });
  } finally {
    release.resolve();
    await previous;
  }
  assert.equal(f.state.grant, root);
});

test('a revoked grant cannot be confirmed by a delayed successful reply', async t => {
  const f = await routed(t);
  const root = path.dirname(f.source);
  await assert.rejects(f.desktop.request(f.doc, { op: 'open' }, f.ports, async ticket => {
    assert.deepEqual(await f.desktop.deliver(ticket, { op: 'readonly', root, sessionId: 'closing' }),
      { op: 'readonly', granted: true });
    f.desktop.invalidateLibraryReadonly('closing');
    return { ok: true, authorizedReadonly: true };
  }), /grant expired before reply/);
  assert.equal(f.state.grant, '');
});

test('the serving slot checks the library epoch and owner before any native effect', async t => {
  const f = await routed(t);
  for (const wrong of [{ libraryGeneration: -1 }, { owner: 'other-owner' }]) {
    const doc = { ...f.doc, ...wrong };
    await f.desktop.request(doc, { op: 'reveal', path: 'work.bin' }, f.ports, async ticket => {
      const permit = authorizeLibraryWindow(ticket, () => {}, (target, action) => f.desktop.deliver(target, action));
      assert.equal((await f.endpoint.library(f.id, { op: 'reveal', path: 'work.bin' }, permit)).ok, false);
    });
  }
  assert.deepEqual(f.state.revealed, []);
});
