import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { SKILLHUB_IPC, SKILLHUB_LOCAL_STATE_CHANGED } from '@cindy/maker-shared/host-channel-contract';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { listAllowedSkillhubProjectRoots, listAllowedSkillhubProjectRootsSync } from '../../../desktop/src/main/skillhub/allowedProjectRoots.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../../desktop/src/shared/sessionSource.ts';
import { holdError } from '../agent/profile-hold.ts';
import { createWebAuth } from '../web-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createSkillhubIpcService } from '../skills/skillhub-ipc-service.ts';
import { skillhubIpcBindings } from './skillhub.ts';

function fingerprint(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const absolute = path.join(root, file);
    const entry = fs.lstatSync(absolute, { bigint: true });
    const value = entry.isDirectory() ? null : entry.isSymbolicLink() ? fs.readlinkSync(absolute)
      : createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
    return [file, value];
  });
}

test('production SkillHub edits obey the original project, owner and hold grants over HTTP', { timeout: 10_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-edit-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  const absolutePath = path.join(project, '.claude', 'skills', 'fixture');
  const mdPath = path.join(absolutePath, 'SKILL.md');
  const noteName = 'n'.repeat(215) + '.txt';
  const note = path.join(absolutePath, noteName);
  const original = '---\nname: fixture\ndescription: fixture\n---\nOriginal';
  const updated = original.replace('Original', 'Updated');
  fs.mkdirSync(profile);
  fs.mkdirSync(absolutePath, { recursive: true });
  fs.writeFileSync(mdPath, original);
  fs.writeFileSync(note, 'note');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  db.prepare("INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES ('fixture', ?, 'active', 'project', ?)")
    .run(DESKTOP_VISIBLE_SESSION_SOURCES[0], project);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  let owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  let windowOwner = owner;
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  let held = false;
  let generation = 0;
  let beforeProjects;
  let beforeRoots;
  const assertWritable = () => { if (held) throw holdError('Synthetic hold'); };
  const pushes = [];
  const events = createEventHub();
  const webAuth = createWebAuth();
  const logs = [];
  let serverOwnsSkill = false;
  const bindings = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      { kind: 'skill', engine: 'claude-code', scope: 'project', name: 'fixture', absolutePath, mdPath, workingDir: project },
    ] }) }),
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    getProjectRoots: async aliases => {
      await beforeRoots?.();
      const result = await listAllowedSkillhubProjectRoots(aliases);
      await beforeProjects?.();
      return result;
    },
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable, profileHoldGeneration: () => generation, onUsageRefreshed: () => {},
    onLocalStateChanged: ownerStamp => {
      pushes.push(ownerStamp);
      events.publish({ type: 'plugin_push', channel: SKILLHUB_LOCAL_STATE_CHANGED, payload: {}, ownerStamp });
    },
    fetch: () => async (route, options) => {
      assert.match(route, /\/skills\/batch-detail/);
      assert.equal(options.method, 'POST');
      return { items: serverOwnsSkill ? [{ slug: 'fixture', owner: { slug: 'market-user', name: 'Fixture' },
        isMine: true, version: '1.0.0', visibility: 'public', updatedAt: '2026-12-01' }] : [], availableCount: 1 };
    },
  } });
  const route = createHostIpcRoute({ instanceId: 'skill-edit-fixture', readOwnerStamp: () => owner,
    entries: SKILLHUB_IPC, bindings, assertWritable, log: event => logs.push(event) });
  let requestDone;
  let serverSignal;
  const ipcRoute = { ...route, async handle(input) {
    if (input.channel !== 'skillhub:write-file' || !requestDone) return route.handle(input);
    serverSignal = input.signal;
    try { return await route.handle(input); }
    finally { requestDone.resolve(); }
  } };
  const token = 'synthetic-local-api-token';
  const server = createHostServer({ instanceId: 'skill-edit-fixture', token, probe: () => ({}),
    isOwnerReady: () => true, ipcRoute, webAuth, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const proxy = createHostIpcProxy({ instanceId: 'skill-edit-fixture', token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }), applyAuthState: state => { windowOwner = state; } });
  const document = { id: 'original-document', signal: new AbortController().signal };
  const invoke = (name, args, caller = document) => proxy.invoke(findHostIpcEntry('skillhub:' + name), args, caller);
  const scan = () => invoke('scan', [{ projects: [{ projectRoot: project, hash: 'fixture' }] }]);
  const write = (caller = document, filePath = mdPath, content = updated) => invoke('write-file', [{ filePath, content }], caller);
  const rename = () => invoke('rename-local', [{ absolutePath, newName: 'new-fixture' }]);
  const reconcile = (authorId = 'market-user', version = '1.0.0') => invoke('reconcile-mine-registry', [{
    items: [{ name: 'fixture', absolutePath, authorId, version }],
  }]);
  assert.equal((await scan()).skills[0].absolutePath, absolutePath);
  const originalFingerprint = fingerprint(root);

  held = true;
  await assert.rejects(write(), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(rename(), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(reconcile(), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(await invoke('sync', [{ slugs: ['fixture'] }]), {
    success: true, results: [{ exists: false, name: 'fixture' }], availableUninstalledCount: 1,
  });
  assert.deepEqual(fingerprint(root), originalFingerprint);
  held = false;
  await assert.rejects(write({ ...document, id: 'other-document' }), { code: 'PERMISSION_DENIED' });

  beforeProjects = () => { generation += 2; };
  await assert.rejects(write(), { code: 'PRECONDITION_FAILED' });
  beforeProjects = () => { db.exec("UPDATE sessions SET status = 'closed'"); };
  await assert.rejects(rename(), { code: 'PERMISSION_DENIED' });
  db.exec("UPDATE sessions SET status = 'active'");
  beforeProjects = () => { owner = { ...owner, ownerGeneration: 2 }; };
  await assert.rejects(write(), { code: 'OWNER_CHANGED' });
  assert.equal(logs.at(-1).outcome, 'owner_scope_changed');
  beforeProjects = undefined;
  windowOwner = owner;
  assert.equal(fs.readFileSync(mdPath, 'utf8'), original);
  assert.deepEqual(pushes, []);
  await scan();

  const requestStarted = Promise.withResolvers();
  const resumeRequest = Promise.withResolvers();
  requestDone = Promise.withResolvers();
  beforeProjects = () => { requestStarted.resolve(); return resumeRequest.promise; };
  const aborted = new AbortController();
  const pendingWrite = assert.rejects(write({ ...document, signal: aborted.signal }), { name: 'AbortError' });
  try {
    await requestStarted.promise;
    const receivedAbort = once(serverSignal, 'abort');
    aborted.abort();
    await Promise.all([pendingWrite, receivedAbort]);
  } finally { resumeRequest.resolve(); }
  await requestDone.promise;
  requestDone = undefined;
  beforeProjects = undefined;
  assert.equal(fs.readFileSync(mdPath, 'utf8'), original);
  assert.equal(logs.at(-1).outcome, 'ABORTED');

  const fsync = fs.fsyncSync;
  const beforeCommit = fingerprint(root);
  const fsyncHook = t.mock.method(fs, 'fsyncSync', fd => { fsync(fd); held = true; });
  try { await assert.rejects(write(), { code: 'PRECONDITION_FAILED' }); }
  finally { fsyncHook.mock.restore(); held = false; }
  assert.deepEqual(fingerprint(root), beforeCommit);
  assert.deepEqual(pushes, []);

  const external = path.join(root, 'outside.txt');
  const previousTemp = mdPath + '.xdt-tmp';
  fs.writeFileSync(external, 'outside content');
  fs.symlinkSync(external, previousTemp, 'file');
  assert.deepEqual(await write(), { success: true });
  assert.equal(fs.readFileSync(mdPath, 'utf8'), updated);
  assert.equal(fs.readFileSync(external, 'utf8'), 'outside content');
  assert.equal(fs.readlinkSync(previousTemp), external);
  const maxContent = '\u0000'.repeat(1024 * 1024);
  assert.deepEqual(await write(document, note, maxContent), { success: true });
  assert.equal(fs.statSync(note, { bigint: true }).size, 1024n * 1024n);
  await assert.rejects(reconcile(), { code: 'PERMISSION_DENIED' });
  serverOwnsSkill = true;
  await invoke('sync', [{ slugs: ['fixture'] }]);
  await assert.rejects(reconcile('forged-author'), { code: 'PERMISSION_DENIED' });
  const manifest = path.join(profile, 'skillhub', 'manifests', 'fixture.json');
  assert.equal(fs.existsSync(manifest), false);
  const registryFsync = t.mock.method(fs, 'fsyncSync', fd => { fsync(fd); generation += 2; });
  try { await assert.rejects(reconcile(), { code: 'PRECONDITION_FAILED' }); }
  finally { registryFsync.mock.restore(); }
  assert.equal(fs.existsSync(manifest), false);
  assert.deepEqual(fs.readdirSync(path.dirname(manifest)), []);
  assert.deepEqual(await reconcile(), { success: true, added: 1, flipped: 0, failures: [] });
  const stored = JSON.parse(fs.readFileSync(manifest, 'utf8')).installs[absolutePath];
  assert.equal(stored.authorId, 'market-user');
  assert.equal(stored.version, '1.0.0');
  const open = fs.openSync;
  let stage;
  const trackStage = t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args);
    if (typeof file === 'string' && path.dirname(file) === absolutePath && file.endsWith('.xdt-tmp')) stage = fd;
    return fd;
  });
  const nativeRename = fs.renameSync;
  let switches = 0;
  const trackSwitch = t.mock.method(fs, 'renameSync', (source, dest) => {
    if (source === absolutePath) switches++;
    return nativeRename(source, dest);
  });
  const renameFsync = t.mock.method(fs, 'fsyncSync', fd => {
    fsync(fd);
    if (fd === stage) db.exec("UPDATE sessions SET status = 'closed'");
  });
  try { await assert.rejects(rename(), { code: 'PERMISSION_DENIED' }); }
  finally {
    renameFsync.mock.restore();
    trackStage.mock.restore();
    trackSwitch.mock.restore();
    db.exec("UPDATE sessions SET status = 'active'");
  }
  assert.equal(switches, 0, 'A revoked project must never enter the directory switch');
  assert.equal(fs.readFileSync(mdPath, 'utf8'), updated);
  assert.deepEqual(fs.readdirSync(absolutePath).sort(), ['SKILL.md', 'SKILL.md.xdt-tmp', noteName]);
  const renamed = await rename();
  assert.deepEqual(renamed, { success: true, newAbsolutePath: path.join(path.dirname(absolutePath), 'new-fixture') });
  assert.match(fs.readFileSync(path.join(renamed.newAbsolutePath, 'SKILL.md'), 'utf8'), /name: new-fixture[\s\S]+Updated/);
  assert.equal(fs.existsSync(absolutePath), false);
  assert.deepEqual(pushes, [owner, owner, owner]);
  async function replay(headers) {
    const response = await fetch(baseUrl + '/events?since=0', { headers });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let replayed = [];
    try {
      while (replayed.length < 3) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        text += decoder.decode(chunk.value, { stream: true });
        replayed = text.split('\n\n').slice(0, -1).flatMap(frame => frame.split('\n')
          .filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))));
      }
      return replayed;
    } finally { await reader.cancel(); }
  }
  const stamped = await replay({ authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'skill-edit-fixture' });
  const web = await replay({ cookie: 'cindy_host_web=' + webAuth.exchange(webAuth.pair()) });
  assert.equal(stamped.length, 3);
  assert.deepEqual(stamped.map(event => event.ownerStamp), pushes);
  assert.deepEqual(web, stamped.map(({ ownerStamp, ...event }) => event));
  assert.deepEqual(logs.filter(event => event.outcome === 'result_mismatch'), []);

  const renamedMd = path.join(renamed.newAbsolutePath, 'SKILL.md');
  const renamedContent = fs.readFileSync(renamedMd, 'utf8');
  const dropSessions = 'DROP TABLE IF EXISTS sessions';
  beforeRoots = () => db.exec(dropSessions);
  await assert.rejects(write(document, renamedMd, 'changed'), { code: 'INTERNAL' });
  assert.equal(logs.at(-1).outcome, 'INTERNAL');
  assert.equal(fs.readFileSync(renamedMd, 'utf8'), renamedContent);
  beforeRoots = () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; db.exec(dropSessions); };
  await assert.rejects(write(document, renamedMd, 'changed'), { code: 'OWNER_CHANGED' });
  assert.equal(logs.at(-1).outcome, 'owner_scope_changed');
  assert.equal(fs.readFileSync(renamedMd, 'utf8'), renamedContent);
});

