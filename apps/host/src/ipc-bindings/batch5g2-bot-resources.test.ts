import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { BOT_RESOURCES_IPC, findHostIpcEntry, HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botDelegations, botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfileDir, migrateLegacyBotProfileFolder, writeBotProfileFolder } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { provisionDecoupledWorkspace } from '../../../desktop/src/main/workspace-migration/service.js';
import { setBotLinkedProject } from '../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { iterateBotSkillRuntimeSummaries } from '../../../desktop/src/main/maker-ipc/botSkillRuntimeSource.js';
import { disposeBotSkillRuntimeCache } from '../../../desktop/src/main/maker-ipc/botSkillRuntimeCache.js';
import { collectBotOwnSkillMounts, deleteBotSkillForBot } from '../../../desktop/src/main/maker-ipc/botSkillService.js';
import { botSkillsDir, saveBotSkill, saveBotSkillSource, setBotProjectSkillsDir, setBotSkillEnabled } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotCoreSkill, BotSkillDetail, BotSkillListItem, BotSkillSummary } from '../../../desktop/src/shared/botSkill.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { holdError } from '../agent/profile-hold.js';
import { migrateAssembledBotResources } from '../assembly/bot-resources.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import type { HostAssemblySources } from '../assembly/context.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { mergeHostIpcBindings } from './index.js';

const ownerId = 'fixture-companion-a';
const instanceId = 'fixture-companion-resources';
const token = 'fake-bot-resources-token';
const bot = 'legacy-companion';
const projectBot = 'v2-companion';
const channel = (action: string) => `local-db:bots:${action}`;
const seedSkill = { name: 'Existing skill', description: 'Recorded before upgrade', slug: 'legacy-skill', body: '## Old procedure' };

async function fixture(t: TestContext, { legacySkillSync = false } = {}) {
  const cleanup = lifoCleanup(t);
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-5g2-')));
  cleanup.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  let dbOwnerId = ownerId;
  const open = () => openOwnerDatabase({ userDataDir: profile, ownerId: dbOwnerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  let opened = await open();
  const makeClient = (db: typeof opened) => createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => { db.db.close(); } });
  let client = makeClient(opened);
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  let held = false;
  let generation = 0;
  const root = ownerScopedPath(profile, ownerId);
  const refreshes: string[] = [];
  let onRefresh: ((id: string) => void) | undefined;
  const admission = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => generation,
    assertWritable() { if (held) throw holdError('Fixture hold'); },
  };
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const assembly = testAssemblyContext({
    profileDir: profile, runtime: { owner: ownerId }, eventHub: { publish() {} },
    assertWritable: admission.assertWritable,
    github: {
      owner: admission.readOwnerStamp, isBoundaryPending: admission.isOwnerBoundaryPending,
      profileHoldGeneration: admission.profileHoldGeneration, held: () => held, realm: () => 'global',
      deviceId: () => 'fixture-device',
      serverApi() { throw new Error('This fixture serves only companion resources'); },
      onHold() {}, onOwnerStop() {},
    },
    botResources: { ...admission, refreshRuntime(id) {
      refreshes.push(id);
      onRefresh?.(id);
    } },
  } satisfies Pick<HostAssemblySources, 'profileDir' | 'runtime' | 'eventHub' | 'assertWritable' | 'github' | 'botResources'>);
  const bindings = mergeHostIpcBindings(assembleHostFamilies(
    HOST_FAMILY_ASSEMBLY.filter(family => family.family === 'bot-resources'), assembly,
  ));
  const mismatches: string[] = [];
  const entries = legacySkillSync ? BOT_RESOURCES_IPC.filter(entry => entry.channel !== channel('skills:list-for-sync:v2')) : BOT_RESOURCES_IPC;
  if (legacySkillSync) delete bindings[channel('skills:list-for-sync:v2')];
  const route = createHostIpcRoute({ ...admission, instanceId, entries, bindings,
    captureReplyScope: createHostReplyScopes(assembly),
    log: event => { if (event.outcome === 'result_mismatch') mismatches.push(event.channel); },
  });
  let pauseReply: (() => Promise<void>) | undefined;
  const server = createHostServer({
    token, instanceId, getAuthState: auth, isOwnerReady: () => true, probe: () => ({ runtime: { state: 'ready' } }),
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const response = await route.handle(request);
      if (pauseReply) await pauseReply();
      return response;
    } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(mismatches, []);
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const proxy = createHostIpcProxy({ baseUrl, token, instanceId, readOwner: auth, applyAuthState() {} });

  const invoke = <T>(action: string, ...args: unknown[]) => proxy.invoke(findHostIpcEntry(channel(action))!, args) as Promise<T>;
  const request = (action: string, ...args: unknown[]) => {
    const entry = findHostIpcEntry(action.startsWith('maker:') ? action : channel(action))!;
    return fetch(baseUrl + hostIpcPath(entry.channel), { method: 'POST', headers: {
      authorization: `Bearer ${token}`, origin: baseUrl, 'content-type': 'application/json',
      [HOST_INSTANCE_HEADER]: instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
    }, body: JSON.stringify({ owner: getActiveDataOwnerPushStamp(), args }) });
  };
  const fingerprint = () => ({
    files: fs.readdirSync(profile, { recursive: true }).map(String).sort().flatMap(name => {
      const file = path.join(profile, name);
      const st = fs.lstatSync(file);
      return st.isFile() && !name.endsWith('.db-shm')
        ? [[name, st.mtimeMs, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]]
        : [[name]];
    }),
    changes: opened.db.prepare('SELECT total_changes()').pluck().get(),
  });
  async function addBot(id: string, projectMode = false) {
    await client.drizzle.insert(sessions).values({ id: id + '-session', source: 'bot', title: id, createdAt: 1, updatedAt: 1 }).run();
    await client.drizzle.insert(botProfiles).values({ id, displayName: id, canonicalSessionId: id + '-session',
      createdAt: 1, updatedAt: 1 }).run();
    await client.drizzle.insert(botSessionLinks).values({ id: id + '-canonical', botId: id, sessionId: id + '-session',
      role: 'canonical', createdAt: 1 }).run();
    await client.drizzle.insert(botProfileVersions).values({ id: id + '-v1', botId: id, version: 1,
      identitySource: 'Existing identity', createdAt: 1, capabilitiesJson: JSON.stringify({ projectMode }) }).run();
  }
  return {
    root, profile, refreshes, addBot, invoke, request, fingerprint, proxy, client,
    onRefresh(callback: (id: string) => void) { onRefresh = callback; },
    migrate: () => migrateAssembledBotResources(assembly),
    async reopen(nextOwnerId = dbOwnerId) {
      clearCurrentDbClient(client);
      await client.dispose();
      if (nextOwnerId !== dbOwnerId) {
        dbOwnerId = nextOwnerId;
        configureHostOwner({ userDataDir: profile, ownerId: dbOwnerId });
      }
      opened = await open();
      client = makeClient(opened);
      setCurrentDbClient(client, dbOwnerId);
    },
    hold(value: boolean) { if (value) generation++; held = value; },
    async setBotStatus(id: string, status: typeof botProfiles.$inferSelect.status) {
      await client.drizzle.update(botProfiles).set({ status }).where(eq(botProfiles.id, id)).run();
    },
    replaceDb() { setCurrentDbClient(client, ownerId); },
    switchOwner() { configureHostOwner({ userDataDir: profile, ownerId: 'fixture-companion-b' }); },
    lateReply(pause: () => Promise<void>) { pauseReply = pause; },
  };
}

async function seedLegacy(h: Awaited<ReturnType<typeof fixture>>) {
  await h.addBot(bot);
  await h.addBot(projectBot, true);
  await writeBotProfileFolder(h.profile, bot, { identitySource: 'Existing identity' });
  const oldWorkspace = teammateWorkspaceDir(h.profile, bot);
  await fsp.mkdir(oldWorkspace, { recursive: true });
  await fsp.writeFile(path.join(oldWorkspace, 'existing.txt'), 'Existing workspace data');
  const oldMemories = path.join(botProfileDir(h.profile, bot), 'memories');
  await fsp.mkdir(oldMemories, { recursive: true });
  await fsp.writeFile(path.join(oldMemories, 'existing.md'), 'Existing memory');
  const oldHome = botProfileDir(h.profile, bot);
  await saveBotSkill(h.profile, bot, seedSkill);
  await saveBotSkillSource(h.profile, bot, 'disabled', '---\nname: disabled\ndescription: Older skill\nallowed-tools: Read\n---\n\nDisabled body\n');
  await setBotSkillEnabled(h.profile, bot, 'disabled', false);
  const oldShelf = path.join(h.profile, 'bot-skills', bot);
  await fsp.mkdir(oldShelf, { recursive: true });
  for (const leaf of ['skills', 'disabled-skills', '.claude-plugin']) await fsp.rename(path.join(oldHome, leaf), path.join(oldShelf, leaf));
  const projectWorkspace = teammateWorkspaceDir(h.root, projectBot);
  await fsp.mkdir(projectWorkspace, { recursive: true });
  setBotProjectSkillsDir(h.root, projectBot, true);
  await saveBotSkill(h.root, projectBot, { ...seedSkill, slug: 'project-skill' });
}

