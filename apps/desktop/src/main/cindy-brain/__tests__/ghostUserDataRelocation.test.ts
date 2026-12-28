import { PluginRetirement } from '../pluginRetirement.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ghostInstallApprovalToken, type GhostManifest } from '../../../shared/ghost.js';
import type { GhostCardDb } from '../cardStoreDb.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { createPluginTaskStore } from '../../maker-ipc/pluginTaskStore.js';
import { createPluginTaskService } from '../../maker-ipc/pluginTaskService.js';
import { LayoutStore } from '../../layout/LayoutStore.js';
import { createDefaultLayout, walkPanes } from '../../../shared/layoutTree.js';
import { GhostManager } from '../GhostManager.js';
import { createGhostInstallReceipt, GhostInstallReceiptStore, hashApprovedSkillContent, isValidGhostSourceStateArchiveId } from '../ghostInstallReceipt.js';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess.js';
import { relocateGhostUserDataResources, type GhostUserDataRelocationResources } from '../ghostUserDataRelocation.js';
import { createMailDraftRecordStore, type MailDraftRecordDocument } from '../mailRecordStore.js';
import { createToolResultRetention } from '../toolResultRetention.js';
import {
  connectPluginImBinding, readPluginImBindings, relocatePluginImBindings, updatePluginImBinding,
} from '../../im/shared/pluginImConnectionStoreCore.js';
import * as runtimePreferences from '../../maker-host/runtime-plugin-settings.js';
import { withGhostOauthMutationLock } from '../ghostOauthMutationLock.js';
import { ghostUninstallPackageOptions, runGhostUninstallInApprovalLock } from '../ghostUninstallCore.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';

const scope = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => scope.dir } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(scope.dir, ...parts),
  activeOwnerScopeKey: () => scope.dir,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../ownerContext.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../ownerContext.js')>(),
  ownerScopedPath: (...parts: string[]) => path.join(scope.dir, ...parts),
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

const cindy = await import('../cindyPrefsStore.js');
const errand = await import('../pluginTaskPrefsStore.js');
const pick = await import('../pickGrantsStore.js');
const workdir = await import('../ghostWorkdirPrefs.js');
const unread = await import('../ghostUnreadStore.js');
const cards = await import('../cardStoreDb.js');
const schema = await import('../../localDb/schema.js');
let rawDb: Database.Database | undefined;
let db: GhostCardDb;
let root: string;
let receipts: GhostInstallReceiptStore;
let layout: LayoutStore;
let resources: GhostUserDataRelocationResources;
let tasks: ReturnType<typeof createPluginTaskStore>;
const from = 'helper';
const to = '_ns__acme__helper';
const manifest = {
  schemaVersion: 2, id: from, name: 'Helper', version: '1.0.0',
  kind: 'chip', entry: 'main.js', slots: ['tool'],
  tools: [{ name: 'do_thing', description: 'do' }],
} as GhostManifest;
const mutateSnapshot: NonNullable<ConstructorParameters<typeof GhostInstallReceiptStore>[1]> = async ({ parentDir, ...request }) => {
  await runGhostSnapshotWorkerRequest(request, parentDir);
};

beforeEach(() => {
  scope.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relocation-')));
  root = path.join(scope.dir, 'ghosts');
  rawDb = undefined;
  const noOp = async () => {};
  resources = {
    userDataPath: (...parts) => path.join(scope.dir, ...parts),
    assertCurrent: () => {},
    secrets: noOp, libraryBinding: noOp, libraryMeta: noOp,
    imBindings: (source, destination) => {
      const restore = isValidGhostSourceStateArchiveId(source);
      return relocatePluginImBindings(restore ? destination : source, restore ? source : destination, restore, resources.assertCurrent);
    },
    tasks: noOp,
    cindyPreferences: cindy.relocateGhostCindyPrefs,
    companionPayloadPreferences: (source, destination) => {
      const restore = isValidGhostSourceStateArchiveId(source);
      return runtimePreferences.relocateCompanionPayloadPlugins(
        restore ? destination : source, restore ? source : destination, restore, resources.assertCurrent,
      );
    },
    errandPreferences: errand.relocateGhostErrandPrefs,
    pickedDirectories: pick.relocateGhostPickedDirs,
    workdirPreferences: workdir.relocateGhostWorkdirPrefs,
    media: noOp,
    cards: noOp,
    unread: unread.relocateGhostUnread,
    recommendations: noOp,
    recentUsage: noOp,
  };
});

