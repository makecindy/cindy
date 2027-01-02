import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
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
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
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

import { startLegacyLibraryReattach } from '../../../desktop/src/main/cindy-brain/libraryLegacyReattach.ts';
import { LibraryOperationStore } from '../../../desktop/src/main/localDb/libraryOperationStore.ts';
import { beginLibraryRecovery, discoverLibraryRecovery, libraryReattachRequest, readLibraryDirectoryIdentity,
  readUnaffectedLibraryBinding } from '../../../desktop/src/main/cindy-brain/libraryRecovery.ts';
import { tryAcquirePluginStorageLock } from '../../../desktop/src/main/cindy-brain/pluginStorageLock.ts';
import { fixtureIdentityKey, fixtureIdentityReader } from './fixtures/library-recovery-writer.ts';

const desktopRequire = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgAB5Sfe/AAAAABJRU5ErkJggg==';
const content = Buffer.from([0, 254, 4, 13, 10]);
const operation = { operationId: 'relocate-7', generation: 7, ids: ['painter', 'new-painter'] };
const atGeneration = (generation: number) => generation === operation.generation;
const unused = (): never => { throw new Error('Unexpected fixture port'); };

function profile(t: TestContext, close?: () => void) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-library-core-')));
  t.after(() => {
    close?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

async function installation(t: TestContext, { customParent, close }: { customParent?: string; close?: () => void } = {}) {
  const root = profile(t, close);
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
  const f = await installation(t, { customParent });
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

for (const resource of ['session','staging'] as const) {
  for (const successor of [false,true]) {
    test('retired hold blocks requests through strict close: ' + resource + (successor ? ' with successor' : ''), async t => {
      const f = await installation(t);
      const entered = deferred();
      const resume = deferred();
      let creates = 0;
      let closes = 0;
      class PausedVault extends LibraryVault {
        override async invalidateStrict() {
          const first = ++closes === 1;
          if (first) { entered.resolve(); await resume.promise; }
          await super.invalidateStrict();
        }
      }
      const createVault = (deps: ConstructorParameters<typeof LibraryVault>[0]) => {
        creates++;
        return new PausedVault(deps);
      };
      class PausedStore extends LibraryStagingStore {
        override async disposeStrict() {
          const first = ++closes === 1;
          if (first) { entered.resolve(); await resume.promise; }
          await super.disposeStrict();
        }
      }
      const desktop = createLibraryDrainEndpoint({ ...f.deps, ...(resource === 'session' ? { createVault } : {
        createStagingStore: deps => { creates++; return new PausedStore(deps); },
      }) },atGeneration);
      const host = createLibraryDrainEndpoint(f.deps,atGeneration);
      const op = { ...operation, ids: [f.id] };
      const request = { op: resource === 'session' ? 'open' : 'staging.list' };
      assert.ok((await desktop.library(f.id,request)).ok);
      assert.equal(creates,1);
      const originalClose = GhostLibrarySlot.prototype.closeForMaintenance;
      const closesInFlight: Promise<void>[] = [];
      const observeClose = t.mock.method(GhostLibrarySlot.prototype,'closeForMaintenance',function(
        this: GhostLibrarySlot, ...args: Parameters<typeof originalClose>
      ) {
        const closing = originalClose.apply(this,args);
        closesInFlight.push(closing);
        return closing;
      });
      const abort = new AbortController();
      const old = holdBothLibrarySlots(op,desktop,host);
      const draining = old.drain(abort.signal);
      let retry: Promise<unknown> | undefined;
      let next: ReturnType<typeof holdBothLibrarySlots> | undefined;
      try {
        await Promise.race([entered.promise,draining.then(() => assert.fail('drain did not reach the paused close'))]);
        abort.abort();
        await assert.rejects(draining,{ name: 'AbortError' });
        old.retire();
        const result = await desktop.library(f.id,request);
        assert.equal(!result.ok && result.errorCode,'LIBRARY_UNAVAILABLE');
        await assert.rejects(desktop.importStream(f.id,{
          path: 'blocked.bin',source: (async function* () { yield content; })(),assertCurrent: unused,
        }),/held for maintenance/);
        await assert.rejects(desktop.resolvePanelFilePath(f.id,'work.bin'),/held for maintenance/);
        if (successor) {
          next = holdBothLibrarySlots(op,desktop,host);
          retry = next.drain();
          void retry.catch(() => {});
          await new Promise<void>(resolve => setImmediate(resolve));
          assert.throws(() => next?.assertDrained(),/not completed/);
          assert.equal(closes,1);
        }
      } finally {
        resume.resolve();
        await draining.catch(() => {});
        await Promise.allSettled(closesInFlight);
        if (next) { await retry; next.release(); }
        observeClose.mock.restore();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      assert.ok((await desktop.library(f.id,request)).ok);
      assert.equal(creates,2);
      assert.equal(closes,1);
    });
  }
}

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

async function recoveryFixture(t: TestContext, thirdBinding?: 'nested' | 'alias' | 'sibling' | 'parent-step',
  recoverServingInstallation = false) {
  let openOperations: LibraryOperationStore | undefined;
  const fixture = await installation(t, { close: () => openOperations?.[Symbol.dispose]() });
  const writer = { ownerId: 'owner', generation: 7, contentRoot: fixture.root };
  const from = recoverServingInstallation ? fixture.id : 'previous-painter';
  const to = 'new-painter';
  const paths = {
    bindingFile: path.join(fixture.root, 'old-bindings.json'),
    reattachFile: path.join(fixture.root, 'reattach.json'),
    defaultRoot: fixture.deps.getDefaultRoot,
    stagingRoot: (id: string) => path.join(fixture.root, 'staging', id),
    trashRoot: path.join(fixture.root, 'trash'),
  };
  const store = new LibraryBindingStore({
    getFile: () => paths.bindingFile, getManagedRoots: () => [], getDefaultRoot: paths.defaultRoot,
  });
  const custom = path.join(fixture.root, 'custom');
  fs.mkdirSync(custom);
  const bound = await store.setBinding(from, custom, async () => 1024 ** 4);
  assert.ok(bound.ok, JSON.stringify(bound));
  const source = path.join(custom, from);
  const target = path.join(custom, to);
  fs.mkdirSync(path.join(source, '.cindy-library'), { recursive: true });
  fs.writeFileSync(path.join(source, '.cindy-library/meta.json'),
    JSON.stringify({ version: 1, ghostId: from, createdAt: 7 }));
  fs.writeFileSync(path.join(source, 'art.bin'), content);
  await store.markLibraryReady(from);
  if (thirdBinding) {
    const thirdRoot = thirdBinding === 'sibling' ? custom :
      thirdBinding === 'parent-step' ? source + path.sep + '..' + path.sep + 'other' : path.join(source,'nested');
    fs.mkdirSync(thirdRoot,{recursive:true});
    const alias = path.join(fixture.root,'granted');
    if (thirdBinding === 'alias') fs.symlinkSync(thirdRoot,alias,process.platform === 'win32' ? 'junction' : 'dir');
    const third = await store.setBinding(fixture.id,thirdBinding === 'alias' ? alias : thirdRoot,async () => 1024 ** 4);
    assert.ok(third.ok,JSON.stringify(third));
    fs.cpSync(path.dirname(fixture.source),path.join(thirdRoot,fixture.id),{ recursive: true });
    await store.markLibraryReady(fixture.id);
  }
  const originalRename = fs.promises.rename;
  const cut = t.mock.method(fs.promises, 'rename', async (...args: Parameters<typeof originalRename>) => {
    if (args[0] === source) throw new Error('fixture interruption before source move');
    await originalRename(...args);
  });
  try {
    await assert.rejects(startLegacyLibraryReattach({ fromId: from, toId: to, oldLocation: 'custom', now: 7 }, {
      ...paths, journalFile: () => paths.reattachFile, trashRoot: () => paths.trashRoot,
      relocateCustomBinding: () => store.relocateBinding(from,to),
      assertCustomBindingRelocatable: () => store.assertCanRelocateBinding(from,to),
      customRoot: async id => path.join(custom,id), relocateMeta: unused, relocateStaging: unused, assertCurrent() {},
    }), /fixture interruption before source move/);
  } finally { cut.mock.restore(); }
  const nativeIdentities = await Promise.all([custom,source].map(async dir => {
    const identity = await readLibraryDirectoryIdentity(dir);
    assert.ok(identity);
    return identity;
  }));
  const needsIdentityMapping = nativeIdentities.some(identity =>
    !Number.isSafeInteger(Number(identity.dev)) || !Number.isSafeInteger(Number(identity.ino)));
  const identityKeys = needsIdentityMapping ? nativeIdentities.map(fixtureIdentityKey) : [];
  const nativeBindings = fs.readFileSync(paths.bindingFile,'utf8');
  if (needsIdentityMapping) {
    const data = JSON.parse(nativeBindings);
    const pending = data.pendingRelocation;
    pending.rootIdentity = { dev: 0, ino: 1 };
    pending.libraryIdentity = { dev: 0, ino: 2 };
    pending.record.identity = pending.rootIdentity;
    data.bindings[from] = pending.record;
    fs.writeFileSync(paths.bindingFile,JSON.stringify(data));
  }
  const operations = new LibraryOperationStore(path.join(fixture.root, 'receipts.db'), writer.ownerId,
    () => ({ owner: writer.ownerId, generation: writer.generation }));
  openOperations = operations;
  class ReadOnlyBindings extends LibraryBindingStore {
    override async getBinding(id: string) {
      return readUnaffectedLibraryBinding(await discoverLibraryRecovery(paths),id);
    }
    override async markLibraryReady() { throw new Error('Read-only projection'); }
  }
  const slot = { ...fixture.deps, bindingStore: new ReadOnlyBindings({
    getFile: () => paths.bindingFile, getManagedRoots: () => [], getDefaultRoot: paths.defaultRoot,
  }) };
  const deps = { ...paths, operations, writer, currentWriter: () => writer, captureOwnerScope: () => 'local:owner:7',
    records: () => [...new Set([from,to,fixture.id])].map(id => ({ instanceKey: id,
      contentRelId: id === fixture.id ? installedGhostPhysicalRelId(fixture.deps.getGhost(id)!) : id })),
    desktop: createLibraryDrainEndpoint(slot, generation => generation === writer.generation),
    host: createLibraryDrainEndpoint(slot, generation => generation === writer.generation),
    readIdentity: fixtureIdentityReader(identityKeys) };
  return { fixture, deps, source, target, from, to, identityKeys, nativeBindings };
}

test('legacy custom recovery requires both endpoint locks and preserves the installed plugin artwork', async t => {
  const { fixture, deps, source, target, from, to, nativeBindings } = await recoveryFixture(t);
  const nativeStats = [path.dirname(source),source].map(dir => fs.statSync(dir,{ bigint: true }));
  if (nativeStats.every(stat => stat.dev <= BigInt(Number.MAX_SAFE_INTEGER) && stat.ino <= BigInt(Number.MAX_SAFE_INTEGER))) {
    assert.equal(deps.readIdentity,readLibraryDirectoryIdentity);
    assert.equal(fs.readFileSync(deps.bindingFile,'utf8'),nativeBindings);
  } else {
    const mappedBindings = fs.readFileSync(deps.bindingFile,'utf8');
    fs.writeFileSync(deps.bindingFile,nativeBindings);
    const nativeDeps = { ...deps, readIdentity: readLibraryDirectoryIdentity };
    const unsafeView = await discoverLibraryRecovery(nativeDeps);
    await assert.rejects(beginLibraryRecovery(nativeDeps,unsafeView)!.finish(),/evidence/);
    assert.deepEqual(await discoverLibraryRecovery(nativeDeps),unsafeView);
    assert.deepEqual(fs.readFileSync(path.join(source,'art.bin')),content);
    assert.equal(fs.existsSync(target),false);
    fs.writeFileSync(deps.bindingFile,mappedBindings);
  }
  const view = await discoverLibraryRecovery(deps);
  for (const id of [from,to]) {
    using occupied = tryAcquirePluginStorageLock(deps.writer,deps.currentWriter,{ installRelIds: [id] });
    assert.ok(occupied);
    assert.equal(beginLibraryRecovery(deps,view), null);
    assert.equal(readUnaffectedLibraryBinding(view,fixture.id), null);
    assert.deepEqual(fs.readFileSync(path.join(source,'art.bin')),content);
    assert.ok(fs.existsSync(deps.reattachFile));
  }
  const transaction = beginLibraryRecovery(deps,view);
  assert.ok(transaction);
  const id = await transaction.finish();
  assert.ok(id);
  assert.deepEqual(fs.readFileSync(path.join(target,'art.bin')),content);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target,'.cindy-library/meta.json'),'utf8')).ghostId,to);
  assert.equal(fs.existsSync(source),false);
  const settled = await discoverLibraryRecovery(deps);
  assert.deepEqual(settled.ids,[]);
  assert.deepEqual(settled.data.bindings[to],view.data.bindings[from]);
  assert.equal(beginLibraryRecovery(deps,settled),null);
});