test('config sync reports sidecar files only for skills that have them over the Host proxy', async t => {
  const h = await fixture(t);
  await h.addBot(projectBot, true);
  const project = path.join(teammateWorkspaceDir(h.root, projectBot), '.agents');
  await writeShelfSkill(project, 'plain', 'Plain');
  const legacy = await writeShelfSkill(path.join(h.root, 'bot-skills', projectBot), 'legacy-files', 'Legacy');
  await fsp.writeFile(path.join(path.dirname(legacy), 'reference.txt'), 'Reference');
  const skill = await writeShelfSkill(project, 'with-files', 'With files');
  await fsp.writeFile(path.join(path.dirname(skill), 'example.txt'), 'Example');

  const items = await h.invoke<BotSkillListItem[]>('skills:list-for-sync', projectBot);
  assert.deepEqual(items.map(item => item.slug).sort(), ['legacy-files', 'plain', 'with-files']);
  assert.equal(items.find(item => item.slug === 'legacy-files')?.hasSidecarFiles, true);
  assert.equal(Object.hasOwn(items.find(item => item.slug === 'plain')!, 'hasSidecarFiles'), false);
  assert.equal(items.find(item => item.slug === 'with-files')?.hasSidecarFiles, true);
});

test('config sync reads skills from an older Host without requiring a sidecar flag', async t => {
  const h = await fixture(t, { legacySkillSync: true });
  await h.addBot(projectBot, true);
  const project = path.join(teammateWorkspaceDir(h.root, projectBot), '.agents');
  const skill = await writeShelfSkill(project, 'existing', 'Existing');
  await fsp.writeFile(path.join(path.dirname(skill), 'example.txt'), 'Example');

  const items = await h.invoke<BotSkillListItem[]>('skills:list-for-sync', projectBot);
  assert.deepEqual(items.map(item => item.slug), ['existing']);
  assert.equal(Object.hasOwn(items[0], 'hasSidecarFiles'), false);
});

test('only config sync reports unreadable current and legacy skills over the Host proxy', async t => {
  const h = await fixture(t);
  await h.addBot(projectBot, true);
  const project = path.join(teammateWorkspaceDir(h.root, projectBot), '.agents');
  const shelf = path.join(h.root, 'bot-skills', projectBot);
  const current = await writeShelfSkill(project, 'project-skill', 'Current');
  await writeShelfSkill(shelf, 'project-skill', 'Obsolete');
  const legacy = await writeShelfSkill(shelf, 'legacy-skill', 'Legacy');
  const read = fsp.readFile;
  t.mock.method(fsp, 'readFile', async (file: string, options: never) => {
    if (file === current || file === legacy) {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    return read(file, options);
  });
  assert.deepEqual((await h.invoke<BotSkillSummary[]>('skills:list', projectBot)).map(item => item.slug), ['project-skill']);
  assert.deepEqual(await h.invoke('skills:list-for-sync', projectBot), [
    { slug: 'project-skill', name: 'project-skill', description: '', updatedAt: '', unreadable: true },
    { slug: 'legacy-skill', name: 'legacy-skill', description: '', updatedAt: '', unreadable: true },
  ]);
  await assert.rejects(h.invoke('skills:list', projectBot, 'config-sync'));
});

test('legacy Home and project skills survive Host reopen and can be edited in place', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await seedLegacy(h);
  await h.reopen();
  await h.migrate();
  const home = botProfileDir(h.root, bot);
  assert.equal(await fsp.readFile(path.join(teammateWorkspaceDir(h.profile, bot), 'existing.txt'), 'utf8'), 'Existing workspace data');
  assert.equal(fs.existsSync(path.join(home, 'workspace', 'existing.txt')), false);
  const homeReceipt = path.join(home, '.cindy-home-migration-v1.json');
  assert.equal(fs.existsSync(homeReceipt), false);
  assert.equal(fs.existsSync(path.join(home, 'memories', 'existing.md')), false);
  const before = h.fingerprint();
  h.hold(true);
  const core = await h.invoke<BotCoreSkill>('skills:core');
  assert.ok(core.name && core.body);
  const summaries = await h.invoke<BotSkillSummary[]>('skills:list', bot);
  assert.deepEqual(summaries.map(s => [s.slug, s.enabled]).sort(), [['disabled', false], ['legacy-skill', undefined]]);
  const disabled = await h.invoke<BotSkillDetail>('skills:read', bot, 'disabled');
  assert.equal(disabled.enabled, false);
  assert.equal((await h.invoke<BotSkillSummary[]>('skills:list', projectBot))[0]?.slug, 'project-skill');
  assert.deepEqual(h.fingerprint(), before, 'held cold reads never touch disk');

  h.hold(false);
  await h.invoke('skills:save', bot, { slug: 'disabled', name: disabled.name, description: disabled.description,
    body: 'Edited disabled skill', expectedUpdatedAt: disabled.updatedAt });
  assert.match(await fsp.readFile(path.join(home, 'disabled-skills', 'disabled', 'SKILL.md'), 'utf8'), /allowed-tools: Read/);
  await h.invoke('skills:set-enabled', bot, 'disabled', true);
  await h.invoke('skills:delete', bot, 'legacy-skill');
  await h.reopen();
  await h.migrate();
  assert.deepEqual((await h.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug), ['disabled']);
  assert.equal(await h.invoke('skills:read', bot, 'legacy-skill'), null);
  assert.ok(h.refreshes.includes(bot + '-session'));
  assert.equal(await migrateLegacyBotProfileFolder(h.root, h.profile, bot), true);
  assert.equal(await fsp.readFile(path.join(home, 'workspace', 'existing.txt'), 'utf8'), 'Existing workspace data');
  assert.equal(await fsp.readFile(path.join(home, 'memories', 'existing.md'), 'utf8'), 'Existing memory');
  assert.equal(JSON.parse(await fsp.readFile(homeReceipt, 'utf8')).schemaVersion, 1);
  assert.equal(await h.invoke('skills:read', bot, 'legacy-skill'), null);
});

test('Host keeps legacy project skills visible until the workspace exists', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const home = botProfileDir(host.root, projectBot);
  const workspace = teammateWorkspaceDir(host.root, projectBot);
  const shelf = path.join(host.root, 'bot-skills', projectBot);
  const original = await writeShelfSkill(shelf, 'legacy-project-skill', 'Use the existing project procedure');
  const source = await fsp.readFile(original, 'utf8');
  const receipt = path.join(home, '.cindy-bot-skill-scoped-v1.json');
  const target = path.join(workspace, '.agents', 'skills', 'legacy-project-skill', 'SKILL.md');

  await host.migrate();
  assert.equal(fs.existsSync(workspace), false);
  const beforeRead = host.fingerprint();
  const skills = await host.invoke<BotSkillSummary[]>('skills:list', projectBot);
  assert.deepEqual(skills.map(skill => skill.slug), ['legacy-project-skill']);
  const legacy = await host.invoke<BotSkillDetail>('skills:read', projectBot, 'legacy-project-skill');
  assert.equal(legacy.body, 'Use the existing project procedure');
  assert.deepEqual(host.fingerprint(), beforeRead);
  assert.equal(fs.existsSync(receipt), false);

  await fsp.mkdir(workspace, { recursive: true });
  await host.reopen();
  await host.migrate();
  assert.equal(await fsp.readFile(target, 'utf8'), source);
  assert.equal(await fsp.readFile(original, 'utf8'), source);
  assert.deepEqual(JSON.parse(await fsp.readFile(receipt, 'utf8')), { schemaVersion: 1 });
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', projectBot)).map(skill => skill.slug), ['legacy-project-skill']);
});

test('Host keeps claimed legacy Home project skills visible until verified import', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const legacyHome = botProfileDir(host.profile, projectBot);
  const workspace = teammateWorkspaceDir(host.root, projectBot);
  const receipt = path.join(botProfileDir(host.root, projectBot), '.cindy-bot-skill-home-v1.json');
  const source = path.join(legacyHome, 'workspace', '.agents', 'skills', 'project_tools', 'SKILL.md');
  const body = 'Use the older project skill';
  const original = '---\nname: project_tools\ndescription: Legacy fixture\n---\n\n' + body + '\n';
  await fsp.mkdir(path.dirname(source), { recursive: true });
  await fsp.writeFile(source, original);
  await host.migrate();
  assert.equal(fs.existsSync(workspace), false);
  assert.equal(fs.existsSync(receipt), false);
  const beforeRead = host.fingerprint();
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', projectBot)).map(skill => skill.slug), ['project_tools']);
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, 'project_tools')).body, body);
  assert.deepEqual(host.fingerprint(), beforeRead);

  await fsp.mkdir(workspace, { recursive: true });
  await host.reopen();
  await host.migrate();
  const target = path.join(workspace, '.agents', 'skills', 'project_tools', 'SKILL.md');
  assert.equal(await fsp.readFile(target, 'utf8'), original);
  assert.equal(await fsp.readFile(source, 'utf8'), original);
  assert.deepEqual(JSON.parse(await fsp.readFile(receipt, 'utf8')), { schemaVersion: 1 });
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, 'project_tools')).body, body);
});

