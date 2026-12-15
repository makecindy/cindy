import assert from 'node:assert/strict';
import files, { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createHostMaintenanceImportStage5, createMaintenanceScope, createMaintenanceScan, createMaintenanceResultReader,
  createWorkspaceProgressReader, createWorkspaceStatusReader } from './maintenance-import-stage5.ts';
import { readDbSlimmingScan } from '../../../desktop/src/main/localDb/dbSlimmingScan.ts';
import { readDbSlimmingRequest, readDbSlimmingResult, writeDbSlimmingResult } from '../../../desktop/src/main/localDb/maintenanceStore.ts';
import { beginDbSlimmingStartupProgress } from '../../../desktop/src/main/localDb/dbSlimmingStartupState.ts';
import { beginWorkspaceMigrationStartupProgress } from '../../../desktop/src/main/workspace-migration/startupState.ts';
import { captureDbWorkspaceMaintenance } from '../agent/maintenance/db-workspace-maintenance-sources.ts';
import { createDatabaseMaintenance, createWorkspaceMaintenance } from './maintenance-import-stage5.ts';
import { snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.ts';

async function fixture(t, change = () => {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'maintenance-domain-'));
  let db;
  t.after(async () => {
    try { db?.close(); } finally { await rm(temp, { recursive: true, force: true }); }
  });
  const root = path.join(temp, 'owner');
  await mkdir(root);
  const dbPath = path.join(root, 'db.sqlite');
  db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE sessions(id TEXT, title TEXT NOT NULL DEFAULT '', status TEXT, updated_at INTEGER, source TEXT NOT NULL DEFAULT 'desktop', working_dir TEXT); CREATE TABLE bot_session_links(id TEXT, bot_id TEXT, session_id TEXT, role TEXT NOT NULL); CREATE TABLE messages(id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT); INSERT INTO sessions(id, status, updated_at) VALUES ('s','archived',0); INSERT INTO messages(id, session_id, role, content) VALUES ('m','s','user','sample')");
  const owner = { ownerId: 'one', scopeKey: 'one-1', ownerRoot: root };
  const effects = { restarts: [], bound: [], applied: [], reports: [] };
  let valid = true;
  const bot = 'bot-local';
  const folder = path.join(root, 'bots', bot, 'workspace');
  const target = path.join(temp, 'disk');
  await mkdir(folder, { recursive: true });
  await mkdir(target);
  await writeFile(path.join(folder, 'draft'), 'keep');
  const client = { withMaintenanceRead: operation => operation() };
  const ports = {
    database: {
      captureOwner: () => owner, isOwnerCurrent: o => o === owner, getDbClientOwnerId: () => owner.ownerId,
      getDbClient: () => client,
      scanDatabase: async input => readDbSlimmingScan(input),
      getCurrentDbPath: () => dbPath, getUserDataDir: () => root, canSchedule: () => true,
      confirmWithoutBackup: async () => true, relaunch: id => effects.restarts.push(id),
    },
    workspace: {
      captureOwner: () => owner, isOwnerCurrent: o => o === owner, canSchedule: () => true,
      assertLocalBuddy: async id => assert.equal(id, bot), selectTargetParentDirectory: async () => target,
      relaunch: id => effects.restarts.push(id), bindMaintenance: async identity => effects.bound.push(identity),
    },
    setup: {
      now: Date.now, ownerKey: () => owner.scopeKey, platform: 'darwin',
      listDevices: async () => [{ deviceId: 'src', platform: 'darwin', online: true, remoteControlEnabled: true,
        controlEnabled: true, name: 'Source', isSelf: false }],
      invokeRemote: async (_, req) => req.action === 'caps' ? { setupSnapshot: 1 } : snapshot({
        skills: [{ name: 'test-skill', origin: 'installed', version: '1', enabled: true, catalogScope: 'market' }],
      }),
      targetGhosts: () => [], catalog: async () => new Map(), marketNames: async () => new Set(),
      localSkills: async () => new Map(), mcpIds: async () => new Set(), providerIds: async () => new Set(),
      builtinTools: async () => new Map(), access: () => ({ remoteControlEnabled: false, keepAwake: false }),
      builtinKeys: () => new Set(), sshHostIds: async () => new Set(), settingsGroups: [], transfer: () => ({}),
      readState: () => ({ lastRun: null, suggestionDismissed: false }), writeState: async state => effects.reports.push(state),
      checklistItemDone: () => false, apply: { findSkill: async () => null, installSkill: async name => {
        effects.applied.push(name); return { absolutePath: target };
      } },
    },
  };
  change(ports);
  const commands = createHostMaintenanceImportStage5({ assertCurrent() {
    if (!valid) throw Error('revoked lease');
  } }, () => ports);
  return { root, commands, bot, folder, effects, ports, revoke() { valid = false; } };
}

