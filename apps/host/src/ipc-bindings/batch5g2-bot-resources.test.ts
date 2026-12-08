import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildBotMemoryScopeKey, MakerMemoryManager, resolveExistingMemoryFilename, resolveMemoryScopeKey } from '@cindy/maker-core';
import { BOT_RESOURCES_IPC, findHostIpcEntry, HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { MemoryStorage } from '../../../../packages/maker-core/src/memory/storage.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfileDir, botProfileMemoryDir, writeBotProfileFolder } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { provisionDecoupledWorkspace } from '../../../desktop/src/main/workspace-migration/service.js';
import { teammateProjectMemoryDir, teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { iterateBotSkillRuntimeSummaries } from '../../../desktop/src/main/maker-ipc/botSkillRuntimeSource.js';
import { deleteBotSkillForBot } from '../../../desktop/src/main/maker-ipc/botSkillService.js';
import { botSkillsDir, saveBotSkill, saveBotSkillSource, setBotProjectSkillsDir, setBotSkillEnabled } from '../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotMemoryDetail, BotMemorySummary } from '../../../desktop/src/shared/botMemory.js';
import type { BotCoreSkill, BotSkillDetail, BotSkillSummary } from '../../../desktop/src/shared/botSkill.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostMemoryManager } from '../agent/memory.js';
import { holdError } from '../agent/profile-hold.js';
import { LOGGER } from '../agent/runtime.js';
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
const seedMemory = { type: 'project', name: 'preference', title: 'Existing memory', description: 'Project facts',
  body: 'An existing durable preference.' } as const;
const seedSkill = { name: 'Existing skill', description: 'Recorded before upgrade', slug: 'legacy-skill', body: '## Old procedure' };

async function fixture(t: TestContext) {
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
  const legacyHostCwd = path.join(profile, 'legacy-host-cwd');
  let legacyHostCwds = [legacyHostCwd];
  const refreshes: string[] = [];
  let onRefresh: ((id: string) => void) | undefined;
  const manager = () => createHostMemoryManager({
    userDataDir: profile, ownerId: dbOwnerId, profileHold: () => held ? 'Fixture hold' : null, profileHoldGeneration: () => generation,
  });
  let memory = manager();
  cleanup.after(() => memory.dispose());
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
    botResources: { ...admission, legacyHostCwds: () => legacyHostCwds, memory: () => memory, refreshRuntime(id) {
      refreshes.push(id);
      onRefresh?.(id);
    } },
  } satisfies Pick<HostAssemblySources, 'profileDir' | 'runtime' | 'eventHub' | 'assertWritable' | 'github' | 'botResources'>);
  const bindings = mergeHostIpcBindings(assembleHostFamilies(
    HOST_FAMILY_ASSEMBLY.filter(family => family.family === 'bot-resources'), assembly,
  ));
  const mismatches: string[] = [];
  const route = createHostIpcRoute({ ...admission, instanceId, entries: BOT_RESOURCES_IPC, bindings,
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
    const entry = findHostIpcEntry(channel(action))!;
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
    root, profile, legacyHostCwd, refreshes, memory: () => memory, addBot, invoke, request, fingerprint,
    launchFrom(cwd: string, installRoot?: string) { legacyHostCwds = installRoot ? [cwd, installRoot] : [cwd]; },
    onRefresh(callback: (id: string) => void) { onRefresh = callback; },
    migrate: () => migrateAssembledBotResources(assembly),
    async reopen(nextOwnerId = dbOwnerId) {
      memory.dispose();
      clearCurrentDbClient(client);
      await client.dispose();
      if (nextOwnerId !== dbOwnerId) {
        dbOwnerId = nextOwnerId;
        configureHostOwner({ userDataDir: profile, ownerId: dbOwnerId });
      }
      opened = await open();
      client = makeClient(opened);
      setCurrentDbClient(client, dbOwnerId);
      memory = manager();
    },
    hold(value: boolean) { if (value) generation++; held = value; },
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
  const { filename } = await (await h.memory().getStore(buildBotMemoryScopeKey(bot), { skipDisabledCheck: true })).write(seedMemory);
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
  const projectMemory = await h.memory().getStore(await resolveMemoryScopeKey(projectWorkspace), { skipDisabledCheck: true });
  await projectMemory.writeRaw('notes.md', '# Retained project note\n\nOld workspace facts\n');
  return filename;
}

test('parent companion memory, home and project skills survive Host reopen and can be edited in place', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const filename = await seedLegacy(h);
  await h.reopen();
  await h.migrate();
  const home = botProfileDir(h.root, bot);
  assert.equal(await fsp.readFile(path.join(home, 'workspace', 'existing.txt'), 'utf8'), 'Existing workspace data');
  const before = h.fingerprint();
  h.hold(true);
  const core = await h.invoke<BotCoreSkill>('skills:core');
  assert.ok(core.name && core.body);
  const summaries = await h.invoke<BotSkillSummary[]>('skills:list', bot);
  assert.deepEqual(summaries.map(s => [s.slug, s.enabled]).sort(), [['disabled', false], ['legacy-skill', undefined]]);
  const disabled = await h.invoke<BotSkillDetail>('skills:read', bot, 'disabled');
  assert.equal(disabled.enabled, false);
  assert.equal((await h.invoke<BotSkillSummary[]>('skills:list', projectBot))[0]?.slug, 'project-skill');
  assert.equal((await h.invoke<BotMemorySummary[]>('memory:list', bot, 'durable'))[0]?.filename, filename);
  const memory = await h.invoke<BotMemoryDetail>('memory:read', bot, filename);
  assert.equal(memory.body, seedMemory.body);
  const projectMemory = await h.invoke<BotMemoryDetail>('memory:read', projectBot, 'notes.md');
  assert.match(projectMemory.body, /Old workspace facts/);
  assert.deepEqual(h.fingerprint(), before, 'held cold reads never touch disk');

  h.hold(false);
  const edit = { botId: bot, filename, title: memory.title, body: 'Edited by the window', expectedUpdatedAt: memory.updatedAt };
  const updated = await h.invoke<BotMemoryDetail>('memory:update', edit);
  await assert.rejects(h.invoke('memory:update', edit), { code: 'PRECONDITION_FAILED' });
  await h.invoke('skills:save', bot, { slug: 'disabled', name: disabled.name, description: disabled.description,
    body: 'Edited disabled skill', expectedUpdatedAt: disabled.updatedAt });
  assert.match(await fsp.readFile(path.join(home, 'disabled-skills', 'disabled', 'SKILL.md'), 'utf8'), /allowed-tools: Read/);
  await h.invoke('skills:set-enabled', bot, 'disabled', true);
  await h.invoke('skills:delete', bot, 'legacy-skill');
  await h.invoke('memory:delete', { botId: bot, filename, expectedUpdatedAt: updated.updatedAt });
  await h.reopen();
  await h.migrate();
  assert.deepEqual((await h.invoke<BotSkillSummary[]>('skills:list', bot)).map(skill => skill.slug), ['disabled']);
  assert.equal(await h.invoke('skills:read', bot, 'legacy-skill'), null);
  assert.deepEqual(await h.invoke('memory:list', bot), []);
  assert.match((await h.invoke<BotMemoryDetail>('memory:read', projectBot, 'notes.md')).body, /Old workspace facts/);
  assert.ok(h.refreshes.includes(bot + '-session'));
});

test('Host uses one verified physical workspace for relocated project skills and memory', { timeout: 60_000 }, async t => {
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
  await fsp.mkdir(path.join(physical, '.cindy', 'memory'), { recursive: true });
  const physicalSeed = new MakerMemoryManager({ basePath: h.root, sqliteFactory: createBetterSqliteDatabase,
    agents: {}, logger: LOGGER.child('relocated-workspace-memory-fixture'), resolveStorageDir: () => path.join(physical, '.cindy', 'memory') });
  const { filename } = await (async () => {
    try {
      const projectStore = await physicalSeed.getStore(await resolveMemoryScopeKey(logical), { skipDisabledCheck: true });
      return await projectStore.write({ ...seedMemory, name: 'relocated-note', title: 'Seeded note', body: 'Initial physical workspace content' });
    } finally { physicalSeed.dispose(); }
  })();
  await writeShelfSkill(path.join(h.root, 'bot-skills', projectBot), 'legacy-relocated', 'Imported skill');
  await h.reopen();
  await h.migrate();
  const skill = await h.invoke<BotSkillDetail>('skills:read', projectBot, 'relocated-skill');
  assert.equal(skill.body.trim(), 'Relocated skill');
  assert.equal((await h.invoke<BotSkillDetail>('skills:read', projectBot, 'legacy-relocated')).body, 'Imported skill');
  await h.invoke('skills:save', projectBot, { ...seedSkill, slug: 'relocated-skill', expectedUpdatedAt: skill.updatedAt });
  assert.match(await fsp.readFile(path.join(skillDir, 'SKILL.md'), 'utf8'), /Old procedure/);
  assert.deepEqual((await h.invoke<BotMemorySummary[]>('memory:list', projectBot)).map(item => item.filename), [filename]);
  const current = (await h.invoke<BotMemoryDetail>('memory:read', projectBot, filename));
  const written = await h.invoke<BotMemoryDetail>('memory:update', { botId: projectBot, filename, title: current.title, body: 'Physical workspace write', expectedUpdatedAt: current.updatedAt });
  assert.equal(written.body, 'Physical workspace write');
  assert.equal(await fsp.readFile(path.join(physical, '.cindy', 'memory', filename), 'utf8').then(value => value.includes('Physical workspace write')), true);
});

for (const unavailable of ['unregistered', 'foreign owner', 'foreign companion', 'offline', 'replaced', '.agents', '.cindy'] as const) {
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
    await assert.rejects(h.invoke('memory:list', projectBot), refused);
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

async function writePreviousHostMemory(h: Awaited<ReturnType<typeof fixture>>, cwd: string,
  name: string = seedMemory.name, body: string = seedMemory.body) {
  const directory = path.resolve(cwd, botProfileMemoryDir(bot, h.root));
  const old = new MakerMemoryManager({
    basePath: h.root,
    sqliteFactory: createBetterSqliteDatabase,
    agents: {},
    logger: LOGGER.child('legacy-companion-memory-fixture'),
    resolveStorageDir: () => directory,
  });
  try {
    const store = await old.getStore(buildBotMemoryScopeKey(bot));
    const { filename } = await store.write({ ...seedMemory, name, body });
    assert.equal((await store.read(filename)).body, body);
    return { directory, filename };
  } finally { old.dispose(); }
}

test('Host preserves a legacy workspace when its destination does not support hard links', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const source = teammateWorkspaceDir(h.profile, bot);
  const target = teammateWorkspaceDir(h.root, bot);
  const receipt = path.join(botProfileDir(h.root, bot), '.cindy-home-migration-v1.json');
  await fsp.mkdir(source, { recursive: true });
  await fsp.mkdir(target, { recursive: true });
  await fsp.writeFile(path.join(source, 'retained.txt'), 'Legacy workspace file');
  await fsp.writeFile(path.join(source, 'edited.txt'), 'Legacy version');
  await fsp.writeFile(path.join(target, 'edited.txt'), 'Newer version');
  const link = fs.linkSync;
  let failure = 'EIO';
  let attempts = 0;
  const mock = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    if (to !== path.join(target, 'retained.txt')) return link(from, to);
    attempts++;
    throw Object.assign(new Error(failure), { code: failure });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(h.migrate(), (error: unknown) => error instanceof AggregateError && error.errors[0]?.code === 'EIO');
    assert.equal(fs.existsSync(receipt), false);
    assert.equal(fs.existsSync(path.join(target, 'retained.txt')), false);
    failure = 'ENOTSUP';
    await h.migrate();
    assert.equal(attempts, 2);
    assert.equal(await fsp.readFile(path.join(target, 'retained.txt'), 'utf8'), 'Legacy workspace file');
    assert.equal(await fsp.readFile(path.join(target, 'edited.txt'), 'utf8'), 'Newer version');
    assert.equal(await fsp.readFile(path.join(source, 'retained.txt'), 'utf8'), 'Legacy workspace file');
    assert.ok(fs.existsSync(receipt));
    await h.reopen();
    const before = h.fingerprint();
    await h.migrate();
    assert.deepEqual(h.fingerprint(), before);
    assert.equal(attempts, 2);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Host preserves an ambiguous interrupted workspace copy and a late external file', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const source = teammateWorkspaceDir(h.profile, bot);
  const target = teammateWorkspaceDir(h.root, bot);
  const interrupted = path.join(target, 'interrupted.txt');
  const collision = path.join(target, 'late.txt');
  const receipt = path.join(botProfileDir(h.root, bot), '.cindy-home-migration-v1.json');
  const intentRoot = path.join(h.root, '.cindy-legacy-file-publication-v1');
  const legacy = 'A complete legacy file';
  const partial = Buffer.alloc(Buffer.byteLength(legacy));
  partial.write(legacy.slice(0, 7));
  await fsp.mkdir(source, { recursive: true });
  await fsp.writeFile(path.join(source, 'interrupted.txt'), legacy);
  const link = fs.linkSync;
  const { openSync, writeSync } = fs;
  const unlink = fs.unlinkSync;
  let interruptedStage: string | undefined;
  let interruptedFd: number | undefined;
  let interrupt = true;
  let collisions = 0;
  const linkMock = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    if (to !== interrupted && to !== collision) return link(from, to);
    if (to === interrupted) interruptedStage = from;
    throw Object.assign(new Error('links unsupported'), { code: 'ENOTSUP' });
  });
  const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    const [file, flags] = args;
    if (file === interrupted && interrupt && isExclusiveWrite(flags)) {
      assert.equal(fs.readFileSync(interruptedStage!, 'utf8'), legacy);
      const intents = fs.readdirSync(intentRoot);
      assert.equal(intents.length, 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(intentRoot, intents[0]), 'utf8')), {
        target: interrupted, stage: path.basename(interruptedStage!), size: Buffer.byteLength(legacy),
        sha256: createHash('sha256').update(legacy).digest('hex'),
      });
      interruptedFd = openSync(...args);
      return interruptedFd;
    }
    if (file === collision && isExclusiveWrite(flags)) {
      fs.writeFileSync(file, 'External file arrived at publication', { flag: 'wx' });
      collisions++;
    }
    return openSync(...args);
  });
  const writeMock = t.mock.method(fs, 'writeSync', (fd: number, buffer: NodeJS.ArrayBufferView | string,
    offset?: number | null, length?: number | BufferEncoding | null, position?: number | null) => {
    if (interrupt && fd === interruptedFd) {
      writeSync(fd, partial, 0, partial.length, null);
      throw Object.assign(new Error('interrupted copy'), { code: 'EIO' });
    }
    return typeof buffer === 'string' ? writeSync(fd, buffer, offset, length as BufferEncoding | undefined)
      : writeSync(fd, buffer, offset, length as number | null | undefined, position);
  });
  const unlinkMock = t.mock.method(fs, 'unlinkSync', (file: string) => {
    if (!interrupt || file !== interruptedStage) unlink(file);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(h.migrate(), (error: unknown) => error instanceof AggregateError && error.errors[0]?.code === 'EIO');
    assert.deepEqual(await fsp.readFile(interrupted), partial);
    assert.equal(await fsp.readFile(path.join(source, 'interrupted.txt'), 'utf8'), legacy);
    assert.ok(interruptedStage && fs.existsSync(interruptedStage));
    assert.equal(fs.existsSync(receipt), false);
    await fsp.writeFile(path.join(source, 'late.txt'), 'Legacy external-collision file');

    interrupt = false;
    await h.reopen();
    await h.migrate();
    assert.deepEqual(await fsp.readFile(interrupted), partial);
    assert.equal(await fsp.readFile(collision, 'utf8'), 'External file arrived at publication');
    assert.equal(await fsp.readFile(path.join(source, 'late.txt'), 'utf8'), 'Legacy external-collision file');
    assert.equal(fs.existsSync(interruptedStage), false);
    assert.deepEqual(await fsp.readdir(intentRoot), [createHash('sha256').update(interrupted).digest('hex') + '.json']);
    assert.ok(fs.existsSync(receipt));
    await h.reopen();
    const before = h.fingerprint();
    await h.migrate();
    assert.deepEqual(h.fingerprint(), before);
    assert.equal(collisions, 1);
  } finally {
    unlinkMock.mock.restore();
    openMock.mock.restore();
    writeMock.mock.restore();
    linkMock.mock.restore();
    syncBuiltinESMExports();
  }
});