test('a deferred Home skill keeps precedence over a stale disabled shelf copy', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const oldHome = botProfileDir(host.profile, projectBot);
  const home = botProfileDir(host.root, projectBot);
  const workspace = teammateWorkspaceDir(host.root, projectBot);
  const slug = 'home-tools';
  const original = await writeShelfSkill(oldHome, slug, 'Original project procedure');
  const shelf = path.join(host.root, 'bot-skills', projectBot);
  const stale = await writeShelfSkill(shelf, slug, 'Obsolete disabled procedure');
  await fsp.mkdir(path.join(shelf, 'disabled-skills'));
  await fsp.rename(path.dirname(stale), path.join(shelf, 'disabled-skills', slug));
  const disabled = await writeShelfSkill(oldHome, 'inactive', 'Disabled procedure');
  await fsp.mkdir(path.join(oldHome, 'disabled-skills'));
  await fsp.rename(path.dirname(disabled), path.join(oldHome, 'disabled-skills', 'inactive'));
  const oldVersionReceipt = path.join(home, '.cindy-home-migration-v1.json');
  await host.migrate();
  const list = () => host.invoke<BotSkillSummary[]>('skills:list', projectBot);
  assert.deepEqual((await list()).map(item => item.slug).sort(), [slug, 'inactive']);
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, slug)).body, 'Original project procedure');
  await host.migrate();
  assert.equal(fs.existsSync(oldVersionReceipt), false);
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, slug)).body, 'Original project procedure');
  assert.equal(fs.existsSync(path.join(home, 'disabled-skills', slug)), false);
  assert.equal(fs.existsSync(path.join(home, '.cindy-bot-skill-home-v1.json')), false);
  await migrateLegacyBotProfileFolder(host.root, host.profile, projectBot);
  assert.equal(fs.existsSync(oldVersionReceipt), true);
  await host.reopen();
  const mounts = await collectBotOwnSkillMounts(projectBot).finally(disposeBotSkillRuntimeCache);
  const target = path.join(workspace, '.agents', 'skills', slug, 'SKILL.md');
  assert.ok(mounts.skills.some(skill => skill.name === 'personal-skill-library'));
  const catalog = await fsp.readFile(path.join(mounts.pluginRoot, 'catalog.jsonl'), 'utf8');
  assert.deepEqual(catalog.trim().split('\n').map(line => JSON.parse(line).filePath), [target]);
  await host.migrate();
  assert.deepEqual(await fsp.readFile(target), await fsp.readFile(original));
  assert.equal(fs.existsSync(oldVersionReceipt), true);
  assert.equal(fs.existsSync(path.join(home, 'skills', slug)), false);
  assert.equal((await list()).find(item => item.slug === 'inactive')?.enabled, false);
  await host.invoke('skills:delete', projectBot, slug);
  await host.reopen();
  await host.migrate();
  assert.equal(await host.invoke('skills:read', projectBot, slug), null);
});

test('a profile-first upgrade publishes the downgrade receipt with usable skills', async t => {
  const host = await fixture(t);
  for (const [id, project] of [[bot, false], [projectBot, true]] as const) {
    await host.addBot(id, project);
    const oldHome = botProfileDir(host.profile, id);
    const home = botProfileDir(host.root, id);
    const original = await writeShelfSkill(oldHome, 'original', 'Before the upgrade');
    await fsp.mkdir(path.join(oldHome, 'memories'));
    await fsp.writeFile(path.join(oldHome, 'memories', 'note.md'), 'Existing note');
    await migrateLegacyBotProfileFolder(host.root, host.profile, id);
    await fsp.unlink(path.join(home, 'memories', 'note.md'));
    const root = project ? path.join(teammateWorkspaceDir(host.root, id), '.agents') : home;
    assert.deepEqual(await fsp.readFile(path.join(root, 'skills', 'original', 'SKILL.md')), await fsp.readFile(original));
    assert.equal(fs.existsSync(path.join(home, '.cindy-home-migration-v1.json')), true);
    assert.equal(await migrateLegacyBotProfileFolder(host.root, host.profile, id), false);
    assert.equal(fs.existsSync(path.join(home, 'memories', 'note.md')), false);
  }
});

test('profile import repairs a missing provisioned workspace link before placing the legacy skill', async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const legacy = botProfileDir(host.profile, projectBot);
  const original = await writeShelfSkill(legacy, 'original', 'Original procedure');
  const drive = path.join(host.profile, 'fixture-drive');
  await fsp.mkdir(drive);
  const link = await provisionDecoupledWorkspace(host.root, projectBot, drive);
  const physical = await fsp.realpath(link);
  await fsp.unlink(link);
  await migrateLegacyBotProfileFolder(host.root, host.profile, projectBot);
  assert.equal(await fsp.realpath(link), physical);
  assert.deepEqual(await fsp.readFile(path.join(physical, '.agents', 'skills', 'original', 'SKILL.md')), await fsp.readFile(original));
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, 'original')).body, 'Original procedure');
});

test('an offline project workspace leaves the profile and Home skill retryable together', async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const legacy = botProfileDir(host.profile, projectBot);
  const home = botProfileDir(host.root, projectBot);
  await writeShelfSkill(legacy, 'original', 'Original procedure');
  await fsp.writeFile(path.join(legacy, 'SOUL.md'), 'Original profile');
  const drive = path.join(host.profile, 'fixture-drive');
  await fsp.mkdir(drive);
  const workspace = await fsp.realpath(await provisionDecoupledWorkspace(host.root, projectBot, drive));
  await fsp.rename(workspace, workspace + '-offline');
  await assert.rejects(migrateLegacyBotProfileFolder(host.root, host.profile, projectBot), /workspace is unavailable/i);
  for (const name of ['SOUL.md', '.cindy-home-migration-v1.json', '.cindy-bot-skill-home-v1.json']) {
    assert.equal(fs.existsSync(path.join(home, name)), false);
  }
  await fsp.rename(workspace + '-offline', workspace);
  await migrateLegacyBotProfileFolder(host.root, host.profile, projectBot);
  assert.equal(await fsp.readFile(path.join(home, 'SOUL.md'), 'utf8'), 'Original profile');
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, 'original')).body, 'Original procedure');
});

test('settled v1 Homes do not replay an ambiguous project skill after upgrade', async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const legacy = botProfileDir(host.profile, projectBot);
  const home = botProfileDir(host.root, projectBot);
  const source = await writeShelfSkill(legacy, 'same-name', 'Original procedure');
  const current = await writeShelfSkill(home, 'same-name', 'Current private procedure');
  await fsp.writeFile(path.join(legacy, '.cindy-owner-claim-v1.json'), ownerClaimFor(host.root));
  await fsp.mkdir(teammateWorkspaceDir(host.root, projectBot), { recursive: true });
  for (const receipt of ['{"schemaVersion":1}', '{', '{"schemaVersion":2,"skillMigration":"separate"}']) {
    await fsp.writeFile(path.join(home, '.cindy-home-migration-v1.json'), receipt);
    await migrateLegacyBotProfileFolder(host.root, host.profile, projectBot);
    await host.migrate();
    assert.equal(await host.invoke('skills:read', projectBot, 'same-name'), null);
    assert.equal(fs.existsSync(path.join(home, '.cindy-bot-skill-home-v1.json')), false);
  }
  assert.match(await fsp.readFile(current, 'utf8'), /Current private procedure/);
  assert.match(await fsp.readFile(source, 'utf8'), /Original procedure/);
});

test('Host lists deferred legacy skills without following an old workspace link', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(projectBot, true);
  const legacyHome = botProfileDir(host.profile, projectBot);
  const elsewhere = path.join(host.profile, 'old-workspace-target');
  await writeShelfSkill(path.join(elsewhere, '.agents'), 'linked-skill', 'Do not read through the old link');
  await writeShelfSkill(legacyHome, 'plain', 'Read the existing skill');
  const link = path.join(legacyHome, 'workspace');
  await fsp.symlink(elsewhere, link, process.platform === 'win32' ? 'junction' : 'dir');
  await host.migrate();
  assert.equal(fs.existsSync(teammateWorkspaceDir(host.root, projectBot)), false);
  const beforeRead = host.fingerprint();
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', projectBot)).map(skill => skill.slug), ['plain']);
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', projectBot, 'plain')).body, 'Read the existing skill');
  assert.equal(await host.invoke('skills:read', projectBot, 'linked-skill'), null);
  assert.deepEqual(host.fingerprint(), beforeRead);
});

test('Host reads and updates migrated skills by their original directory names', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(bot);
  const shelf = path.join(host.root, 'bot-skills', bot);
  const slugs = ['MySkill', 'pdf_tools', '归档'];
  for (const slug of slugs) await writeShelfSkill(shelf, slug, 'Old instructions');
  await host.migrate();
  const home = botProfileDir(host.root, bot);
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug).sort(), slugs);
  for (const slug of slugs) {
    const old = await host.invoke<BotSkillDetail>('skills:read', bot, slug);
    assert.equal(old.body, 'Old instructions');
    await host.invoke('skills:save', bot, { ...seedSkill, slug, body: 'Updated instructions', expectedUpdatedAt: old.updatedAt });
    await host.invoke('skills:set-enabled', bot, slug, false);
    const updated = await host.invoke<BotSkillDetail>('skills:read', bot, slug);
    assert.equal(updated.enabled, false);
    assert.equal(updated.body, 'Updated instructions');
    assert.match(await fsp.readFile(path.join(home, 'disabled-skills', slug, 'SKILL.md'), 'utf8'), /Updated instructions/);
    await host.invoke('skills:set-enabled', bot, slug, true);
    await host.invoke('skills:delete', bot, slug);
    assert.equal(await host.invoke('skills:read', bot, slug), null);
  }
  const beforeRejected = host.fingerprint();
  for (const slug of ['../elsewhere', '.hidden', 'Missing_Skill']) {
    await assert.rejects(host.invoke('skills:save', bot, { ...seedSkill, slug }), { code: 'PRECONDITION_FAILED' });
  }
  assert.deepEqual(host.fingerprint(), beforeRejected);
});