test('maintenance scan, consent and restart use the scanned database; consuming the result requires admission', async t => {
  const { commands, root, effects, revoke } = await fixture(t);
  const db = commands.database;
  const scan = await db.scan({ archiveAgeMonths: 1 });
  assert.equal(scan.messageCount, 1);
  await assert.rejects(db.schedule({ scanId: randomUUID(), backupEnabled: false }), /expired/);
  assert.deepEqual(await db.schedule({ scanId: scan.scanId, backupEnabled: false }), { scheduled: true });
  const marker = readDbSlimmingRequest(root);
  assert.equal(marker.id, scan.scanId);
  assert.deepEqual(effects.restarts, [scan.scanId]);
  const job = beginDbSlimmingStartupProgress(marker);
  try {
    assert.deepEqual(await db.cancelStartup(), { cancelled: true });
    assert.equal(job.signal.aborted, true);
  } finally { job.finish(); }
  const result = { id: scan.scanId, ownerId: 'one', status: 'completed', finishedAt: 123, archiveAgeMonths: 1,
    deletedTaskCount: 0, archivedTaskCount: 1, messageCount: 1, beforeBytes: 200, afterBytes: 100,
    reclaimedBytes: 100, backupCreated: false };
  writeDbSlimmingResult(root, result);
  assert.equal((await db.lastResult()).id, scan.scanId);
  assert.equal(readDbSlimmingResult(root), null);
  writeDbSlimmingResult(root, { ...result, id: randomUUID() });
  revoke();
  await assert.rejects(db.lastResult(), /revoked lease/);
  assert.notEqual(readDbSlimmingResult(root), null);
});

test('workspace selection binds the maintenance identity before restart, and cancellation keeps original files', async t => {
  const { commands, root, bot, folder, effects } = await fixture(t);
  const ws = commands.workspace;
  const selected = await ws.chooseTarget(bot, false);
  assert.ok(selected.selected && 'preview' in selected, JSON.stringify(selected));
  const chosen = selected.preview;
  assert.equal(chosen.files, 1);
  const result = await ws.schedule({ botId: bot, grantId: chosen.grantId, restartNow: false });
  assert.equal(result.status.phase, 'pending');
  assert.equal((await ws.status(bot)).target, chosen.target);
  assert.equal(effects.bound.length, 1);
  assert.match(effects.bound[0].processToken, /^maintenance-v1:/);
  assert.deepEqual(await ws.restart(bot), { relaunching: true });
  assert.deepEqual(effects.restarts, [bot]);
  assert.equal((await ws.cancel(bot)).phase, 'cancelled');
  assert.equal(await readFile(path.join(folder, 'draft'), 'utf8'), 'keep');
  const progress = beginWorkspaceMigrationStartupProgress('receipt', 1, Date.now, root);
  try { assert.equal((await ws.startupProgress()).requestId, 'receipt'); }
  finally { progress.finish(); }
});

test('a retired controller drains its confirmation without creating a request or accepting another click', async t => {
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { commands, root, effects } = await fixture(t, p => {
    p.database.confirmWithoutBackup = () => { entered.resolve(); return answer.promise; };
  });
  const scan = await commands.database.scan({ archiveAgeMonths: 1 });
  const operation = commands.database.schedule({ scanId: scan.scanId, backupEnabled: false });
  await entered.promise;
  let settled = false;
  const draining = commands.drain().then(() => { settled = true; });
  await assert.rejects(commands.workspace.status('bot-local'), /retired/);
  assert.equal(settled, false);
  answer.resolve(true);
  await assert.rejects(operation, /retired/);
  await draining;
  assert.equal(readDbSlimmingRequest(root), null);
  assert.deepEqual(effects.restarts, []);
  assert.ok(!(await readdir(root)).includes('workspace-migrations'));
});