test('rounded legacy inode preserves both journals, both bindings and the source artwork', async t => {
  const { fixture, deps, source, target } = await recoveryFixture(t);
  const data = JSON.parse(fs.readFileSync(deps.bindingFile,'utf8'));
  data.pendingRelocation.libraryIdentity.ino = Number(9007199254740993n);
  fs.writeFileSync(deps.bindingFile,JSON.stringify(data));
  const readIdentity = deps.readIdentity;
  deps.readIdentity = async dir => {
    const identity = await readIdentity(dir);
    return identity && (dir === source || dir === target) ? { ...identity, ino: 9007199254740992n } : identity;
  };
  const view = await discoverLibraryRecovery(deps);
  const transaction = beginLibraryRecovery(deps,view);
  assert.ok(transaction);
  await assert.rejects(transaction.finish(),/evidence/);
  assert.deepEqual(await discoverLibraryRecovery(deps),view);
  assert.equal(fs.existsSync(target),false);
  assert.deepEqual(fs.readFileSync(path.join(source,'art.bin')),content);
  assert.equal(readUnaffectedLibraryBinding(view,fixture.id),null);
  const result = await deps.host.library(fixture.id,{ op: 'read', path: 'work.bin', encoding: 'base64' });
  assert.ok(result.ok && result.op === 'read' && result.content === content.toString('base64'), JSON.stringify(result));
  assert.deepEqual(await discoverLibraryRecovery(deps),view);
  await deps.host.hold({ operationId: 'close', ids: [fixture.id], generation: 7 }).drain(new AbortController().signal);
});

test('new staging at a legacy source prevents even the independently provable library move', async t => {
  const { deps, source, target, from } = await recoveryFixture(t);
  fs.mkdirSync(deps.stagingRoot(from),{ recursive: true });
  const view = await discoverLibraryRecovery(deps);
  await assert.rejects(beginLibraryRecovery(deps,view)!.finish(),/evidence/);
  assert.deepEqual(await discoverLibraryRecovery(deps),view);
  assert.equal(fs.existsSync(target),false);
  assert.deepEqual(fs.readFileSync(path.join(source,'art.bin')),content);
});

test('binding changes between discovery and locked read leave both journals intact', async t => {
  const { deps, source, target } = await recoveryFixture(t);
  const view = await discoverLibraryRecovery(deps);
  const operation = beginLibraryRecovery(deps,view)!;
  fs.appendFileSync(deps.bindingFile,' ');
  const changed = await discoverLibraryRecovery(deps);
  await assert.rejects(operation.finish(),/evidence/);
  assert.deepEqual(await discoverLibraryRecovery(deps),changed);
  assert.ok(fs.existsSync(source));
  assert.equal(fs.existsSync(target),false);
});