function isExclusiveWrite(flags: Parameters<typeof fs.openSync>[1]): boolean {
  const exclusive = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  return typeof flags === 'number' && (flags & exclusive) === exclusive;
}

for (const interruption of ['missing', 'complete', 'created by user', 'edited by user', 'unreadable different size', 'unreadable same size', 'mode 000', 'I/O error'] as const) {
  const noReadMode = interruption === 'mode 000';
  const skip = noReadMode && (process.platform === 'win32' ? 'Windows chmod does not enforce POSIX read permissions'
    : process.getuid?.() === 0 ? 'root can read POSIX mode 000' : false);
  test('Host cold retry after interrupted publication: destination ' + interruption, { timeout: 60_000, skip }, async testContext => {
    const host = await fixture(testContext);
    await host.addBot(bot);
    const source = path.join(teammateWorkspaceDir(host.profile, bot), 'notes.txt');
    const target = path.join(teammateWorkspaceDir(host.root, bot), 'notes.txt');
    const legacy = 'legacy contents';
    let ioError = interruption === 'I/O error';
    const newer = interruption === 'unreadable same size' || noReadMode || ioError ? 'x'.repeat(legacy.length) : 'independent newer document';
    const unreadable = interruption.startsWith('unreadable');
    const conflict = interruption === 'created by user' || interruption === 'edited by user' || unreadable || noReadMode || ioError;
    const intentRoot = path.join(host.root, '.cindy-legacy-file-publication-v1');
    const receipt = path.join(botProfileDir(host.root, bot), '.cindy-home-migration-v1.json');
    await fsp.mkdir(path.dirname(source), { recursive: true });
    await fsp.writeFile(source, legacy);
    const { linkSync, openSync, writeSync } = fs;
    let interrupted = false;
    let rejectedReads = 0;
    const linkMock = testContext.mock.method(fs, 'linkSync', (from: string, to: string) => {
      if (to === target) throw Object.assign(new Error('links unsupported'), { code: 'ENOTSUP' });
      return linkSync(from, to);
    });
    const openMock = testContext.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === target && !interrupted && isExclusiveWrite(args[1])) {
        interrupted = true;
        if (interruption === 'complete' || interruption === 'edited by user') {
          const descriptor = openSync(...args);
          try {
            const bytes = Buffer.from(interruption === 'complete' ? legacy : 'partial');
            writeSync(descriptor, bytes, 0, bytes.length, null);
          } finally { fs.closeSync(descriptor); }
        }
        throw Object.assign(new Error('interrupted copy'), { code: 'EIO' });
      }
      if (args[0] === target && (unreadable || ioError)) {
        rejectedReads++;
        throw Object.assign(new Error('workspace document cannot be opened'), { code: ioError ? 'EIO' : 'EACCES' });
      }
      if (args[0] === target && noReadMode) {
        try { return openSync(...args); }
        catch (error) {
          rejectedReads++;
          assert.match(String((error as NodeJS.ErrnoException).code), /^(EACCES|EPERM)$/);
          throw error;
        }
      }
      return openSync(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(host.migrate(), (error: unknown) => error instanceof AggregateError && error.errors[0]?.code === 'EIO');
      const [intent] = await fsp.readdir(intentRoot);
      assert.ok(intent);
      const publication = path.join(intentRoot, intent);
      const evidence = await fsp.readFile(publication, 'utf8');
      if (interruption === 'created by user' || unreadable || noReadMode || ioError) {
        assert.equal(fs.existsSync(target), false);
        await fsp.writeFile(target, newer, { flag: 'wx' });
      }
      if (interruption === 'edited by user') {
        assert.equal(await fsp.readFile(target, 'utf8'), 'partial');
        await fsp.writeFile(target, newer, { flag: 'r+' });
      }
      if (noReadMode) await fsp.chmod(target, 0o000);
      const before = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      await host.reopen();
      if (ioError) {
        await assert.rejects(host.migrate(), (error: unknown) => error instanceof AggregateError && error.errors[0]?.code === 'EIO');
        assert.equal(fs.existsSync(receipt), false);
        assert.equal(await fsp.readFile(publication, 'utf8'), evidence);
        ioError = false;
        await host.reopen();
      }
      await host.migrate();
      assert.ok(fs.existsSync(receipt));
      const expectedReads = Number(interruption === 'unreadable same size' || noReadMode || interruption === 'I/O error');
      assert.equal(rejectedReads, expectedReads);
      await host.reopen();
      await host.migrate();
      assert.equal(rejectedReads, expectedReads);
      if (before) {
        const after = await fsp.stat(target, { bigint: true });
        assert.equal(after.ino, before.ino);
        assert.equal(after.mode, before.mode);
        assert.equal(after.mtimeNs, before.mtimeNs);
      }
      if (noReadMode) await fsp.chmod(target, 0o600);
      assert.equal(await fsp.readFile(target, 'utf8'), conflict ? newer : legacy);
      assert.equal(await fsp.readFile(source, 'utf8'), legacy);
      if (conflict) assert.equal(await fsp.readFile(publication, 'utf8'), evidence);
      else assert.deepEqual(await fsp.readdir(intentRoot), []);
    } finally {
      if (noReadMode && fs.existsSync(target)) await fsp.chmod(target, 0o600);
      openMock.mock.restore();
      linkMock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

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

test('an unverifiable legacy Home does not resurrect deleted skills or block memory migration', { timeout: 60_000 }, async testContext => {
  const host = await fixture(testContext);
  await host.addBot(bot);
  await saveBotSkill(host.profile, bot, { ...seedSkill, body: 'older body' });
  await saveBotSkill(host.root, bot, { ...seedSkill, body: 'current body' });
  const { filename } = await writePreviousHostMemory(host, host.legacyHostCwd);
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
    assert.ok(fs.existsSync(path.join(botProfileMemoryDir(host.root, bot), filename)));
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

test('previous Host memory at the misplaced path is imported once and is writable in the owner Home', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const { filename } = await writePreviousHostMemory(h, h.legacyHostCwd);
  h.hold(true);
  const before = h.fingerprint();
  const legacy = await h.invoke<BotMemoryDetail>('memory:read', bot, filename);
  assert.equal(legacy.body, seedMemory.body);
  assert.deepEqual(h.fingerprint(), before);
  h.hold(false);
  await h.migrate();
  assert.ok(fs.existsSync(path.join(botProfileMemoryDir(h.root, bot), filename)));
  await h.invoke('memory:delete', { botId: bot, filename, expectedUpdatedAt: legacy.updatedAt });
  await h.reopen();
  await h.migrate();
  assert.deepEqual(await h.invoke('memory:list', bot), []);
});

test('a changed Host launch directory recovers memory from the known install root and preserves an unknown source', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const oldCwd = h.legacyHostCwd;
  const { directory, filename } = await writePreviousHostMemory(h, oldCwd);
  const oldFile = path.join(directory, filename);
  const original = await fsp.readFile(oldFile, 'utf8');
  const nextCwd = path.join(h.profile, 'different-launch-directory');
  await fsp.mkdir(nextCwd);
  h.launchFrom(nextCwd);
  await h.reopen();
  await h.migrate();
  assert.deepEqual(await h.invoke('memory:list', bot), []);
  assert.equal(await fsp.readFile(oldFile, 'utf8'), original);

  const decoy = path.resolve(nextCwd, botProfileMemoryDir(bot, h.root));
  await fsp.mkdir(decoy, { recursive: true });
  await fsp.writeFile(path.join(decoy, 'meta.json'), JSON.stringify({ absPath: 'bot:other-partner' }));
  await fsp.writeFile(path.join(decoy, filename), original.replace(seedMemory.body, 'Wrong scope'));
  h.launchFrom(nextCwd, oldCwd);
  await h.reopen();
  assert.equal((await h.invoke<BotMemoryDetail>('memory:read', bot, filename)).body, seedMemory.body);
  await h.migrate();
  assert.equal(await fsp.readFile(path.join(botProfileMemoryDir(h.root, bot), filename), 'utf8'), original);
  assert.equal(await fsp.readFile(oldFile, 'utf8'), original);
});

test('sequential discovery of two legacy Host memory sources preserves each source and the current Home',
  { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    await h.addBot(bot);
    const first = path.join(h.profile, 'first');
    const second = path.join(h.profile, 'second');
    const alias = path.join(h.profile, 'alias-of-first');
    const a = await writePreviousHostMemory(h, first, 'first-note', 'First source');
    const deleted = await writePreviousHostMemory(h, first, 'discarded', 'Discarded after import');
    const b = await writePreviousHostMemory(h, second, 'second-note', 'Second source');
    const collision = await writePreviousHostMemory(h, second, 'first-note', 'Conflicting source');
    const sources = [a.directory, b.directory];
    const sourceFiles = () => sources.map(dir => fs.readdirSync(dir).sort().map(name =>
      [name, fs.readFileSync(path.join(dir, name))]));
    const original = sourceFiles();
    await fsp.symlink(first, alias, 'junction');
    const list = async () => (await h.invoke<BotMemorySummary[]>('memory:list', bot)).map(item => item.filename).sort();
    const read = (filename: string) => h.invoke<BotMemoryDetail>('memory:read', bot, filename);

    h.launchFrom(first);
    await h.reopen();
    await h.migrate();
    assert.deepEqual(await list(), [a.filename, deleted.filename].sort());
    const revision = await read(deleted.filename);
    await h.invoke('memory:delete', { botId: bot, filename: deleted.filename, expectedUpdatedAt: revision.updatedAt });

    h.launchFrom(second, alias);
    await h.reopen();
    h.hold(true);
    const before = h.fingerprint();
    const expected = [a.filename, b.filename].sort();
    assert.deepEqual(await list(), expected);
    assert.equal((await read(a.filename)).body, 'First source');
    assert.equal((await read(b.filename)).body, 'Second source');
    assert.deepEqual(h.fingerprint(), before, 'reading newly discoverable sources is read-only');
    h.hold(false);
    await h.migrate();

    for (const cwd of [first, second]) {
      h.launchFrom(cwd);
      await h.reopen();
      const cold = h.fingerprint();
      await h.migrate();
      assert.deepEqual(await list(), expected);
      assert.equal((await read(a.filename)).body, 'First source');
      assert.equal((await read(b.filename)).body, 'Second source');
      assert.deepEqual(h.fingerprint(), cold, 'a processed source is not written again');
    }
    await assert.rejects(read(deleted.filename), { code: 'NOT_FOUND' });
    assert.equal((await new MemoryStorage(a.directory).read(a.filename)).body, 'First source');
    assert.equal((await new MemoryStorage(b.directory).read(b.filename)).body, 'Second source');
    assert.equal((await new MemoryStorage(b.directory).read(collision.filename)).body, 'Conflicting source');
    assert.deepEqual(sourceFiles(), original);
  });

test('a version-one legacy Host memory receipt allows discovery of a second source',
  { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    await h.addBot(bot);
    const first = path.join(h.profile, 'first');
    const second = path.join(h.profile, 'second');
    const a = await writePreviousHostMemory(h, first, 'first-note', 'First source');
    const b = await writePreviousHostMemory(h, second, 'second-note', 'Second source');
    h.launchFrom(first);
    await h.reopen();
    await h.migrate();
    const home = botProfileMemoryDir(h.root, bot);
    const target = path.join(home, a.filename);
    const current = await h.invoke<BotMemoryDetail>('memory:read', bot, a.filename);
    await h.invoke('memory:update', { botId: bot, filename: a.filename, title: current.title,
      expectedUpdatedAt: current.updatedAt, body: 'Edited in the owner Home' });
    const migrated = await fsp.readFile(target);
    await fsp.writeFile(path.join(home, '.cindy-host-memory-path-v1.json'), '{"schemaVersion":1}\n');

    for (const cwd of [second, first]) {
      h.launchFrom(cwd);
      await h.reopen();
      await h.migrate();
      const records = await h.invoke<BotMemorySummary[]>('memory:list', bot);
      assert.deepEqual(records.map(item => item.filename).sort(), [a.filename, b.filename].sort());
      assert.deepEqual(await fsp.readFile(target), migrated);
    }
  });

test('a parent write during rollback adds a new shard without restoring a deleted shard from the same source',
  { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    await h.addBot(bot);
    const cwd = h.legacyHostCwd;
    const first = await writePreviousHostMemory(h, cwd, 'first-note', 'Before the first upgrade');
    const deleted = await writePreviousHostMemory(h, cwd, 'discarded', 'Deleted after migration');
    const read = (filename: string) => h.invoke<BotMemoryDetail>('memory:read', bot, filename);
    const list = async () => (await h.invoke<BotMemorySummary[]>('memory:list', bot)).map(item => item.filename).sort();

    await h.reopen();
    await h.migrate();
    const revision = await read(deleted.filename);
    await h.invoke('memory:delete', { botId: bot, filename: deleted.filename, expectedUpdatedAt: revision.updatedAt });
    const added = await writePreviousHostMemory(h, cwd, 'after-rollback', 'Saved during rollback');
    const sourceFiles = () => fs.readdirSync(first.directory).sort().map(name =>
      [name, fs.readFileSync(path.join(first.directory, name))]);
    const original = sourceFiles();
    const expected = [first.filename, added.filename].sort();

    await h.reopen();
    await h.migrate();
    assert.deepEqual(await list(), expected);
    assert.equal((await read(added.filename)).body, 'Saved during rollback');
    await assert.rejects(read(deleted.filename), { code: 'NOT_FOUND' });

    await h.reopen();
    const before = h.fingerprint();
    await h.migrate();
    assert.deepEqual(await list(), expected);
    assert.deepEqual(h.fingerprint(), before, 'a second reopen does not copy or rewrite any shard');
    assert.deepEqual(sourceFiles(), original);
    assert.equal((await new MemoryStorage(added.directory).read(added.filename)).body, 'Saved during rollback');
    assert.equal((await new MemoryStorage(deleted.directory).read(deleted.filename)).body, 'Deleted after migration');
  });

for (const kind of ['project Home', 'misplaced Host'] as const) {
  test('legacy memory stays pending until fully published from ' + kind, { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    await h.addBot(bot, true);
    const home = botProfileMemoryDir(h.root, bot);
    const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
    const fromHome = kind === 'project Home';
    const legacy = fromHome
      ? { directory: home, ...(await (await h.memory().getStore(buildBotMemoryScopeKey(bot), { skipDisabledCheck: true })).write(seedMemory)) }
      : await writePreviousHostMemory(h, h.legacyHostCwd);
    const source = path.join(legacy.directory, legacy.filename);
    const destination = path.join(project, legacy.filename);
    const receipt = fromHome ? path.join(project, '.cindy-host-resource-memory-v1.json')
      : path.join(home, '.cindy-host-memory-path-v1.json');
    const copy = fs.copyFileSync;
    const mock = t.mock.method(fs, 'copyFileSync', (from: string, to: string, mode?: number) => {
      if (from !== source) return copy(from, to, mode);
      fs.writeFileSync(to, 'Partial migration', { flag: 'wx' });
      throw Object.assign(new Error('Interrupted legacy memory copy'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(h.migrate(), (error: unknown) => error instanceof AggregateError && error.errors[0]?.code === 'EIO');
      assert.equal(fs.existsSync(destination), false, 'a failed copy never reaches a readable shard name');
      assert.equal(fs.existsSync(receipt), false);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }

    await fsp.mkdir(destination, { recursive: true });
    const external = path.join(destination, 'keep.txt');
    await fsp.writeFile(external, 'External directory');
    await h.reopen();
    await h.migrate();
    assert.equal(fs.existsSync(receipt), false, 'a non-file collision must not settle the source');
    assert.equal(await fsp.readFile(external, 'utf8'), 'External directory');
    assert.equal((await h.invoke<BotMemoryDetail>('memory:read', bot, legacy.filename)).body, seedMemory.body);
    const conflicting = await h.invoke<BotMemoryDetail>('memory:read', bot, legacy.filename);
    await assert.rejects(h.invoke('memory:update', { botId: bot, filename: legacy.filename, title: conflicting.title, body: 'New body',
      expectedUpdatedAt: conflicting.updatedAt }), { code: 'PRECONDITION_FAILED' });
    await fsp.rename(destination, path.join(project, 'retained-external'));
    await h.reopen();
    await h.migrate();
    assert.equal(await fsp.readFile(destination, 'utf8'), await fsp.readFile(source, 'utf8'));
    assert.ok(fs.existsSync(receipt));
  });
}

test('legacy memory publication preserves a concurrent Cindy process write', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot, true);
  const legacy = await writePreviousHostMemory(h, h.legacyHostCwd);
  const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
  const target = path.join(project, legacy.filename);
  const { openSync, linkSync, renameSync } = fs;
  let childCommitted = false;
  const writeFromOtherProcess = () => {
    assert.equal(fs.existsSync(target), false);
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      'import { MemoryStorage } from "../../packages/maker-core/src/memory/storage.ts"; const record = await new MemoryStorage(process.argv[1]).write(JSON.parse(process.argv[2])); console.log(record.filename);',
      project, JSON.stringify({ ...seedMemory, body: 'New Cindy value' })],
    { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.trim(), legacy.filename);
    assert.match(fs.readFileSync(target, 'utf8'), /New Cindy value/);
    childCommitted = true;
  };
  const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === target && isExclusiveWrite(args[1]) && !fs.existsSync(target)) writeFromOtherProcess();
    return openSync(...args);
  });
  const linkMock = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
    if (to === target) throw Object.assign(new Error('links unsupported'), { code: 'ENOTSUP' });
    return linkSync(from, to);
  });
  const renameMock = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === target && path.basename(from).startsWith('.cindy.migration-')) writeFromOtherProcess();
    return renameSync(from, to);
  });
  syncBuiltinESMExports();
  try {
    await h.migrate();
    assert.equal(childCommitted, true);
    assert.equal((await new MemoryStorage(project).read(legacy.filename)).body, 'New Cindy value');
    assert.equal((await new MemoryStorage(legacy.directory).read(legacy.filename)).body, seedMemory.body);
    assert.equal(fs.existsSync(path.join(botProfileMemoryDir(h.root, bot), '.cindy-host-memory-path-v1.json')), false);
  } finally { renameMock.mock.restore(); linkMock.mock.restore(); openMock.mock.restore(); syncBuiltinESMExports(); }
});