test('setup applies the original window plan once and rejects revocation between reading and installing a skill', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let hold = false;
  const { commands, effects, revoke } = await fixture(t, p => {
    p.setup.apply.findSkill = async () => {
      if (hold) { entered.resolve(); await release.promise; }
      return null;
    };
  });
  const start = async () => {
    const plan = await commands.setup.preview('src', 17);
    return { planId: plan.planId, keys: [plan.skills[0].key], approvedPluginKeys: [] };
  };
  const apply = (raw, sender) => commands.setup.apply(raw, sender, async () => assert.fail('unexpected prompt'), () => {});
  const raw = await start();
  await assert.rejects(apply(raw, 18), /again before applying/);
  await assert.rejects(apply({ ...raw, keys: null }, 17), /Invalid setup selection/);
  await apply(raw, 17);
  await assert.rejects(apply(raw, 17), /again before applying/);
  assert.deepEqual(effects.applied, ['test-skill']);
  assert.equal(effects.reports.length, 1);
  hold = true;
  const old = apply(await start(), 17);
  await entered.promise;
  revoke();
  release.resolve();
  await assert.rejects(old, /revoked lease/);
  assert.deepEqual(effects.applied, ['test-skill']);
  assert.equal(effects.reports.length, 1);
});

test('drain waits for both admitted skill installers after progress delivery retires', async t => {
  const opened = [Promise.withResolvers(), Promise.withResolvers()];
  const release = [Promise.withResolvers(), Promise.withResolvers()];
  const { commands } = await fixture(t, ports => {
    ports.setup.invokeRemote = async (_, req) => req.action === 'caps' ? { setupSnapshot: 1 } : snapshot({
      skills: ['first', 'second'].map(name => ({ name, origin: 'installed', version: '1', enabled: true, catalogScope: 'market' })),
    });
    ports.setup.apply.installSkill = async name => {
      const i = name === 'first' ? 0 : 1;
      opened[i].resolve();
      await release[i].promise;
      return { absolutePath: name };
    };
  });
  const plan = await commands.setup.preview('src', 17);
  const applying = commands.setup.apply({ planId: plan.planId, keys: plan.skills.map(s => s.key), approvedPluginKeys: [] },
    17, async () => assert.fail(), () => {});
  const rejected = assert.rejects(applying, /retired/);
  await Promise.all(opened.map(gate => gate.promise));
  let drained = false;
  const drain = commands.drain().then(() => { drained = true; });
  release[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(drained, false); } finally { release[1].resolve(); }
  await Promise.all([rejected, drain]);
});

test('changing account during skill discovery never installs into the new account', async t => {
  let owner = 'first';
  const { commands, effects } = await fixture(t, ports => {
    ports.setup.ownerKey = () => owner;
    ports.setup.apply.findSkill = async () => { owner = 'second'; return null; };
  });
  const plan = await commands.setup.preview('src', 17);
  await commands.setup.apply({ planId: plan.planId, keys: plan.skills.map(s => s.key), approvedPluginKeys: [] },
    17, async () => assert.fail(), () => {}).catch(() => {});
  assert.deepEqual(effects.applied, []);
});

test('local skill transfer rechecks ownership and lease after downloading and before changing enablement', async t => {
  for (const changeAt of ['download', 'import']) {
    for (const invalidateBy of ['owner', 'lease']) {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const writes = [];
      let account = 'first';
      const { commands, revoke } = await fixture(t, ports => {
        ports.setup.ownerKey = () => account;
        ports.setup.invokeRemote = async (_, req) => req.action === 'caps' ? { setupSnapshot: 1 } : snapshot({
          transfer: 2, skills: [{ name: 'local-skill', origin: null, version: null, enabled: false, catalogScope: null }],
        });
        ports.setup.transfer = () => ({
          transfer: async () => ({
            skills: [{ name: 'local-skill', outcome: 'done' }],
            fetchSkillArchive: async () => {
              if (changeAt === 'download') { entered.resolve(); await release.promise; }
              return Buffer.from('fixture');
            },
            finishSkills: async () => writes.push('finish'),
          }),
          importLocalSkill: async () => {
            writes.push('import');
            if (changeAt === 'import') { entered.resolve(); await release.promise; }
            return { absolutePath: '/fixture' };
          },
          setSkillEnabled: async () => writes.push('enablement'),
        });
      });
      const plan = await commands.setup.preview('src', 17);
      assert.equal(plan.skills[0].localTransfer, true);
      const applying = commands.setup.apply({ planId: plan.planId, keys: [plan.skills[0].key], approvedPluginKeys: [] },
        17, async () => assert.fail(), () => {});
      const outcome = invalidateBy === 'lease' ? assert.rejects(applying, /revoked lease/) : applying;
      await entered.promise;
      if (invalidateBy === 'lease') revoke();
      else account = 'second';
      release.resolve();
      const result = await outcome;
      if (invalidateBy === 'owner') assert.equal(result.results[0].outcome, 'failed');
      assert.deepEqual(writes, changeAt === 'download' ? ['finish'] : ['import', 'finish']);
    }
  }
});

