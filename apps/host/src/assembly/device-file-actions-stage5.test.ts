import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { assembleDeviceFileActions, type DeviceFileAuthority } from './device-file-actions-stage5.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureSidebarSettingsPlatform, setProjectHidden, setLocalProjectHidden } from '../../../desktop/src/main/sidebarSettingsStoreCore.js';

type Ports = Parameters<typeof assembleDeviceFileActions>[0];
function fixture(t: test.TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'device-file-host-')));
  const db = new DatabaseSync(path.join(root, 'tasks.sqlite'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const source = path.join(root, 'dialogue');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'notes'), 'keep');
  db.exec('CREATE TABLE task (id TEXT PRIMARY KEY, dir TEXT, kind TEXT)');
  db.prepare('INSERT INTO task VALUES (?, ?, ?)').run('task', source, 'dialogue');
  const state: DeviceFileAuthority = { owner: 'one', ownerGeneration: 1, document: {}, device: 'device-a',
    profile: root, profileHoldGeneration: 1, lease: { profile: root, assertCurrent() {} } };
  let reply = () => false;
  const caller = { senderId: 5, document: state.document, registerReplyCheck(check: () => boolean) { reply = check; } };
  const writes = { remember: 0, register: 0, move: 0 };
  const project: Ports['project'] = {
    resolveRoot: async () => ({ path: root, source: 'default', exists: true }),
    chooseDirectory: async () => root, async writeRoot(_dir, check) { check?.(); writes.remember++; },
    service: {
      withTaskLock: (_id, run) => run(), async assertMovable() {}, isManagedDialogueWorkspace: dir => dir === source,
      async readTask(id) {
        const row = db.prepare('SELECT * FROM task WHERE id = ?').get(id)!;
        return { title: 'Task', workingDir: String(row.dir), workspaceKind: String(row.kind) };
      },
      validateProjectDirectory: async dir => ({ ok: true, workingDir: await fs.promises.realpath(dir) }),
      async registerProject(_id, workingDir, check) { check?.(); writes.register++; return { ok: true, workingDir }; },
      async moveTask(id, dir, check) {
        check?.();
        db.prepare('UPDATE task SET dir = ?, kind = ? WHERE id = ?').run(dir, 'project', id);
        writes.move++;
        state.profileHoldGeneration++;
        throw Error('reply lost');
      },
      async hideProject() { throw Error('unexpected rollback'); },
    },
  };
  const ports: Ports = { current: id => id === caller.senderId ? state : null, project,
    android: {} as Ports['android'], files: {} as Ports['files'], migration: {} as Ports['migration'] };
  return { state, caller, db, root, source, ports, writes, reply: () => reply(),
    input: { name: 'result', sessionId: 'task', parentDir: root, remember: true } };
}

test('an account switch or physical parent replacement while queued creates no project', async t => {
  for (const transition of ['owner', 'parent']) {
    const f = fixture(t);
    const parent = path.join(f.root, 'picked');
    fs.mkdirSync(parent);
    f.ports.project.chooseDirectory = async () => parent;
    f.ports.project.service.withTaskLock = async (_id, run) => {
      if (transition === 'owner') f.state.owner = 'two';
      else { fs.renameSync(parent, parent + '.old'); fs.mkdirSync(parent); }
      return run();
    };
    const actions = assembleDeviceFileActions(f.ports);
    await actions.chooseProjectParent(f.caller);
    await assert.rejects(actions.createProject(f.caller, { ...f.input, parentDir: parent }));
    assert.deepEqual(await fs.promises.readdir(parent), []);
    assert.deepEqual(f.writes, { remember: 0, register: 0, move: 0 });
    assert.equal(fs.readFileSync(path.join(f.source, 'notes'), 'utf8'), 'keep');
  }
});