test('pending legacy memory does not block unrelated edits or settle its receipt', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot, true);
  const home = botProfileMemoryDir(h.root, bot);
  const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
  await fsp.mkdir(home, { recursive: true });
  const legacy = await new MemoryStorage(home).write(seedMemory);
  const occupied = path.join(project, legacy.filename);
  await fsp.mkdir(occupied, { recursive: true });
  const current = await new MemoryStorage(project).write({ ...seedMemory, name: 'already-here', body: 'Confirmed' });
  const detail = await h.invoke<BotMemoryDetail>('memory:read', bot, current.filename);
  const written = await h.invoke<BotMemoryDetail>('memory:update', { botId: bot, filename: current.filename,
    title: detail.title, body: 'Edited confirmed', expectedUpdatedAt: detail.updatedAt });
  assert.equal(written.body, 'Edited confirmed');
  assert.ok((await fsp.lstat(occupied)).isDirectory());
  assert.equal(fs.existsSync(path.join(project, '.cindy-host-resource-memory-v1.json')), false);
  assert.equal((await h.invoke<BotMemoryDetail>('memory:read', bot, legacy.filename)).body, seedMemory.body);
  await fsp.rmdir(occupied);
  await h.reopen();
  await h.migrate();
  assert.equal((await new MemoryStorage(project).read(legacy.filename)).body, seedMemory.body);
  assert.equal((await new MemoryStorage(project).read(current.filename)).body, 'Edited confirmed');
});