test('drain waits for both SSH imports after progress delivery retires', async t => {
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const release = [Promise.withResolvers(), Promise.withResolvers()];
  const hosts = ['first', 'second'];
  const { commands } = await fixture(t, ports => {
    ports.setup.invokeRemote = async (_, req) => req.action === 'caps' ? { setupSnapshot: 1 } : snapshot({
      transfer: 1, sshHosts: hosts.map(id => ({ id, displayName: id, hostname: id + '.example.test', port: 22, user: 'user', hostKey: null })),
    });
    ports.setup.transfer = () => ({
      generateSshKey: async () => ({ publicKey: 'fixture', privateKeyPath: '/fixture' }),
      transfer: async () => ({ ssh: hosts.map(host => ({ host, outcome: 'done' })) }),
      addSshHost: async host => {
        const index = hosts.indexOf(host.id);
        entered[index].resolve();
        await release[index].promise;
        return { outcome: 'done' };
      },
    });
  });
  const plan = await commands.setup.preview('src', 17);
  assert.equal(plan.sshHosts.length, 2);
  const applying = commands.setup.apply({ planId: plan.planId, keys: plan.sshHosts.map(host => host.key), approvedPluginKeys: [] },
    17, async () => assert.fail(), () => {});
  const rejected = assert.rejects(applying, /retired/);
  await Promise.all(entered.map(gate => gate.promise));
  let drained = false;
  const drain = commands.drain().then(() => { drained = true; });
  release[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  try { assert.equal(drained, false); } finally { release[1].resolve(); }
  await Promise.all([rejected, drain]);
});

test('another account cannot cancel a slimming job or observe workspace progress', async t => {
  const { commands, root } = await fixture(t);
  const job = beginDbSlimmingStartupProgress({ id: 'foreign', ownerId: 'other', phase: 'scheduled', beforeBytes: 1 });
  const move = beginWorkspaceMigrationStartupProgress('foreign', 1, Date.now, path.join(root, 'other'));
  try {
    assert.deepEqual(await commands.database.cancelStartup(), { cancelled: false });
    assert.equal(job.signal.aborted, false);
    assert.equal(await commands.workspace.startupProgress(), null);
  } finally { job.finish(); move.finish(); }
});

test('redirected workspace journals never receive a lock or receipt', async t => {
  const { commands, root, bot } = await fixture(t);
  const ws = commands.workspace;
  const selection = await ws.chooseTarget(bot, false);
  const foreign = path.join(path.dirname(root), 'foreign');
  await mkdir(foreign);
  await symlink(foreign, path.join(root, 'workspace-migrations'), 'junction');
  await assert.rejects(ws.schedule({ botId: bot, grantId: selection.preview.grantId, restartNow: false }));
  assert.deepEqual(await readdir(foreign), []);
});

test('individual read ports retain the maintenance result and require no dialogs, relauncher or installers', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'maintenance-reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = { id: randomUUID(), ownerId: 'one', status: 'completed', finishedAt: 123, archiveAgeMonths: 1,
    deletedTaskCount: 0, archivedTaskCount: 1, messageCount: 1, beforeBytes: 100, afterBytes: 50,
    reclaimedBytes: 50, backupCreated: false };
  writeDbSlimmingResult(root, record);
  const scope = createMaintenanceScope({ assertCurrent() {} });
  assert.equal(createMaintenanceScan(scope, null), null);
  const peek = createMaintenanceResultReader(scope, 'one', root);
  assert.equal((await peek()).id, record.id);
  assert.equal(await createMaintenanceResultReader(scope, 'two', root)(), null);
  assert.deepEqual(readDbSlimmingResult(root), record);
  const primary = path.join(root, 'db-slimming-result.json');
  await rename(primary, primary + '.bak');
  assert.equal((await peek()).id, record.id);
  assert.deepEqual(await readdir(root), ['db-slimming-result.json.bak']);
  assert.equal(await createWorkspaceProgressReader(scope, root)(), null);
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const owner = { ownerRoot: root, ownerId: 'one', scopeKey: 'one-1' };
  const ports = { captureOwner: () => owner, isOwnerCurrent: o => o === owner, canSchedule: () => false };
  const read = createWorkspaceStatusReader(scope, { ...ports, async assertLocalBuddy() {} });
  assert.equal((await read('bot')).phase, 'none');
  const status = createWorkspaceStatusReader(scope, { ...ports, async assertLocalBuddy() { entered(); await gate; } });
  const reading = status('bot');
  await started;
  const draining = scope.drain();
  finish();
  await assert.rejects(reading, /retired/);
  await draining;
  await assert.rejects(peek(), /retired/);
  assert.deepEqual(readDbSlimmingResult(root), record);
});

