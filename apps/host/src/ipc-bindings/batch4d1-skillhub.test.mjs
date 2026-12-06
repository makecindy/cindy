/*
 * 测试价值
 * - 生产入口：通用 IPC route 调用真实 SkillHub 绑定、文件读取、市场映射和启停存储。
 * - 依据／缺口：通用 route 原有测试未覆盖本批结果合同、扫描授权与 profileHold 下的零写入。
 * - 最小失败输入：两个账号的原生投影和 owner 路径大小写别名和归属查验 I/O 异常、用量返回前撤权、并发读取消与跨 hold 恢复、非法目录范围。
 * - tier：进程内联调，隔离文件与临时 SQLite，原生投影用生产扫描，市场与 Maker 其余发现使用替身。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { build } from 'esbuild';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_INSTANCE_HEADER, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { SKILLHUB_IPC } from '@cindy/maker-shared/host-channel-contract';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { holdError } from '../agent/profile-hold.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, skillUsageExposures, skillUsageSources } from '../../../desktop/src/main/localDb/schema.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { GhostInstallReceiptStore, createGhostInstallReceipt, hashApprovedSkillContent } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.ts';
import { runGhostSnapshotWorkerRequest } from '../../../desktop/src/main/cindy-brain/ghostSnapshotWorkerProcess.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { listAllowedSkillhubProjectRoots, listAllowedSkillhubProjectRootsSync } from '../../../desktop/src/main/skillhub/allowedProjectRoots.ts';
import { writeSnapshot } from '../../../desktop/src/main/skillhub/snapshot.ts';
import { DESKTOP_VISIBLE_SESSION_SOURCES } from '../../../desktop/src/shared/sessionSource.ts';
import { scanCodexCustomizations } from '../../../../packages/maker-core/src/agents/codex/customization-scanner.ts';
import { createManagedSkills } from '../../../desktop/src/main/maker-host/managedSkillsCore.ts';
import { configureUserDataDir, configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { skillhubIpcBindings } from './skillhub.ts';

function fileTree(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(file => {
    const full = path.join(root, file);
    const info = fs.lstatSync(full, { bigint: true });
    return [file, info.isSymbolicLink() ? fs.readlinkSync(full) : info.isDirectory() ? null : createHash('sha256').update(fs.readFileSync(full)).digest('hex')];
  });
}

test('SkillHub route serves every contract and refuses stale or held mutations', { timeout: 10_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skillhub-ipc-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  const absolutePath = path.join(project, '.claude', 'skills', 'fixture');
  const mdPath = path.join(absolutePath, 'SKILL.md');
  const note = path.join(absolutePath, 'note.txt');
  const outside = path.join(root, 'outside.txt');
  const escape = path.join(absolutePath, 'outside.txt');
  fs.mkdirSync(absolutePath, { recursive: true });
  fs.writeFileSync(mdPath, '---\nname: fixture\ndescription: fixture description\n---\nFixture body');
  fs.writeFileSync(note, 'fixture note');
  fs.writeFileSync(outside, 'external file');
  fs.symlinkSync(outside, escape, 'file');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  const backup = path.join(profile, 'skillhub', 'manifests-backup');
  fs.mkdirSync(backup, { recursive: true });
  fs.writeFileSync(path.join(backup, 'fixture.json'), JSON.stringify({ schemaVersion: 1, skillName: 'fixture', installs: {
    [absolutePath]: { version: '1', authorId: 'fixture-owner', folderHash: '', installedAt: 1, updatedAt: 1 },
  } }));
  const dbFile = path.join(profile, 'usage.sqlite');
  const seedDb = new Database(dbFile);
  seedDb.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT)');
  for (const table of [sessions, skillUsageExposures, skillUsageSources]) {
    seedDb.exec('CREATE TABLE ' + getTableName(table) + ' (' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  seedDb.close();
  const sqlite = new Database(dbFile);
  t.after(() => sqlite.close());
  let client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  let owner = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));
  let held = true;
  let holdGeneration = 0;
  let projectRead = () => {};
  let discover = async () => {};
  sqlite.prepare("INSERT INTO sessions (id, source, status, workspace_kind, working_dir) VALUES ('project-task', ?, 'active', 'project', ?)")
    .run(DESKTOP_VISIBLE_SESSION_SOURCES[0], project);
  const setProjectActive = active => sqlite.prepare('UPDATE sessions SET status = ?').run(active ? 'active' : 'closed');
  const assertWritable = () => { if (held) throw holdError('Profile is held'); };
  const marketItem = { slug: 'fixture', owner: { slug: 'fixture-owner', name: 'Fixture' }, version: '1',
    visibility: 'public', updatedAt: '2026-11-01', isCreator: true, canManage: true };
  const packageFile = { path: 'SKILL.md', size: 20, language: 'markdown', truncated: false, sha256: 'a'.repeat(64) };
  const marketRequests = [];
  const fetch = async (request) => {
    marketRequests.push(request);
    const route = request.split('?')[0];
    if (route.endsWith('/categories')) return [{ slug: 'dev', name: 'Dev', skillCount: 1 }];
    if (route.endsWith('/departments')) return { firstLevelDepts: [{ deptId: 'd', name: 'Dev' }] };
    if (route.endsWith('/teams')) return [{ slug: 'team', name: 'Team', type: 'shared' }];
    if (route.endsWith('/scan')) return { status: 'passed', gates: [{ passed: true }] };
    if (route.endsWith('/versions')) return [{ version: '1' }];
    if (route.endsWith('/visibility')) return { visibleDepts: ['d'], sharedTeams: [{ id: 1, slug: 'team', name: 'Team' }] };
    if (route.endsWith('/files')) return { slug: 'fixture', version: '1', files: [packageFile] };
    if (route.endsWith('/batch-detail')) return { items: [marketItem], availableCount: 1 };
    if (route.endsWith('/file')) return { path: 'SKILL.md', size: 20, language: 'markdown', truncated: false, content: 'fixture' };
    if (route.endsWith('/skills')) return { items: [marketItem], total: 1 };
    assert(['/api/skills-hub/skills/fixture', '/api/skills-hub/skills/private'].includes(route));
    return { ...marketItem, slug: route.split('/').at(-1) };
  };
  const plugin = { schemaVersion: 2, id: 'skill-fixture', name: 'Fixture plugin', version: '1.0.0',
    kind: 'chip', entry: 'main.js', slots: ['skill'],
    skill: { items: [{ dir: 'skills/private', name: 'private', description: 'Private Skill' }] } };
  function pluginFixture(ownerId, body) {
    const manager = createHostGhostManager({ userDataDir: profile, ownerId });
    t.after(() => manager.disposeNotificationIndex());
    const pluginDir = ownerScopedPath(profile, ownerId, 'cindy-brain', plugin.id);
    fs.mkdirSync(path.join(pluginDir, 'skills', 'private'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'ghost.json'), JSON.stringify(plugin));
    fs.writeFileSync(path.join(pluginDir, 'skills', 'private', 'SKILL.md'), '---\nname: private\ndescription: Private Skill\n---\n' + body);
    const receipts = new GhostInstallReceiptStore(() => ownerScopedPath(profile, ownerId, 'ghost-install-state'),
      ({ parentDir, ...request }) => runGhostSnapshotWorkerRequest(request, parentDir));
    const approve = async () => receipts.write(createGhostInstallReceipt({ manifest: plugin, localeResources: {}, enabled: true,
      trust: { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false },
      skillContentSha256: await hashApprovedSkillContent(plugin, pluginDir),
    }), { skillSourceDir: pluginDir });
    return { manager, pluginDir, receipts, approve };
  }
  const { manager: firstManager, pluginDir, receipts, approve } = pluginFixture(owner.dataOwnerId, 'Approved body');
  let manager = firstManager;
  await approve();
  const managed = createManagedSkills({
    getGhostManager: () => assert.fail('Plugin enumeration writes the registry'),
    listAvailableGhosts: async () => assert.fail('Plugin discovery must remain passive'),
    listApprovedPluginSkills: () => manager.listApprovedSkillSnapshotsReadOnly(() => true),
    loadGhostFirstPartyFactsForGhost: () => assert.fail('Plugin identity lookup must remain passive'),
  });
  const sandboxHome = path.join(root, 'home');
  context.mock.method(os, 'homedir', () => sandboxHome);
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '/');
  const transcript = path.join(sandboxHome, '.codex', 'sessions', day, 'rollout-fixture-session.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text',
      text: ['<skill name="fixture">', 'Base directory for this skill: ' + absolutePath, '', fs.readFileSync(mdPath, 'utf8'), '</skill>'].join('\n') }],
  } }));
  let afterPluginApprovalCheck = () => {};
  let readTranscript = (file, signal) => fs.promises.readFile(file, { encoding: 'utf8', signal });
  let usageRefreshed = Promise.withResolvers();
  let usageRefreshEvents = 0;
  const bindings = skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async ({ workingDirs }) => {
      await discover();
      const privateItems = (await managed.listCindyManagedSkills()).map(({ path: mdPath, name, enabled }) => ({
        kind: 'skill', engine: 'claude-code', scope: 'user', name,
        absolutePath: path.dirname(mdPath), mdPath, enabled,
      }));
      const native = await scanCodexCustomizations({ workingDirs });
      return { errors: native.errors, items: [...privateItems, ...native.items, ...workingDirs.map(workingDir => {
        assert.equal(workingDir, project);
        return { kind: 'skill', engine: 'claude-code', scope: 'project', name: 'fixture', absolutePath, mdPath, workingDir };
      })] };
    } }),
    getManagedSkillRoots: () => manager.managedRootDirs(), getBuiltInSkills: () => [],
    verifySkillSnapshot: async expected => {
      const verified = (await manager.listApprovedSkillSnapshotsReadOnly(() => true, expected)).length === 1;
      afterPluginApprovalCheck(verified);
      return verified;
    },
    getProjectRoots: async aliases => { projectRead(); return listAllowedSkillhubProjectRoots(aliases); },
    getProjectRootsSync: () => listAllowedSkillhubProjectRootsSync(),
    usageDiscovery: { homeDir: sandboxHome, userDataDir: profile, appDataDir: sandboxHome, env: {},
      readTranscriptFile: (file, signal) => readTranscript(file, signal) },
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    isOwnerBoundaryPending: () => false, assertWritable, profileHoldGeneration: () => holdGeneration, fetch: () => fetch,
    onLocalStateChanged: () => {},
    onUsageRefreshed: stamp => { usageRefreshEvents++; usageRefreshed.resolve(stamp); },
  } });
  const logs = [];
  // The publication fixture exercises these routes with its own loopback Hub and OSS.
  const publicationChannels = new Set([
    'skillhub:cancel-publish', 'skillhub:delete-published', 'skillhub:publish',
    'skillhub:set-published-visibility', 'skillhub:start-scan-poll', 'skillhub:stop-scan-poll',
    'skillhub:unpublish-published', 'skillhub:update-published',
  ]);
  const lifecycleChannels = new Set(['skillhub:uninstall', 'skillhub:retry-uninstall-cleanup',
    'skillhub:install', 'skillhub:cancel-install', 'skillhub:pick-destination', 'skillhub:pick-local', 'skillhub:import-local']);
  const fixtureEntries = SKILLHUB_IPC.filter(entry => !publicationChannels.has(entry.channel) && !lifecycleChannels.has(entry.channel));
  const route = createHostIpcRoute({ instanceId: 'fixture-host', readOwnerStamp: () => owner,
    bindings, assertWritable, entries: SKILLHUB_IPC, log: event => logs.push(event) });
  const exercised = new Set();
  function invoke(name, args = [], caller = 'local-api:fixture', document = 'doc-a', signal) {
    const channel = 'skillhub:' + name;
    const entry = fixtureEntries.find(item => item.channel === channel);
    assert(entry, channel);
    exercised.add(channel);
    return route.handle({ channel, caller, headers: { [HOST_INSTANCE_HEADER]: 'fixture-host',
      [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      ...(document === null ? {} : { [HOST_IPC_CALLER_DOCUMENT_HEADER]: document }) }, signal, body: { args, owner } });
  }
  const call = async (name, ...args) => {
    const response = await invoke(name, args);
    assert.equal(response.body.ok, true, name + ' ' + JSON.stringify(response.body));
    return response.body.result;
  };
  const selection = { absolutePath };
  const afterHold = fileTree(root);
  assert.equal((await invoke('read-raw', [{ filePath: mdPath }])).body.error?.code, 'PERMISSION_DENIED');
  const scan = { projects: [{ projectRoot: project, hash: 'fixture' }, { projectRoot: root, hash: 'forged' }] };
  const listing = await call('scan', scan);
  assert.equal(listing.skills.length, 2, JSON.stringify(listing));
  const privateSkill = listing.skills.find(skill => skill.name === 'private');
  assert.equal(privateSkill?.managedByPlugin, true);
  assert.match((await call('read-skill', { mdPath: privateSkill.mdPath })).content, /Approved body/);
  assert.match((await call('read-raw', { filePath: privateSkill.mdPath })).content, /name: private/);
  assert.match((await call('read-sibling-file', { filePath: privateSkill.mdPath })).content, /Approved body/);
  assert.deepEqual((await call('list-children', { dirPath: privateSkill.absolutePath })).entries, [{ name: 'SKILL.md', kind: 'file' }]);
  assert.equal((await invoke('read-skill', [{ mdPath: privateSkill.mdPath }], undefined, 'doc-b')).body.error?.code, 'PERMISSION_DENIED');
  assert.equal(listing.sources.some(entry => entry.projectRoot === root && entry.status.state === 'error'), true);
  const toggle = { ...selection, skillId: listing.skills.find(skill => skill.name === 'fixture').id, enabled: false };
  assert.equal((await call('read-raw', { filePath: mdPath })).content.startsWith('---'), true);
  assert.match((await call('read-skill', { mdPath })).content, /Fixture body/);
  assert.equal((await call('read-sibling-file', { filePath: note })).content, 'fixture note');
  assert.equal((await invoke('read-sibling-file', [{ filePath: escape }])).body.error?.code, 'PERMISSION_DENIED');
  assert.equal((await call('list-children', { dirPath: absolutePath })).entries.some(entry => entry.name === 'note.txt'), true);
  assert.equal((await call('get-folder-hash', selection)).manifest.length, 2);
  assert.equal((await call('get-snapshot-diff', { ...selection, name: 'fixture' })).hasSnapshot, false);
  assert.equal((await call('has-snapshot', { name: 'fixture' })).exists, false);
  assert.equal((await call('registry:get-by-name', { name: 'fixture' })).manifest.installs[absolutePath].version, '1');
  assert.equal((await call('validate-frontmatter', { content: '---\nname: fixture\n---', kind: 'skill' })).issues[0].field, 'description');
  assert.equal((await call('get-usage-summary', { name: 'fixture', mdPath })).refreshing, false);
  assert.equal((await call('get-usage-diagnosis-context', { name: 'fixture', mdPath })).success, true);
  assert.equal((await call('list-market')).items[0].name, 'fixture');
  assert.equal((await call('list-categories')).totalCount, 1);
  assert.equal((await call('get-scan-status', { slug: 'fixture' })).status, 'passed');
  assert.equal((await call('info', { name: 'fixture' })).info.isCreator, true);
  assert.equal((await call('get-published-files', { name: 'fixture' })).files[0].path, 'SKILL.md');
  assert.equal((await call('read-published-file', { name: 'fixture', path: 'SKILL.md' })).file.content, 'fixture');
  assert.equal((await call('list-published-versions', { name: 'fixture' })).versions[0].version, '1');
  assert.equal((await call('get-published-visibility', { name: 'fixture' })).sharedTeams[0].slug, 'team');
  assert.equal((await call('get-my-depts')).ids[0], 'd');
  assert.equal((await call('list-user-teams')).teams[0].slug, 'team');
  assert.equal((await call('compare-published', selection)).status, 'different');
  assert.equal((await invoke('set-enabled', [toggle])).body.error.code, 'PRECONDITION_FAILED');
  assert.equal((await invoke('read-raw', [{ filePath: mdPath }], 'web:fixture')).status, 403);
  assert.equal((await invoke('read-raw', [{ filePath: mdPath }], undefined, 'doc-b')).body.error?.code, 'PERMISSION_DENIED');
  assert.equal((await invoke('scan', [scan], undefined, null)).body.error.code, 'PERMISSION_DENIED');
  assert.equal((await invoke('scan', [scan], undefined, 'bad,token')).body.error.code, 'INVALID_PARAMS');
  for (const [channel, key] of [['get-scan-status', 'slug'], ['list-published-versions', 'name']]) {
    assert.equal((await call(channel, { [key]: 'fixture', version: '' })).success, true);
    for (const invalid of [{ version: '  ' }, { version: 'x'.repeat(129) }, { version: 'v\n1' },
      { catalogScope: 'bad' }, { [key]: 'bad\0name' }, { [key]: 'x'.repeat(129) }]) {
      assert.equal((await invoke(channel, [{ [key]: 'fixture', ...invalid }])).body.error?.code, 'INVALID_PARAMS', channel + ' rejects ' + JSON.stringify(invalid));
    }
  }
  for (const channel of ['info', 'get-published-files', 'read-published-file', 'get-published-visibility']) {
    const input = { name: 'fixture', ...(channel === 'read-published-file' ? { path: 'SKILL.md' } : {}) };
    const expected = await call(channel, input);
    const defaultRequest = marketRequests.at(-1);
    for (const catalogScope of ['future', { future: true }, null]) {
      assert.deepEqual(await call(channel, { ...input, catalogScope }), expected);
      assert.equal(marketRequests.at(-1), defaultRequest, channel + ' must use the default route');
    }
  }
  assert.deepEqual(fileTree(root), afterHold);
  for (const transition of ['parallel', 'navigation', 'project-closed']) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const controller = new AbortController();
    discover = async () => { entered.resolve(); await resume.promise; };
    const pending = invoke('scan', [scan], undefined, 'doc-a', controller.signal);
    await entered.promise;
    discover = async () => {};
    if (transition === 'parallel') {
      assert.equal((await invoke('scan', [], undefined, 'doc-b')).body.result.success, true);
    } else if (transition === 'navigation') {
      controller.abort();
      assert.equal((await invoke('read-raw', [{ filePath: mdPath }], undefined, 'doc-next')).body.error?.code, 'PERMISSION_DENIED');
    } else setProjectActive(false);
    resume.resolve();
    const outcome = (await pending).body;
    if (transition === 'parallel') {
      assert.equal(outcome.result.success, true);
      assert.equal((await invoke('read-raw', [{ filePath: mdPath }], undefined, 'doc-b')).body.error?.code, 'PERMISSION_DENIED');
    } else assert.equal(outcome.error?.code, transition === 'navigation' ? 'ABORTED' : 'PERMISSION_DENIED', transition);
    setProjectActive(true);
  }
  await call('scan', scan);

  held = false;
  projectRead = () => { held = true; };
  assert.equal((await invoke('set-enabled', [toggle])).body.error.code, 'PRECONDITION_FAILED');
  held = false;
  projectRead = () => { holdGeneration += 2; };
  assert.equal((await invoke('set-enabled', [toggle])).body.error.code, 'PRECONDITION_FAILED');
  projectRead = () => { const release = beginAppSessionBoundary(); owner = { ...owner, ownerGeneration: 2 }; release(); };
  assert.equal((await invoke('set-enabled', [toggle])).body.error.code, 'owner_scope_changed');
  projectRead = () => {};
  assert.equal((await invoke('read-raw', [{ filePath: mdPath }])).body.error?.code, 'PERMISSION_DENIED');
  const dbRelative = path.relative(root, dbFile);
  assert.deepEqual(fileTree(root).filter(([file]) => file !== dbRelative),
    afterHold.filter(([file]) => file !== dbRelative));
  await call('scan', scan);
  setProjectActive(false);
  assert.equal((await invoke('read-raw', [{ filePath: mdPath }])).body.error?.code, 'PERMISSION_DENIED');
  setProjectActive(true);
  const prefs = path.join(profile, 'skillhub', 'activation-preferences.json');
  fs.mkdirSync(path.dirname(prefs), { recursive: true });
  fs.writeFileSync(prefs, '{"disabledPaths":[]}');
  const prefsLock = prefs + '.lock';
  for (const scenario of [
    { label: 'profile hold', code: 'PRECONDITION_FAILED', invalidate: () => { held = true; holdGeneration++; } },
    { label: 'hold generation changed', code: 'PRECONDITION_FAILED', invalidate: () => { holdGeneration += 2; } },
    { label: 'project revoked', code: 'PERMISSION_DENIED', invalidate: () => setProjectActive(false) },
    { label: 'request aborted', code: 'ABORTED', invalidate: controller => controller.abort() },
  ]) {
    const controller = new AbortController();
    let pendingToggle;
    try {
      await withCrossProcessLock(prefsLock, { label: 'fixture' }, async lock => {
        assert.equal(lock.held, true);
        const retried = Promise.withResolvers();
        const open = fs.promises.open;
        let attempts = 0;
        const stub = context.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
          if (file !== prefsLock || flags !== 'wx') return open(file, flags, ...args);
          const attempt = ++attempts;
          if (attempt > 1) retried.resolve('reopened lock');
          try { return await open(file, flags, ...args); }
          catch (error) {
            if (attempt === 1) scenario.invalidate(controller);
            throw error;
          }
        });
        try {
          pendingToggle = invoke('set-enabled', [toggle], undefined, 'doc-a', controller.signal);
          const result = await Promise.race([pendingToggle.then(({ body }) => body.error?.code), retried.promise]);
          assert.equal(result, scenario.code, scenario.label + ': exits while the lock is held without reopening it');
          assert.equal(attempts, 1, scenario.label);
          assert.equal(fs.readFileSync(prefs, 'utf8'), '{"disabledPaths":[]}');
        } finally { stub.mock.restore(); }
      });
    } finally {
      await pendingToggle;
      held = false;
      setProjectActive(true);
    }
  }
  assert.equal((await call('set-enabled', toggle)).cindyEnabled, false);
  assert.equal((await call('scan', scan)).skills.find(skill => skill.name === 'fixture').cindyEnabled, false);
  // Renew the same path's grant while an actual filesystem read is paused.
  await writeSnapshot(absolutePath, 'fixture', owner.dataOwnerId);
  for (const [channel, params] of [['get-folder-hash', selection], ['get-snapshot-diff', { ...selection, name: 'fixture' }], ['compare-published', selection]]) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const readdir = fs.promises.readdir;
    let paused = false;
    const stub = context.mock.method(fs.promises, 'readdir', async (dir, options) => {
      if (dir === absolutePath && !paused) { paused = true; entered.resolve(); await resume.promise; }
      return readdir(dir, options);
    });
    const pending = invoke(channel, [params]);
    try {
      await entered.promise;
      assert((await call('scan', scan)).skills.some(skill => skill.absolutePath === absolutePath));
    } finally { resume.resolve(); stub.mock.restore(); }
    assert.equal((await pending).body.error?.code, 'PRECONDITION_FAILED', channel + ' must reject the old read');
  }
  const privateToggle = { absolutePath: privateSkill.absolutePath, skillId: privateSkill.id, enabled: false };
  assert.equal((await invoke('set-enabled', [privateToggle])).body.error?.code, 'PRECONDITION_FAILED');
  held = true;
  const disabled = path.join(pluginDir, '.disabled');
  const privateRecordReads = [
    ['get-folder-hash', { absolutePath: privateSkill.absolutePath }],
    ['get-snapshot-diff', { absolutePath: privateSkill.absolutePath, name: 'private' }],
    ['compare-published', { absolutePath: privateSkill.absolutePath, skillId: privateSkill.id }],
  ];
  await writeSnapshot(privateSkill.absolutePath, 'private', owner.dataOwnerId); // Intentional fixture setup, before the hold fingerprint.
  const beforePluginReads = fileTree(root);
  assert.equal((await call(...privateRecordReads[0])).manifest[0].path, 'SKILL.md');
  assert.equal((await call(...privateRecordReads[1])).hasSnapshot, true);
  assert.equal((await call(...privateRecordReads[2])).status, 'different');
  assert.deepEqual(fileTree(root), beforePluginReads);

  for (const [channel, params] of privateRecordReads) {
    let checks = 0;
    afterPluginApprovalCheck = verified => {
      if (verified && ++checks === (channel === 'compare-published' ? 2 : 1)) fs.writeFileSync(disabled, '');
    };
    try {
      assert.equal((await invoke(channel, [params])).body.error?.code, 'PERMISSION_DENIED', channel + ' revocation during read');
    } finally { afterPluginApprovalCheck = () => {}; fs.rmSync(disabled, { force: true }); }
  }
  for (const reason of ['disabled plugin', 'pending plugin mutation', 'new approval revision']) {
    if (reason === 'disabled plugin') fs.writeFileSync(disabled, '');
    else if (reason === 'pending plugin mutation') await receipts.writePendingMutation(plugin.id, { kind: 'uninstall' });
    else await approve();
    assert(fs.existsSync(privateSkill.mdPath), 'the old approved snapshot still exists');
    const beforeRevokedReads = fileTree(root);
    for (const [channel, params] of [...privateRecordReads, ['read-raw', { filePath: privateSkill.mdPath }]]) {
      assert.equal((await invoke(channel, [params])).body.error?.code, 'PERMISSION_DENIED', channel + ' with ' + reason);
    }
    assert.deepEqual(fileTree(root), beforeRevokedReads);
    if (reason === 'disabled plugin') fs.unlinkSync(disabled);
    if (reason === 'pending plugin mutation') await receipts.clearPendingMutation(plugin.id);
  }
  const projection = path.join(project, '.agents', 'skills', 'private');
  fs.mkdirSync(path.dirname(projection), { recursive: true });
  fs.symlinkSync(privateSkill.absolutePath, projection, 'junction');
  const projectedReads = (dir, skillId) => [
    ['read-skill', { mdPath: path.join(dir, 'SKILL.md') }],
    ['read-raw', { filePath: path.join(dir, 'SKILL.md') }],
    ['read-sibling-file', { filePath: path.join(dir, 'SKILL.md') }],
    ['list-children', { dirPath: dir }],
    ['get-folder-hash', { absolutePath: dir }],
    ['get-snapshot-diff', { absolutePath: dir, name: 'private' }],
    ['compare-published', { absolutePath: dir, skillId }],
  ];
  async function requireUnapprovedProjection(listed, reason) {
    assert.equal(listed?.managedByPlugin, true, reason);
    const before = fileTree(root);
    for (const dir of [projection, listed.absolutePath]) {
      for (const [channel, params] of [...projectedReads(dir, listed.id),
        ['set-enabled', { absolutePath: dir, skillId: listed.id, enabled: false }]]) {
        const { body } = await invoke(channel, [params]);
        const pathRead = channel.startsWith('read-') || channel === 'list-children';
        assert.equal(body.error?.code, pathRead ? 'PERMISSION_DENIED' : 'PRECONDITION_FAILED', reason + ': ' + channel);
        if (pathRead) assert.match(body.error.message, /not granted by the latest Skill scan/, reason + ': no ordinary path grant');
      }
    }
    assert.deepEqual(fileTree(root), before, reason + ': read-only rejection');
  }
  const findProjection = result => result.skills.find(skill => skill.discoveredPath === projection);
  held = false;
  await requireUnapprovedProjection(findProjection(await call('scan', scan)), 'stale revision after fresh scan');
  const currentPrivate = (await call('scan', scan)).skills.find(skill => skill.name === 'private' && skill.scope === 'global');
  assert(currentPrivate && currentPrivate.absolutePath !== privateSkill.absolutePath);
  fs.unlinkSync(projection);
  fs.symlinkSync(currentPrivate.absolutePath, projection, 'junction');
  const projected = findProjection(await call('scan', scan));
  assert.equal(projected?.managedByPlugin, true);
  assert.equal(projected.absolutePath, currentPrivate.absolutePath);
  held = true;
  const beforeApprovedProjectionReads = fileTree(root);
  for (const dir of [projection, projected.absolutePath]) {
    for (const [channel, params] of projectedReads(dir, projected.id)) {
      const result = await call(channel, params);
      if (channel === 'compare-published') assert.equal(result.status, 'different');
      else assert.notEqual(result.success, false, channel);
    }
  }
  assert.deepEqual(fileTree(root), beforeApprovedProjectionReads);
  held = false;
  for (const reason of ['disable', 'replace approval']) {
    if (reason === 'disable') fs.writeFileSync(disabled, '');
    else await approve();
    for (const dir of [projection, projected.absolutePath]) {
      for (const [channel, params] of [...projectedReads(dir, projected.id),
        ['set-enabled', { absolutePath: dir, skillId: projected.id, enabled: false }]]) {
        assert.equal((await invoke(channel, [params])).body.error?.code, 'PERMISSION_DENIED', reason + ' without rescan: ' + channel);
      }
    }
    await requireUnapprovedProjection(findProjection(await call('scan', scan)), reason + ' after fresh scan');
    if (reason === 'disable') {
      fs.unlinkSync(disabled);
      assert.equal(findProjection(await call('scan', scan))?.absolutePath, projected.absolutePath);
    }
  }

  const usage = { name: 'fixture' };
  const diagnosis = 'get-usage-diagnosis-context';
  const summary = 'get-usage-summary';
  const run = (channel, signal) => invoke(channel, [usage], undefined, 'doc-a', signal);
  const checkSummary = ({ body }, label, count = 1, refreshing = false) => {
    assert.equal(body.result?.success, true, label);
    assert.equal(body.result.summary.totalUseCount, count, label);
    assert.equal(body.result.refreshing, refreshing, label);
  };
  const checkDiagnosis = ({ body }, label) => {
    assert.equal(body.result?.success, true, label);
    assert.equal(body.result.context.summary.totalUseCount, 1, label);
  };
  const resetIndex = () => {
    sqlite.exec('DELETE FROM migration_meta; DELETE FROM skill_usage_sources; DELETE FROM skill_usage_exposures');
    client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
    setCurrentDbClient(client, owner.dataOwnerId);
  };
  function gatedReads(count) {
    const stages = Array.from({ length: count }, () => ({ entered: Promise.withResolvers(), resume: Promise.withResolvers(), finished: Promise.withResolvers() }));
    let reads = 0;
    readTranscript = async (file, signal) => {
      assert.equal(file, transcript);
      const stage = stages[reads++];
      assert(stage, 'unexpected transcript read');
      stage.entered.resolve(signal);
      // Deliberately ignore abort until the test releases the read.
      try {
        await stage.resume.promise;
        if (stage.error) throw stage.error;
        return fs.readFileSync(file, 'utf8');
      } finally { stage.finished.resolve(); }
    };
    return { stages, reads: () => reads };
  }
  const firstRead = gatedReads(1);
  const firstSummary = run(summary);
  await firstRead.stages[0].entered.promise;
  try {
    checkSummary(await firstSummary, 'cold cache returns before indexing', 0, true);
    checkSummary(await run(summary), 'second summary shares the flight', 0, true);
    assert.equal(usageRefreshEvents, 0, 'completion is not emitted before indexing');
  } finally { firstRead.stages[0].resume.resolve(); }
  assert.deepEqual(await usageRefreshed.promise, owner);
  assert.equal(usageRefreshEvents, 1, 'the shared flight emits one completion');
  let discoveries = 0;
  // Make the transcript dirty. If the completed-run throttle fails, it is read again.
  fs.appendFileSync(transcript, '\n');
  readTranscript = async file => { discoveries++; return fs.promises.readFile(file, 'utf8'); };
  checkSummary(await run(summary), 'throttled warm summary');
  assert.equal(discoveries, 0, 'completed refresh consumes the 15 second window');
  held = true;
  const afterRefresh = fileTree(root);
  checkSummary(await run(summary), 'hold uses warm cache');
  assert.equal((await call(diagnosis, usage)).context.summary.totalUseCount, 1);
  assert.deepEqual(fileTree(root), afterRefresh);
  held = false;

  client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, owner.dataOwnerId);
  usageRefreshed = Promise.withResolvers();
  const { stages: [warmRead] } = gatedReads(1);
  try {
    checkSummary(await run(summary), 'warm cache returns before rereading transcripts', 1, true);
    await warmRead.entered.promise;
  } finally { warmRead.resume.resolve(); }
  assert.deepEqual(await usageRefreshed.promise, owner);

  for (const scenario of ['hold release', 'cancel one', 'cancel all', 'abandoned']) {
    resetIndex();
    const needsSecondRead = scenario !== 'cancel one';
    const { stages: [oldRead, newRead], reads } = gatedReads(needsSecondRead ? 2 : 1);
    const before = fileTree(root);
    const a = new AbortController();
    const b = new AbortController();
    const first = run(diagnosis, a.signal);
    let second;
    try {
      const oldSignal = await oldRead.entered.promise;
      if (scenario === 'hold release') {
        held = true;
        holdGeneration++;
        checkSummary(await run(summary), 'hold before release', 0);
        held = false;
        second = run(diagnosis);
      } else {
        if (scenario !== 'abandoned') second = run(diagnosis, b.signal);
        a.abort();
        assert.equal((await first).body.error?.code, 'ABORTED', 'A returns before transcript release');
        if (scenario === 'cancel all') {
          b.abort();
          assert.equal((await second).body.error?.code, 'ABORTED', 'B returns before transcript release');
          assert.deepEqual(fileTree(root), before, 'all cancelled before the first write');
          second = run(diagnosis);
        } else if (scenario === 'abandoned') {
          second = run(diagnosis);
        }
      }
      if (needsSecondRead) {
        // Keep the old read blocked until the fresh summary has completed.
        const outcome = await Promise.race([newRead.entered.promise.then(() => 'reading'), second.then(() => 'returned')]);
        assert.equal(outcome, 'reading', scenario + ': fresh summary reaches transcript before old read release');
        assert.equal(oldSignal?.aborted, true, scenario + ': old transcript receives abort');
        assert.deepEqual(fileTree(root), before, scenario + ': old refresh did not write');
        newRead.resume.resolve();
        checkDiagnosis(await second, scenario);
        const afterNew = fileTree(root);
        if (scenario === 'abandoned') oldRead.error = new Error('fixture late read rejection');
        oldRead.resume.resolve();
        await oldRead.finished.promise;
        await new Promise(setImmediate);
        assert.deepEqual(fileTree(root), afterNew, scenario + ': late read cannot append writes');
      } else {
        assert.equal(oldSignal?.aborted, false, 'cancel one: B keeps the shared read alive');
        oldRead.resume.resolve();
        checkDiagnosis(await second, scenario);
      }
      if (scenario === 'hold release') await first;
      assert.equal(reads(), needsSecondRead ? 2 : 1);
    } finally {
      oldRead.resume.resolve();
      newRead?.resume.resolve();
    }
  }
  // Once a write has been issued, retain the drain even if the DbClient changes.
  resetIndex();
  const writing = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  const writer = client.exec;
  const gatedWriter = context.mock.method(client, 'exec', async (sql, ...args) => {
    if (sql.includes('INSERT INTO migration_meta')) {
      writing.resolve();
      await finishWrite.promise;
    }
    return writer(sql, ...args);
  });
  readTranscript = file => fs.promises.readFile(file, 'utf8');
  const writingRequest = new AbortController();
  const interruptedWrite = run(diagnosis, writingRequest.signal);
  try {
    await writing.promise;
    writingRequest.abort();
    assert.equal((await interruptedWrite).body.error?.code, 'ABORTED');
    client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
    setCurrentDbClient(client, owner.dataOwnerId);
    usageRefreshed = Promise.withResolvers();
    const beforeRefreshEvents = usageRefreshEvents;
    const replacement = gatedReads(1);
    checkSummary(await run(summary), 'cached summary does not await the old write or drop its refresh', 0, true);
    checkSummary(await run(summary), 'second summary joins the replacement', 0, true);
    const nextQueries = context.mock.method(client, 'queryOne');
    const fresh = run(diagnosis);
    await new Promise(setImmediate);
    assert.equal(nextQueries.mock.callCount(), 0, 'fresh client waits for an entered SQLite write');
    assert.equal(replacement.reads(), 0);
    assert.equal(usageRefreshEvents, beforeRefreshEvents, 'do not notify on the old drain');
    finishWrite.resolve();
    const [reading] = replacement.stages;
    await reading.entered.promise;
    assert.equal(usageRefreshEvents, beforeRefreshEvents, 'do not notify until the replacement settles');
    reading.resume.resolve();
    checkDiagnosis(await fresh, 'fresh client after write drain');
    assert.deepEqual(await usageRefreshed.promise, owner);
    assert.equal(usageRefreshEvents, beforeRefreshEvents + 1);
    assert.equal(replacement.reads(), 1, 'summary and diagnosis share one replacement');
  } finally { finishWrite.resolve(); gatedWriter.mock.restore(); }

  // Revoke read grants during diagnosis refresh and during both aggregations.
  const assertWithheld = ({ body }, code, label) => {
    assert.equal(body.error?.code, code, label);
    assert.equal(body.result, undefined, label + ': no derived data');
  };
  const activePrivate = (await call('scan', scan)).skills.find(skill => skill.name === 'private' && skill.scope === 'global');
  resetIndex();
  const { stages: [reading] } = gatedReads(1);
  const pending = invoke(diagnosis, [{ name: 'fixture', mdPath }]);
  try {
    await reading.entered.promise;
    setProjectActive(false);
    reading.resume.resolve();
    assertWithheld(await pending, 'PERMISSION_DENIED', 'diagnosis: project revoked during refresh');
  } finally { reading.resume.resolve(); setProjectActive(true); }
  for (const channel of [summary, diagnosis]) {
    held = true;
    const originalQuery = client.query;
    const stub = context.mock.method(client, 'query', async (sql, params) => {
      const rows = await originalQuery(sql, params);
      if (sql.includes('WITH filtered AS MATERIALIZED')) fs.writeFileSync(disabled, '');
      return rows;
    });
    try {
      assertWithheld(await invoke(channel, [{ name: 'private', mdPath: activePrivate.mdPath }]),
        'PERMISSION_DENIED', channel + ': plugin revoked during aggregation');
    } finally { stub.mock.restore(); fs.rmSync(disabled, { force: true }); held = false; }
  }
  held = true;
  const originalQuery = client.query;
  const rescan = context.mock.method(client, 'query', async (sql, params) => {
    const rows = await originalQuery(sql, params);
    if (sql.includes('WITH filtered AS MATERIALIZED')) await call('scan', scan);
    return rows;
  });
  try {
    assertWithheld(await invoke(summary, [{ ...usage, mdPath }]), 'PRECONDITION_FAILED', 'summary cannot adopt a new scan');
  } finally { rescan.mock.restore(); held = false; }

  const firstOwnerId = owner.dataOwnerId;
  resetIndex();
  const beforeSwitchEvents = usageRefreshEvents;
  const beforeSwitchFiles = fileTree(root);
  const { stages: [oldOwnerRead] } = gatedReads(1);
  try {
    checkSummary(await run(summary), 'old owner can read cached summary', 0, true);
    const oldOwnerSignal = await oldOwnerRead.entered.promise;
    const release = beginAppSessionBoundary();
    owner = { dataOwnerId: 'fixture-owner-b', ownerGeneration: 3 };
    release();
    assert.equal(oldOwnerSignal.aborted, true);
  } finally { oldOwnerRead.resume.resolve(); }
  await oldOwnerRead.finished.promise;
  await new Promise(setImmediate);
  assert.equal(usageRefreshEvents, beforeSwitchEvents, 'an old owner refresh cannot notify the new owner');
  assert.deepEqual(fileTree(root), beforeSwitchFiles, 'the old owner flight did not write');
  assertWithheld(await invoke('read-raw', [{ filePath: mdPath }]), 'PERMISSION_DENIED', 'old document after owner switch');
  const other = pluginFixture(owner.dataOwnerId, 'Second owner approved body');
  await other.approve();
  manager = other.manager;
  const foreignOrdinary = ownerScopedPath(profile, firstOwnerId, 'local-skills', 'foreign-ordinary');
  fs.mkdirSync(foreignOrdinary, { recursive: true });
  fs.copyFileSync(mdPath, path.join(foreignOrdinary, 'SKILL.md'));
  const foreignLink = path.join(path.dirname(projection), 'foreign-ordinary');
  fs.symlinkSync(foreignOrdinary, foreignLink, 'junction');
  const reverseAlias = ownerScopedPath(profile, firstOwnerId, '.agents', 'skills', 'foreign-alias');
  fs.mkdirSync(path.dirname(reverseAlias), { recursive: true });
  fs.symlinkSync(absolutePath, reverseAlias, 'junction');
  const currentOwnerRoot = ownerScopedPath(profile, owner.dataOwnerId);
  const namespace = path.dirname(currentOwnerRoot);
  const alternateNamespace = path.join(profile, 'OWNERS');
  const caseInsensitive = fs.existsSync(alternateNamespace);
  const independentSkill = path.join(alternateNamespace, '.agents', 'skills', 'case-distinct');
  if (!caseInsensitive) {
    fs.mkdirSync(independentSkill, { recursive: true });
    fs.copyFileSync(mdPath, path.join(independentSkill, 'SKILL.md'));
    fs.symlinkSync(independentSkill, path.join(path.dirname(projection), 'case-distinct'), 'junction');
  }
  const linkedOwnerRoot = ownerScopedPath(profile, 'fixture-owner-link');
  fs.symlinkSync(currentOwnerRoot, linkedOwnerRoot, 'junction');
  const nextListing = await call('scan', scan);
  const currentPlugin = nextListing.skills.find(skill => skill.name === 'private');
  assert(currentPlugin && currentPlugin.absolutePath.startsWith(ownerScopedPath(profile, owner.dataOwnerId)));
  assert.match((await call('read-skill', { mdPath: currentPlugin.mdPath })).content, /Second owner approved body/);
  assert.match((await call('read-skill', { mdPath })).content, /Fixture body/);
  const beforeForbidden = fileTree(root);
  for (const dir of [projection, activePrivate.absolutePath, foreignLink, foreignOrdinary]) {
    for (const [channel, params] of [...projectedReads(dir, projected.id), ['set-enabled', { absolutePath: dir, enabled: false }]]) {
      const expected = channel.startsWith('read-') || channel === 'list-children' ? 'PERMISSION_DENIED' : 'PRECONDITION_FAILED';
      assertWithheld(await invoke(channel, [params]), expected, 'foreign owner: ' + channel);
    }
  }
  assertWithheld(await invoke('read-raw', [{ filePath: path.join(reverseAlias, 'SKILL.md') }]),
    'PERMISSION_DENIED', 'lexical foreign alias cannot reuse legal physical grant');
  const pluginPathFromOwner = path.relative(currentOwnerRoot, currentPlugin.mdPath);
  assertWithheld(await invoke('read-raw', [{ filePath: path.join(linkedOwnerRoot, pluginPathFromOwner) }]),
    'PERMISSION_DENIED', 'another owner directory link cannot borrow the current owner identity');
  const sameInode = (a, b) => {
    const first = fs.lstatSync(a, { bigint: true });
    const second = fs.lstatSync(b, { bigint: true });
    assert.deepEqual([first.dev, first.ino], [second.dev, second.ino]);
  };
  if (caseInsensitive) {
    sameInode(namespace, alternateNamespace);
    const upperKey = path.basename(currentOwnerRoot).toUpperCase();
    for (const root of [namespace, alternateNamespace]) {
      const upperOwner = path.join(root, upperKey);
      sameInode(currentOwnerRoot, upperOwner);
      const result = await invoke('read-raw', [{ filePath: path.join(upperOwner, pluginPathFromOwner) }]);
      assert.equal(result.body.ok, true, 'equivalent owner casing keeps the approved read: ' + result.body.error?.code);
      assert.match(result.body.result.content, /Second owner approved body/);
    }
    const upperReverse = path.join(alternateNamespace, path.relative(namespace, reverseAlias), 'SKILL.md');
    assert.equal(fs.realpathSync.native(upperReverse), fs.realpathSync.native(mdPath));
    assertWithheld(await invoke('read-raw', [{ filePath: upperReverse }]),
      'PERMISSION_DENIED', 'equivalent namespace casing preserves foreign alias refusal');
    context.diagnostic('case-insensitive volume: equivalent owner identities accepted and foreign reverse alias refused');
  } else {
    const lower = fs.lstatSync(namespace, { bigint: true });
    const upper = fs.lstatSync(alternateNamespace, { bigint: true });
    assert.notDeepEqual([lower.dev, lower.ino], [upper.dev, upper.ino]);
    assert.match((await call('read-raw', { filePath: path.join(independentSkill, 'SKILL.md') })).content, /Fixture body/);
    context.diagnostic('case-sensitive volume: independent OWNERS directory remains ordinary');
  }
  assert(!nextListing.skills.some(skill => skill.absolutePath.startsWith(ownerScopedPath(profile, firstOwnerId))), 'foreign Skills excluded from scan result');
  assert.deepEqual(fileTree(root), beforeForbidden);
  const beforeIoFault = fileTree(root);
  const nativeRealpath = fs.realpathSync.native;
  let injectIoFault = true;
  const ioFault = context.mock.method(fs.realpathSync, 'native', (source, ...options) => {
    if (injectIoFault && source === mdPath) throw Object.assign(new Error('fixture realpath I/O failure'), { code: 'EIO' });
    return nativeRealpath(source, ...options);
  });
  try {
    const listingWithIoFault = await call('scan', scan);
    assert.equal(listingWithIoFault.success, true);
    assert.equal(listingWithIoFault.skills.some(skill => skill.absolutePath === absolutePath), false,
      'scan with EIO must withhold unverifiable Skill metadata');
    assert(listingWithIoFault.skills.some(skill => skill.absolutePath === currentPlugin.absolutePath), 'approved Skill still listed');
    injectIoFault = false;
    assertWithheld(await invoke('read-raw', [{ filePath: mdPath }]), 'PERMISSION_DENIED', 'EIO scan did not grant file reads');
    assertWithheld(await invoke('get-folder-hash', [selection]), 'PRECONDITION_FAILED', 'EIO scan did not grant records');
    assert.match((await call('read-raw', { filePath: currentPlugin.mdPath })).content, /Second owner approved body/);
    await call('scan', scan);
    // Let initial path matching succeed, then fail the owner recheck of the existing grant.
    projectRead = () => { injectIoFault = true; };
    assertWithheld(await invoke('read-raw', [{ filePath: mdPath }]), 'PERMISSION_DENIED', 'EIO revokes an existing read for this request');
    assertWithheld(await invoke('get-folder-hash', [selection]), 'PERMISSION_DENIED', 'EIO also rejects reads through a Skill record');
  } finally {
    projectRead = () => {};
    ioFault.mock.restore();
  }
  assert.deepEqual(fileTree(root), beforeIoFault);
  held = true;
  assert.equal((await invoke('reconcile-mine-registry', [{ items: [] }])).body.error.code, 'PRECONDITION_FAILED');
  assert.equal((await invoke('write-file', [{ filePath: mdPath, content: '' }])).body.error.code, 'PRECONDITION_FAILED');
  assert.equal((await invoke('rename-local', [{ ...selection, newName: 'other' }])).body.error.code, 'PRECONDITION_FAILED');
  assert.equal((await call('sync', { slugs: ['fixture'] })).availableUninstalledCount, 1);
  assert.deepEqual([...exercised].sort(), fixtureEntries.map(entry => entry.channel));
  assert.deepEqual(logs.filter(event => event.outcome === 'result_mismatch'), []);
});

test('the SkillHub Host entry resolves its production source graph without Electron', async () => {
  const { metafile } = await build({ entryPoints: [fileURLToPath(new URL('./skillhub.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', write: false, metafile: true,
    plugins: [{ name: 'inspect-workspace-imports', setup(builder) {
      builder.onResolve({ filter: /^[^./]/ }, ({ path: spec }) =>
        path.isAbsolute(spec) || spec.startsWith('@cindy/') ? undefined : { path: spec, external: true });
    } }] });
  const imports = Object.values(metafile.inputs).flatMap(input => input.imports.map(item => item.path));
  assert(imports.some(spec => spec.endsWith('/skillhub/scanner.ts')));
  assert.deepEqual(imports.filter(spec => /^(?:electron|electron-store)(?:\/|$)/.test(spec)), []);
});