for (const replacement of [false, true]) {
  test('interrupted exclusive memory write retains ' + (replacement ? 'concurrent replacement' : 'partial destination'),
    { timeout: 60_000 }, async t => {
      const h = await fixture(t);
      await h.addBot(bot, true);
      const legacy = await writePreviousHostMemory(h, h.legacyHostCwd);
      const source = path.join(legacy.directory, legacy.filename);
      const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
      const target = path.join(project, legacy.filename);
      const receipt = path.join(botProfileMemoryDir(h.root, bot), '.cindy-host-memory-path-v1.json');
      const intent = path.join(h.root, '.cindy-legacy-file-publication-v1', createHash('sha256').update(target).digest('hex') + '.json');
      const content = await fsp.readFile(source);
      const partial = content.subarray(0, content.length - 5);
      const newValue = content.toString('utf8').replace(seedMemory.body, 'New Cindy value');
      const { linkSync, openSync, writeSync, copyFileSync, unlinkSync } = fs;
      let descriptor: number | undefined;
      const fail = (): never => { throw Object.assign(new Error('Injected mid-write failure'), { code: 'EIO' }); };
      const replaceTarget = () => {
        const competing = path.join(project, '.competing');
        fs.writeFileSync(competing, newValue, { flag: 'wx' });
        fs.renameSync(competing, target);
      };
      const linkMock = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
        if (to === target) throw Object.assign(new Error('links unsupported'), { code: 'ENOTSUP' });
        return linkSync(from, to);
      });
      const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
        const fd = openSync(...args);
        if (args[0] === target && isExclusiveWrite(args[1])) descriptor = fd;
        return fd;
      });
      const writeMock = t.mock.method(fs, 'writeSync', (fd: number, buffer: NodeJS.ArrayBufferView | string,
        offset?: number | null, length?: number | BufferEncoding | null, position?: number | null) => {
        if (fd !== descriptor) return typeof buffer === 'string' ? writeSync(fd, buffer, offset, length as BufferEncoding | undefined)
          : writeSync(fd, buffer, offset, length as number | null | undefined, position);
        writeSync(fd, partial, 0, partial.length, null);
        descriptor = undefined;
        if (replacement) replaceTarget();
        return fail();
      });
      const copyMock = t.mock.method(fs, 'copyFileSync', (from: string, to: string, flags?: number) => {
        if (to !== target) return copyFileSync(from, to, flags);
        fs.writeFileSync(target, partial, { flag: 'wx' });
        if (replacement) replaceTarget();
        unlinkSync(target);
        fail();
      });
      syncBuiltinESMExports();
      let failure: Error | undefined;
      try {
        await assert.rejects(h.migrate(), (error: unknown) => {
          if (!(error instanceof AggregateError) || error.errors[0]?.code !== 'EIO') return false;
          failure = error.errors[0];
          return true;
        });
      } finally {
        copyMock.mock.restore(); writeMock.mock.restore(); openMock.mock.restore(); linkMock.mock.restore(); syncBuiltinESMExports();
      }
      assert.deepEqual(await fsp.readFile(target), replacement ? Buffer.from(newValue) : partial);
      assert.match(failure!.message, /original was retained/);
      assert.deepEqual(await fsp.readFile(source), content);
      assert.equal(fs.existsSync(receipt), false);
      assert.ok(fs.existsSync(intent));
      if (!replacement) {
        const entry = await fsp.lstat(target, { bigint: true });
        assert.deepEqual(JSON.parse(await fsp.readFile(intent, 'utf8')).identity,
          { dev: String(entry.dev), ino: String(entry.ino) });
      }
      for (const cold of [false, true]) {
        if (cold) { await h.reopen(); await h.migrate(); }
        const detail = await h.invoke<BotMemoryDetail>('memory:read', bot, legacy.filename);
        assert.equal(detail.body, seedMemory.body);
        const rows = await h.invoke<BotMemorySummary[]>('memory:list', bot, 'durable preference');
        assert.ok(rows.some(row => row.filename === legacy.filename));
        assert.deepEqual(await fsp.readFile(target), replacement ? Buffer.from(newValue) : partial);
        assert.equal(fs.existsSync(receipt), false);
        assert.ok(fs.existsSync(intent));
      }
      if (!replacement) {
        const alias = legacy.filename.replace(/^[^.]+/, name => name.toUpperCase());
        const aliasesResolve = fs.existsSync(path.join(project, alias));
        if (aliasesResolve) {
          const detail = await h.invoke<BotMemoryDetail>('memory:read', bot, alias);
          assert.equal(detail.body, seedMemory.body, 'case alias must not expose the partial destination');
          assert.equal(detail.filename, legacy.filename);
          const revision = { botId: bot, filename: alias, expectedUpdatedAt: detail.updatedAt };
          await assert.rejects(h.invoke('memory:update', { ...revision, title: detail.title, body: 'Alias edit' }),
            { code: 'PRECONDITION_FAILED' });
          await assert.rejects(h.invoke('memory:delete', revision), { code: 'PRECONDITION_FAILED' });
          assert.deepEqual(await fsp.readFile(target), partial);
          assert.ok(fs.existsSync(intent));
          assert.equal(fs.existsSync(receipt), false);
        }
        const open = fsp.open;
        let completedDuringRead = false;
        const readMock = t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
          const handle = await open(...args);
          if (args[0] === target && !completedDuringRead) {
            const read = handle.readFile.bind(handle);
            t.mock.method(handle, 'readFile', async () => {
              const bytes = await read();
              completedDuringRead = true;
              await fsp.writeFile(target, content);
              await h.migrate();
              assert.equal(fs.existsSync(intent), false);
              return bytes;
            });
          }
          return handle;
        });
        try {
          const detail = await h.invoke<BotMemoryDetail>('memory:read', bot, legacy.filename);
          assert.equal(completedDuringRead, true);
          assert.equal(detail.body, seedMemory.body);
        } finally { readMock.mock.restore(); }
        assert.deepEqual(await fsp.readFile(target), content);
        assert.ok(fs.existsSync(receipt));
        if (aliasesResolve) {
          const detail = await h.invoke<BotMemoryDetail>('memory:read', bot, alias);
          const updated = await h.invoke<BotMemoryDetail>('memory:update', { botId: bot, filename: alias, title: detail.title,
            body: 'Edited after verified publication', expectedUpdatedAt: detail.updatedAt });
          assert.equal(updated.filename, legacy.filename);
          assert.equal((await new MemoryStorage(project).read(legacy.filename)).body, 'Edited after verified publication');
        }
        return;
      }
      await fsp.rename(target, path.join(project, '.preserved'));
      await h.reopen();
      await h.migrate();
      assert.deepEqual(await fsp.readFile(target), content);
      assert.ok(fs.existsSync(receipt));
      assert.equal(fs.existsSync(intent), false);
    });
}