test('a committed startup cancellation survives a hold only for the original caller, service and profile', async t => {
  const { root, ports } = await fixture(t);
  for (const change of ['control', 'before', 'lease-before', 'hold', 'standalone', 'legacy', 'owner', 'caller', 'profile', 'retirement', 'lost']) {
    let held = false;
    let authorized = true;
    let occupied = true;
    let ownerGeneration = 1;
    let reply;
    const owner = { dataOwnerId: 'one', ownerGeneration };
    const authority = {
      readOwnerStamp: () => ({ ...owner, ownerGeneration }), isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => Number(held), assertWritable() { assert.equal(held, false); },
    };
    const connection = new AbortController();
    const request = { caller: 'local', owner, signal: connection.signal,
      assertCallerAuthorized() { assert.equal(authorized, true); }, registerReplyCheck(check) { reply = check; } };
    let leaseHeld = false;
    const alive = () => assert.equal(occupied, true);
    const lease = {
      profile: root, assertCurrent() { alive(); assert.equal(leaseHeld, false, 'writer held'); },
      ...(change === 'legacy' ? {} : { assertDeliveryCurrent: alive }),
    };
    const source = captureDbWorkspaceMaintenance(root, lease, authority, request);
    const db = change === 'standalone'
      ? createHostMaintenanceImportStage5(lease, () => ports).database
      : createDatabaseMaintenance(source.scope, ports.database);
    const operation = beginDbSlimmingStartupProgress({ id: randomUUID(), ownerId: 'one', phase: 'scheduled', beforeBytes: 256 });
    let dispatched = 0;
    operation.signal.addEventListener('abort', () => {
      dispatched++;
      if (['hold', 'standalone', 'legacy'].includes(change)) held = leaseHeld = true;
      if (change === 'owner') ownerGeneration++;
      if (change === 'caller') authorized = false;
      if (change === 'profile') occupied = false;
      if (change === 'retirement') void source.scope.drain();
      if (change === 'lost') connection.abort();
    }, { once: true });
    try {
      if (change === 'before') held = true;
      if (change === 'lease-before') leaseHeld = true;
      if (['hold', 'standalone', 'control'].includes(change)) {
        assert.deepEqual(await db.cancelStartup(), { cancelled: true });
        assert.equal(reply(), true);
      } else if (change === 'lost') {
        await assert.rejects(db.cancelStartup(), { code: 'RESULT_UNKNOWN' });
        assert.equal(reply(), false);
      } else {
        await assert.rejects(db.cancelStartup());
      }
      if (change === 'legacy') assert.equal(reply(), false);
      assert.equal(dispatched, change === 'before' || change === 'lease-before' ? 0 : 1);
    } finally { operation.finish(); await source.scope.drain(); }
  }
});