test('SkillHub single-file edits, renamed grants and incremental sync stay bound to one scan', { timeout: 10_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-grants-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  let skillPath = path.join(project, '.claude', 'skills', 'fixture');
  const commandPath = path.join(project, '.claude', 'commands', 'sample.md');
  fs.mkdirSync(profile);
  fs.mkdirSync(skillPath, { recursive: true });
  fs.mkdirSync(path.dirname(commandPath), { recursive: true });
  fs.writeFileSync(path.join(skillPath, 'SKILL.md'), '---\nname: fixture\ndescription: fixture\n---\nOriginal');
  fs.writeFileSync(commandPath, '---\nname: sample\n---\nOriginal');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  db.prepare("INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES ('fixture', ?, 'active', 'project', ?)")
    .run(DESKTOP_VISIBLE_SESSION_SOURCES[0], project);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  const windowOwner = { ...owner };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  const events = createEventHub();
  const webAuth = createWebAuth();
  const hub = new Map();
  let nextGate;
  let beforeRoots;
  const marketSkill = (slug, overrides = {}) => ({ slug, owner: { slug: 'market-user', name: 'Fixture' },
    isMine: true, version: '1.0.0', visibility: 'public', updatedAt: '2026-12-01', ...overrides });
  const bindings = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      { kind: 'skill', engine: 'claude-code', scope: 'project', name: path.basename(skillPath),
        absolutePath: skillPath, mdPath: path.join(skillPath, 'SKILL.md'), workingDir: project },
      { kind: 'command', engine: 'claude-code', scope: 'project', name: 'sample',
        absolutePath: commandPath, mdPath: commandPath, workingDir: project },
    ] }) }),
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    getProjectRoots: async aliases => {
      await beforeRoots?.();
      return listAllowedSkillhubProjectRoots(aliases);
    },
    getProjectRootsSync: listAllowedSkillhubProjectRootsSync,
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable: () => {}, profileHoldGeneration: () => 0, onUsageRefreshed: () => {},
    onLocalStateChanged: () => {},
    fetch: () => async (route, options) => {
      assert.match(route, /\/skills\/batch-detail/);
      assert.equal(options.method, 'POST');
      const gate = nextGate;
      nextGate = undefined;
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      const slugs = options.body.slugs;
      return { items: slugs.flatMap(slug => hub.has(slug) ? [hub.get(slug)] : []), availableCount: 1 };
    },
  } });
  const route = createHostIpcRoute({ instanceId: 'skill-grants-fixture', readOwnerStamp: () => owner,
    entries: SKILLHUB_IPC, bindings, assertWritable: () => {}, log: () => {} });
  const token = 'synthetic-local-api-token';
  const server = createHostServer({ instanceId: 'skill-grants-fixture', token, probe: () => ({}),
    isOwnerReady: () => true, ipcRoute: route, webAuth, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const proxy = createHostIpcProxy({ instanceId: 'skill-grants-fixture', token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }), applyAuthState: state => Object.assign(windowOwner, state) });
  const documentA = { id: 'doc-a', signal: new AbortController().signal };
  const documentB = { id: 'doc-b', signal: new AbortController().signal };
  const invoke = (name, args, caller = documentA) => proxy.invoke(findHostIpcEntry('skillhub:' + name), args, caller);
  const scan = (caller = documentA) => invoke('scan', [{ projects: [{ projectRoot: project, hash: 'fixture' }] }], caller);
  const write = (filePath, content, caller = documentA) => invoke('write-file', [{ filePath, content }], caller);
  const readRaw = (filePath, caller = documentA) => invoke('read-raw', [{ filePath }], caller);

  await scan();
  await scan(documentB);

  const commandOne = '---\nname: sample\n---\nOne';
  const commandTwo = '---\nname: sample\n---\nTwo';
  assert.deepEqual(await write(commandPath, commandOne), { success: true });
  assert.deepEqual(await write(commandPath, commandTwo), { success: true });
  assert.equal(fs.readFileSync(commandPath, 'utf8'), commandTwo);
  const externalContent = '---\nname: sample\n---\nExternal';
  const nativeRename = fs.renameSync;
  let replaceAfterCommit = false;
  const renameHook = t.mock.method(fs, 'renameSync', (source, destination) => {
    const result = nativeRename(source, destination);
    if (replaceAfterCommit && destination === commandPath) {
      replaceAfterCommit = false;
      const external = commandPath + '.external';
      fs.writeFileSync(external, externalContent);
      nativeRename(external, commandPath);
    }
    return result;
  });
  try {
    replaceAfterCommit = true;
    assert.deepEqual(await write(commandPath, commandOne), { success: true });
  } finally { renameHook.mock.restore(); }
  await assert.rejects(write(commandPath, commandTwo), { code: 'PRECONDITION_FAILED' });
  assert.equal(fs.readFileSync(commandPath, 'utf8'), externalContent);
  await scan();

  const nativeLstat = fs.lstatSync;
  const zeroStaged = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    const real = nativeLstat(file, ...args);
    if (typeof file === 'string' && file.endsWith('.xdt-tmp')) return { ...real, dev: 0n, ino: 0n };
    return real;
  });
  const zeroWritten = '---\nname: sample\n---\nZero';
  try {
    assert.deepEqual(await write(commandPath, zeroWritten), { success: true });
  } finally { zeroStaged.mock.restore(); }
  assert.equal(fs.readFileSync(commandPath, 'utf8'), zeroWritten);
  const externalAfterZero = '---\nname: sample\n---\nExternal after zero';
  fs.writeFileSync(commandPath, externalAfterZero);
  await assert.rejects(write(commandPath, commandTwo), { code: 'PERMISSION_DENIED' });
  assert.equal(fs.readFileSync(commandPath, 'utf8'), externalAfterZero);
  await scan();

  const reconcileItem = () => ({ name: 'fixture', absolutePath: skillPath, authorId: 'market-user', version: '1.0.0' });
  hub.set('fixture', marketSkill('fixture'));
  const firstSync = await invoke('sync', [{ skills: ['fixture'] }]);
  assert.equal(firstSync.success, true);
  assert.equal(firstSync.results[0].exists, true);
  assert.deepEqual(await invoke('reconcile-mine-registry', [{ items: [reconcileItem()] }]),
    { success: true, added: 1, flipped: 0, failures: [] });
  hub.set('other', marketSkill('other'));
  assert.equal((await invoke('sync', [{ skills: [{ slug: 'other' }] }])).success, true);
  assert.deepEqual(await invoke('reconcile-mine-registry', [{ items: [reconcileItem()] }]),
    { success: true, added: 0, flipped: 0, failures: [] });
  const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  nextGate = gate;
  const stale = invoke('sync', [{ skills: ['fixture'] }]);
  await gate.entered.promise;
  hub.delete('fixture');
  const fresh = await invoke('sync', [{ skills: ['fixture'] }]);
  assert.equal(fresh.results[0].exists, false);
  hub.set('fixture', marketSkill('fixture'));
  gate.release.resolve();
  assert.equal((await stale).results[0].exists, true);
  await assert.rejects(invoke('reconcile-mine-registry', [{ items: [reconcileItem()] }]), { code: 'PERMISSION_DENIED' });

  assert.equal((await invoke('sync', [{ skills: ['fixture'] }])).results[0].exists, true);
  const rootGate = { count: 0, entered: Promise.withResolvers(), release: Promise.withResolvers() };
  beforeRoots = async () => {
    rootGate.count += 1;
    if (rootGate.count !== 2) return;
    rootGate.entered.resolve();
    await rootGate.release.promise;
  };
  const pendingReconcile = invoke('reconcile-mine-registry', [{ items: [reconcileItem(), reconcileItem()] }]);
  await rootGate.entered.promise;
  hub.set('unrelated', marketSkill('unrelated'));
  assert.equal((await invoke('sync', [{ skills: ['unrelated'] }])).success, true);
  rootGate.release.resolve();
  assert.deepEqual(await pendingReconcile, { success: true, added: 0, flipped: 0, failures: [] });
  beforeRoots = undefined;

  const renamedPath = path.join(path.dirname(skillPath), 'renamed-fixture');
  assert.deepEqual(await invoke('rename-local', [{ absolutePath: skillPath, newName: 'renamed-fixture' }]),
    { success: true, newAbsolutePath: renamedPath });
  skillPath = renamedPath;
  const renamedMd = path.join(renamedPath, 'SKILL.md');
  assert.equal((await readRaw(renamedMd)).success, true);
  const staleRoot = path.join(project, '.claude', 'skills', 'fixture');
  fs.mkdirSync(staleRoot, { recursive: true });
  fs.writeFileSync(path.join(staleRoot, 'SKILL.md'), '---\nname: fixture\n---\nStale');
  await assert.rejects(readRaw(path.join(staleRoot, 'SKILL.md'), documentB), { code: 'PERMISSION_DENIED' });
  assert.equal((await readRaw(renamedMd)).success, true);
  fs.rmSync(staleRoot, { recursive: true, force: true });
  hub.set('renamed-fixture', marketSkill('renamed-fixture'));
  assert.equal((await invoke('sync', [{ skills: ['renamed-fixture'] }])).results[0].exists, true);
  assert.deepEqual(await invoke('reconcile-mine-registry', [{ items: [{
    name: 'renamed-fixture', absolutePath: renamedPath, authorId: 'market-user', version: '1.0.0',
  }] }]), { success: true, added: 1, flipped: 0, failures: [] });
  assert.deepEqual(await write(renamedMd, '---\nname: renamed-fixture\n---\nRenamed'), { success: true });
  await assert.rejects(readRaw(path.join(project, '.claude', 'skills', 'fixture', 'SKILL.md')), { code: 'PERMISSION_DENIED' });
  await assert.rejects(readRaw(renamedMd, documentB), { code: 'PERMISSION_DENIED' });
  await scan(documentB);
  assert.equal((await readRaw(renamedMd, documentB)).success, true);

  const bulk = await invoke('sync', [{ skills: Array.from({ length: 2501 }, (_, index) => 'bulk-' + index) }]);
  assert.equal(bulk.success, true);
  assert.equal(bulk.results.length, 2501);
  assert.equal(bulk.results.every(item => item.exists === false), true);
});