test('memory reads protect a pending shard changed after directory enumeration', async t => {
  const h = await fixture(t);
  await h.addBot(bot, true);
  const legacy = await writePreviousHostMemory(h, h.legacyHostCwd);
  const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
  await fsp.mkdir(project, { recursive: true });
  const target = path.join(project, legacy.filename);
  const alias = legacy.filename.replace(/^[^.]+/, name => name.toUpperCase());
  const aliasPath = path.join(project, alias);
  const content = await fsp.readFile(path.join(legacy.directory, legacy.filename));
  const partial = content.subarray(0, content.length - 5);
  const journal = path.join(h.root, '.cindy-legacy-file-publication-v1');
  await fsp.mkdir(journal);
  const intent = path.join(journal, createHash('sha256').update(target).digest('hex') + '.json');
  await fsp.writeFile(intent, JSON.stringify({ target, size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'), stage: '.cindy.migration-00000000-0000-0000-0000-000000000000' }));
  await fsp.writeFile(target, partial);
  const actions = fs.existsSync(aliasPath) ? ['rename', 'delete'] : ['delete'];
  for (const action of actions) {
    if (action === 'rename') await fsp.rename(target, aliasPath);
    const from = action === 'rename' ? aliasPath : target;
    const requested = path.basename(from);
    const readdir = fsp.readdir;
    let changedAfterEnumeration = false;
    const hook = t.mock.method(fsp, 'readdir', async (...args: Parameters<typeof fsp.readdir>) => {
      const entries = await readdir(...args);
      if (!changedAfterEnumeration && args[0] === project && entries.some((entry: unknown) => entry === requested)) {
        changedAfterEnumeration = true;
        if (action === 'rename') await fsp.rename(from, target);
        else await fsp.unlink(from);
      }
      return entries;
    });
    try {
      const detail = await h.invoke<BotMemoryDetail>('memory:read', bot, requested);
      assert.equal(changedAfterEnumeration, true);
      assert.ok(fs.existsSync(intent));
      assert.equal(detail.body, seedMemory.body, action + ' must not expose partial memory');
    } finally { hook.mock.restore(); }
  }
  await fsp.writeFile(target, partial);
  const entry = await fsp.lstat(target, { bigint: true });
  const recorded = JSON.parse(await fsp.readFile(intent, 'utf8'));
  await fsp.writeFile(intent, JSON.stringify({ ...recorded, identity: { dev: String(entry.dev), ino: String(entry.ino) } }));
  const moved = 'Renamed.md';
  await fsp.rename(target, path.join(project, moved));
  await assert.rejects(h.invoke('memory:read', bot, moved), { code: 'NOT_FOUND' });
  await assert.rejects(h.invoke('memory:delete', { botId: bot, filename: moved, expectedUpdatedAt: new Date().toISOString() }),
    { code: 'PRECONDITION_FAILED' });
  const fallback = await h.invoke<BotMemoryDetail>('memory:read', bot, legacy.filename);
  assert.equal(fallback.body, seedMemory.body);
  assert.deepEqual(await fsp.readFile(path.join(project, moved)), partial);
  assert.ok(fs.existsSync(intent));
});

test('Host accepts Unicode aliases resolved by the filesystem', async t => {
  const h = await fixture(t);
  await h.addBot(projectBot, true);
  const directory = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, projectBot));
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'Σ.md'), '# Alias\n\nRetained body\n');
  const normal = await h.invoke<BotMemoryDetail>('memory:read', projectBot, 'Σ.md');
  const aliasPath = path.join(directory, 'ς.md');
  if (!fs.existsSync(aliasPath)) {
    await assert.rejects(h.invoke('memory:read', projectBot, 'ς.md'), { code: 'NOT_FOUND' });
    return;
  }
  assert.equal((await fsp.stat(aliasPath, { bigint: true })).ino,
    (await fsp.stat(path.join(directory, 'Σ.md'), { bigint: true })).ino);
  const alias = await h.invoke<BotMemoryDetail>('memory:read', projectBot, 'ς.md');
  assert.equal(alias.body, normal.body);
  const updated = await h.invoke<BotMemoryDetail>('memory:update', { botId: projectBot, filename: 'ς.md', title: alias.title,
    body: 'Edited through a Unicode alias', expectedUpdatedAt: alias.updatedAt });
  assert.equal(updated.filename, 'Σ.md');
  const target = path.join(directory, 'Σ.md');
  const journal = path.join(h.root, '.cindy-legacy-file-publication-v1');
  await fsp.mkdir(journal, { recursive: true });
  const intent = path.join(journal, createHash('sha256').update(target).digest('hex') + '.json');
  await fsp.writeFile(intent, JSON.stringify({ target, size: 1024, sha256: '0'.repeat(64),
    stage: '.cindy.migration-00000000-0000-0000-0000-000000000000' }));
  const revision = { botId: projectBot, filename: 'ς.md', expectedUpdatedAt: updated.updatedAt };
  await assert.rejects(h.invoke('memory:delete', revision), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h.invoke('memory:update', { ...revision, title: updated.title, body: 'Must not replace pending bytes' }),
    { code: 'PRECONDITION_FAILED' });
});