test('rescheduling preserves the current receipt and removes only its own unpublished history on retirement', async t => {
  const { commands, root, bot, revoke } = await fixture(t);
  const ws = commands.workspace;
  async function select() {
    const chosen = await ws.chooseTarget(bot, false);
    assert.ok(chosen.preview);
    return { botId: bot, grantId: chosen.preview.grantId, restartNow: false };
  }
  await ws.schedule(await select());
  await ws.cancel(bot);
  const directory = path.join(root, 'workspace-migrations');
  const [name] = (await readdir(directory)).filter(n => n.endsWith('.json'));
  const before = await readFile(path.join(directory, name), 'utf8');
  const { id } = JSON.parse(before);
  const history = path.join(directory, 'history');
  const next = await select();
  const open = files.open;
  let reached = 0;
  t.mock.method(files, 'open', async (file, flags, ...args) => {
    const fd = await open(file, flags, ...args);
    if (flags === 'wx' && path.basename(String(file)).includes(id)) {
      reached++;
      revoke();
    }
    return fd;
  });
  await assert.rejects(ws.schedule(next), /revoked lease/);
  assert.equal(reached, 1);
  assert.equal(await readFile(path.join(directory, name), 'utf8'), before);
  const [bucket] = await readdir(history);
  assert.deepEqual(await readdir(path.join(history, bucket)), []);
});

test('a workspace receipt survives hold after rename, while a subsequent restart still requires write admission', async t => {
  const { ports, root, bot } = await fixture(t);
  let held = false;
  let owner = 1;
  let relaunches = 0;
  const scope = createMaintenanceScope({ assertCurrent() {
    assert.equal(owner, 1, 'owner changed');
    assert.equal(held, false, 'writer held');
  } }, () => assert.equal(owner, 1, 'owner changed'));
  const ws = createWorkspaceMaintenance(scope, { ...ports.workspace, relaunch() { relaunches++; held = true; } });
  const move = files.rename;
  let afterCommit = () => { held = true; };
  t.mock.method(files, 'rename', async (...args) => {
    await move(...args);
    if (String(args[1]).endsWith('.json')) afterCommit();
  });
  const choose = async restartNow => ({ botId: bot, grantId: (await ws.chooseTarget(bot)).preview.grantId, restartNow });
  assert.equal((await ws.schedule(await choose(false))).status.phase, 'pending');
  assert.equal(relaunches, 0);
  held = false;
  assert.deepEqual(await ws.restart(bot), { relaunching: true });
  assert.equal(relaunches, 1);
  held = false;
  assert.equal((await ws.cancel(bot)).phase, 'cancelled');
  held = false;
  await assert.rejects(ws.schedule(await choose(true)), /writer held/);
  assert.equal(relaunches, 1);
  held = false;
  afterCommit = () => { owner++; };
  await assert.rejects(ws.cancel(bot), /owner changed/);
  const journal = path.join(root, 'workspace-migrations');
  const [receipt] = (await readdir(journal)).filter(file => file.endsWith('.json'));
  assert.equal(JSON.parse(await readFile(path.join(journal, receipt), 'utf8')).phase, 'cancelled');
});

test('a refused registrar removes only the history entry this scheduling attempt published', async t => {
  let refuse = false;
  const { commands, root, bot } = await fixture(t, ports => {
    const bind = ports.workspace.bindMaintenance;
    ports.workspace.bindMaintenance = async identity => {
      if (refuse) throw Error('registrar retired');
      await bind(identity);
    };
  });
  const ws = commands.workspace;
  const schedule = async () => ws.schedule({ botId: bot, grantId: (await ws.chooseTarget(bot)).preview.grantId, restartNow: false });
  await schedule();
  await ws.cancel(bot);
  refuse = true;
  const journal = path.join(root, 'workspace-migrations');
  const [name] = (await readdir(journal)).filter(file => file.endsWith('.json'));
  const original = JSON.parse(await readFile(path.join(journal, name), 'utf8'));
  await assert.rejects(schedule(), /registrar retired/);
  const [bucket] = await readdir(path.join(journal, 'history'));
  const history = path.join(journal, 'history', bucket);
  assert.deepEqual(await readdir(history), []);
  const previous = path.join(history, original.id + '.json');
  await writeFile(previous, JSON.stringify(original));
  await assert.rejects(schedule(), /registrar retired/);
  assert.deepEqual(JSON.parse(await readFile(previous, 'utf8')), original);
  assert.deepEqual(JSON.parse(await readFile(path.join(journal, name), 'utf8')), original);
});