test('SkillHub rename migration revokes the old root when the target cannot be attested', { timeout: 10_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-rename-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  const fixturePath = path.join(project, '.claude', 'skills', 'fixture');
  const aliasedPath = path.join(project, '.claude', 'skills', 'aliased');
  const aliasPath = path.join(project, '.agents', 'skills', 'aliased');
  fs.mkdirSync(profile);
  fs.mkdirSync(fixturePath, { recursive: true });
  fs.mkdirSync(aliasedPath, { recursive: true });
  fs.mkdirSync(path.dirname(aliasPath), { recursive: true });
  fs.symlinkSync(aliasedPath, aliasPath, 'dir');
  fs.writeFileSync(path.join(fixturePath, 'SKILL.md'), '---\nname: fixture\n---\nFixture');
  fs.writeFileSync(path.join(aliasedPath, 'SKILL.md'), '---\nname: aliased\n---\nAliased');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  db.prepare("INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES ('fixture', ?, 'active', 'project', ?)")
    .run(DESKTOP_VISIBLE_SESSION_SOURCES[0], project);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  const windowOwner = { ...owner };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  const bindings = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      { kind: 'skill', engine: 'claude-code', scope: 'project', name: 'fixture',
        absolutePath: fixturePath, mdPath: path.join(fixturePath, 'SKILL.md'), workingDir: project },
      { kind: 'skill', engine: 'claude-code', scope: 'project', name: 'aliased',
        absolutePath: aliasedPath, mdPath: path.join(aliasedPath, 'SKILL.md'), workingDir: project },
      { kind: 'skill', engine: 'claude-code', scope: 'project', name: 'aliased',
        absolutePath: aliasPath, mdPath: path.join(aliasPath, 'SKILL.md'), workingDir: project },
    ] }) }),
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    getProjectRoots: listAllowedSkillhubProjectRoots,
    getProjectRootsSync: listAllowedSkillhubProjectRootsSync,
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable: () => {}, profileHoldGeneration: () => 0, onUsageRefreshed: () => {}, onLocalStateChanged: () => {},
    fetch: () => async () => ({ items: [], availableCount: 0 }),
  } });
  const route = createHostIpcRoute({ instanceId: 'skill-rename-fixture', readOwnerStamp: () => owner,
    entries: SKILLHUB_IPC, bindings, assertWritable: () => {} });
  const token = 'synthetic-local-api-token';
  const server = createHostServer({ instanceId: 'skill-rename-fixture', token, probe: () => ({}),
    isOwnerReady: () => true, ipcRoute: route, webAuth: createWebAuth(), events: createEventHub(),
    getAuthState: () => ({ ...owner, canEnterApp: true }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const proxy = createHostIpcProxy({ instanceId: 'skill-rename-fixture', token, baseUrl,
    readOwner: () => ({ ...windowOwner, canEnterApp: true }), applyAuthState: state => Object.assign(windowOwner, state) });
  const documentA = { id: 'doc-a', signal: new AbortController().signal };
  const documentB = { id: 'doc-b', signal: new AbortController().signal };
  const invoke = (name, args, caller = documentA) => proxy.invoke(findHostIpcEntry('skillhub:' + name), args, caller);
  const scan = (caller = documentA) => invoke('scan', [{ projects: [{ projectRoot: project, hash: 'fixture' }] }], caller);
  const readRaw = (filePath, caller = documentA) => invoke('read-raw', [{ filePath }], caller);
  assert.equal((await scan()).success, true);
  assert.equal((await scan(documentB)).success, true);

  const renamedFixture = path.join(path.dirname(fixturePath), 'renamed-fixture');
  const nativeRename = fs.renameSync;
  const nativeLstat = fs.lstatSync;
  let swapBeforeVerify = false;
  const lstatHook = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (swapBeforeVerify && file === renamedFixture && fs.existsSync(renamedFixture)) {
      swapBeforeVerify = false;
      nativeRename(renamedFixture, renamedFixture + '.away');
      fs.mkdirSync(renamedFixture);
      fs.writeFileSync(path.join(renamedFixture, 'SKILL.md'), '---\nname: replaced\n---\nReplaced');
    }
    return nativeLstat(file, ...args);
  });
  try {
    swapBeforeVerify = true;
    assert.deepEqual(await invoke('rename-local', [{ absolutePath: fixturePath, newName: 'renamed-fixture' }]),
      { success: true, newAbsolutePath: renamedFixture });
  } finally { lstatHook.mock.restore(); }
  assert.equal(swapBeforeVerify, false);
  assert.equal((await readRaw(path.join(renamedFixture, 'SKILL.md')).catch(error => error.code)), 'PERMISSION_DENIED');
  fs.mkdirSync(fixturePath, { recursive: true });
  fs.writeFileSync(path.join(fixturePath, 'SKILL.md'), '---\nname: fixture\n---\nRecreated');
  assert.equal((await readRaw(path.join(fixturePath, 'SKILL.md'), documentB).catch(error => error.code)), 'PERMISSION_DENIED');

  const renamedAliased = path.join(path.dirname(aliasedPath), 'renamed-aliased');
  assert.deepEqual(await invoke('rename-local', [{ absolutePath: aliasedPath, newName: 'renamed-aliased' }]),
    { success: true, newAbsolutePath: renamedAliased });
  assert.equal((await readRaw(path.join(renamedAliased, 'SKILL.md')).catch(error => error.code)), 'PERMISSION_DENIED');
  assert.equal((await readRaw(path.join(renamedAliased, 'SKILL.md'), documentB).catch(error => error.code)), 'PERMISSION_DENIED');
});