test('case-sensitive memory lookup keeps case-distinct names independent', async t => {
  const directory = path.resolve('case-sensitive-memory-fixture');
  const names = ['Notes.md', 'notes.md'];
  const readdir = t.mock.method(fsp, 'readdir', async (dir: string) => {
    assert.equal(dir, directory);
    return names;
  });
  const lstat = t.mock.method(fsp, 'lstat', async (file: string) => {
    assert.equal(file, path.join(directory, 'NOTES.md'));
    throw Object.assign(new Error('No entry with this spelling'), { code: 'ENOENT' });
  });
  try {
    assert.equal(await resolveExistingMemoryFilename(directory, 'Notes.md'), 'Notes.md');
    assert.equal(await resolveExistingMemoryFilename(directory, 'notes.md'), 'notes.md');
    assert.equal(await resolveExistingMemoryFilename(directory, 'NOTES.md'), undefined);
    assert.equal(lstat.mock.callCount(), 1, 'only the filesystem can confirm the requested spelling');
  } finally { lstat.mock.restore(); readdir.mock.restore(); }
});

for (const linkFailure of ['EXDEV', 'EPERM'] as const) {
  test('legacy memory stays writable when hard links fail with ' + linkFailure, { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    await h.addBot(bot, true);
    const home = botProfileMemoryDir(h.root, bot);
    const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
    const receipt = path.join(project, '.cindy-host-resource-memory-v1.json');
    const store = await h.memory().getStore(buildBotMemoryScopeKey(bot), { skipDisabledCheck: true });
    const { filename } = await store.write(seedMemory);
    const { filename: conflict } = await store.write({ ...seedMemory, name: 'collision' });
    const source = path.join(home, filename);
    const target = path.join(project, filename);
    const occupied = path.join(project, conflict);
    const content = await fsp.readFile(source);
    const external = Buffer.from(await fsp.readFile(path.join(home, conflict)));
    external[0] ^= 1;
    const copy = fs.copyFileSync;
    const { openSync, closeSync } = fs;
    const link = fs.linkSync;
    const rename = fs.renameSync;
    let staged = 0;
    let committed = 0;
    let injectCollision = true;
    let occupiedFd: number | undefined;
    let targetFd: number | undefined;
    const copyMock = t.mock.method(fs, 'copyFileSync', (from: string, to: string, mode?: number) => {
      assert.notEqual(to, target);
      assert.notEqual(to, occupied);
      if (from !== source || fs.existsSync(target)) return copy(from, to, mode);
      assert.equal(path.dirname(to), project);
      assert.notEqual(to, target);
      assert.equal(mode, fs.constants.COPYFILE_EXCL);
      fs.writeFileSync(to, content.subarray(0, 5), { flag: 'wx' });
      assert.equal(fs.existsSync(target), false, 'the staging copy is not visible at the final name');
      fs.writeFileSync(to, content);
      staged++;
    });
    const openMock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      const fd = openSync(...args);
      if (isExclusiveWrite(args[1])) {
        if (args[0] === occupied) occupiedFd = fd;
        if (args[0] === target) targetFd = fd;
      }
      return fd;
    });
    const closeMock = t.mock.method(fs, 'closeSync', (fd: number) => {
      closeSync(fd);
      if (fd === targetFd) {
        targetFd = undefined;
        assert.deepEqual(fs.readFileSync(target), content);
        committed++;
      }
      if (fd === occupiedFd) {
        occupiedFd = undefined;
        if (!injectCollision) return;
        const competing = path.join(project, '.competing');
        fs.writeFileSync(competing, external, { flag: 'wx' });
        rename(competing, occupied);
        injectCollision = false;
      }
    });
    const linkMock = t.mock.method(fs, 'linkSync', (from: string, to: string) => {
      if (to !== target && to !== occupied) return link(from, to);
      throw Object.assign(new Error('links unsupported'), { code: linkFailure });
    });
    const renameMock = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      assert.ok((to !== target && to !== occupied) || !path.basename(from).startsWith('.cindy.migration-'),
        'the fallback never renames staging over a public memory shard');
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await h.migrate();
      assert.equal(staged, 1);
      assert.equal(committed, 1);
      assert.deepEqual(await fsp.readFile(occupied), external);
      assert.equal((await new MemoryStorage(home).read(conflict)).body, seedMemory.body);
      assert.equal(fs.existsSync(receipt), false);
      await h.reopen();
      await h.migrate();
      assert.deepEqual(await fsp.readFile(occupied), external);
      assert.equal(fs.existsSync(receipt), false, 'cold open must not settle the conflicting journal');
      await fsp.rename(occupied, path.join(project, 'retained-external.md'));
      const revision = await h.invoke<BotMemoryDetail>('memory:read', bot, filename);
      const written = await h.invoke<BotMemoryDetail>('memory:update', { botId: bot, filename, title: revision.title,
        body: 'Saved without hard links', expectedUpdatedAt: revision.updatedAt });
      assert.equal(written.body, 'Saved without hard links');
      assert.ok(fs.existsSync(receipt));
      assert.equal((await h.invoke<BotMemoryDetail>('memory:read', bot, conflict)).body, seedMemory.body);
    } finally {
      renameMock.mock.restore(); linkMock.mock.restore(); closeMock.mock.restore(); openMock.mock.restore(); copyMock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('project memory imports new rollback shards after the project receipt without restoring deletions', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot, true);
  const home = botProfileMemoryDir(h.root, bot);
  const project = teammateProjectMemoryDir(teammateWorkspaceDir(h.root, bot));
  const { filename: existing } = await (await h.memory().getStore(buildBotMemoryScopeKey(bot), { skipDisabledCheck: true })).write(seedMemory);
  const read = (filename: string) => h.invoke<BotMemoryDetail>('memory:read', bot, filename);
  await h.migrate();
  assert.equal((await read(existing)).body, seedMemory.body);
  assert.ok(fs.existsSync(path.join(project, '.cindy-host-resource-memory-v1.json')));

  const removed = await writePreviousHostMemory(h, h.legacyHostCwd, 'remove-after-upgrade', 'Old Host shard');
  await h.reopen();
  await h.migrate();
  const revision = await read(removed.filename);
  assert.equal(revision.body, 'Old Host shard');
  assert.ok(fs.existsSync(path.join(project, removed.filename)));
  assert.equal(fs.existsSync(path.join(home, removed.filename)), false);
  await h.invoke('memory:delete', { botId: bot, filename: removed.filename, expectedUpdatedAt: revision.updatedAt });

  const added = await writePreviousHostMemory(h, h.legacyHostCwd, 'write-after-rollback', 'Saved during rollback');
  assert.equal((await new MemoryStorage(added.directory).read(added.filename)).body, 'Saved during rollback');
  assert.equal((await new MemoryStorage(removed.directory).read(removed.filename)).body, 'Old Host shard');
  await h.reopen();
  await h.migrate();
  assert.equal((await read(added.filename)).body, 'Saved during rollback');
  assert.ok(fs.existsSync(path.join(project, added.filename)));
  assert.equal(fs.existsSync(path.join(home, added.filename)), false);
  await assert.rejects(read(removed.filename), { code: 'NOT_FOUND' });

  await h.reopen();
  const before = h.fingerprint();
  await h.migrate();
  assert.deepEqual(h.fingerprint(), before);
  assert.equal((await read(added.filename)).body, 'Saved during rollback');
  await assert.rejects(read(removed.filename), { code: 'NOT_FOUND' });
});