for (const entry of ['startup', 'release hold', 'before IPC write'] as const) {
test(`Host preserves same-owner venv links at ${entry}`, { timeout: 60_000 }, async context => {
  const host = await fixture(context);
  await host.addBot(bot);
  const home = botProfileDir(host.root, bot);
  const shelf = path.join(host.root, 'bot-skills', bot);
  const source = path.dirname(await writeShelfSkill(shelf, 'legacy-python', 'Legacy Python skill'));
  const runtime = path.join(host.profile, 'fixture-python', 'bin');
  const executable = path.join(host.profile, 'fixture-python', 'Frameworks', 'python3');
  const venv = path.join(source, '.venv');
  const bin = path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
  const plugin = path.join(shelf, '.claude-plugin');
  for (const directory of [runtime, path.dirname(executable), bin, path.join(venv, 'lib'), plugin]) {
    await fsp.mkdir(directory, { recursive: true });
  }
  await fsp.writeFile(executable, 'Existing interpreter', { mode: 0o700 });
  await fsp.writeFile(path.join(venv, 'pyvenv.cfg'), 'home = ' + runtime + '\n');
  await fsp.writeFile(path.join(venv, 'lib', 'existing.py'), 'Existing resource');
  await fsp.writeFile(path.join(plugin, 'plugin.json'), '{"name":"legacy-skill"}');
  try {
    await fsp.symlink(executable, path.join(runtime, 'python3'), 'file');
    await fsp.symlink(path.join(runtime, 'python3'), path.join(bin, 'python3'), 'file');
    await fsp.symlink('python3', path.join(bin, 'python'), 'file');
    await fsp.symlink('lib', path.join(venv, 'lib64'), 'dir');
    await fsp.symlink('plugin.json', path.join(plugin, 'alias'), 'file');
  }
  catch (error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') { context.skip(); return; } throw error; }
  if (entry === 'before IPC write') await host.invoke('skills:save', bot, seedSkill);
  else {
    if (entry === 'release hold') {
      host.hold(true);
      await assert.rejects(host.migrate());
      assert.ok(fs.existsSync(source));
      host.hold(false);
    }
    await host.migrate();
  }
  const target = path.join(home, 'skills', 'legacy-python');
  const migratedBin = path.join(target, path.relative(source, bin));
  for (let coldOpen = 0; coldOpen < 2; coldOpen++) {
    assert.equal(await fsp.readlink(path.join(migratedBin, 'python3')), path.join(runtime, 'python3'));
    assert.equal(await fsp.readlink(path.join(migratedBin, 'python')), 'python3');
    assert.equal(await fsp.readFile(path.join(migratedBin, 'python'), 'utf8'), 'Existing interpreter');
    assert.equal(await fsp.readlink(path.join(target, '.venv', 'lib64')), 'lib');
    assert.equal(await fsp.readFile(path.join(target, '.venv', 'lib64', 'existing.py'), 'utf8'), 'Existing resource');
    assert.equal(await fsp.readlink(path.join(home, '.claude-plugin', 'alias')), 'plugin.json');
    assert.equal(fs.existsSync(source), false);
    const runtimeSkills = await Array.fromAsync(iterateBotSkillRuntimeSummaries(host.root, bot));
    assert.equal(runtimeSkills.find(skill => skill.slug === 'legacy-python')?.dirPath, target);
    assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, 'legacy-python')).body, 'Legacy Python skill');
    await host.reopen();
    await host.migrate();
  }
});
}

test('a cross-volume same-owner move fails without copying or settling the shelf', { timeout: 60_000 }, async context => {
  const host = await fixture(context);
  await host.addBot(bot);
  const home = botProfileDir(host.root, bot);
  const shelf = path.join(host.root, 'bot-skills', bot);
  const source = await writeShelfSkill(shelf, 'legacy-local', 'Existing skill');
  const target = path.join(home, 'skills', 'legacy-local', 'SKILL.md');
  const receipt = path.join(home, '.cindy-bot-skill-scoped-v1.json');
  const original = await fsp.readFile(source);
  const rename = fs.renameSync;
  const fault = context.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[0] === path.join(shelf, 'skills')) throw Object.assign(new Error('Cross-volume move'), { code: 'EXDEV' });
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(host.migrate(), error => error instanceof AggregateError && error.errors.some(cause => cause.code === 'EXDEV'));
    assert.deepEqual(await fsp.readFile(source), original);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(receipt), false);
  } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  await host.reopen();
  await host.migrate();
  assert.deepEqual(await fsp.readFile(target), original);
  assert.equal(fs.existsSync(source), false);
});

test('Copied legacy skills skip links and a settled Home never restores deleted memory', { timeout: 60_000 }, async context => {
  const host = await fixture(context);
  await host.addBot(bot);
  const home = botProfileDir(host.root, bot);
  const shelf = path.join(host.profile, 'bot-skills', bot);
  const oldHome = botProfileDir(host.profile, bot);
  const oldWorkspaceSkill = path.join(oldHome, 'workspace', '.agents', 'skills', 'legacy-project');
  const oldPlugin = path.join(shelf, '.claude-plugin');
  const outside = path.join(host.profile, 'fixture-outside');
  for (const directory of [oldWorkspaceSkill, oldPlugin, path.join(oldHome, 'memories')]) {
    await fsp.mkdir(directory, { recursive: true });
  }
  await fsp.writeFile(outside, 'Outside fixture');
  const oldMemory = path.join(oldHome, 'memories', 'note.md');
  const memory = path.join(home, 'memories', 'note.md');
  await fsp.writeFile(oldMemory, 'Existing memory');
  const globalSkill = await writeShelfSkill(shelf, 'legacy-global', 'Global skill');
  const homeSkill = await writeShelfSkill(oldHome, 'legacy-home', 'Legacy Home skill');
  const projectSkill = path.join(oldWorkspaceSkill, 'SKILL.md');
  const plugin = path.join(oldPlugin, 'plugin.json');
  await fsp.writeFile(projectSkill, await fsp.readFile(homeSkill));
  await fsp.writeFile(plugin, '{"name":"legacy-plugin"}');
  const copies = [
    [globalSkill, path.join(home, 'skills', 'legacy-global', 'SKILL.md'), 'SKILL.md'],
    [homeSkill, path.join(home, 'skills', 'legacy-home', 'SKILL.md'), outside],
    [projectSkill, path.join(home, 'workspace', '.agents', 'skills', 'legacy-project', 'SKILL.md'), outside],
    [plugin, path.join(home, '.claude-plugin', 'plugin.json'), outside],
  ];
  for (const [source, , target] of copies) {
    try { await fsp.symlink(target, path.join(path.dirname(source), 'alias'), 'file'); }
    catch (error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') { context.skip(); return; } throw error; }
  }
  await migrateLegacyBotProfileFolder(host.root, host.profile, bot);
  await host.migrate();
  assert.equal(await fsp.readFile(memory, 'utf8'), 'Existing memory');
  for (const [source, destination, target] of copies) {
    assert.deepEqual(await fsp.readFile(destination), await fsp.readFile(source));
    await assert.rejects(fsp.lstat(path.join(path.dirname(destination), 'alias')), { code: 'ENOENT' });
    assert.equal(await fsp.readlink(path.join(path.dirname(source), 'alias')), target);
  }
  for (const receipt of ['.cindy-home-migration-v1.json', '.cindy-bot-skill-home-v1.json', '.cindy-bot-skill-global-v1.json']) {
    assert.equal(JSON.parse(await fsp.readFile(path.join(home, receipt), 'utf8')).schemaVersion, 1);
  }
  await fsp.unlink(memory);
  for (let coldOpen = 0; coldOpen < 2; coldOpen++) {
    await host.reopen();
    assert.equal(await migrateLegacyBotProfileFolder(host.root, host.profile, bot), false);
    await host.migrate();
    await assert.rejects(fsp.lstat(memory), { code: 'ENOENT' });
  }
  assert.equal(await fsp.readFile(oldMemory, 'utf8'), 'Existing memory');
});

test('Host uses one verified physical workspace for relocated project skills', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(projectBot, true);
  const customRoot = path.join(h.profile, 'isolated-custom-workspaces');
  await fsp.mkdir(customRoot);
  await provisionDecoupledWorkspace(h.root, projectBot, customRoot);
  const logical = teammateWorkspaceDir(h.root, projectBot);
  const physical = await fsp.realpath(logical);
  const skillDir = path.join(physical, '.agents', 'skills', 'relocated-skill');
  await fsp.mkdir(skillDir, { recursive: true });
  await fsp.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: relocated\ndescription: verified\n---\n\nRelocated skill\n');
  await writeShelfSkill(path.join(h.root, 'bot-skills', projectBot), 'legacy-relocated', 'Imported skill');
  await h.reopen();
  await h.migrate();
  const skill = await h.invoke<BotSkillDetail>('skills:read', projectBot, 'relocated-skill');
  assert.equal(skill.body.trim(), 'Relocated skill');
  assert.equal((await h.invoke<BotSkillDetail>('skills:read', projectBot, 'legacy-relocated')).body, 'Imported skill');
  await h.invoke('skills:save', projectBot, { ...seedSkill, slug: 'relocated-skill', expectedUpdatedAt: skill.updatedAt });
  assert.match(await fsp.readFile(path.join(skillDir, 'SKILL.md'), 'utf8'), /Old procedure/);
});