test('rereading a saved Skill during the rescan it triggered is authorized by that rescan', { timeout: 10_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-reread-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  const skillPath = path.join(project, '.claude', 'skills', 'fixture');
  const mdPath = path.join(skillPath, 'SKILL.md');
  fs.mkdirSync(profile);
  fs.mkdirSync(skillPath, { recursive: true });
  fs.writeFileSync(mdPath, '---\nname: fixture\ndescription: fixture\n---\nOriginal');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const db = new Database(path.join(profile, 'fixture.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE ' + getTableName(sessions) + ' (' + Object.values(getTableColumns(sessions))
    .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  db.prepare("INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES ('fixture', ?, 'active', 'project', ?)")
    .run(DESKTOP_VISIBLE_SESSION_SOURCES[0], project);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  let discoveryGate;
  const bindings = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => {
      const gate = discoveryGate;
      discoveryGate = undefined;
      if (gate) { gate.entered.resolve(); await gate.release.promise; }
      return { errors: [], items: [{ kind: 'skill', engine: 'claude-code', scope: 'project', name: 'fixture',
        absolutePath: skillPath, mdPath, workingDir: project }] };
    } }),
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    getProjectRoots: listAllowedSkillhubProjectRoots, getProjectRootsSync: listAllowedSkillhubProjectRootsSync,
    isOwnerBoundaryPending: () => false,
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable: () => {}, profileHoldGeneration: () => 0, onUsageRefreshed: () => {}, onLocalStateChanged: () => {},
    fetch: () => async () => ({ items: [], availableCount: 0 }),
  } });
  const ctx = { caller: 'local', callerDocument: 'detail-window', owner, signal: new AbortController().signal };
  const call = (name, input) => bindings['skillhub:' + name]([input], ctx);
  const scan = () => call('scan', { projects: [{ projectRoot: project, hash: 'fixture' }] });
  assert.equal((await scan()).skills[0].absolutePath, skillPath);
  const saved = '---\nname: fixture\ndescription: fixture\n---\nUpdated';
  assert.equal((await call('write-file', { filePath: mdPath, content: saved })).success, true);

  const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  discoveryGate = gate;
  const rescan = scan();
  await gate.entered.promise;
  const reread = call('read-skill', { mdPath });
  gate.release.resolve();
  assert.equal((await rescan).success, true);
  const result = await reread;
  assert.equal(result.success, true);
  assert.match(result.content, /Updated/);
});