function createTaskFixture() {
  rawDb = new Database(':memory:');
  db = drizzle(rawDb, { schema });
  rawDb.exec(`CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT,
    operation TEXT, target_id TEXT, request_key TEXT, fingerprint TEXT, payload TEXT,
    revision INTEGER, created_at INTEGER, UNIQUE(plugin_id, operation, target_id, request_key))`);
  tasks = createPluginTaskStore({ drizzle: db } as unknown as DbClient);
  resources.tasks = (source, destination) => tasks.relocatePlugin(source, destination);
  return rawDb;
}

async function seedSourceResources() {
  createTaskFixture().exec(fs.readFileSync(path.resolve(__dirname, '../../../../drizzle/0072_first_lightspeed.sql'), 'utf8'));
  resources.cards = (source, destination) => cards.reassignGhostCards(source, destination, db);
  receipts = new GhostInstallReceiptStore(() => path.join(scope.dir, 'ghosts-install-state'), mutateSnapshot);
  layout = new LayoutStore({ getFilePath: () => path.join(scope.dir, 'layout.json') });
  const initial = createDefaultLayout();
  if (initial.content.type !== 'split') throw new Error('expected default split');
  for (const child of initial.content.children) child.fraction = 0.4;
  initial.content.children.push({ fraction: 0.2, node: { type: 'pane', id: 'org-placement', panelKind: 'ghost:helper' } });
  expect(layout.setLayout(initial)).toMatchObject({ persisted: true });
  fs.mkdirSync(path.join(root, from), { recursive: true });
  fs.writeFileSync(path.join(root, from, 'ghost.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, from, 'main.js'), 'void 0;');
  await receipts.write(createGhostInstallReceipt({
    manifest, localeResources: {}, enabled: true,
    trust: { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false },
    skillContentSha256: await hashApprovedSkillContent(manifest, path.join(root, from)),
  }), { skillSourceDir: path.join(root, from) });
  fs.mkdirSync(path.join(scope.dir, 'ghost-kv'));
  fs.writeFileSync(path.join(scope.dir, 'ghost-kv', from + '.json'), JSON.stringify({ private: 'org' }));
  fs.mkdirSync(path.join(scope.dir, 'ghost-mail-records'));
  fs.writeFileSync(path.join(scope.dir, 'ghost-mail-records', from + '.json'), JSON.stringify({ version: 1, migratedFromKv: true, legacyKvCleaned: true, records: {} }));
  fs.mkdirSync(path.join(scope.dir, 'ghost-handoff', from, 'copy'), { recursive: true });
  cindy.writeGhostCindyInflightLimit(from, 3);
  errand.writePluginTaskConfig(from, { permissionMode: 'auto', workingDir: '/org-workspace' });
  errand.writeGhostErrandSessionId(from, 'org-session');
  errand.writeGhostErrandSessionId(from, 'org-keyed-session', 'draft');
  pick.recordGhostPickedDir(from, '/org-picked');
  workdir.setGhostDisabledForWorkdir('/project', from, true);
  unread.markGhostUnread(from, 'org activity', 100);
  await cards.upsertGhostCard({
    callId: 'org-card', ghostId: from, sessionId: 'org-session', html: '<p>org</p>',
    height: 240, v: 1, updatedAt: 1,
  }, db);
}

afterEach(() => { rawDb?.close(); fs.rmSync(scope.dir, { recursive: true, force: true }); });

it('installs a same-name root without changing legacy data or UI references', async () => {
  await seedSourceResources();
  const archive = vi.fn();
  const manager = new GhostManager({ getRootDir: () => root, onArchiveSourceState: archive });
  expect(await manager.commitPendingNamespace(from, 'acme', 'market-organization')).toEqual({ ok: true });
  const receiptBefore = fs.readFileSync(path.join(scope.dir, 'ghosts-install-state', from + '.json'), 'utf8');
  const packageFile = await writeTestCindyPackage(path.join(scope.dir, 'root.cindy'), manifest, { 'main.js': 'void 1;' });
  expect(await manager.install(packageFile)).toMatchObject({ ghost: { namespace: null, dir: path.join(root, '_ns', '_root', from) } });
  expect(archive).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(scope.dir, 'ghosts-install-state', from + '.json'), 'utf8')).toBe(receiptBefore);
  expect(fs.readFileSync(path.join(scope.dir, 'ghost-kv', from + '.json'), 'utf8')).toBe(JSON.stringify({ private: 'org' }));
  expect(fs.existsSync(path.join(scope.dir, 'ghost-kv', '_root__' + from + '.json'))).toBe(false);
  expect(cindy.readGhostCindyInflightLimit(from)).toBe(3);
  expect(errand.readPluginTaskConfig(from)).toMatchObject({ permissionMode: 'auto', workingDir: '/org-workspace' });
  expect(errand.readGhostErrandSessionId(from, 'draft')).toBe('org-keyed-session');
  expect(unread.readGhostUnread(from)).toMatchObject({ summary: 'org activity', at: 100 });
  expect(await cards.getGhostCard('org-card', db)).toMatchObject({ ghostId: from });
  expect(walkPanes(layout.getLayout())).toContainEqual({ type: 'pane', id: 'org-placement', panelKind: 'ghost:helper' });
});