test('a committed task move survives lost acknowledgement and hold rollover without a late root write', async t => {
  const f = fixture(t);
  const actions = assembleDeviceFileActions(f.ports);
  const result = await actions.createProject(f.caller, f.input);
  const target = path.join(f.root, 'result');
  assert.equal(result.workingDir, target);
  assert.equal(result.movedEntries, 1);
  assert.deepEqual(f.writes, { remember: 0, register: 1, move: 1 });
  assert.equal(await fs.promises.readFile(path.join(target, 'notes'), 'utf8'), 'keep');
  assert.deepEqual(await fs.promises.readdir(f.source), []);
  assert.equal(f.reply(), true);
  f.state.document = {};
  assert.equal(f.reply(), false);
});

test('device change during an Android status call rejects the old result', async t => {
  const f = fixture(t);
  f.ports.android.getStatusSummary = async () => {
    f.state.device = 'device-b';
    return { ok: false, errorCode: 'ADB_NOT_FOUND', message: 'fixture' };
  };
  await assert.rejects(assembleDeviceFileActions(f.ports).status(f.caller), /recipient changed/);
  assert.equal(f.reply(), false);
});

test('export reset rejects a retired writer and preserves exported files after a valid reset', async t => {
  const f = fixture(t);
  configureUserDataDir(f.root);
  commitVolatileAppSession('cloud', f.state.owner);
  const file = ownerScopedUserDataPath('task-export-settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = JSON.stringify({ directory: f.source, realPath: f.source });
  fs.writeFileSync(file, before);
  const actions = assembleDeviceFileActions(f.ports);
  const pending = actions.resetExportDirectory(f.caller);
  f.state.profileHoldGeneration++;
  await assert.rejects(pending);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const current = f.ports.current;
  const next = JSON.stringify({ directory: f.root, realPath: f.root });
  f.ports.current = id => {
    if (!fs.existsSync(file)) fs.writeFileSync(file, next);
    return current(id);
  };
  assert.deepEqual(await actions.resetExportDirectory(f.caller), { path: null, exists: false, unreadable: false });
  assert.equal(fs.readFileSync(file, 'utf8'), next);
  assert.equal(fs.readFileSync(path.join(f.source, 'notes'), 'utf8'), 'keep');
});

test('a visibility commit retains its receipt and suppresses a retired document broadcast', async t => {
  const f = fixture(t);
  configureUserDataDir(f.root);
  commitVolatileAppSession('cloud', f.state.owner);
  const owner = getActiveDataOwnerPushStamp();
  const file = ownerScopedUserDataPath('sidebar-settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
  await setLocalProjectHidden(f.source, true, owner);
  let current = true, broadcasts = 0, notifications = 0;
  configureSidebarSettingsPlatform({ legacyRoot: () => null, hasExclusiveSharedLegacyUserDataAccess: () => false,
    isLegacyOwnerNamespaceClaimOwnedBy: () => false, isLegacyOwnerNamespaceClaimedByOtherOwner: () => false,
    broadcast: () => { broadcasts++; }, projectVisibilityChanged: () => { notifications++; }, async refreshInputDeviceTaskSlots() {} });
  const saved = await setProjectHidden({ ...owner, projectKey: f.source, hidden: false }, { assertWritable() {
    if (!current) throw Error('retired');
    queueMicrotask(() => { if (JSON.parse(fs.readFileSync(file, 'utf8')).hiddenProjectKeys?.length === 0) current = false; });
  } });
  assert.equal(saved, true);
  assert.equal(current, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).hiddenProjectKeys, []);
  assert.deepEqual([broadcasts, notifications], [0, 0]);
});

test('navigation after the task commit keeps the project and suppresses remembering and delivery', async t => {
  const f = fixture(t);
  const commit = f.ports.project.service.moveTask;
  f.ports.project.service.moveTask = async (...args) => {
    try { return await commit(...args); } finally { f.state.document = {}; }
  };
  const actions = assembleDeviceFileActions(f.ports);
  await assert.rejects(actions.createProject(f.caller, f.input), /recipient changed/);
  assert.equal(f.reply(), false);
  const target = path.join(f.root, 'result');
  assert.equal(f.db.prepare('SELECT dir FROM task WHERE id = ?').get('task')!.dir, target);
  assert.equal(await fs.promises.readFile(path.join(target, 'notes'), 'utf8'), 'keep');
  assert.deepEqual(f.writes, { register: 1, move: 1, remember: 0 });
});