test('an old directory receipt preserves deletions while switching to filename tracking', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  await h.addBot(bot);
  const deleted = await writePreviousHostMemory(h, h.legacyHostCwd);
  await h.reopen();
  await h.migrate();
  const prior = await h.invoke<BotMemoryDetail>('memory:read', bot, deleted.filename);
  await h.invoke('memory:delete', { botId: bot, filename: deleted.filename, expectedUpdatedAt: prior.updatedAt });
  await fsp.writeFile(path.join(botProfileMemoryDir(h.root, bot), '.cindy-host-memory-path-v1.json'),
    JSON.stringify({ schemaVersion: 2, sources: [await fsp.realpath(deleted.directory)] }));

  await h.reopen();
  h.hold(true);
  const before = h.fingerprint();
  assert.deepEqual(await h.invoke('memory:list', bot), []);
  assert.deepEqual(h.fingerprint(), before, 'reading a v2 receipt must not upgrade it on disk');
  h.hold(false);
  await h.migrate();
  const added = await writePreviousHostMemory(h, h.legacyHostCwd, 'added', 'Added after receipt conversion');
  await h.reopen();
  await h.migrate();
  const memories = await h.invoke<BotMemorySummary[]>('memory:list', bot);
  assert.deepEqual(memories.map(item => item.filename), [added.filename]);
  await assert.rejects(h.invoke('memory:read', bot, deleted.filename), { code: 'NOT_FOUND' });
});