it('archives and restores source-owned data without changing logical UI placement', async () => {
  await seedSourceResources();
  const archive = '_ns__cindy-archive-test__helper';
  const task = { id: 'task', pluginId: from, operation: 'create' as const, targetId: '',
    requestKey: 'create', fingerprint: 'hash', payload: '{"title":"keep"}', revision: 0, createdAt: 1 };
  const run = { ...task, id: 'run', operation: 'send' as const, targetId: task.id, requestKey: 'send', payload: '{"status":"completed"}' };
  await tasks.insert(task);
  await tasks.insert(run);
  await tasks.insert({ ...task, id: 'other', pluginId: to });
  await relocateGhostUserDataResources(from, archive, resources);
  expect(fs.existsSync(path.join(scope.dir, 'ghost-handoff', archive, 'copy'))).toBe(true);
  expect(fs.existsSync(path.join(scope.dir, 'ghost-handoff', from))).toBe(false);
  expect(fs.existsSync(path.join(scope.dir, 'ghost-mail-records', archive + '.json'))).toBe(true);
  expect(fs.existsSync(path.join(scope.dir, 'ghost-mail-records', from + '.json'))).toBe(false);
  expect(await tasks.find(from, 'create', '', task.requestKey)).toBeUndefined();
  expect(await tasks.get(task.id)).toEqual({ ...task, pluginId: archive, revision: 1 });
  expect(await tasks.get(run.id)).toEqual({ ...run, pluginId: archive, revision: 1 });
  expect(await tasks.get('other')).toEqual({ ...task, id: 'other', pluginId: to });
  await expect(tasks.save(task)).rejects.toThrow('revision conflict');
  await relocateGhostUserDataResources(from, archive, resources);
  expect((await tasks.get(task.id))?.revision).toBe(1);
  expect(errand.readGhostErrandSessionId(from)).toBeNull();
  expect(await cards.getGhostCard('org-card', db)).toMatchObject({ ghostId: archive });
  expect(unread.readGhostUnread(from)).toBeNull();
  expect(unread.readGhostUnread(archive)).toMatchObject({ summary: 'org activity', at: 100 });
  expect(walkPanes(layout.getLayout())).toContainEqual({ type: 'pane', id: 'org-placement', panelKind: 'ghost:helper' });
  await relocateGhostUserDataResources(archive, from, resources);
  expect(await tasks.get(task.id)).toEqual({ ...task, revision: 2 });
  expect(await tasks.get(run.id)).toEqual({ ...run, revision: 2 });
  expect(errand.readGhostErrandSessionId(from, 'draft')).toBe('org-keyed-session');
  expect(await cards.getGhostCard('org-card', db)).toMatchObject({ ghostId: from });
  expect(unread.readGhostUnread(from)).toMatchObject({ summary: 'org activity', at: 100 });
  expect(fs.existsSync(path.join(scope.dir, 'ghost-mail-records', from + '.json'))).toBe(true);
  expect(fs.existsSync(path.join(scope.dir, 'ghost-mail-records', archive + '.json'))).toBe(false);
});