test('preview publication logs do not settle incomplete plugin data or block healthy skills', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  await h.addBot(projectBot);
  const shelf = path.join(h.root, 'bot-skills', bot);
  const home = botProfileDir(h.root, bot);
  const incoming = path.join(shelf, '.claude-plugin', 'plugin.json');
  const target = path.join(home, '.claude-plugin', 'plugin.json');
  const intentRoot = path.join(h.root, '.cindy-legacy-file-publication-v1');
  const intent = path.join(intentRoot, createHash('sha256').update(target).digest('hex') + '.json');
  const receipt = path.join(home, '.cindy-bot-skill-scoped-v1.json');
  const complete = '{"name":"legacy-plugin"}';
  for (const directory of [path.dirname(incoming), path.dirname(target), intentRoot]) await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(incoming, complete);
  await fsp.writeFile(target, '{"name":');
  await fsp.writeFile(intent, '{');
  await writeShelfSkill(shelf, seedSkill.slug, seedSkill.body);
  await writeShelfSkill(path.join(h.root, 'bot-skills', projectBot), seedSkill.slug, seedSkill.body);
  await h.migrate();
  assert.equal(await fsp.readFile(target, 'utf8'), '{"name":');
  assert.equal(await fsp.readFile(incoming, 'utf8'), complete);
  assert.equal(await fsp.readFile(intent, 'utf8'), '{');
  assert.equal(fs.existsSync(receipt), false);
  for (const id of [bot, projectBot]) {
    assert.equal((await h.invoke<BotSkillDetail>('skills:read', id, seedSkill.slug)).body.trim(), seedSkill.body);
  }
});

for (const unavailable of ['unregistered', 'foreign owner', 'foreign companion', 'offline', 'replaced', '.agents'] as const) {
  test('Host refuses a relocated workspace with ' + unavailable, { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    await h.addBot(projectBot, true);
    const custom = path.join(h.profile, 'fixture-drive');
    const logical = teammateWorkspaceDir(h.root, projectBot);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fsp.mkdir(custom);
    if (unavailable === 'unregistered' || unavailable.startsWith('foreign')) {
      const root = unavailable === 'foreign owner' ? ownerScopedPath(h.profile, 'fixture-companion-b') : h.root;
      const foreignBot = unavailable === 'foreign companion' ? bot : projectBot;
      const physical = unavailable === 'unregistered' ? custom : await fsp.realpath(await provisionDecoupledWorkspace(root, foreignBot, custom));
      await fsp.mkdir(path.dirname(logical), { recursive: true });
      await fsp.symlink(physical, logical, linkType);
    } else {
      await provisionDecoupledWorkspace(h.root, projectBot, custom);
      const physical = await fsp.realpath(logical);
      if (unavailable.startsWith('.')) {
        const unrelated = path.join(custom, 'unrelated');
        await fsp.mkdir(unrelated);
        await fsp.symlink(unrelated, path.join(physical, unavailable), linkType);
      }
      else {
        await fsp.rename(physical, physical + '-old');
        if (unavailable === 'replaced') await fsp.mkdir(physical);
      }
    }
    const before = h.fingerprint();
    const refused = { code: 'PRECONDITION_FAILED' };
    await assert.rejects(h.invoke('skills:read', projectBot, seedSkill.slug), refused);
    await assert.rejects(h.invoke('skills:save', projectBot, seedSkill), refused);
    assert.deepEqual(h.fingerprint(), before);
  });
}

test('Host refuses a skill write when the verified workspace changes before commit', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(projectBot, true);
  const custom = path.join(h.profile, 'fixture-drive');
  await fsp.mkdir(custom);
  const physical = await fsp.realpath(await provisionDecoupledWorkspace(h.root, projectBot, custom));
  const file = await writeShelfSkill(path.join(physical, '.agents'), seedSkill.slug, 'Before replacement');
  const read = fsp.readFile;
  let replaced = false;
  const replace = t.mock.method(fsp, 'readFile', async (name: string, options: never) => {
    const result = await read(name, options);
    if (name === file && !replaced) {
      replaced = true;
      await fsp.rename(physical, physical + '-old');
      await fsp.mkdir(physical);
    }
    return result;
  });
  try { await assert.rejects(h.invoke('skills:save', projectBot, seedSkill), { code: 'PRECONDITION_FAILED' }); }
  finally { replace.mock.restore(); }
  assert.ok(replaced);
  assert.deepEqual(await fsp.readdir(physical), []);
  assert.match(await fsp.readFile(path.join(physical + '-old', path.relative(physical, file)), 'utf8'), /Before replacement/);
  assert.deepEqual(h.refreshes, []);
});

test('Desktop deletion leaves a tombstone that survives a pending global legacy claim', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const shelf = path.join(h.profile, 'bot-skills', bot);
  const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
  const legacy = path.join(shelf, 'skills', seedSkill.slug);
  await fsp.mkdir(legacy, { recursive: true });
  await fsp.writeFile(path.join(legacy, 'SKILL.md'), '---\nname: Global old\ndescription: Fixture\n---\n\nLegacy global body\n');
  await fsp.writeFile(claim, '');
  await saveBotSkill(h.root, bot, seedSkill);
  assert.equal(await deleteBotSkillForBot(bot, seedSkill.slug, {
    userDataDir: h.root,
    readProjectMode: async () => false,
  }), true);
  await fsp.writeFile(claim, ownerClaimFor(h.root));
  await h.reopen();
  await h.migrate();
  await h.reopen();
  assert.equal(await h.invoke('skills:read', bot, seedSkill.slug), null);
});

test('Host skill writes do not expose a visible change when touch persistence fails', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  await saveBotSkill(h.root, bot, seedSkill);
  await h.reopen();
  const before = await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug);
  const original = fs.writeFileSync;
  const fault = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof original>) => {
    if (typeof args[0] === 'string' && path.basename(args[0]) === 'touched') throw Object.assign(new Error('touch I/O failed'), { code: 'EIO' });
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const save = await h.request('skills:save', bot, { ...seedSkill, body: 'Changed body', expectedUpdatedAt: before.updatedAt });
    assert.equal(save.status, 500);
    assert.equal((await save.json()).error.code, 'INTERNAL');
    const afterSave = await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug);
    assert.equal(afterSave.body, before.body);
    assert.equal(h.refreshes.length, 0);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  const disableFault = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof original>) => {
    if (typeof args[0] === 'string' && path.basename(args[0]) === 'touched') throw Object.assign(new Error('touch I/O failed'), { code: 'EIO' });
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const disable = await h.request('skills:set-enabled', bot, seedSkill.slug, false);
    assert.equal(disable.status, 500);
    assert.equal((await disable.json()).error.code, 'INTERNAL');
    assert.equal((await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).enabled, true);
    assert.equal(h.refreshes.length, 0);
  } finally {
    disableFault.mock.restore();
    syncBuiltinESMExports();
  }
  await h.invoke('skills:set-enabled', bot, seedSkill.slug, false);
  assert.equal((await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).enabled, false);
  assert.deepEqual(h.refreshes, [bot + '-session']);
});

test('held cold skill read finds a scoped legacy skill beside an unclaimed global shelf', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  for (const [root, slug, body] of [[host.root, 'known-owner-skill', 'Scoped skill'], [host.profile, 'unclaimed-skill', 'Unclaimed skill']]) {
    const folder = path.join(root, 'bot-skills', bot, 'skills', slug);
    await fsp.mkdir(folder, { recursive: true });
    await fsp.writeFile(path.join(folder, 'SKILL.md'), '---\nname: Existing skill\ndescription: Recorded before upgrade\n---\n\n' + body + '\n');
  }
  host.hold(true);
  await host.reopen();
  const before = host.fingerprint();
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, 'known-owner-skill')).body.trim(), 'Scoped skill');
  const pending = { code: 'PRECONDITION_FAILED', message: /legacy skills.*awaiting.*migration/i };
  await assert.rejects(host.invoke('skills:read', bot, 'unclaimed-skill'), pending);
  await assert.rejects(host.invoke('skills:list', bot), pending);
  assert.deepEqual(host.fingerprint(), before);
  const claim = path.join(host.profile, 'bot-skills', bot, '.cindy-owner-claim-v1.json');
  await fsp.writeFile(claim, '{"ownerRootSha256":');
  await fsp.utimes(claim, 0, 0);
  await host.reopen();
  const blocked = host.fingerprint();
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug), ['known-owner-skill']);
  assert.equal(await host.invoke('skills:read', bot, 'unclaimed-skill'), null);
  assert.deepEqual(host.fingerprint(), blocked);
  host.hold(false);
  await host.migrate();
  await host.reopen();
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug), ['known-owner-skill']);
  assert.equal(await fsp.readFile(claim, 'utf8'), '{"ownerRootSha256":');
});