test('SkillHub grants on a device with a fixed zero inode', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skillhub-zero-ino-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(path.join(root, 'profile'));
  configureAppDataDir(path.join(root, 'app-data'));
  const project = path.join(root, 'project');
  const linkedProject = path.join(root, 'linked-project');
  const commands = path.join(project, '.claude', 'commands');
  let skill = path.join(project, '.claude', 'skills', 'original');
  fs.mkdirSync(commands, { recursive: true });
  fs.mkdirSync(skill, { recursive: true });
  fs.symlinkSync(project, linkedProject, process.platform === 'win32' ? 'junction' : 'dir');
  const files = ['first.md', 'other.md'].map(name => path.join(commands, name));
  for (const file of [...files, path.join(skill, 'SKILL.md')]) fs.writeFileSync(file, 'Original');
  for (const method of ['statSync', 'lstatSync']) {
    const native = fs[method];
    t.mock.method(fs, method, (file, options) => {
      const stat = native(file, options);
      if (stat && options?.bigint && typeof file === 'string'
        && [project, linkedProject].some(dir => file.startsWith(dir + path.sep))) {
        stat.dev = 37n;
        stat.ino = 0n;
      }
      return stat;
    });
  }

  let extraSkills = [];
  const service = createSkillhubIpcService({
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      ...files.map(file => ({ kind: 'command', name: path.basename(file, '.md'), absolutePath: file, mdPath: file })),
      ...[skill, ...extraSkills].map(dir => ({ kind: 'skill', name: path.basename(dir), absolutePath: dir, mdPath: path.join(dir, 'SKILL.md') })),
    ].map(item => ({ ...item, engine: 'claude-code', scope: 'project', workingDir: project })) }) }),
    getBuiltInSkills: () => [], getManagedSkillRoots: () => [],
    getProjectRoots: async () => [project], getProjectRootsSync: () => [project],
    isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false, assertWritable: () => {},
    profileHoldGeneration: () => 0, onLocalStateChanged: () => {},
  });
  const [a, b] = ['window-a', 'window-b'].map(callerDocument => ({
    callerDocument, owner: { dataOwnerId: 'test-user', ownerGeneration: 1 }, signal: new AbortController().signal,
  }));
  const scan = ctx => service.scan(ctx, { projects: [{ projectRoot: project, hash: 'fixture' }] });
  const write = (ctx, filePath, content) => service.writeFile(ctx, { filePath, content });
  const denied = { code: 'PERMISSION_DENIED' };

  await t.test('atomic save consumes old grants for that file across documents until each rescans', async () => {
    await scan(a);
    await scan(b);
    assert.equal((await write(a, files[0], 'First save')).success, true);
    for (const doc of [a, b]) {
      await assert.rejects(write(doc, files[0], 'Stale save'), denied);
      assert.deepEqual(fs.readFileSync(files[0]), Buffer.from('First save'));
    }
    assert.equal((await write(b, files[1], 'Independent file')).success, true);
    await scan(a);
    await assert.rejects(write(b, files[0], 'Stale document'), denied);
    assert.equal((await write(a, files[0], 'Rescanned')).success, true);
    assert.deepEqual(fs.readFileSync(files[0]), Buffer.from('Rescanned'));
  });

  await t.test('rename revokes affected paths in both documents and preserves unrelated grants', async () => {
    await scan(a);
    await scan(b);
    const oldSkill = skill;
    const renamed = await service.renameSkill(a, { absolutePath: skill, newName: 'renamed' });
    assert.equal(renamed.success, true);
    skill = renamed.newAbsolutePath;
    fs.mkdirSync(oldSkill);
    fs.writeFileSync(path.join(oldSkill, 'SKILL.md'), 'Replacement');
    const moved = path.join(skill, 'SKILL.md');
    const bytes = fs.readFileSync(moved);
    for (const doc of [a, b]) {
      await assert.rejects(write(doc, moved, 'Stale rename'), denied);
      await assert.rejects(write(doc, path.join(oldSkill, 'SKILL.md'), 'Stale root'), denied);
    }
    assert.deepEqual(fs.readFileSync(moved), bytes);
    assert.equal(fs.readFileSync(path.join(oldSkill, 'SKILL.md'), 'utf8'), 'Replacement');
    assert.equal((await write(b, files[1], 'Still granted')).success, true);
    await scan(a);
    await assert.rejects(write(b, moved, 'Stale document'), denied);
    assert.equal((await write(a, moved, 'Rescanned')).success, true);
    assert.equal(fs.readFileSync(moved, 'utf8'), 'Rescanned');
  });

  for (const [previousName, newName] of [['dest', 'dest'], ['CASE-DEST', 'case-dest']]) {
    await t.test(`renaming onto ${newName} respects historical ${previousName} grants and sibling boundaries`, async () => {
      const parent = path.dirname(skill);
      const previous = path.join(parent, previousName);
      const dest = path.join(parent, newName);
      const sibling = dest + '-other';
      const alias = dest + '-alias';
      for (const dir of [previous, sibling]) {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'SKILL.md'), 'Previous content');
      }
      fs.symlinkSync(previous, alias, process.platform === 'win32' ? 'junction' : 'dir');
      extraSkills = [previous, sibling, alias];
      await scan(b);
      const previousFile = path.join(previous, 'SKILL.md');
      assert.equal((await write(b, previousFile, 'Previous object')).success, true);
      const reusesPath = fs.existsSync(dest);
      if (reusesPath) fs.renameSync(previous, dest + '-retired');
      extraSkills = [sibling];
      await scan(a);
      assert.deepEqual(await service.renameSkill(a, { absolutePath: skill, newName }),
        { success: true, newAbsolutePath: dest });
      skill = dest;
      const target = path.join(dest, 'SKILL.md');
      const bytes = fs.readFileSync(target);
      for (const dir of new Set(reusesPath ? [dest, previous, alias] : [dest])) {
        const file = path.join(dir, 'SKILL.md');
        await assert.rejects(service.readGrant(b, file), denied);
        await assert.rejects(write(b, file, 'Stale document'), denied);
        assert.deepEqual(fs.readFileSync(target), bytes);
      }
      if (reusesPath && previous !== dest) {
        fs.renameSync(dest, dest + '-temp');
        fs.renameSync(dest + '-temp', previous);
        await assert.rejects(service.readGrant(b, previousFile), denied);
        assert.deepEqual(fs.readFileSync(previousFile), bytes);
      }
      if (!reusesPath) assert.equal((await write(b, previousFile, 'Distinct directory')).success, true);
      assert.equal((await write(b, path.join(sibling, 'SKILL.md'), 'Sibling edit')).success, true);
      await scan(b);
      assert.equal((await write(b, target, 'Rescanned destination')).success, true);
    });
  }

  await t.test('rename revokes both destination spellings under a linked ancestor', async t => {
    const source = skill;
    const linkedSource = path.join(linkedProject, path.relative(project, source));
    const name = 'linked-destination';
    const destination = path.join(path.dirname(source), name);
    const linkedDestination = path.join(path.dirname(linkedSource), name);
    const target = path.join(destination, 'SKILL.md');
    const linkedTarget = path.join(linkedDestination, 'SKILL.md');
    fs.mkdirSync(destination);
    fs.writeFileSync(target, 'Previously scanned');
    extraSkills = [destination];
    await scan(b);
    assert.equal((await service.readGrant(b, target)).access.grantedRoot, destination);
    fs.renameSync(destination, destination + '-retired');
    extraSkills = [];
    skill = linkedSource;
    const realpath = fs.realpathSync;
    t.mock.method(fs, 'realpathSync', (value, ...args) => value === linkedSource ? linkedSource : realpath(value, ...args));
    const listing = await scan(a);
    assert.ok(listing.skills.some(item => item.absolutePath === linkedSource));
    assert.deepEqual(await service.renameSkill(a, { absolutePath: linkedSource, newName: name }),
      { success: true, newAbsolutePath: linkedDestination });
    skill = destination;
    const bytes = fs.readFileSync(target);
    for (const file of [target, linkedTarget]) {
      await assert.rejects(service.readGrant(b, file), denied);
      await assert.rejects(write(b, file, 'Stale document'), denied);
      assert.deepEqual(fs.readFileSync(file), bytes);
    }
    await scan(b);
    assert.equal((await write(b, target, 'Rescanned destination')).success, true);
  });

  await t.test('a disconnected save still consumes the other document’s grant', async t => {
    await scan(a);
    await scan(b);
    const caller = new AbortController();
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to);
      if (to === files[0]) caller.abort();
    });
    await assert.rejects(write({ ...a, signal: caller.signal }, files[0], 'Saved'), { name: 'AbortError' });
    await assert.rejects(write(b, files[0], 'Stale save'), denied);
    assert.deepEqual(fs.readFileSync(files[0]), Buffer.from('Saved'));
  });

  await t.test('both rename grants expire before unlock even when the caller disconnects', async t => {
    const source = skill;
    const dest = path.join(path.dirname(source), 'disconnected');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'SKILL.md'), 'Previous target');
    extraSkills = [dest];
    await scan(b);
    fs.renameSync(dest, dest + '-retired');
    extraSkills = [];
    await scan(a);
    const caller = new AbortController();
    const unlocking = Promise.withResolvers();
    const release = Promise.withResolvers();
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (from, to) => {
      if (path.basename(path.dirname(from)) === 'shared-skill-mutation-locks' && to.startsWith(from + '.release-')) {
        caller.abort();
        unlocking.resolve();
        await release.promise;
      }
      return rename(from, to);
    });
    const request = service.renameSkill({ ...a, signal: caller.signal }, { absolutePath: source, newName: 'disconnected' });
    try {
      await Promise.race([unlocking.promise, request.then(() => assert.fail('expected a pending unlock'))]);
      assert.equal(fs.existsSync(source), false);
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, 'SKILL.md'), 'Replacement');
      for (const dir of [source, dest]) {
        const file = path.join(dir, 'SKILL.md');
        const bytes = fs.readFileSync(file);
        await assert.rejects(service.readGrant(b, file), denied);
        await assert.rejects(write(b, file, 'Stale write'), denied);
        assert.deepEqual(fs.readFileSync(file), bytes);
      }
    } finally {
      release.resolve();
      await assert.rejects(request, { name: 'AbortError' });
    }
  });
});