test('durable operation outcomes survive reopen, owner changes and later operations without replay', t => {
  let generation = 1;
  let now = 1;
  let owner = 'old';
  const file = path.join(profile(t),'operations.db');
  const open = () => new LibraryOperationStore(file,owner,() => ({ owner,generation }),() => now);
  const request = { action: 'unbind' as const, target: 'original', scope: 'brush', fingerprint: 'approved' };
  let first: string;
  let expired: string;
  {
    using store = open();
    first = store.prepare(request);
    expired = store.prepare(request);
    assert.equal(store.accept(first,request),'execute');
    assert.equal(store.getOutcome(first,request),'unknown');
    store.publish(first,request,{ status: 'committed', generation });
    generation++;
    assert.throws(() => store.accept(expired,request));
  }
  generation++;
  using store = open();
  const later = { ...request, target: 'later' };
  const second = store.prepare(later);
  assert.equal(store.accept(second,later),'execute');
  store.publish(second,later,{ status: 'failed', generation, code: 'OFFLINE' });
  assert.equal(store.accept(first,request),'lookup');
  assert.throws(() => store.accept(first,later));
  assert.throws(() => store.accept(expired,request));
  assert.deepEqual(store.getOutcome(first,request),{ status: 'committed', generation: 1 });
  now += 7 * 24 * 3600_000;
  assert.equal(store.getOutcome(first,request),'unknown');
  using pruned = open();
  assert.throws(() => pruned.accept(first,request));
  owner = 'new';
  assert.throws(() => store.getOutcome(first,request));
  using other = open();
  assert.equal(other.getOutcome(first,request),'unknown');
});

for (const phase of ['before','after','rename'] as const) {
  test('recovery after writer death ' + phase + ' receipt publication settles the original operation', async t => {
    const { deps, fixture, source, target, to, identityKeys } = await recoveryFixture(t);
    const view = await discoverLibraryRecovery(deps);
    const sourceIdentity = await readLibraryDirectoryIdentity(source);
    const child = spawn(process.execPath,['--disable-warning=ExperimentalWarning','--import','./src/loaders/test-region.mjs','--import','tsx',
      '--import','./src/loaders/register-raw.mjs',
      ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import','./src/loaders/test-slow-fs.ts'] : []),
      'src/plugins/fixtures/library-recovery-writer.ts',fixture.root,phase,...identityKeys],
    { stdio: ['ignore','ignore','pipe'] });
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
    let errorText = '';
    child.stderr.on('data', bytes => { errorText += bytes; });
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve,reject) => {
      child.once('error',reject);
      child.once('close',(code,signal) => resolve({ code,signal }));
    });
    assert.equal(errorText.trim(),'fixture interrupted ' + phase + ' publication');
    assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && signal === null && code === 1),
      JSON.stringify({ code,signal }));
    const interrupted = await discoverLibraryRecovery(deps);
    assert.ok(interrupted.reattachStamp, 'recovery journal survives until the durable receipt');
    assert.ok(interrupted.data.pendingRelocation);
    const lockFile = deps.bindingFile + '.lock';
    const age = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile,age,age);
    if (phase === 'rename') {
      const record = deps.operations.recovery(view.reattachAnchor!)!;
      assert.equal(record.result,null);
      assert.deepEqual(await readLibraryDirectoryIdentity(source),sourceIdentity);
      assert.equal(await beginLibraryRecovery(deps,interrupted)!.finish(),record.id);
      assert.deepEqual(await readLibraryDirectoryIdentity(target),sourceIdentity);
      assert.deepEqual(fs.readFileSync(path.join(target,'art.bin')),content);
      assert.deepEqual((await discoverLibraryRecovery(deps)).ids,[]);
      return;
    }
    assert.ok(interrupted.data.bindings[to]);
    assert.equal(fs.existsSync(source),false);
    assert.deepEqual(fs.readFileSync(path.join(target,'art.bin')),content);
    const record = deps.operations.recovery(view.reattachAnchor!)!;
    assert.equal(record.result !== null,phase === 'after');
    const [scope,action,fingerprint,originalTarget] = JSON.parse(record.request);
    const request = { scope,action,fingerprint,target: originalTarget };
    const recovered = await beginLibraryRecovery(deps,interrupted)!.finish();
    assert.equal(recovered,record.id);
    assert.equal(deps.operations.accept(recovered,request),'lookup');
    const outcome = deps.operations.getOutcome(recovered,request);
    assert.ok(outcome !== 'unknown' && outcome.status === 'committed');
    assert.deepEqual((await discoverLibraryRecovery(deps)).ids,[]);
  });
}