for (const scenario of ['metadata EIO', 'POSIX mode 000', 'metadata EIO without scoped shelf'] as const) {
  const realPermissions = scenario === 'POSIX mode 000';
  const hasScoped = scenario !== 'metadata EIO without scoped shelf';
  const skip = realPermissions && (process.platform === 'win32' ? 'Windows chmod does not enforce POSIX read permissions'
    : process.getuid?.() === 0 ? 'root can read POSIX mode 000' : false);
  test('cold skill migration retries a valid claim after ' + scenario, { timeout: 60_000, skip }, async testContext => {
    const host = await fixture(testContext);
    await host.addBot(bot);
    const shelf = path.join(host.profile, 'bot-skills', bot);
    const scopedShelf = path.join(host.root, 'bot-skills', bot);
    const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
    const receipt = path.join(botProfileDir(host.root, bot), '.cindy-bot-skill-global-v1.json');
    const claimValue = JSON.stringify({ schemaVersion: 1, ownerRootSha256: createHash('sha256').update(path.resolve(host.root)).digest('hex') });
    const sources = [[shelf, 'global-skill'], ...(hasScoped ? [[scopedShelf, 'scoped-skill']] : [])];
    for (const [directory, slug] of sources) {
      const folder = path.join(directory, 'skills', slug);
      await fsp.mkdir(folder, { recursive: true });
      await fsp.writeFile(path.join(folder, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Fixture skill\n---\n\n' + slug + ' content\n');
    }
    await fsp.writeFile(claim, claimValue);
    const originalLstat = fsp.lstat;
    let faults = 0;
    const metadata = realPermissions ? undefined : testContext.mock.method(fsp, 'lstat', async (...args: Parameters<typeof originalLstat>) => {
      if (args[0] === claim) {
        faults++;
        throw Object.assign(new Error('transient claim metadata failure'), { code: 'EIO' });
      }
      return originalLstat(...args);
    });
    let earlyReceipt: boolean;
    let unavailable: string | undefined;
    try {
      if (realPermissions) {
        await fsp.chmod(claim, 0o000);
        await assert.rejects(fsp.readFile(claim), { code: /^(EACCES|EPERM)$/ });
      }
      await host.reopen();
      await host.migrate();
      earlyReceipt = fs.existsSync(receipt);
      assert.equal(fs.existsSync(path.join(botSkillsDir(host.root, bot), 'global-skill')), false);
      unavailable = await host.invoke<BotSkillDetail | null>('skills:read', bot, 'global-skill')
        .then(value => value === null ? 'missing' : 'unexpected disclosure', (error: { code?: string }) => error.code);
      if (hasScoped) assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, 'scoped-skill')).body.trim(), 'scoped-skill content');
      if (realPermissions) assert.equal((await fsp.stat(claim)).mode & 0o777, 0);
      else assert.ok(faults > 0);
    } finally {
      metadata?.mock.restore();
      if (realPermissions) await fsp.chmod(claim, 0o600);
    }
    await host.reopen();
    await host.migrate();
    await host.reopen();
    assert.equal((await host.invoke<BotSkillDetail | null>('skills:read', bot, 'global-skill'))?.body.trim(), 'global-skill content');
    assert.equal(earlyReceipt, false);
    assert.equal(unavailable, 'PRECONDITION_FAILED');
    assert.ok(fs.existsSync(receipt));
    assert.equal(await fsp.readFile(claim, 'utf8'), claimValue);
  });
}

test('skill deletion records intent while the global legacy claim is unverifiable', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  const shelf = path.join(host.profile, 'bot-skills', bot);
  const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
  const scoped = path.join(host.root, 'bot-skills', bot, 'skills', seedSkill.slug);
  await fsp.mkdir(shelf, { recursive: true });
  await fsp.mkdir(scoped, { recursive: true });
  await fsp.writeFile(path.join(scoped, 'SKILL.md'), '---\nname: Existing skill\ndescription: Existing fixture\n---\n\n' + seedSkill.body);
  const value = JSON.stringify({ schemaVersion: 1, ownerRootSha256: createHash('sha256').update(path.resolve(host.root)).digest('hex') });
  await fsp.writeFile(claim, value);
  await host.reopen();
  const lstat = fsp.lstat;
  const metadata = testContext.mock.method(fsp, 'lstat', async (...args: Parameters<typeof lstat>) => {
    if (args[0] === claim) throw Object.assign(new Error('transient claim failure'), { code: 'EIO' });
    return lstat(...args);
  });
  try {
    await host.invoke('skills:delete', bot, seedSkill.slug);
    assert.equal(fs.existsSync(path.join(botSkillsDir(host.root, bot), seedSkill.slug)), false);
    assert.equal(await fsp.readFile(claim, 'utf8'), value);
    assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
  } finally { metadata.mock.restore(); }
  await host.reopen();
  await host.migrate();
  assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
});

test('an unverifiable legacy Home does not resurrect deleted skills', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  await saveBotSkill(host.profile, bot, { ...seedSkill, body: 'older body' });
  await saveBotSkill(host.root, bot, { ...seedSkill, body: 'current body' });
  const claim = path.join(botProfileDir(host.profile, bot), '.cindy-owner-claim-v1.json');
  const receipt = path.join(botProfileDir(host.root, bot), '.cindy-home-migration-v1.json');
  const value = JSON.stringify({ schemaVersion: 1, ownerRootSha256: createHash('sha256').update(path.resolve(host.root)).digest('hex') });
  await fsp.writeFile(claim, value);
  const lstat = fsp.lstat;
  const metadata = testContext.mock.method(fsp, 'lstat', async (...args: Parameters<typeof lstat>) => {
    if (args[0] === claim) throw Object.assign(new Error('transient Home claim failure'), { code: 'EIO' });
    return lstat(...args);
  });
  try {
    await host.reopen();
    await host.migrate();
    assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim(), 'current body');
    await host.invoke('skills:delete', bot, seedSkill.slug);
    assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
    assert.equal(fs.existsSync(receipt), false);
    assert.equal(await fsp.readFile(claim, 'utf8'), value);
  } finally { metadata.mock.restore(); }
  await host.reopen();
  await host.migrate();
  assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
});

test('an abandoned empty claim isolates its shelf without blocking trusted skill writes', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  const shelf = path.join(host.profile, 'bot-skills', bot);
  const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
  const unknown = path.join(shelf, 'skills', 'unknown-skill');
  await fsp.mkdir(unknown, { recursive: true });
  await fsp.writeFile(path.join(unknown, 'SKILL.md'), '---\nname: Unknown\ndescription: Fixture\n---\n\nUnknown legacy body');
  await fsp.writeFile(claim, '');
  await fsp.utimes(claim, 0, 0);
  await host.reopen();
  await host.invoke('skills:save', bot, seedSkill);
  await host.reopen();
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim(), seedSkill.body);
  assert.equal(await host.invoke('skills:read', bot, 'unknown-skill'), null);
  assert.equal(await fsp.readFile(claim, 'utf8'), '');
});

test('an aged claim publication stays pending independently of the completed scoped source', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  const scoped = path.join(host.root, 'bot-skills', bot);
  const global = path.join(host.profile, 'bot-skills', bot);
  const home = botProfileDir(host.root, bot);
  const claim = path.join(global, '.cindy-owner-claim-v1.json');
  const globalReceipt = path.join(home, '.cindy-bot-skill-global-v1.json');
  const files = [await writeShelfSkill(scoped, 'local', 'local-body'), await writeShelfSkill(global, 'global', 'global-body')];
  const publisher = await fsp.open(claim, 'wx', 0o600);
  try {
    await publisher.utimes(0, 0);
    await host.migrate();
    assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, 'local')).body.trim(), 'local-body');
    assert.ok(fs.existsSync(path.join(home, '.cindy-bot-skill-scoped-v1.json')));
    const readdir = fsp.readdir;
    const open = fsp.open;
    let claimReads = 0;
    const scan = testContext.mock.method(fsp, 'readdir', (...args: Parameters<typeof readdir>) => {
      assert.ok(!files.some(file => file.startsWith(String(args[0]) + path.sep)), 'settled and unverified skill shelves are not scanned');
      return readdir(...args);
    });
    const verify = testContext.mock.method(fsp, 'open', (...args: Parameters<typeof open>) => {
      if (args[0] === claim) claimReads++;
      return open(...args);
    });
    try {
      for (let round = 0; round < 3; round++) {
        await host.reopen();
        await host.migrate();
        assert.equal(fs.existsSync(globalReceipt), false);
      }
      assert.equal(claimReads, 3);
    } finally { scan.mock.restore(); verify.mock.restore(); }
    await publisher.writeFile(ownerClaimFor(host.root));
    await publisher.sync();
  } finally { await publisher.close(); }
  await host.reopen();
  await host.migrate();
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, 'global')).body.trim(), 'global-body');
  assert.ok(fs.existsSync(globalReceipt));
});

function ownerClaimFor(ownerRoot: string) {
  return JSON.stringify({ schemaVersion: 1, ownerRootSha256: createHash('sha256').update(path.resolve(ownerRoot)).digest('hex') });
}

async function writeShelfSkill(shelf: string, slug: string, body: string) {
  const dir = path.join(shelf, 'skills', slug);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  await fsp.writeFile(file, '---\nname: ' + slug + '\ndescription: Legacy fixture\n---\n\n' + body + '\n');
  return file;
}

test('pending global import preserves a deletion and a newer edit, including hold fallback', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  const shelf = path.join(host.profile, 'bot-skills', bot);
  const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
  const removed = await writeShelfSkill(shelf, 'remove-me', 'legacy removed');
  await writeShelfSkill(shelf, seedSkill.slug, 'legacy before edit');
  await writeShelfSkill(shelf, 'untouched', 'untouched old skill');
  await fsp.writeFile(claim, '');
  await saveBotSkill(host.root, bot, { ...seedSkill, body: 'before edit' });
  await host.invoke('skills:delete', bot, 'remove-me');
  await host.invoke('skills:save', bot, { ...seedSkill, body: 'new edit' });
  await fsp.writeFile(claim, ownerClaimFor(host.root));
  host.hold(true);
  await host.reopen();
  assert.equal(await host.invoke('skills:read', bot, 'remove-me'), null);
  assert.deepEqual((await host.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug).sort(), [seedSkill.slug, 'untouched']);
  host.hold(false);
  await host.migrate();
  await host.reopen();
  assert.equal(await host.invoke('skills:read', bot, 'remove-me'), null);
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim(), 'new edit');
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, 'untouched')).body.trim(), 'untouched old skill');
  assert.match(await fsp.readFile(removed, 'utf8'), /legacy removed/);
});