it.each([true, false])('archives and restores mail records and their backup (primary present: %s)', async hasPrimary => {
  const archive = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__helper';
  const directory = resources.userDataPath('ghost-mail-records');
  const primary = (part: string) => path.join(directory, part + '.json');
  const backup = (part: string) => primary(part) + '.bak';
  const key = '60000000-0000-4000-8000-000000000001';
  const backupDocument: MailDraftRecordDocument = {
    version: 1, migratedFromKv: true, legacyKvCleaned: true,
    records: { [key]: { account: 'account', draftId: 'draft', callId: 'call', state: 'sent', continuePending: true } },
  };
  const primaryDocument = { ...backupDocument, records: {} };
  const store = createMailDraftRecordStore({ getRootDir: () => directory });
  fs.mkdirSync(directory, { recursive: true });
  if (hasPrimary) store.write(from, primaryDocument);
  fs.writeFileSync(backup(from), JSON.stringify(backupDocument));

  const expectRelocated = (source: string, destination: string) => {
    expect(store.readStrict(source)).toBeNull();
    expect(fs.existsSync(backup(source))).toBe(false);
    expect(fs.existsSync(primary(destination))).toBe(hasPrimary);
    expect(JSON.parse(fs.readFileSync(backup(destination), 'utf8'))).toEqual(backupDocument);
    expect(store.readStrict(destination)).toEqual(hasPrimary ? primaryDocument : backupDocument);
  };

  await relocateGhostUserDataResources(from, archive, resources);
  expectRelocated(from, archive);
  await relocateGhostUserDataResources(from, archive, resources);
  expectRelocated(from, archive);
  await relocateGhostUserDataResources(archive, from, resources);
  expectRelocated(archive, from);
});