async function stagedDefaultRecovery(t: TestContext, mode = 'local', sides = 'source') {
  const { deps, fixture, source, from, to } = await recoveryFixture(t);
  deps.readIdentity = readLibraryDirectoryIdentity;
  const library = deps.defaultRoot(from);
  fs.mkdirSync(path.dirname(library), { recursive: true });
  fs.renameSync(source,library);
  const staging = deps.stagingRoot(from);
  deps.captureOwnerScope = () => mode + ':owner:7';
  const stagingStore = (rootDir: string, ghostId: string, ownerScopeKey: string) => new LibraryStagingStore({
    rootDir, ghostId, ownerScopeKey, captureOwnerScope: () => ownerScopeKey, getDiskFreeBytes: async () => 1024 ** 4,
  });
  const stage = async (root: string, ghostId: string) => {
    const store = stagingStore(root,ghostId,mode + ':owner:6');
    try {
      const upload = await store.begin({ ghostId, taskId: 'painting', sourceRevision: 'rev-1', totalBytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'), mime: 'image/png', recovery: {} });
      assert.ok(upload.ok,JSON.stringify(upload));
      const { stagingId } = upload;
      assert.ok((await store.chunk({ ghostId, stagingId, seq: 1, content: content.toString('base64'), encoding: 'base64' })).ok);
      assert.ok((await store.commit({ ghostId, stagingId })).ok);
      return stagingId;
    } finally { await store.disposeStrict(); }
  };
  const destination = deps.stagingRoot(to);
  const stagingId = sides === 'displaced' ? '' : await stage(staging,from);
  const displacedId = sides === 'source' ? '' : await stage(destination,to);
  fs.writeFileSync(deps.bindingFile,JSON.stringify({ version: 1, bindings: {} }));
  const identify = (dir: string): { dev: string; ino: string; birthtimeNs?: string } => {
    const stats = fs.statSync(dir,{ bigint: true });
    return { dev: stats.dev.toString(), ino: stats.ino.toString() };
  };
  const journal = { version: 2 as const, oldLocation: 'default' as const, fromId: from, toId: to,
    trashName: 'replaced', newLibrary: null, newStaging: displacedId ? identify(destination) : null };
  const exactSource = { owner: 'owner', fromId: from, toId: to, bindingGeneration: null,
    library: identify(library), staging: stagingId ? identify(staging) : null };
  const request = libraryReattachRequest(journal,exactSource);
  const operationId = deps.operations.prepare(request);
  const write = (proof: typeof exactSource) => fs.writeFileSync(deps.reattachFile,
    JSON.stringify({ version: 3, journal, source: { ...proof,operationId } }));
  return { deps, fixture, from, to, library, staging, stagingStore, stagingId, identify, exactSource, request, operationId,
    write, destination, displacedId, displaced: path.join(deps.trashRoot,journal.trashName + '-staging') };
}

test('default recovery uses its accepted operation and checks both source identities before moving either', async t => {
  const { deps, from, to, library, staging, stagingStore, stagingId, identify, exactSource, request, operationId, write } =
    await stagedDefaultRecovery(t);
  const recover = async () => beginLibraryRecovery(deps,await discoverLibraryRecovery(deps))!.finish();
  write(exactSource);
  await assert.rejects(recover(),/accepted operation/);
  assert.equal(deps.operations.accept(operationId,request),'execute');
  write({ ...exactSource, staging: { ...identify(staging), ino: '1' } });
  await assert.rejects(recover(),/evidence/);
  assert.ok(fs.existsSync(library));
  assert.equal(fs.existsSync(deps.defaultRoot(to)),false);
  write(exactSource);
  const taskRoot = path.join(staging,'tasks',stagingId);
  const manifestFile = path.join(taskRoot,'manifest.json');
  const intentFile = path.join(taskRoot,'intent.json');
  const manifest = fs.readFileSync(manifestFile);
  const assertForeignScopeUntouched = async (record: string, reason: RegExp) => {
    const lockedInput = await discoverLibraryRecovery(deps);
    const files = [deps.bindingFile,deps.reattachFile,path.join(library,'art.bin'),
      path.join(library,'.cindy-library/meta.json'),path.join(staging,'.cindy-library/meta.json'),record];
    const before = files.map(file => fs.readFileSync(file));
    const foreign = { ...deps, captureOwnerScope: () => 'cloud:owner:7' };
    await assert.rejects(beginLibraryRecovery(foreign,lockedInput)!.finish(),reason);
    assert.ok(fs.existsSync(library),'foreign staging scope must not move the library');
    assert.ok(fs.existsSync(staging),'foreign staging scope must not move staging');
    assert.equal(fs.existsSync(deps.defaultRoot(to)),false);
    assert.equal(fs.existsSync(deps.stagingRoot(to)),false);
    assert.deepEqual(files.map(file => fs.readFileSync(file)),before);
    assert.equal(deps.operations.recovery(lockedInput.reattachAnchor!),undefined);
  };
  await assertForeignScopeUntouched(manifestFile,/staging manifest/);
  fs.writeFileSync(intentFile,JSON.stringify({ ...JSON.parse(manifest.toString('utf8')), durable: false,intent: true }));
  fs.unlinkSync(manifestFile);
  await assertForeignScopeUntouched(intentFile,/staging intent/);
  fs.unlinkSync(intentFile);
  fs.writeFileSync(manifestFile,manifest);
  assert.equal(await recover(),operationId);
  const outcome = deps.operations.getOutcome(operationId,request);
  assert.ok(outcome !== 'unknown' && outcome.status === 'committed');
  assert.deepEqual(fs.readFileSync(path.join(deps.defaultRoot(to),'art.bin')),content);
  assert.deepEqual(identify(deps.stagingRoot(to)),exactSource.staging);
  const newStaging = stagingStore(deps.stagingRoot(to),to,deps.captureOwnerScope());
  try {
    const tasks = await newStaging.list({ ghostId: to });
    assert.ok(tasks.ok,JSON.stringify(tasks));
    assert.ok(tasks.items.some(task => task.stagingId === stagingId));
  } finally { await newStaging.disposeStrict(); }
});

function recoveryDiskSnapshot(root: string): unknown[] {
  return fs.readdirSync(root).sort().flatMap((name): unknown[] => {
    const file = path.join(root,name);
    const stat = fs.lstatSync(file,{ bigint: true });
    const identity = [stat.dev,stat.ino];
    if (stat.isDirectory()) return [[name,identity,recoveryDiskSnapshot(file)]];
    if (stat.isSymbolicLink()) return [[name,identity,fs.readlinkSync(file)]];
    return [[name,identity,createHash('sha256').update(fs.readFileSync(file)).digest('hex')]];
  });
}

for (const mode of ['local','cloud']) {
  for (const sides of ['source','displaced','both']) {
    for (const invalid of ['file','directory','shared-blob']) {
      test('recovery staging publication validates ' + [mode,sides,invalid].join(' '), async t => {
        const { deps, fixture, from, to, staging, stagingId, destination, displaced, displacedId, exactSource, request, operationId, write } =
          await stagedDefaultRecovery(t,mode,sides);
        const task = path.join(displacedId ? destination : staging,'tasks',displacedId || stagingId);
        const extra = invalid === 'shared-blob' ? path.join(fixture.root,'second-blob-link') : path.join(task,'unknown');
        if (invalid === 'shared-blob') fs.linkSync(path.join(task,'blob.bin'),extra);
        else if (invalid === 'directory') fs.mkdirSync(extra);
        else fs.writeFileSync(extra,content);
        assert.equal(deps.operations.accept(operationId,request),'execute');
        write(exactSource);
        const installedLocks = tryAcquirePluginStorageLock(deps.writer,deps.currentWriter,{ installRelIds:[from,to] });
        assert.ok(installedLocks);
        installedLocks.release();
        const view = await discoverLibraryRecovery(deps);
        const before = recoveryDiskSnapshot(fixture.root);
        const finish = () => beginLibraryRecovery(deps,view)!.finish();
        await assert.rejects(finish(),/recovery evidence/);
        assert.deepEqual(recoveryDiskSnapshot(fixture.root),before);
        assert.equal(deps.operations.getOutcome(operationId,request),'unknown');
        if (invalid === 'directory') fs.rmdirSync(extra);
        else fs.unlinkSync(extra);
        assert.equal(await finish(),operationId);
        if (stagingId) assert.deepEqual(fs.readFileSync(path.join(destination,'tasks',stagingId,'blob.bin')),content);
        if (displacedId) assert.deepEqual(fs.readFileSync(path.join(displaced,'tasks',displacedId,'blob.bin')),content);
      });
    }
  }
  for (const fault of ['EIO','EACCES','ENOTEMPTY']) {
    test('recovery staging publication retries ' + fault + ': ' + mode, async t => {
      const { deps, stagingId, destination, displaced, displacedId, exactSource, identify, request, operationId, write } =
        await stagedDefaultRecovery(t,mode,'both');
      assert.equal(deps.operations.accept(operationId,request),'execute');
      write(exactSource);
      const view = await discoverLibraryRecovery(deps);
      const finish = async () => beginLibraryRecovery(deps,await discoverLibraryRecovery(deps))!.finish();
      const rename = fs.promises.rename;
      const lstat = fs.promises.lstat;
      const failure = Object.assign(new Error('fixture publication failure'),{ code: fault });
      const retained = path.join(destination,'existing.bin');
      let displacedPublished = false;
      const replace = t.mock.method(fs.promises,'rename',async (...args: Parameters<typeof rename>) => {
        if (args[1] === destination && fault !== 'EIO') {
          if (fault === 'EACCES' || process.platform === 'win32') throw failure;
          fs.mkdirSync(destination);
          fs.writeFileSync(retained,content);
        }
        await rename(...args);
        if (args[1] === displaced) displacedPublished = true;
      });
      const inspect = t.mock.method(fs.promises,'lstat', (async (...args: Parameters<typeof lstat>) => {
        if (args[0] === destination && displacedPublished && fault === 'EIO') throw failure;
        return lstat(...args);
      }) as typeof lstat);
      try { await assert.rejects(finish(), error => (error as NodeJS.ErrnoException).code === fault ||
        (fault === 'ENOTEMPTY' && (error as NodeJS.ErrnoException).code === 'EEXIST')); }
      finally { replace.mock.restore(); inspect.mock.restore(); }
      assert.deepEqual(fs.readFileSync(path.join(displaced,'tasks',displacedId,'blob.bin')),content);
      assert.equal(deps.operations.getOutcome(operationId,request),'unknown');
      assert.ok(fs.existsSync(deps.reattachFile));
      assert.equal((await discoverLibraryRecovery(deps)).reattachStamp,view.reattachStamp);
      if (fault === 'ENOTEMPTY' && process.platform !== 'win32') {
        assert.deepEqual(fs.readFileSync(retained),content);
        fs.unlinkSync(retained);
        fs.rmdirSync(destination);
      }
      if (fault === 'EACCES') {
        fs.mkdirSync(destination);
        const occupied = identify(destination);
        await assert.rejects(finish(),{ code: 'EEXIST' });
        assert.deepEqual(identify(destination),occupied);
        assert.deepEqual(fs.readdirSync(destination),[]);
        fs.rmdirSync(destination);
      }
      assert.equal(await finish(),operationId);
      assert.deepEqual(identify(destination),exactSource.staging);
      assert.deepEqual(fs.readFileSync(path.join(destination,'tasks',stagingId,'blob.bin')),content);
    });
  }
}

for (const mode of ['local','cloud'] as const) {
  test('recovery rejects a foreign staging root after a prior receipt: ' + mode, async t => {
    const { deps, fixture, destination, displaced, displacedId, exactSource, request, operationId, write } =
      await stagedDefaultRecovery(t,mode,'displaced');
    assert.ok(displacedId);
    assert.equal(deps.operations.accept(operationId,request),'execute');
    write(exactSource);
    const rename = fs.promises.rename;
    let failPublish = true;
    const failure = Object.assign(new Error('fixture publication failure'),{ code: 'EACCES' });
    const replace = t.mock.method(fs.promises,'rename',async (...args: Parameters<typeof rename>) => {
      if (failPublish && args[1] === displaced) { failPublish = false; throw failure; }
      return rename(...args);
    });
    const finish = async () => beginLibraryRecovery(deps,await discoverLibraryRecovery(deps))!.finish();
    try {
      await assert.rejects(finish(),error => (error as NodeJS.ErrnoException).code === 'EACCES');
    } finally { replace.mock.restore(); }
    const view = await discoverLibraryRecovery(deps);
    assert.ok(deps.operations.recovery(view.reattachAnchor!),'prior recovery row must survive the failed publication');
    fs.mkdirSync(destination,{ recursive: true });
    fs.writeFileSync(path.join(destination,'foreign.bin'),content);
    const before = recoveryDiskSnapshot(fixture.root);
    await assert.rejects(finish(),/destination already exists/);
    assert.deepEqual(recoveryDiskSnapshot(fixture.root),before);
    assert.equal(deps.operations.getOutcome(operationId,request),'unknown');
    assert.ok(fs.existsSync(deps.reattachFile));
    assert.deepEqual(fs.readFileSync(path.join(destination,'foreign.bin')),content);
    fs.rmSync(destination,{ recursive: true, force: true });
    assert.equal(await finish(),operationId);
    assert.equal(fs.existsSync(destination),false);
    assert.deepEqual(fs.readFileSync(path.join(displaced,'tasks',displacedId,'blob.bin')),content);
  });
}

test('recovery refuses blob-only staging without changing the profile', async t => {
  const { deps, fixture, from, to, library, staging, stagingId, exactSource, request, operationId, write } =
    await stagedDefaultRecovery(t);
  assert.equal(deps.operations.accept(operationId,request),'execute');
  write(exactSource);
  const task = path.join(staging,'tasks',stagingId);
  const blob = path.join(task,'blob.bin');
  fs.unlinkSync(path.join(task,'manifest.json'));
  fs.rmSync(path.join(task,'intent.json'),{ force: true });
  assert.deepEqual(fs.readdirSync(task),['blob.bin']);
  assert.deepEqual(fs.readFileSync(blob),content);
  const installedLocks = tryAcquirePluginStorageLock(deps.writer,deps.currentWriter,{ installRelIds:[from,to] });
  assert.ok(installedLocks);
  installedLocks.release();
  const view = await discoverLibraryRecovery(deps);
  const before = recoveryDiskSnapshot(fixture.root);
  for (const scope of ['cloud:owner:7',deps.captureOwnerScope()]) {
    const recovery = beginLibraryRecovery({ ...deps, captureOwnerScope: () => scope },view);
    assert.ok(recovery);
    await assert.rejects(recovery.finish(),/staging task owner scope is unproven/);
    assert.deepEqual(recoveryDiskSnapshot(fixture.root),before);
    assert.equal(deps.operations.recovery(view.reattachAnchor!),undefined);
    assert.equal(deps.operations.getOutcome(operationId,request),'unknown');
  }
  fs.unlinkSync(blob);
  assert.deepEqual(fs.readdirSync(task),[]);
  assert.equal(await beginLibraryRecovery(deps,view)!.finish(),operationId);
  assert.equal(fs.existsSync(library),false);
  assert.deepEqual(fs.readFileSync(path.join(deps.defaultRoot(to),'art.bin')),content);
  assert.equal(fs.existsSync(deps.stagingRoot(from)),false);
  assert.deepEqual(fs.readdirSync(path.join(deps.stagingRoot(to),'tasks',stagingId)),[]);
});

for (const mode of ['local','cloud'] as const) {
  for (const [side,interleaving] of (['source','displaced'] as const).flatMap(side =>
    (['handle','reopen','before-detach'] as const).map(interleaving => [side,interleaving] as const))) {
    test('recovery isolates late writes to staging streams: ' + mode + ' ' + side + ' ' + interleaving, async t => {
      const { deps, fixture, source, from, to } = await recoveryFixture(t);
      deps.readIdentity = readLibraryDirectoryIdentity;
      const scope = mode + ':owner:7';
      deps.captureOwnerScope = () => scope;
      const library = deps.defaultRoot(from);
      fs.mkdirSync(path.dirname(library),{ recursive: true });
      fs.renameSync(source,library);
      fs.writeFileSync(deps.bindingFile,JSON.stringify({ version: 1, bindings: {} }));
      const ghostId = side === 'source' ? from : to;
      const staging = deps.stagingRoot(ghostId);
      const store = new LibraryStagingStore({ rootDir: staging, ghostId, ownerScopeKey: scope,
        captureOwnerScope: () => scope, getDiskFreeBytes: async () => 1024 ** 4 });
      const tmp = path.join(staging,'.cindy-library','tmp');
      let stream: string;
      try {
        const upload = await store.begin({ ghostId, taskId: 'aborted', sourceRevision: 'rev-1', totalBytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'), mime: 'image/png', recovery: {} });
        assert.ok(upload.ok,JSON.stringify(upload));
        assert.ok((await store.chunk({ ghostId, stagingId: upload.stagingId, seq: 1,
          content: content.toString('base64'), encoding: 'base64' })).ok);
        const streams = fs.readdirSync(tmp).filter(name => name.endsWith('.stream'));
        assert.equal(streams.length,1);
        stream = path.join(tmp,streams[0]!);
        const unlink = fs.promises.unlink;
        const busy = t.mock.method(fs.promises,'unlink',async (file: Parameters<typeof unlink>[0]) => {
          if (file === stream) throw Object.assign(new Error('upload file is busy'),{ code: 'EBUSY' });
          return unlink(file);
        });
        try {
          assert.deepEqual(await store.abort({ ghostId, stagingId: upload.stagingId }),{ ok: true, aborted: true });
          assert.equal(busy.mock.calls.filter(call => call.arguments[0] === stream).length,1);
        } finally { busy.mock.restore(); }
        assert.equal(fs.existsSync(path.join(staging,'tasks',upload.stagingId)),false);
      } finally { await store.disposeStrict(); }
      assert.deepEqual(fs.readFileSync(stream),content);
      const identify = (dir: string): { dev: string; ino: string; birthtimeNs?: string } => {
        const stats = fs.statSync(dir,{ bigint: true });
        return { dev: stats.dev.toString(), ino: stats.ino.toString() };
      };
      const stagingIdentity = identify(staging);
      const journal = { version: 2 as const, oldLocation: 'default' as const, fromId: from, toId: to,
        trashName: 'replaced', newLibrary: null, newStaging: side === 'displaced' ? stagingIdentity : null };
      const sourceProof = { owner: 'owner', fromId: from, toId: to, bindingGeneration: null,
        library: identify(library), staging: side === 'source' ? stagingIdentity : null };
      const request = libraryReattachRequest(journal,sourceProof);
      const operationId = deps.operations.prepare(request);
      assert.equal(deps.operations.accept(operationId,request),'execute');
      fs.writeFileSync(deps.reattachFile,JSON.stringify({ version: 3, journal, source: { ...sourceProof,operationId } }));
      const installedLocks = tryAcquirePluginStorageLock(deps.writer,deps.currentWriter,{ installRelIds:[from,to] });
      assert.ok(installedLocks);
      installedLocks.release();
      const view = await discoverLibraryRecovery(deps);
      const before = recoveryDiskSnapshot(fixture.root);
      await assert.rejects(beginLibraryRecovery(deps,view)!.finish(),/staging upload stream owner scope is unproven/);
      assert.deepEqual(recoveryDiskSnapshot(fixture.root),before);
      assert.equal(deps.operations.recovery(view.reattachAnchor!),undefined);
      assert.equal(deps.operations.getOutcome(operationId,request),'unknown');

      fs.truncateSync(stream,0);
      if (interleaving !== 'handle') {
        const originalRename = fs.promises.rename;
        const destination = side === 'source' ? deps.stagingRoot(to) : path.join(deps.trashRoot,'replaced-staging');
        let parked: string | undefined;
        let lateName: string | undefined;
        const reopen = async () => {
          const late = new LibraryStagingStore({ rootDir: staging, ghostId, ownerScopeKey: scope,
            captureOwnerScope: () => scope, getDiskFreeBytes: async () => 1024 ** 4 });
          const upload = await late.begin({ ghostId, taskId: 'late', sourceRevision: 'rev-1', totalBytes: content.length,
            sha256: createHash('sha256').update(content).digest('hex'), mime: 'image/png', recovery: {} });
          assert.ok(upload.ok,JSON.stringify(upload));
          assert.ok((await late.chunk({ ghostId, stagingId: upload.stagingId, seq: 1,
            content: content.toString('base64'), encoding: 'base64' })).ok);
          lateName = fs.readdirSync(tmp).find(name => name.endsWith('.stream'));
          assert.ok(lateName);
        };
        const rename = t.mock.method(fs.promises,'rename',async (...args: Parameters<typeof originalRename>) => {
          if (args[0] !== staging || lateName) return originalRename(...args);
          assert.equal(fs.existsSync(tmp),false);
          if (interleaving === 'before-detach') {
            fs.mkdirSync(tmp);
            lateName = path.basename(stream);
            fs.writeFileSync(path.join(tmp,lateName),content);
          } else if (args[1] === destination) await reopen();
          await originalRename(...args);
          parked = String(args[1]);
          if (!lateName) await reopen();
        });
        const finish = () => beginLibraryRecovery(deps,view)!.finish();
        try {
          if (interleaving === 'reopen') {
            assert.equal(await finish(),operationId);
            const publishedTmp = path.join(destination,'.cindy-library','tmp');
            assert.deepEqual(fs.existsSync(publishedTmp) ? fs.readdirSync(publishedTmp) : [],[],
              'late path writes must not be published');
            assert.deepEqual(fs.readFileSync(path.join(tmp,lateName!)),content);
          } else {
            await assert.rejects(finish(),/staging temporary directory is not empty/);
            assert.equal(fs.existsSync(destination),false);
            assert.equal(deps.operations.getOutcome(operationId,request),'unknown');
            assert.ok(fs.existsSync(deps.reattachFile));
            const blocked = path.join(parked!,'.cindy-library','tmp',lateName!);
            assert.deepEqual(fs.readFileSync(blocked),content);
            await assert.rejects(finish(),/staging temporary directory is not empty/);
            fs.renameSync(blocked,path.join(fixture.root,'preserved-stream'));
            const extra = path.join(parked!,'unexpected.bin');
            fs.writeFileSync(extra,content);
            await assert.rejects(finish(),/recovery evidence/);
            fs.renameSync(extra,path.join(fixture.root,'preserved-extra'));
            assert.equal(await finish(),operationId);
          }
        } finally { rename.mock.restore(); }
        return;
      }
      if (process.platform !== 'win32') {
        const pinnedTmp = await fs.promises.open(tmp);
        t.after(() => pinnedTmp.close());
      }
      const oldTmp = identify(tmp);
      const oldStream = identify(stream);
      const child = spawn(process.execPath,['-e',
        'const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r+");' +
        'process.stdin.on("end", () => { fs.writeFileSync(fd, Buffer.from(process.argv[2], "hex")); fs.closeSync(fd); });' +
        'process.stdin.resume(); process.stdout.write("ready");',stream,content.toString('hex')],
      { stdio: ['pipe','pipe','inherit'] });
      const closed = once(child,'close');
      try {
        await Promise.race([once(child.stdout,'data'),closed.then(() => { throw new Error('stream writer did not open'); })]);
        assert.equal(await beginLibraryRecovery(deps,view)!.finish(),operationId);
        child.stdin.end();
        assert.deepEqual(await closed,[0,null]);
      } finally {
        if (child.exitCode === null) child.kill();
        await closed;
      }
      const newStaging = deps.stagingRoot(to);
      const displacedStaging = path.join(deps.trashRoot,'replaced-staging');
      for (const root of [newStaging,displacedStaging]) {
        const movedTmp = path.join(root,'.cindy-library','tmp');
        if (!fs.existsSync(movedTmp)) continue;
        assert.deepEqual(fs.readdirSync(movedTmp),[],'late writes must not appear in moved staging');
        assert.notDeepEqual(identify(movedTmp),oldTmp,'the original tmp directory must not be moved');
      }
      const quarantines = fs.readdirSync(fixture.root).filter(name => name.startsWith('.library-recovery-streams-'));
      assert.equal(quarantines.length,1);
      const quarantine = path.join(fixture.root,quarantines[0]!);
      const quarantined = fs.readdirSync(quarantine);
      assert.equal(quarantined.length,1);
      const isolated = path.join(quarantine,quarantined[0]!);
      assert.deepEqual(identify(isolated),oldStream);
      assert.deepEqual(fs.readFileSync(isolated),content);
      assert.deepEqual(fs.readFileSync(path.join(deps.defaultRoot(to),'art.bin')),content);
    });
  }
}

for (const arrangement of ['nested','alias','sibling','parent-step'] as const) {
test('third-party artwork stays readable during recovery with a ' + arrangement + ' binding', async t => {
  const { fixture,deps,source,target } = await recoveryFixture(t,arrangement);
  const read = async () => {
    const result = await deps.host.library(fixture.id,{ op: 'read',path: 'work.bin',encoding: 'base64' });
    assert.ok(result.ok && result.op === 'read',JSON.stringify(result));
    return result.content;
  };
  assert.equal(await read(),content.toString('base64'));
  const view = await discoverLibraryRecovery(deps);
  const recovered = await beginLibraryRecovery(deps,view)!.finish().then(() => true,() => false);
  assert.equal(await read(),content.toString('base64'));
  assert.equal(recovered,arrangement === 'sibling');
  if (!recovered) assert.deepEqual(await discoverLibraryRecovery(deps),view);
  assert.equal(fs.existsSync(source),!recovered);
  assert.equal(fs.existsSync(target),recovered);
});
}

test('contradictory source meta preserves both journals, binding and directory before the first move', async t => {
  const { deps,source,target,fixture } = await recoveryFixture(t);
  const file = path.join(source,'.cindy-library','meta.json');
  const bytes = JSON.stringify({version:1,ghostId:fixture.id,createdAt:7});
  fs.writeFileSync(file,bytes);
  const view = await discoverLibraryRecovery(deps);
  await assert.rejects(beginLibraryRecovery(deps,view)!.finish(),/different plugin/);
  assert.equal(fs.existsSync(target),false);
  assert.deepEqual(fs.readFileSync(path.join(source,'art.bin')),content);
  assert.equal(fs.readFileSync(file,'utf8'),bytes);
  assert.deepEqual(await discoverLibraryRecovery(deps),view);
  assert.equal(deps.operations.recovery(view.reattachAnchor!),undefined);
});

test('writer replacement before drain permits a fresh generation to acquire both installations', async t => {
  const { deps,source,fixture } = await recoveryFixture(t);
  const view = await discoverLibraryRecovery(deps);
  const previous = beginLibraryRecovery(deps,view)!;
  deps.writer.generation++;
  await assert.rejects(previous.finish());
  assert.deepEqual(await discoverLibraryRecovery(deps),view);
  assert.ok(fs.existsSync(source));
  const endpoint = () => createLibraryDrainEndpoint(fixture.deps,g => g === deps.writer.generation);
  const current = beginLibraryRecovery({ ...deps,host:endpoint(),desktop:endpoint() },view);
  assert.ok(current,'new writer must acquire both installation locks');
  await assert.rejects(previous.finish());
  const laterHold = deps.host.hold({ ids:view.ids, generation:deps.writer.generation, operationId:'later' });
  await laterHold.drain(AbortSignal.timeout(3000));
  laterHold.release();
  assert.ok(await current.finish());
  assert.deepEqual((await discoverLibraryRecovery(deps)).ids,[]);
});

test('restart retires committed evidence left after journal removal without repeating file work', async t => {
  const { deps,fixture,target } = await recoveryFixture(t);
  const view = await discoverLibraryRecovery(deps);
  const cut = t.mock.method(deps.operations,'finishCleanup',() => { throw new Error('fixture interruption'); });
  await assert.rejects(beginLibraryRecovery(deps,view)!.finish(),/fixture interruption/);
  cut.mock.restore();
  const empty = await discoverLibraryRecovery(deps);
  assert.deepEqual(empty.ids,[]);
  const original = deps.operations.recovery(view.reattachAnchor!)!;
  assert.ok(original.evidence && original.result);
  let now = Date.now();
  const open = () => new LibraryOperationStore(path.join(fixture.root,'receipts.db'),deps.writer.ownerId,
    () => ({owner:deps.writer.ownerId,generation:deps.writer.generation}),() => now);
  using reopened = open();
  let ownerScopeKey: string | null = null;
  const cleanup = { ...deps, operations: reopened, captureOwnerScope: () => ownerScopeKey };
  ownerScopeKey = 'cloud:owner:7';
  const foreign = beginLibraryRecovery(cleanup,empty);
  if (foreign) await foreign.finish();
  assert.deepEqual(reopened.recovery(view.reattachAnchor!),original,'foreign scope must retain the original cleanup evidence');
  assert.throws(() => reopened.finishCleanup(original.id,'cloud:owner'),/another owner scope/);
  assert.deepEqual(reopened.recovery(view.reattachAnchor!),original);
  ownerScopeKey = null;
  assert.equal(beginLibraryRecovery(cleanup,empty),null,'cleanup requires an active owner scope');
  ownerScopeKey = deps.captureOwnerScope();
  const stale = beginLibraryRecovery(cleanup,empty)!;
  const originalOpen = fs.promises.open;
  const switchScope = t.mock.method(fs.promises,'open',async (...args: Parameters<typeof originalOpen>) => {
    try { return await originalOpen(...args); }
    finally { if (args[0] === deps.bindingFile) ownerScopeKey = 'cloud:owner:7'; }
  });
  try {
    await assert.rejects(stale.finish(),/evidence/);
    assert.deepEqual(reopened.recovery(view.reattachAnchor!),original);
  } finally { switchScope.mock.restore(); }
  deps.writer.generation++;
  ownerScopeKey = 'local:owner:8';
  const restart = beginLibraryRecovery(cleanup,empty);
  assert.ok(restart,'orphaned SQLite evidence must have a cleanup entry');
  assert.equal(await restart.finish(),original.id);
  assert.equal(reopened.recovery(view.reattachAnchor!),undefined);
  const [scope,action,fingerprint,requestTarget] = JSON.parse(original.request);
  const request = {scope,action,fingerprint,target:requestTarget};
  assert.notEqual(reopened.getOutcome(original.id,request),'unknown');
  assert.deepEqual(await discoverLibraryRecovery(deps),empty);
  assert.deepEqual(fs.readFileSync(path.join(target,'art.bin')),content);
  now += 8 * 24 * 3600_000;
  using expired = open();
  assert.equal(expired.getOutcome(original.id,request),'unknown');
  assert.throws(() => expired.accept(original.id,request),/invalid/);
});

test('generation nine waits for the original close when generation eight retires before drain', async t => {
  const { deps,from,fixture,source,target } = await recoveryFixture(t,undefined,true);
  const entered = deferred();
  const release = deferred();
  let creates = 0;
  let closes = 0;
  class PausedVault extends LibraryVault {
    override async invalidateStrict() {
      if (++closes === 1) { entered.resolve(); await release.promise; }
      return super.invalidateStrict();
    }
  }
  const host = createLibraryDrainEndpoint({ ...fixture.deps,createVault(d) { creates++; return new PausedVault(d); } },
    g => g === deps.writer.generation);
  const ports = { ...deps,host };
  const open = () => host.library(from,{ op:'open' });
  assert.ok((await open()).ok);
  assert.equal(creates,1);
  const view = await discoverLibraryRecovery(ports);
  const begin = () => beginLibraryRecovery(ports,view)!;
  const accepted = t.mock.method(deps.operations,'acceptRecovery');
  const published = t.mock.method(deps.operations,'publish');
  const abort = new AbortController();
  const old = begin().finish(abort.signal);
  await entered.promise;
  deps.writer.generation = 8;
  abort.abort();
  await assert.rejects(old);
  const middle = begin();
  deps.writer.generation = 9;
  await assert.rejects(middle.finish());
  const latest = begin();
  const result = latest.finish();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (closes > 1) await result;
    assert.equal(accepted.mock.callCount(),0);
    assert.equal(published.mock.callCount(),0);
    assert.deepEqual(await discoverLibraryRecovery(ports),view);
    assert.equal(fs.existsSync(target),false);
    assert.deepEqual(fs.readFileSync(path.join(source,'art.bin')),content);
    assert.equal((await open()).ok,false);
  } finally {
    release.resolve();
    await result;
  }
  assert.equal(await latest.finish(),await result);
  assert.equal(accepted.mock.callCount(),1);
  assert.equal(published.mock.callCount(),1);
  assert.deepEqual(fs.readFileSync(path.join(target,'art.bin')),content);
  assert.ok((await open()).ok);
  assert.ok((await open()).ok);
  assert.equal(creates,2);
});

test('late maintenance close leaves a replacement vault registered for the same installation', async t => {
  const f = await installation(t);
  const entered = deferred();
  const finish = deferred();
  let creates = 0;
  class PausedVault extends LibraryVault {
    override async invalidateStrict() {
      entered.resolve();
      await finish.promise;
      return super.invalidateStrict();
    }
  }
  const slot = new GhostLibrarySlot({ ...f.deps,createVault(d) { creates++; return new PausedVault(d); } });
  t.after(() => slot.disposeAll());
  const open = () => slot.handleLibraryRequest(f.id,{ op:'open' });
  assert.ok((await open()).ok);
  const closing = slot.closeForMaintenance(f.id);
  await entered.promise;
  try {
    await slot.disposeGhost(f.id);
    assert.ok((await open()).ok);
    assert.equal(creates,2);
  } finally {
    finish.resolve();
    await closing.catch(() => {});
  }
  assert.ok((await open()).ok);
  assert.equal(creates,2);
});

test('A9 library recovery survives reboot st_dev drift, second crash mid-staging-park + reboot, resumes pre-upgrade binding-only recovery rows with legacy [undefined, pending] fingerprint, and rejects dual-anchor conflicts, legacy records missing birthtimeNs, and same-run drift', async t => {
  if (process.platform === 'win32') return;
  const shiftStats = async (rootDir: string, getShift: () => bigint) => {
    const baseDev = fs.lstatSync(rootDir, { bigint: true }).dev;
    const translatePath = <T>(value: T): T => {
      const shift = getShift();
      if (shift === 0n || process.platform !== 'darwin' || typeof value !== 'string') return value;
      const shiftedPrefix = `/.vol/${baseDev + shift}/`;
      return (value.startsWith(shiftedPrefix) ? `/.vol/${baseDev}/${value.slice(shiftedPrefix.length)}` : value) as T;
    };
    const rewrite = <T>(st: T): T => {
      const shift = getShift();
      if (shift === 0n || !st || typeof st !== 'object' || !('dev' in st)) return st;
      const entry = st as { dev: bigint | number };
      if (BigInt(entry.dev) !== baseDev) return st;
      entry.dev = typeof entry.dev === 'bigint' ? baseDev + shift : Number(baseDev + shift);
      return st;
    };
    const handle = await fs.promises.open(rootDir);
    const proto = Object.getPrototypeOf(handle) as object;
    await handle.close();
    const lstatSyncOrig = fs.lstatSync;
    const statSyncOrig = fs.statSync;
    const fstatSyncOrig = fs.fstatSync;
    const realpathSyncOrig = fs.realpathSync;
    const realpathSyncNativeOrig = fs.realpathSync.native;
    const lstatOrig = fs.promises.lstat;
    const statOrig = fs.promises.stat;
    const realpathOrig = fs.promises.realpath;
    const openOrig = fs.promises.open;
    const renameOrig = fs.promises.rename;
    const unlinkOrig = fs.promises.unlink;
    const openSyncOrig = fs.openSync;
    const renameSyncOrig = fs.renameSync;
    const unlinkSyncOrig = fs.unlinkSync;
    const linkSyncOrig = fs.linkSync;
    const handleStatOrig = Reflect.get(proto, 'stat') as (...args: unknown[]) => Promise<unknown>;
    const mocks = [
      t.mock.method(fs, 'lstatSync', (target: fs.PathLike, options?: fs.StatSyncOptions) =>
        rewrite(lstatSyncOrig(translatePath(target), options as never))),
      t.mock.method(fs, 'statSync', (target: fs.PathLike, options?: fs.StatSyncOptions) =>
        rewrite(statSyncOrig(translatePath(target), options as never))),
      t.mock.method(fs, 'fstatSync', (...args: Parameters<typeof fs.fstatSync>) => rewrite(fstatSyncOrig(...args))),
      t.mock.method(fs.promises, 'lstat', async (target: fs.PathLike, options?: fs.StatOptions) =>
        rewrite(await lstatOrig(translatePath(target), options as never))),
      t.mock.method(fs.promises, 'stat', async (target: fs.PathLike, options?: fs.StatOptions) =>
        rewrite(await statOrig(translatePath(target), options as never))),
      t.mock.method(fs.promises, 'realpath', async (target: fs.PathLike, options?: fs.EncodingOption) =>
        realpathOrig(translatePath(target), options as never)),
      t.mock.method(fs.promises, 'open', (target: fs.PathLike, ...rest: unknown[]) =>
        (openOrig as (...args: unknown[]) => Promise<fs.promises.FileHandle>)(translatePath(target), ...rest)),
      t.mock.method(fs.promises, 'rename', (from: fs.PathLike, to: fs.PathLike) =>
        renameOrig(translatePath(from), translatePath(to))),
      t.mock.method(fs.promises, 'unlink', (target: fs.PathLike) => unlinkOrig(translatePath(target))),
      t.mock.method(fs, 'openSync', (target: fs.PathLike, ...rest: unknown[]) =>
        (openSyncOrig as (...args: unknown[]) => number)(translatePath(target), ...rest)),
      t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) =>
        renameSyncOrig(translatePath(from), translatePath(to))),
      t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => unlinkSyncOrig(translatePath(target))),
      t.mock.method(fs, 'linkSync', (from: fs.PathLike, to: fs.PathLike) =>
        linkSyncOrig(translatePath(from), translatePath(to))),
    ];
    fs.realpathSync = Object.assign(
      ((target: fs.PathLike, options?: fs.EncodingOption) => realpathSyncOrig(translatePath(target), options as never)),
      { native: ((target: fs.PathLike, options?: fs.EncodingOption) => realpathSyncNativeOrig(translatePath(target), options as never)) },
    ) as typeof fs.realpathSync;
    Reflect.set(proto, 'stat', async function (this: unknown, ...args: unknown[]) {
      return rewrite(await Reflect.apply(handleStatOrig, this, args));
    });
    return () => {
      for (const m of mocks.reverse()) m.mock.restore();
      fs.realpathSync = realpathSyncOrig;
      Reflect.set(proto, 'stat', handleStatOrig);
    };
  };

  {
    const { deps, fixture, library, staging, to, stagingId, exactSource, request, operationId, write } = await stagedDefaultRecovery(t);
    assert.equal(deps.operations.accept(operationId, request), 'execute');
    const libStat = fs.lstatSync(library, { bigint: true });
    const stageStat = fs.lstatSync(staging, { bigint: true });
    write({
      ...exactSource,
      library: { ...exactSource.library, birthtimeNs: libStat.birthtimeNs.toString() },
      staging: exactSource.staging ? { ...exactSource.staging, birthtimeNs: stageStat.birthtimeNs.toString() } : null,
    });
    deps.readIdentity = readLibraryDirectoryIdentity;

    let devShift = 0n;
    const restoreProto = await shiftStats(fixture.root, () => devShift);
    try {
      const view1 = await discoverLibraryRecovery(deps);
      assert.ok(view1.reattachAnchor && view1.reattachStamp && view1.reattachAnchor !== view1.reattachStamp);
      const realRename = fs.promises.rename.bind(fs.promises);
      let parkedOnce = false;
      const crashSpy = t.mock.method(fs.promises, 'rename', async (a: fs.PathLike, b: fs.PathLike) => {
        const res = await realRename(a, b);
        if (!parkedOnce && String(b).includes('.library-recovery-stage-') && String(b).endsWith(`${path.sep}source`)) {
          parkedOnce = true;
          throw new Error('simulated power loss after parking staging');
        }
        return res;
      });
      await assert.rejects(beginLibraryRecovery(deps, view1)!.finish(), /simulated power loss after parking staging/);
      crashSpy.mock.restore();
      assert.equal(parkedOnce, true);
      assert.ok(deps.operations.recovery(view1.reattachAnchor!), 'DB row recorded under stable reattachAnchor');

      devShift = 23n;
      const view2 = await discoverLibraryRecovery(deps);
      assert.equal(view2.reattachAnchor, view1.reattachAnchor, 'stable reattachAnchor must survive reboot st_dev drift');
      assert.notEqual(view2.reattachStamp, view1.reattachStamp, 'same-run reattachStamp still reflects live st_dev');
      assert.equal(await beginLibraryRecovery(deps, view2)!.finish(), operationId);
      assert.deepEqual(fs.readFileSync(path.join(deps.defaultRoot(to), 'art.bin')), content);
      assert.deepEqual(fs.readFileSync(path.join(deps.stagingRoot(to), 'tasks', stagingId, 'blob.bin')), content);
      assert.equal(fs.existsSync(deps.reattachFile), false);
      assert.equal(deps.operations.recovery(view2.reattachAnchor!), undefined);
    } finally {
      restoreProto();
    }
  }

  {
    const { deps } = await recoveryFixture(t);
    const view = await discoverLibraryRecovery(deps);
    assert.ok(view.reattachAnchor && view.reattachStamp && view.reattachAnchor !== view.reattachStamp);
    const dummyReq = { action: 'reattach-legacy' as const, scope: '[]', target: 'x', fingerprint: 'a'.repeat(64) };
    deps.operations.acceptRecovery(view.reattachAnchor, dummyReq, 'local:owner', null);
    deps.operations.acceptRecovery(view.reattachStamp, dummyReq, 'local:owner', null);
    await assert.rejects(beginLibraryRecovery(deps, view)!.finish(), /evidence/);
  }

  {
    const { deps, target } = await recoveryFixture(t);
    const view = await discoverLibraryRecovery(deps);
    const legacyReq = {
      action: 'reattach-legacy' as const,
      scope: JSON.stringify([view.pair!.journal.fromId, view.pair!.journal.toId]),
      target: view.pair!.journal.toId,
      fingerprint: createHash('sha256').update(JSON.stringify([view.reattachStamp, view.data.pendingRelocation])).digest('hex'),
    };
    const op = deps.operations.acceptRecovery(view.reattachStamp!, legacyReq, 'local:owner', JSON.stringify(view.data.pendingRelocation));
    assert.equal(await beginLibraryRecovery(deps, view)!.finish(), op.id);
    assert.deepEqual(fs.readFileSync(path.join(target, 'art.bin')), content);
  }

  {
    const { deps, target } = await recoveryFixture(t);
    fs.unlinkSync(deps.reattachFile);
    const view = await discoverLibraryRecovery(deps);
    assert.equal(view.reattachStamp, undefined);
    assert.ok(view.data.pendingRelocation);
    const pending = view.data.pendingRelocation;
    const legacyReq = {
      action: 'reattach-legacy' as const,
      scope: JSON.stringify([pending.fromGhostId, pending.toGhostId]),
      target: pending.toGhostId,
      fingerprint: createHash('sha256').update(JSON.stringify([undefined, pending])).digest('hex'),
    };
    const anchor = createHash('sha256').update(JSON.stringify(pending)).digest('hex');
    const op = deps.operations.acceptRecovery(anchor, legacyReq, 'local:owner', JSON.stringify(pending));
    assert.equal(await beginLibraryRecovery(deps, view)!.finish(), op.id);
    assert.deepEqual(fs.readFileSync(path.join(target, 'art.bin')), content);
  }

  {
    const { deps } = await recoveryFixture(t);
    const raw = JSON.parse(fs.readFileSync(deps.bindingFile, 'utf8'));
    delete raw.pendingRelocation.rootIdentity.birthtimeNs;
    delete raw.pendingRelocation.record.identity.birthtimeNs;
    raw.bindings[raw.pendingRelocation.fromGhostId] = raw.pendingRelocation.record;
    fs.writeFileSync(deps.bindingFile, JSON.stringify(raw));
    const origRead = deps.readIdentity;
    deps.readIdentity = async dir => {
      const id = await origRead(dir);
      if (!id) return null;
      return { ...id, dev: id.dev + 5n };
    };
    const view = await discoverLibraryRecovery(deps);
    await assert.rejects(beginLibraryRecovery(deps, view)!.finish(), /evidence/);
  }

  {
    const { deps, source } = await recoveryFixture(t);
    const origRead = deps.readIdentity;
    let calls = 0;
    deps.readIdentity = async dir => {
      const id = await origRead(dir);
      if (!id) return null;
      if (dir === source && ++calls >= 2) {
        return { ...id, dev: id.dev + 9n };
      }
      return id;
    };
    const view = await discoverLibraryRecovery(deps);
    await assert.rejects(beginLibraryRecovery(deps, view)!.finish(), /evidence/);
  }
});