test('re-upgrade keeps a current skill filled back by legacy Desktop despite a tombstone', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  const oldHome = botProfileDir(host.profile, bot);
  const home = botProfileDir(host.root, bot);
  const global = path.join(host.profile, 'bot-skills', bot);
  const claimName = '.cindy-owner-claim-v1.json';
  await writeShelfSkill(oldHome, seedSkill.slug, 'restored by old Desktop');
  await writeShelfSkill(global, seedSkill.slug, 'global duplicate');
  await fsp.writeFile(path.join(oldHome, claimName), '');
  await fsp.writeFile(path.join(global, claimName), '');
  await saveBotSkill(host.root, bot, seedSkill);
  await host.invoke('skills:delete', bot, seedSkill.slug);
  assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
  await fsp.writeFile(path.join(oldHome, claimName), ownerClaimFor(host.root));
  await fsp.cp(path.join(oldHome, 'skills', seedSkill.slug), path.join(home, 'skills', seedSkill.slug), {
    recursive: true, force: false, errorOnExist: true,
  });
  await fsp.writeFile(path.join(home, '.cindy-home-migration-v1.json'), '{"schemaVersion":1}');
  await fsp.writeFile(path.join(global, claimName), ownerClaimFor(host.root));
  await host.reopen();
  await host.migrate();
  await host.reopen();
  assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim(), 'restored by old Desktop');
});

test('the deletion rename commits a tombstone even if cleanup is interrupted', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  const shelf = path.join(host.profile, 'bot-skills', bot);
  const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
  await writeShelfSkill(shelf, seedSkill.slug, 'legacy duplicate');
  await fsp.writeFile(claim, '');
  await saveBotSkill(host.root, bot, seedSkill);
  const { writeFileSync } = fs;
  let interrupted = false;
  const compact = testContext.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFileSync>) => {
    if (typeof args[0] === 'string' && path.basename(args[0]) === 'touched') {
      interrupted = true;
      throw Object.assign(new Error('tombstone cleanup interrupted'), { code: 'EIO' });
    }
    return writeFileSync(...args);
  });
  syncBuiltinESMExports();
  try { await host.invoke('skills:delete', bot, seedSkill.slug); }
  finally { compact.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(interrupted, true);
  await fsp.writeFile(claim, ownerClaimFor(host.root));
  await host.reopen();
  await host.migrate();
  assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
});

for (const publication of ['interrupted', 'competing owner', 'no hard links'] as const) {
  test(`legacy skill claim publication: ${publication}`, { timeout: 60_000 }, async testContext => {
    const host = await fixture(testContext);
    await host.addBot(bot);
    const shelf = path.join(host.profile, 'bot-skills', bot);
    const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
    const skill = path.join(shelf, 'skills', seedSkill.slug);
    await fsp.mkdir(skill, { recursive: true });
    await fsp.writeFile(path.join(skill, 'SKILL.md'), '---\nname: Old skill\ndescription: Fixture\n---\n\n' + seedSkill.body);
    const expected = { schemaVersion: 1, ownerRootSha256: createHash('sha256').update(path.resolve(host.root)).digest('hex') };
    const competing = JSON.stringify({ ...expected, ownerRootSha256: 'a'.repeat(64) });
    const { linkSync } = fs;
    let publicationAttempts = 0;
    const publish = testContext.mock.method(fs, 'linkSync', (from: string, to: string) => {
      if (to !== claim) return linkSync(from, to);
      publicationAttempts++;
      assert.equal(path.dirname(from), shelf);
      assert.deepEqual(JSON.parse(fs.readFileSync(from, 'utf8')), expected);
      assert.equal(fs.existsSync(claim), false);
      if (publication === 'competing owner') fs.writeFileSync(claim, competing, { flag: 'wx' });
      const code = publication === 'interrupted' ? 'EIO' : publication === 'competing owner' ? 'EEXIST' : 'ENOTSUP';
      throw Object.assign(new Error(code), { code });
    });
    syncBuiltinESMExports();
    try {
      await host.reopen();
      if (publication === 'interrupted') {
        await assert.rejects(host.migrate(), (error: unknown) => error instanceof AggregateError && error.errors[0]?.code === 'EIO');
        assert.equal(fs.existsSync(claim), false);
      } else {
        await host.migrate();
      }
    } finally { publish.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(publicationAttempts, 1);
    assert.deepEqual((await fsp.readdir(shelf)).sort(), publication === 'interrupted' ? ['skills'] : [path.basename(claim), 'skills']);
    await host.reopen();
    await host.migrate();
    if (publication === 'competing owner') {
      assert.equal(await fsp.readFile(claim, 'utf8'), competing);
      assert.equal(await host.invoke('skills:read', bot, seedSkill.slug), null);
    } else {
      assert.deepEqual(JSON.parse(await fsp.readFile(claim, 'utf8')), expected);
      assert.equal((await host.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim(), seedSkill.body);
    }
  });
}

test('held cold skill reads distinguish an unclaimed shelf from an empty or foreign shelf', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const shelf = path.join(h.profile, 'bot-skills', bot);
  const skills = path.join(shelf, 'skills', seedSkill.slug);
  const claim = path.join(shelf, '.cindy-owner-claim-v1.json');
  await fsp.mkdir(skills, { recursive: true });
  await fsp.writeFile(path.join(skills, 'SKILL.md'), '---\nname: Existing skill\ndescription: Recorded before upgrade\n---\n\n## Old procedure\n');
  h.hold(true);
  await h.reopen();
  const before = h.fingerprint();
  const pending = { code: 'PRECONDITION_FAILED', message: /legacy skills.*awaiting.*migration/i };
  await assert.rejects(h.invoke('skills:list', bot), pending);
  await assert.rejects(h.invoke('skills:read', bot, seedSkill.slug), pending);
  assert.equal(fs.existsSync(claim), false);
  assert.deepEqual(h.fingerprint(), before);

  h.hold(false);
  await h.migrate();
  assert.deepEqual((await h.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug), [seedSkill.slug]);
  assert.equal((await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim(), seedSkill.body);
  const claimed = await fsp.readFile(claim, 'utf8');
  await h.reopen('fixture-companion-b');
  await h.addBot(bot);
  h.hold(true);
  const foreignBefore = h.fingerprint();
  assert.deepEqual(await h.invoke('skills:list', bot), []);
  assert.equal(await h.invoke('skills:read', bot, seedSkill.slug), null);
  assert.deepEqual(h.fingerprint(), foreignBefore);
  h.hold(false);
  await h.migrate();
  assert.deepEqual(await h.invoke('skills:list', bot), []);
  assert.equal(await fsp.readFile(claim, 'utf8'), claimed);
});

test('legacy Home and shelves cannot reactivate an owner-disabled skill after two cold opens', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  await saveBotSkill(h.profile, bot, { ...seedSkill, body: 'Old active Home skill' });
  const shelf = path.join(h.root, 'bot-skills', bot, 'skills', seedSkill.slug);
  await fsp.mkdir(shelf, { recursive: true });
  await fsp.copyFile(path.join(botProfileDir(h.profile, bot), 'skills', seedSkill.slug, 'SKILL.md'), path.join(shelf, 'SKILL.md'));
  await saveBotSkill(h.root, bot, { ...seedSkill, body: 'Edited and disabled by the owner' });
  await setBotSkillEnabled(h.root, bot, seedSkill.slug, false);
  for (let reopen = 0; reopen < 2; reopen++) {
    await h.reopen();
    await h.migrate();
    const skills = await h.invoke<BotSkillSummary[]>('skills:list', bot);
    assert.deepEqual(skills.map(skill => [skill.slug, skill.enabled]), [[seedSkill.slug, false]]);
    const detail = await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug);
    assert.equal(detail.enabled, false);
    assert.equal(detail.body, 'Edited and disabled by the owner');
    assert.equal(fs.existsSync(path.join(botSkillsDir(h.root, bot), seedSkill.slug, 'SKILL.md')), false);
    const mountable = await Array.fromAsync(iterateBotSkillRuntimeSummaries(h.root, bot));
    assert.ok(mountable.every(skill => skill.slug !== seedSkill.slug));
  }
  assert.equal(fs.existsSync(path.join(shelf, 'SKILL.md')), true);
});

test('a skill save refreshes only on an idle Host send without interrupting background work', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await seedLegacy(h);
  await h.migrate();
  const maker = createFakeMaker();
  const loaded = new Map<string, string>();
  const create = maker.createSession.bind(maker);
  maker.createSession = async options => {
    const runtime = await create(options);
    loaded.set(runtime.instanceId, (await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug)).body.trim());
    return runtime;
  };
  const persisted: Array<{ sessionId: string }> = [];
  const queue = createInputQueue({
    getMaker: () => maker, hub: { publish() {} }, statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'claude-code', model: 'stored-model',
      workingDir: h.root, providerId: 'xd', permissionMode: 'ask', planModeEnabled: false }),
    persistMessage: async (id: string, input: Record<string, unknown>) => { persisted.push({ sessionId: id, ...input }); },
    readAuthorizationHistory: async (id: string) => persisted.filter(row => row.sessionId === id),
    sent() {}, admitLocalRoute: async () => {},
  });
  t.after(() => queue.dispose());
  const id = bot + '-session';
  h.onRefresh(queue.refreshCompanionResources);
  async function send(text: string) {
    const delivered = Promise.withResolvers<void>();
    const off = maker.onSent((sessionId: string) => {
      if (sessionId === id && maker.getSession(id)?.sent.includes(text)) delivered.resolve();
    });
    try {
      await queue.enqueue(id, { clientId: text, text });
      await delivered.promise;
    } finally { off(); }
  }
  await send('first');
  const before = maker.getSession(id);
  assert.equal(loaded.get(before.instanceId), seedSkill.body);
  before.backgroundTasks.push({ taskId: 'fixture-background-task' });
  const old = await h.invoke<BotSkillDetail>('skills:read', bot, seedSkill.slug);
  await h.invoke('skills:save', bot, { ...seedSkill, expectedUpdatedAt: old.updatedAt, body: 'Saved before the next turn' });
  assert.equal(maker.getSession(id), before);
  before.emit({ type: 'done', data: {} });
  await send('second');
  assert.equal(maker.getSession(id), before, 'the next send must not close a runtime with a background task');
  assert.deepEqual(before.sent, ['first', 'second']);
  assert.equal(loaded.get(before.instanceId), seedSkill.body);

  before.backgroundTasks.length = 0;
  before.pendingWakeContinuations = 1;
  before.emit({ type: 'done', data: {} });
  await send('third');
  assert.equal(maker.getSession(id), before, 'a pending wake continuation must also keep its runtime');
  assert.deepEqual(before.sent, ['first', 'second', 'third']);

  before.pendingWakeContinuations = 0;
  before.emit({ type: 'done', data: {} });
  await send('fourth');
  assert.notEqual(maker.getSession(id), before);
  assert.deepEqual(maker.getSession(id)?.sent, ['fourth']);
  assert.equal(loaded.get(maker.getSession(id).instanceId), 'Saved before the next turn');
  assert.deepEqual(h.refreshes, [id]);
});