it('keeps companion grants and IM bindings on same-source updates and restores only the original source on rollback', async () => {
  await seedSourceResources();
  const archive = 'arch_' + 'a'.repeat(32);
  const relocate = vi.fn((source: string, destination: string) =>
    relocateGhostUserDataResources(source, destination, resources));
  const manager = new GhostManager({ getRootDir: () => root, onArchiveSourceState: relocate });
  await manager.commitPendingNamespace(from, 'acme', 'market-organization');
  await runtimePreferences.setCompanionPayloadPlugin('buddy', from, true, () => {});
  await runtimePreferences.setCompanionPayloadPlugin('buddy', 'other-plugin', true, () => {});
  const readGrant = () => runtimePreferences.readCompanionPayloadGrants('buddy')[from];
  const readDelegationGrant = () => runtimePreferences.readCompanionPayloadGrants('buddy', 'delegations')[from];
  expect(readDelegationGrant()).toBeUndefined();
  await runtimePreferences.setCompanionPayloadPlugin('buddy', from, true, () => {}, 'delegations');
  const originalGrant = readGrant();
  const originalDelegationGrant = readDelegationGrant();
  expect(originalDelegationGrant).toBeDefined();
  expect(originalDelegationGrant).not.toBe(originalGrant);
  const otherGrant = runtimePreferences.readCompanionPayloadGrants('buddy')['other-plugin'];
  expect(originalGrant).toBeDefined();
  const imInput = { channel: 'plugin', pluginId: from, botId: 'buddy',
    ownerSenderId: 'fixture-sender', ownerRouteKey: 'fixture-dm' } as const;
  const binding = await connectPluginImBinding(imInput, 'Helper');
  const otherBinding = await connectPluginImBinding({ ...imInput, pluginId: 'other-plugin' }, 'Other');
  const secondBot = await connectPluginImBinding({ ...imInput, botId: 'next-buddy' }, 'Helper');
  const lane = { botId: 'buddy', target: 'channel', chatType: 'direct', isOwnerLane: true,
    routeKey: imInput.ownerRouteKey, title: 'Fixture DM', sessionId: 'original-im-task', revision: 1 } as const;
  await updatePluginImBinding(binding, current => { current.lanes.push(lane); }, () => {});
  const originalBinding = { ...binding, lanes: [lane] };
  const readBindings = () => readPluginImBindings().filter(entry => entry.pluginId === from);
  const expectedInstalledApproval = () =>
    ghostInstallApprovalToken(manager.list().find(ghost => ghost.manifest.id === from)?.approval);
  const packageFile = await writeTestCindyPackage(path.join(scope.dir, 'same.cindy'), { ...manifest, version: '1.1.0' });
  expect(await manager.update(packageFile, { namespace: 'acme', expectedInstalledApproval: expectedInstalledApproval() }))
    .toMatchObject({ ghost: { manifest: { version: '1.1.0' } } });
  expect(relocate).not.toHaveBeenCalled();
  expect(readGrant()).toBe(originalGrant);
  expect(readDelegationGrant()).toBe(originalDelegationGrant);
  expect(readBindings()).toEqual([originalBinding, secondBot]);

  const retained = createToolResultRetention();
  const token = 'a'.repeat(16);
  retained.put(token, { sessionId: 'canonical', toolUseId: '', file: path.join(scope.dir, 'original.txt'),
    point: 'will-model-request', chars: 1 });
  const alias = retained.bindCompanionReader(token, {
    pluginId: from, grant: originalGrant, isCurrent: async () => readGrant() === originalGrant,
  })!;
  const replacement = await writeTestCindyPackage(path.join(scope.dir, 'replacement.cindy'), { ...manifest, version: '2.0.0' });
  const failure = await manager.update(replacement, { namespace: 'acme', sourceStateArchiveId: archive,
    expectedInstalledApproval: expectedInstalledApproval(), beforePackageCommit: () => {
      expect(readGrant()).toBeUndefined();
      expect(readDelegationGrant()).toBeUndefined();
      expect(readPluginImBindings()).toEqual([otherBinding]);
      throw new Error('update failed before commit');
    } });
  expect(failure).toMatchObject({ rejection: { reason: 'update failed before commit' } });
  expect(relocate.mock.calls).toEqual([[from, archive], [archive, from]]);
  expect(manager.list().find(ghost => ghost.manifest.id === from)?.manifest.version).toBe('1.1.0');
  const restoredGrant = readGrant();
  expect(restoredGrant).toBeDefined();
  expect(restoredGrant).not.toBe(originalGrant);
  expect(readDelegationGrant()).toBeDefined();
  expect(readDelegationGrant()).not.toBe(originalDelegationGrant);
  expect(await retained.companionReader(alias)?.isCurrent()).toBe(false);
  expect(readBindings()).toEqual([
    { ...originalBinding, generation: expect.any(String) },
    { ...secondBot, generation: expect.any(String) },
  ]);
  expect(readBindings()[0]?.generation).not.toBe(binding.generation);
  expect(readBindings()[1]?.generation).not.toBe(secondBot.generation);
  await expect(updatePluginImBinding(binding, vi.fn(), () => {})).rejects.toThrow('IM_BINDING_REQUIRED');

  expect(await manager.update(replacement, { namespace: 'acme', sourceStateArchiveId: archive,
    expectedInstalledApproval: expectedInstalledApproval() })).toMatchObject({ ghost: { manifest: { version: '2.0.0' } } });
  expect(readGrant()).toBeUndefined();
  expect(readDelegationGrant()).toBeUndefined();
  expect(runtimePreferences.readCompanionPayloadGrants('buddy')['other-plugin']).toBe(otherGrant);
  await relocateGhostUserDataResources(from, archive, resources);
  expect(readPluginImBindings()).toEqual([otherBinding]);
});

it('keeps task and IM binding ownership isolated after partial archival and restores it through inverse replay', async () => {
  await seedSourceResources();
  const archive = 'arch_' + 'b'.repeat(32);
  const binding = await connectPluginImBinding({ channel: 'plugin', pluginId: from, botId: 'buddy' }, 'Helper');
  await tasks.insert({ id: 'task', pluginId: from, operation: 'create', targetId: '',
    requestKey: 'key', fingerprint: 'hash', payload: '{}', revision: 0, createdAt: 1 });
  await expect(relocateGhostUserDataResources(from, archive, {
    ...resources, secrets: () => { throw new Error('archive interrupted'); },
  })).rejects.toThrow('archive interrupted');
  expect((await tasks.get('task'))?.pluginId).toBe(archive);
  expect(readPluginImBindings()).toEqual([]);
  await relocateGhostUserDataResources(archive, from, resources);
  expect(await tasks.get('task')).toMatchObject({ pluginId: from, revision: 2 });
  expect(readPluginImBindings()).toEqual([{ ...binding, generation: expect.any(String) }]);
  const revived = readPluginImBindings()[0]!;
  expect(revived.generation).not.toBe(binding.generation);
  await relocateGhostUserDataResources(archive, from, resources);
  expect(readPluginImBindings()).toEqual([revived]);
});