for (const [action, boundary] of [['update', 'hold'], ['delete', 'hold'], ['update', 'owner']] as const) {
  const expected = boundary === 'hold' ? 'returns its receipt during hold and repairs both indexes on release' : 'rejects the old receipt on owner change';
  test(`committed memory ${action} ${expected}`, { timeout: 60_000 }, async t => {
    const h = await fixture(t);
    const filename = await seedLegacy(h);
    await h.migrate();
    const old = await h.invoke<BotMemoryDetail>('memory:read', bot, filename);
    const dir = botProfileMemoryDir(h.root, bot);
    const shard = path.join(dir, filename);
    const indexPath = path.join(dir, 'MEMORY.md');
    const title = 'Updated during the request';
    const marker = 'Changed at the publish boundary';
    const settled = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const committed = () => action === 'update'
      ? fs.existsSync(shard) && fs.readFileSync(shard, 'utf8').includes(marker)
      : !fs.existsSync(shard);
    const read = fsp.readdir.bind(fsp);
    let blocked = false;
    const hook = t.mock.method(fsp, 'readdir', async (...args: Parameters<typeof fsp.readdir>) => {
      const result = await Reflect.apply(read, fsp, args);
      if (!blocked && args[0] === dir && committed()) {
        blocked = true;
        settled.resolve();
        await proceed.promise;
      }
      return result;
    });
    const previousIndex = fs.readFileSync(indexPath, 'utf8');
    const response = h.request(`memory:${action}`, {
      botId: bot, filename, expectedUpdatedAt: old.updatedAt,
      ...(action === 'update' ? { title, body: marker } : {}),
    });
    let atHold: ReturnType<typeof h.fingerprint>;
    try {
      await Promise.race([settled.promise, response.then(() => assert.fail('Reply preceded index repair'))]);
      if (boundary === 'hold') h.hold(true);
      else h.switchOwner();
      atHold = h.fingerprint();
    } finally {
      proceed.resolve();
    }
    const reply = await response;
    hook.mock.restore();
    assert.deepEqual(h.fingerprint(), atHold);
    assert.equal(fs.readFileSync(indexPath, 'utf8'), previousIndex);
    if (boundary === 'owner') {
      assert.equal(reply.status, 409);
      assert.equal((await reply.json()).error.code, 'owner_scope_changed');
      assert.deepEqual(h.refreshes, []);
      return;
    }
    assert.equal(reply.status, 200);
    if (action === 'update') {
      const { result } = await reply.json();
      assert.equal(result.body, marker);
      assert.notEqual(result.updatedAt, old.updatedAt);
    }
    assert.deepEqual(h.refreshes, [bot + '-session']);
    h.hold(false);
    await h.migrate();
    const index = fs.readFileSync(indexPath, 'utf8');
    const sqlite = createBetterSqliteDatabase(path.join(dir, 'fts.db'), { readonly: true, fileMustExist: true });
    let indexedBody: unknown;
    try { indexedBody = sqlite.prepare('SELECT body FROM memory_fts WHERE filename = ?').pluck().get(filename); }
    finally { sqlite.close(); }
    if (action === 'update') {
      assert.ok(index.includes(title));
      assert.equal(indexedBody, marker);
    } else {
      assert.ok(!index.includes(filename));
      assert.equal(indexedBody, undefined);
    }
  });
}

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

test('a memory save refreshes only on an idle Host send without interrupting background work', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const filename = await seedLegacy(h);
  await h.migrate();
  const maker = createFakeMaker();
  const loaded = new Map<string, string>();
  const create = maker.createSession.bind(maker);
  maker.createSession = async options => {
    const runtime = await create(options);
    const storage = new MemoryStorage(botProfileMemoryDir(h.root, bot));
    loaded.set(runtime.instanceId, (await storage.read(filename)).body);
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
  assert.equal(loaded.get(before.instanceId), seedMemory.body);
  before.backgroundTasks.push({ taskId: 'fixture-background-task' });
  const old = await h.invoke<BotMemoryDetail>('memory:read', bot, filename);
  await h.invoke('memory:update', { botId: bot, filename, expectedUpdatedAt: old.updatedAt, title: 'Feedback', body: 'Saved before the next turn' });
  assert.equal(maker.getSession(id), before);
  before.emit({ type: 'done', data: {} });
  await send('second');
  assert.equal(maker.getSession(id), before, 'the next send must not close a runtime with a background task');
  assert.deepEqual(before.sent, ['first', 'second']);
  assert.equal(loaded.get(before.instanceId), seedMemory.body);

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

test('the five companion resource writes are refused with zero side effects while held', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const filename = await seedLegacy(h);
  await h.reopen();
  h.hold(true);
  const held = h.fingerprint();
  const input = { botId: bot, filename, title: 'New title', body: 'New body', expectedUpdatedAt: 'old' };
  for (const [action, ...args] of [
    ['memory:update', input], ['memory:delete', { botId: bot, filename, expectedUpdatedAt: 'old' }],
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

test('a queued memory edit rechecks the hold epoch and rejects a same-owner database replacement', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const filename = await seedLegacy(h);
  await h.migrate();
  const current = await h.invoke<BotMemoryDetail>('memory:read', bot, filename);
  const read = fsp.readFile;
  const run = h.request;
  for (const change of [() => { h.hold(true); h.hold(false); }, h.replaceDb]) {
    const latch = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    let blocked = false;
    const hook = t.mock.method(fsp, 'readFile', async (file: string, options: never) => {
      const result = await read(file, options);
      if (!blocked && String(file).endsWith(filename)) {
        blocked = true;
        latch.resolve();
        await proceed.promise;
      }
      return result;
    });
    const before = h.fingerprint();
    const response = run('memory:update', { botId: bot, filename, title: 'Uncommitted',
      body: 'Uncommitted', expectedUpdatedAt: current.updatedAt });
    await latch.promise;
    change();
    proceed.resolve();
    const reply = await response;
    hook.mock.restore();
    assert.equal(reply.status, 409);
    const code = change === h.replaceDb ? 'owner_scope_changed' : 'PRECONDITION_FAILED';
    assert.equal((await reply.json()).error.code, code);
    assert.deepEqual(h.fingerprint(), before);
  }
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