test('all companion skill writes are refused with zero side effects while held', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await seedLegacy(h);
  await h.reopen();
  h.hold(true);
  const held = h.fingerprint();
  for (const [action, ...args] of [
    ['skills:save', bot, seedSkill], ['skills:set-enabled', bot, 'legacy-skill', false], ['skills:delete', bot, 'legacy-skill'],
  ] as const) {
    const response = await h.request(action, ...args);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'PRECONDITION_FAILED');
  }
  assert.deepEqual(h.fingerprint(), held);
  assert.deepEqual(h.refreshes, []);
});

test('the commit fence rechecks a full hold cycle during a skill source read', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await seedLegacy(h);
  await h.migrate();
  const latch = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  const read = fsp.readFile;
  let blocked = false;
  t.mock.method(fsp, 'readFile', async (file: string, options: never) => {
    const value = await read(file, options);
    if (!blocked && String(file).endsWith(path.join('legacy-skill', 'SKILL.md'))) {
      blocked = true;
      latch.resolve();
      await proceed.promise;
    }
    return value;
  });
  const before = h.fingerprint();
  const response = h.request('skills:save', bot, { ...seedSkill, body: 'Never committed' });
  await latch.promise;
  h.hold(true);
  h.hold(false);
  proceed.resolve();
  assert.equal((await response).status, 409);
  assert.deepEqual(h.fingerprint(), before);
  assert.deepEqual(h.refreshes, []);
});

test('finalizeReply discards a previous owner or DB result at the HTTP write boundary', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await seedLegacy(h);
  await h.migrate();
  for (const change of [h.replaceDb, h.switchOwner]) {
    const latch = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    h.lateReply(() => { latch.resolve(); return proceed.promise; });
    const response = h.request('skills:list', bot);
    await latch.promise;
    change();
    proceed.resolve();
    const reply = await response;
    assert.equal(reply.status, 409);
    assert.equal((await reply.json()).error.code, 'owner_scope_changed');
  }
  assert.deepEqual(h.refreshes, []);
});

function legacyMigrationLock(profile: string, botId: string) {
  const directory = path.join(profile, '.cindy-bot-skills-locks');
  return { directory, file: path.join(directory, createHash('sha256').update(JSON.stringify([ownerId, botId])).digest('hex') + '.lock') };
}

test('a Host skill write behind a Desktop migration lock publishes nothing and succeeds once the lock is released', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const source = await writeShelfSkill(path.join(h.root, 'bot-skills', bot), 'legacy-local', 'Existing skill');
  const home = botProfileDir(h.root, bot);
  const target = path.join(home, 'skills', 'legacy-local', 'SKILL.md');
  const lock = legacyMigrationLock(h.profile, bot);
  await fsp.mkdir(lock.directory, { recursive: true, mode: 0o700 });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let holding!: () => void;
  const held = new Promise<void>(resolve => { holding = resolve; });
  const desktop = withSecurityBoundaryLock(lock.file, { label: 'fixture-desktop-skill-migration' }, async status => {
    assert.equal(status.held, true);
    holding();
    await released;
  });
  await held;
  try {
    await assert.rejects(h.invoke('skills:save', bot, seedSkill), { code: 'PRECONDITION_FAILED', message: /being migrated/ });
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(path.join(home, 'skills', seedSkill.slug)), false);
    assert.match(await fsp.readFile(source, 'utf8'), /Existing skill/);
    assert.deepEqual(h.refreshes, []);
  } finally {
    release();
    await desktop;
  }
  await h.invoke('skills:save', bot, seedSkill);
  assert.match(await fsp.readFile(target, 'utf8'), /Existing skill/);
  assert.deepEqual((await h.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug).sort(), ['legacy-local', seedSkill.slug].sort());
});

test('a buddy deleted while the Host takes the migration lock refuses the skill write as not found', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const source = await writeShelfSkill(path.join(h.root, 'bot-skills', bot), 'legacy-local', 'Existing skill');
  const home = botProfileDir(h.root, bot);
  const lock = legacyMigrationLock(h.profile, bot);
  const mkdir = fsp.mkdir;
  let deleted = false;
  const deleteDuringLock = t.mock.method(fsp, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
    if (args[0] === lock.directory && !deleted) {
      deleted = true;
      await h.setBotStatus(bot, 'deleting');
    }
    return mkdir(...args);
  });
  try { await assert.rejects(h.invoke('skills:save', bot, seedSkill), { code: 'NOT_FOUND' }); }
  finally { deleteDuringLock.mock.restore(); }
  assert.ok(deleted);
  assert.equal(fs.existsSync(path.join(home, 'skills', 'legacy-local')), false);
  assert.equal(fs.existsSync(path.join(home, 'skills', seedSkill.slug)), false);
  assert.match(await fsp.readFile(source, 'utf8'), /Existing skill/);
  assert.deepEqual(h.refreshes, []);
});

test('local project and delegation lists use the admitted account without repairing its records', async t => {
  const f = await fixture(t);
  await f.addBot(bot);
  await setBotLinkedProject(f.root, bot, { path: f.profile }, true, () => {});
  await f.client.drizzle.insert(botDelegations).values({ id: 'job', requestingBotId: bot, objective: 'Read history', createdAt: 1, updatedAt: 2 }).run();
  const baseline = f.fingerprint();
  const projects = await f.invoke<Array<{ path: string; linked: boolean }>>('projects:list', bot);
  assert.deepEqual(projects.map(row => [row.path, row.linked]), [[f.profile, true]]);
  const history = (id: string) => f.proxy.invoke(findHostIpcEntry('maker:bot-delegations:list')!, [id]);
  const result = await history(bot + '-session') as { delegations: Array<{ id: string; objective: string }> };
  assert.deepEqual(result.delegations.map(row => [row.id, row.objective]), [['job', 'Read history']]);
  assert.equal((await history('unknown') as { ok: boolean }).ok, false);
  assert.deepEqual(f.fingerprint(), baseline);
  for (const [action, id] of [['projects:list', bot], ['maker:bot-delegations:list', bot + '-session']] as const) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.lateReply(() => { entered.resolve(); return release.promise; });
    const response = f.request(action, id);
    await entered.promise;
    f.replaceDb();
    release.resolve();
    const stale = await response;
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, 'owner_scope_changed');
  }
  await f.client.drizzle.update(botProfiles).set({ hiddenAt: 1 }).where(eq(botProfiles.id, bot)).run();
  await assert.rejects(f.invoke('projects:list', bot), /NOT_FOUND|Buddy not found/);
  await f.reopen('another-fixture-owner');
  assert.equal((await history(bot + '-session') as { ok: boolean }).ok, false);
});

for (const kind of ['file', 'directory'] as const) {
  test(`project list refuses a redirected ${kind} while preserving the missing-file result`, async t => {
    const f = await fixture(t);
    await f.addBot(bot);
    assert.deepEqual(await f.invoke('projects:list', bot), []);
    const directory = botProfileDir(f.root, bot);
    const other = botProfileDir(ownerScopedPath(f.profile, 'fixture-companion-b'), bot);
    await fsp.mkdir(other, { recursive: true });
    await fsp.writeFile(path.join(other, 'workbench.json'), '{"directories":[]}');
    if (kind === 'directory') {
      await fsp.mkdir(path.dirname(directory), { recursive: true });
      await fsp.symlink(other, directory, 'junction');
    } else {
      await fsp.mkdir(directory, { recursive: true });
      try {
        await fsp.symlink(path.join(other, 'workbench.json'), path.join(directory, 'workbench.json'), 'file');
      } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        t.skip('Windows requires file symlink privileges');
        return;
      }
    }
    await assert.rejects(f.invoke('projects:list', bot), { code: 'PRECONDITION_FAILED' });
  });
}

test('project list retains the original buddy directory handle while the workbench is opened', async t => {
  const f = await fixture(t);
  await f.addBot(bot);
  const home = botProfileDir(f.root, bot);
  const file = path.join(home, 'workbench.json');
  await fsp.mkdir(home, { recursive: true });
  await fsp.writeFile(file, '{"directories":[]}');
  const replacement = await fsp.mkdtemp(path.join(path.dirname(home), 'replacement-'));
  await fsp.writeFile(path.join(replacement, 'workbench.json'), '{"directories":[]}');
  const open = fsp.open;
  let swapped = false;
  const swap = t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === file && !swapped) {
      swapped = true;
      await fsp.rename(home, home + '-original');
      await fsp.rename(replacement, home);
    }
    return open(...args);
  });
  try {
    await assert.rejects(f.invoke('projects:list', bot), { code: 'PRECONDITION_FAILED' });
    assert.equal(swapped, true);
  } finally { swap.mock.restore(); }
});