it('completes source replacement and another plugin uninstall without reversing mutation queues', async () => {
  await seedSourceResources();
  const archive = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__helper';
  const service = createPluginTaskService({
    store: tasks, assertCurrent: () => {}, assertAuthorized: vi.fn(), readPermissionMode: vi.fn(),
    readModelPreference: vi.fn(), resolveRoute: vi.fn(), createSession: vi.fn(), readSession: vi.fn(), readLiveSession: vi.fn(),
    dispatch: vi.fn(), inspect: vi.fn(), cancel: vi.fn(),
  });
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const manager = new GhostManager({ getRootDir: () => root,
    onUninstallSourceState: (id, context) => withGhostOauthMutationLock(scope.dir, id, path.join(scope.dir, `${id}.oauth.lock`), async () => context.assertCurrent()),
    onArchiveSourceState: async (source, destination) => {
    entered(); await gate; await service.relocatePlugin(source, destination);
  } });
  await manager.commitPendingNamespace(from, 'acme', 'market-organization');
  await manager.install(await writeTestCindyPackage(path.join(scope.dir, 'other.cindy'), { ...manifest, id: 'other' }));
  await tasks.insert({ id: 'task', pluginId: from, operation: 'create', targetId: '',
    requestKey: 'key', fingerprint: 'hash', payload: '{}', revision: 0, createdAt: 1 });
  const packageFile = await writeTestCindyPackage(path.join(scope.dir, 'update.cindy'), { ...manifest, version: '2.0.0' });
  const updating = manager.update(packageFile, { namespace: 'acme', sourceStateArchiveId: archive,
    expectedInstalledApproval: ghostInstallApprovalToken(manager.list().find(ghost => ghost.manifest.id === from)?.approval) });
  await started;
  const source = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const uninstall = source.indexOf('async function uninstallGhostAndCleanupLocked(');
  const start = source.indexOf('    let packageRemoved = false;', uninstall);
  const cleanup = source.indexOf("      reportRemoval?.({ kind: 'uninstall' });", start);
  const cleanupStart = source.lastIndexOf('    try {', cleanup);
  const cleanupEnd = source.indexOf('      try {\n        await getGhostLibrarySlot().disposeGhost(storagePart);', cleanup);
  expect(uninstall).toBeGreaterThan(0);
  expect(start).toBeGreaterThan(uninstall);
  expect(cleanupStart).toBeGreaterThan(start);
  expect(cleanup).toBeGreaterThan(cleanupStart);
  expect(cleanupEnd).toBeGreaterThan(cleanup);
  const code = ts.transpileModule(`return (async () => {
    let releaseSync, releaseAdmission;
    try {
    ${source.slice(start, cleanupStart)}
    ${source.slice(cleanup, cleanupEnd)}
    if (removalFailure) throw removalFailure.error;
    } finally { releaseAdmission?.(); releaseSync?.(); }
  })();`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const detach = vi.fn(async () => {});
  const log = { warn: vi.fn() };
  const noOp = () => undefined;
  const dependencies = {
    manager,
    pluginRetirement: new PluginRetirement({ log: { warn() {} }, identity: id => {
      const ghost = manager.findInstalledInstance(id);
      return ghost?.approval.state === 'approved' ? { owner: 'fixture', revision: ghost.approval.revision } : null;
    }, invalidate() {}, revoke: async () => {} }),
    storagePart: '_root__other',
    relId: '_ns/_root/other',
    id: '_root__other',
    assertConfirmedGhostUninstallOwner: noOp,
    ghostUninstallPackageOptions,
    runGhostUninstallInApprovalLock,
    throwIpcError,
    pluginTaskUninstaller: (id: string, callback: () => Promise<void>) => service.withUninstall(id, callback),
    throwUninstallError: (failure: { reason: string }) => { throw new Error(failure.reason); },
    currentPluginUsageService: () => ({ detach }),
    revokeForgeInstallAutoConsent: noOp,
    log,
    ghost: {},
    options: undefined,
    marketTarget: undefined,
    withLedger: undefined,
    reportRemoval: undefined,
    getPluginSessionCleanupKey: noOp,
    getBotAuthorizationService: noOp,
    clearPluginImPairingCandidates: noOp,
    pluginDeviceSync: { beginMutation: () => noOp },
    runtime: { stop: noOp },
    stopPluginAppInstance: noOp,
    getGhostNodeRuntimeBroker: () => ({ stopAndWait: noOp }),
    getGhostAgentSlot: () => ({ clearGhost: noOp }),
    getGhostErrandSlot: () => ({ clearGhost: noOp }),
    getGhostSubscriptionGateway: () => ({ dropGhost: noOp }),
  };
  const remove = new Function(...Object.keys(dependencies), code);
  const removing = remove(...Object.values(dependencies));
  await new Promise<void>(resolve => setImmediate(resolve));
  finish();
  const [updated] = await Promise.all([updating, removing]);
  expect(updated).toMatchObject({ ghost: { manifest: { version: '2.0.0' } } });
  expect(manager.list().some(ghost => ghost.manifest.id === 'other')).toBe(false);
  expect(detach).toHaveBeenCalledExactlyOnceWith('_root__other');
  expect(log.warn).not.toHaveBeenCalled();
  expect((await tasks.get('task'))?.pluginId).toBe(archive);
});

it('stops at an owner change after an asynchronous resource instead of writing later references', async () => {
  errand.writeGhostErrandSessionId(from, 'org-session');
  let current = true;
  const binding = vi.fn();
  const guarded = { ...resources, secrets: () => { current = false; }, libraryBinding: binding,
    assertCurrent: () => { if (!current) throw new Error('owner changed'); },
  };
  await expect(relocateGhostUserDataResources(from, to, guarded)).rejects.toThrow('owner changed');
  expect(binding).not.toHaveBeenCalled();
  expect(errand.readGhostErrandSessionId(from)).toBe('org-session');
});

it('rejects colliding task identities atomically without overwriting either source', async () => {
  createTaskFixture();
  const task = { id: 'task', pluginId: from, operation: 'create' as const, targetId: '',
    requestKey: 'key', fingerprint: 'hash', payload: '{}', revision: 0, createdAt: 1 };
  const other = { ...task, id: 'other', pluginId: to };
  await tasks.insert(task);
  await tasks.insert(other);
  await expect(tasks.relocatePlugin(from, to)).rejects.toThrow('UNIQUE constraint failed');
  await tasks.relocatePlugin(from, from);
  expect(await tasks.get(task.id)).toEqual(task);
  expect(await tasks.get(other.id)).toEqual(other);
});

it('moves downloads, recent usage and recommendations with the archived instance', async () => {
  const archive = 'arch_' + 'a'.repeat(32);
  fs.mkdirSync(path.join(scope.dir, 'plugin-downloads', from), { recursive: true });
  fs.writeFileSync(path.join(scope.dir, 'plugin-downloads', from, 'pkg.bin'), 'bytes');
  const recent = await import('../ghostRecentUsageStore.js');
  const recs = await import('../ghostRecommendationStore.js');
  recent.markGhostRecentlyUsed(from);
  recent.markGhostRecentlyUsed('other-plugin');
  recs.markGhostRecommendationInstalled(from);
  resources.recentUsage = recent.relocateGhostRecentUsage;
  resources.recommendations = recs.relocateGhostRecommendations;
  await relocateGhostUserDataResources(from, archive, resources);
  expect(fs.readFileSync(path.join(scope.dir, 'plugin-downloads', archive, 'pkg.bin'), 'utf8')).toBe('bytes');
  expect(fs.existsSync(path.join(scope.dir, 'plugin-downloads', from))).toBe(false);
  expect(recent.loadGhostRecentIds()).toEqual(['other-plugin', archive]);
  expect(recs.readGhostRecommendationEntries().map((entry) => entry.id)).toEqual([archive]);
});
