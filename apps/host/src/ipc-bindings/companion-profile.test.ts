import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { readExplicitBotModelChain } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, getDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { createBotCanonicalSessionCore } from '../../../desktop/src/main/localDb/ipc/botCanonicalSessionCore.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfiles, botProfileVersions, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { botProfileDir, migrateBotSkillsIntoProfileFolder, migrateLegacyBotProfileFolder, readBotProfileFolder } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { isBotInvitationPersistencePaused } from '../../../desktop/src/main/maker-ipc/botInvitationCore.js';
import { listBotSkillsForBot } from '../../../desktop/src/main/maker-ipc/botSkillService.js';
import { setBotSkillMigrationWriteAdmission } from '../../../desktop/src/main/maker-ipc/botSkillMigrationAdmission.js';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { ensureWorkspaceRepository, readWorkspaceRepositoryStatus } from '../../../desktop/src/main/maker-ipc/botProjectMode.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostCompanionProfileWriter } from '../agent/companion-local.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { companionProfileFamily } from '../assembly/companion-profile.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { companionProfileIpcBindings, recoverHostCompanionInvitations } from './companion-profile.js';
import { createHostMessageStore } from '../message-store.js';

const ownerId = 'companion-profile-fixture';
const instanceId = 'companion-profile-instance';
const token = 'fixture-only';
const route: BotModelRoute = { harness: 'claude', model: 'fixture-model', providerId: null, effort: '', fastMode: false };
const staleGroupRoute: BotModelRoute = { ...route, providerId: 'retired-provider', model: 'retired-model', modelGroup: 'fixture-group' };
const activeGroupRoute: BotModelRoute = { ...route, providerId: 'fixture-provider', modelGroup: 'fixture-group' };
const log = { info() {}, debug() {}, warn() {}, error() {} };
const canonical = 'local-db:bots:create-canonical-session';
const search = 'local-db:bots:search-history';
const history = 'local-db:bots:history';
const ownsProject = 'local-db:bots:owns-project';
const repo = 'local-db:bots:project-repository';

for (const transition of ['owner', 'database', 'hold', 'hold cycle'] as const) {
  test(`skill settings do not publish after ${transition} changes while waiting`, { timeout: 20_000 }, async t => {
    const host = await fixture(t);
    const home = botProfileDir(host.ownerRoot, 'fixture');
    const legacy = path.join(host.profileDir, 'bot-skills', path.basename(home), 'skills', 'bravo');
    await fs.promises.mkdir(legacy, { recursive: true });
    await fs.promises.writeFile(path.join(legacy, 'SKILL.md'), '---\nname: Bravo\ndescription: fixture\n---\nfixture');
    const lockName = createHash('sha256').update(JSON.stringify([ownerId, 'fixture'])).digest('hex') + '.lock';
    const directory = path.join(host.profileDir, '.cindy-bot-skills-locks');
    const lockPath = path.join(directory, lockName);
    await fs.promises.mkdir(directory, { recursive: true });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withSecurityBoundaryLock(lockPath, { label: 'fixture holder', waitMs: 0 }, async status => {
      assert.ok(status.held);
      entered.resolve();
      await release.promise;
    });
    const link = fs.promises.link;
    let collisions = 0;
    try {
      await Promise.race([entered.promise, holder.then(() => assert.fail('Fixture did not acquire the lock'))]);
      t.mock.method(fs.promises, 'link', async (...args: Parameters<typeof link>) => {
        try {
          await link(...args);
        } catch (cause) {
          if (args[1] === lockPath && (cause as NodeJS.ErrnoException).code === 'EEXIST' && ++collisions === 1) {
            switch (transition) {
              case 'owner': host.switchOwner(); break;
              case 'database': setCurrentDbClient(getDbClient(), ownerId); break;
              case 'hold': host.hold(true); break;
              case 'hold cycle': host.hold(true); host.hold(false); break;
            }
            release.resolve();
          }
          throw cause;
        }
      });
      await assert.rejects(listBotSkillsForBot('fixture', { readProjectMode: async () => false }),
        transition === 'owner' ? { errorCode: 'OWNER_SCOPE_CHANGED' }
          : transition === 'database' ? /MIGRATION_OWNER_CHANGED/ : /MIGRATION_PROFILE_UNAVAILABLE/);
      assert.equal(collisions, 1);
      assert.equal(fs.existsSync(path.join(home, 'skills')), false);
      assert.equal(fs.existsSync(path.join(home, '.cindy-bot-skill-global-v1.json')), false);
      assert.equal(fs.existsSync(path.join(path.dirname(path.dirname(legacy)), '.cindy-owner-claim-v1.json')), false);
    } finally {
      release.resolve();
      await holder;
    }
  });
}

test('a skill list read during a short migration includes the legacy skill on its first reply', { timeout: 20_000 }, async t => {
  const host = await fixture(t);
  const home = botProfileDir(host.ownerRoot, 'fixture');
  const original = path.join(host.profileDir, 'bot-skills', path.basename(home), 'skills', 'bravo');
  await fs.promises.mkdir(original, { recursive: true });
  await fs.promises.writeFile(path.join(original, 'SKILL.md'), '---\nname: Bravo\ndescription: fixture\n---\nfixture');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const copy = fs.promises.copyFile;
  const link = fs.promises.link;
  let paused = false;
  let collisions = 0;
  t.mock.method(fs.promises, 'copyFile', async (...args: Parameters<typeof copy>) => {
    if (!paused && String(args[1]).includes('.skill-migration-')) {
      paused = true;
      entered.resolve();
      await release.promise;
    }
    return copy(...args);
  });
  t.mock.method(fs.promises, 'link', async (...args: Parameters<typeof link>) => {
    try {
      return await link(...args);
    } catch (error) {
      if (String(args[1]).endsWith('.lock') && (error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (++collisions === 2) release.resolve();
      }
      throw error;
    }
  });
  const first = migrateBotSkillsIntoProfileFolder(host.ownerRoot, 'fixture', host.profileDir);
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('Migration did not pause at copy'))]);
    const list = await listBotSkillsForBot('fixture', { readProjectMode: async () => false }).finally(release.resolve);
    assert.equal(await first, true);
    const after = await listBotSkillsForBot('fixture', { readProjectMode: async () => false });
    t.diagnostic(JSON.stringify({ collisions, first: list.map(skill => skill.slug), after: after.map(skill => skill.slug) }));
    assert.deepEqual(list.map(skill => skill.slug), ['bravo']);
    assert.deepEqual(after.map(skill => skill.slug), ['bravo']);
  } finally {
    release.resolve();
    await first.catch(() => undefined);
  }
});

function fixture(t: TestContext, legacy = false, options?: {
  signal: AbortSignal;
  beforeListen(profileDir: string): Promise<void>;
}) {
  const signal = options ? AbortSignal.any([t.signal, options.signal]) : t.signal;
  const cleanups: Array<() => void | Promise<void>> = [];
  const start = prepareFixture(step => cleanups.push(step), signal, legacy, options?.beforeListen);
  t.after(async () => {
    await start.catch(() => {});
    let failure: unknown;
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  });
  return start;
}

async function prepareFixture(
  after: (step: () => void | Promise<void>) => void,
  signal: AbortSignal,
  legacy: boolean,
  beforeListen?: (profileDir: string) => Promise<void>,
) {
  signal.throwIfAborted();
  const profileDir = fs.mkdtempSync(path.join(tmpdir(), 'cindy-companion-profile-'));
  after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  after(() => { configureHostOwner({ userDataDir: profileDir, ownerId: null }); });
  const ownerRoot = ownerScopedUserDataPath();
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  after(() => { opened.db.close(); });
  signal.throwIfAborted();
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(client, ownerId);
  after(() => { clearCurrentDbClient(client); });
  setSessionOpeningModelAdmission(async body => body);
  const owner = { client, userDataDir: ownerRoot, assertCurrent() {} };
  const writer = createHostCompanionProfileWriter({ profileDir, captureOwner: () => owner,
    readEffectiveBotModelChain: async () => [route], validateTaskModel: async () => true,
    closeSession: async () => {}, onChanged() {}, onProjectAliasesChanged() {}, log });
  await writer.createBotProfile({ id: 'fixture', name: 'Fixture', identitySource: 'Fixture SOUL',
    userContextSource: 'Fixture USER', capabilities: { projectMode: false } });
  signal.throwIfAborted();
  const workspace = path.join(botProfileDir(ownerRoot, 'fixture'), 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'notes.md'), 'Existing project');
  let previousId: string | undefined;
  if (legacy) {
    execFileSync('git', ['init', '-q'], { cwd: workspace });
    execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: workspace });
    execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: workspace });
    await ensureWorkspaceRepository(workspace);
    signal.throwIfAborted();
    const oldCanonical = createBotCanonicalSessionCore({
      captureOwner: () => owner, readPrimaryRoute: async () => route, reconcileProfileFolder: async () => null,
      closeSession: async () => {}, warn() {}, onChanged() {},
    });
    const previous = await oldCanonical({ botId: 'fixture', expectedCanonicalSessionId: null, expectedProfileVersion: 1 });
    signal.throwIfAborted();
    previousId = previous.canonicalSessionId;
    await client.drizzle.update(sessions).set({ title: 'Fixture historical session' })
      .where(eq(sessions.id, previousId)).run();
    await client.tx('bots.archiveLifecycle', {
      botId: 'fixture', at: Date.now(), expectedProfileStatus: 'active', eventId: 'fixture-archive',
      canonicalSessionId: previousId, worktreeDisposition: 'keep',
    });
  }

  let held = false;
  let generation = 0;
  let onAdmission: (() => void) | undefined;
  let onModelRead: (() => Promise<void>) | undefined;
  let onReply: (() => void) | undefined;
  const stamp = () => getActiveDataOwnerPushStamp();
  const gate = createHostWriteAdmission(() => held ? 'Fixture hold' : null, () => false);
  const assertWritable = () => { gate.assertWritable(); onAdmission?.(); };
  const messageEvents: unknown[] = [];
  const ensuredAuthorities: Array<{ botId: string; displayName: string }> = [];
  const ports = {
    readOwnerStamp: stamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => generation, assertWritable,
    async readEffectiveBotModelChain(config: Record<string, unknown>) {
      await onModelRead?.();
      return readExplicitBotModelChain(config) ?? [route];
    },
    insertMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => messageEvents.push(event) }),
    closeSession: async () => {}, onChanged(_id: string) {}, onProjectAliasesChanged() {},
    async ensureExecutionAuthority(botId: string, displayName: string) { ensuredAuthorities.push({ botId, displayName }); },
    async validateTaskModel() { return true; },
    async resolveTaskModel(candidate: BotModelRoute) {
      if (candidate.modelGroup === staleGroupRoute.modelGroup) return activeGroupRoute;
      return candidate.model !== staleGroupRoute.model ? candidate : null;
    }, log,
  };
  setBotSkillMigrationWriteAdmission(() => captureHostTaskWriteAdmission(ports));
  after(() => setBotSkillMigrationWriteAdmission());
  const context = testAssemblyContext({ profileDir, assertWritable, companionProfile: ports });
  const mismatches: string[] = [];
  after(() => { assert.deepEqual(mismatches, []); });
  const ipc = createHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['companion-profile'], readOwnerStamp: stamp, assertWritable,
    bindings: companionProfileFamily.bind(context),
    captureReplyScope: createHostReplyScopes(context),
    log: event => { if (event.outcome === 'result_mismatch') mismatches.push(event.detail ?? event.channel); },
  });
  await beforeListen?.(profileDir);
  signal.throwIfAborted();
  const server = createHostServer({ token, instanceId, isOwnerReady: () => true,
    probe: () => ({ runtime: { state: 'ready' } }),
    ipcRoute: { ...ipc, async handle(request: Parameters<typeof ipc.handle>[0]) {
      const result = await ipc.handle(request);
      onReply?.();
      return result;
    } },
  });
  after(async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  await once(server.listen({ port: 0, host: '127.0.0.1', signal }), 'listening', { signal });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + address.port, token, instanceId,
    readOwner: () => ({ ...stamp(), canEnterApp: true }), applyAuthState() {},
  });
  return {
    opened, workspace, profileDir, ownerRoot, previousId, ports, messageEvents, ensuredAuthorities,
    addCleanup: after,
    invoke: (channel: string, ...args: unknown[]) => proxy.invoke(findHostIpcEntry(channel)!, args),
    renew: () => proxy.invoke(findHostIpcEntry(canonical)!, [{
      botId: 'fixture', expectedCanonicalSessionId: null, expectedProfileVersion: 1,
    }]),
    hold(value: boolean) { held = value; generation++; },
    onAdmission(fn: () => void) { onAdmission = fn; },
    onModelRead(fn: () => Promise<void>) { onModelRead = fn; },
    onReply(fn: () => void) { onReply = fn; },
    writes: () => opened.db.prepare('SELECT total_changes() AS count').pluck().get(),
    switchOwner() { configureHostOwner({ userDataDir: profileDir, ownerId: 'other-owner' }); },
  };
}

for (const existingCanonical of [false, true]) test(
  `resumes a persisted ordinary invitation with current write admission (session already saved: ${existingCanonical})`,
  { timeout: 15_000 }, async t => {
  const host = await fixture(t);
  const client = getDbClient();
  const writer = createHostCompanionProfileWriter({ ...host.ports, profileDir: host.profileDir,
    captureOwner: () => ({ client, userDataDir: host.ownerRoot, assertCurrent() {} }),
    queueBotInvitation() {},
  });
  await writer.createBotProfile({ id: 'pending-invitation', name: 'Pending', prepareInvitation: true,
    userContextSource: 'Recovered user context', capabilities: { projectMode: true, modelChain: [staleGroupRoute] } });
  const workspace = path.join(botProfileDir(host.ownerRoot, 'pending-invitation'), 'workspace');
  const readCanonical = async () => (await client.drizzle.select({ id: botProfiles.canonicalSessionId })
    .from(botProfiles).where(eq(botProfiles.id, 'pending-invitation')))[0]?.id;
  let previous: string | null = null;
  if (existingCanonical) {
    const version = and(eq(botProfileVersions.botId, 'pending-invitation'), eq(botProfileVersions.version, 1));
    const [pending] = await client.drizzle.select({ json: botProfileVersions.capabilitiesJson }).from(botProfileVersions).where(version);
    const config = JSON.parse(pending.json);
    await client.drizzle.update(botProfileVersions).set({ capabilitiesJson: JSON.stringify({
      ...config, invitation: { ...config.invitation, stage: 'welcome' },
    }) }).where(version).run();
    const open = createBotCanonicalSessionCore({
      captureOwner: () => ({ client, userDataDir: host.ownerRoot, assertCurrent() {} }),
      readPrimaryRoute: async () => route, reconcileProfileFolder: async () => null,
      closeSession: async () => {}, warn() {}, onChanged() {},
    });
    previous = (await open({ botId: 'pending-invitation', expectedCanonicalSessionId: null, expectedProfileVersion: 1 })).canonicalSessionId;
  } else {
    await fs.promises.rm(workspace, { recursive: true, force: true });
  }
  host.hold(true);
  await assert.rejects(recoverHostCompanionInvitations(host.profileDir, host.ports), /Fixture hold/);
  assert.equal(await readCanonical(), previous);
  host.hold(false);
  const welcomeStored = Promise.withResolvers<void>();
  const ports = { ...host.ports, onChanged(id: string) {
    if (id !== 'pending-invitation') return;
    void readCanonical().then(async sessionId => {
      if (!sessionId) return;
      const rows = await client.drizzle.select({ role: messages.role }).from(messages).where(eq(messages.sessionId, sessionId));
      if (rows.some(row => row.role === 'assistant')) welcomeStored.resolve();
    }).catch(welcomeStored.reject);
  } };
  await recoverHostCompanionInvitations(host.profileDir, ports);
  await welcomeStored.promise;
  if (previous) assert.equal(await readCanonical(), previous);
  else {
    const sessionId = await readCanonical();
    assert.ok(sessionId);
    const [session] = await client.drizzle.select().from(sessions).where(eq(sessions.id, sessionId));
    assert.equal(session.model, activeGroupRoute.model);
    assert.equal(session.providerId, activeGroupRoute.providerId);
    assert.ok(session.workingDir);
    assert.equal(await fs.promises.realpath(session.workingDir), await fs.promises.realpath(workspace));
  }
  assert.match(await fs.promises.readFile(path.join(workspace, 'AGENTS.md'), 'utf8'), /Pending/);
  await fs.promises.access(path.join(workspace, '.agents', 'skills', 'hand-off', 'SKILL.md'));
  const folder = await readBotProfileFolder(host.ownerRoot, 'pending-invitation');
  assert.equal(folder.userContextSource, 'Recovered user context');
  assert.equal(folder.config.projectMode, true);
  assert.equal(host.messageEvents.length, 1);
  assert.equal((host.messageEvents[0] as { type: string }).type, 'message_created');
});

test('cancelling fixture setup prevents a late listener and removes the profile', { timeout: 12_000 }, async t => {
  const abort = new AbortController();
  const setupReady = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const subtest = t.test('abort while setup is paused before listening', async child => {
    const pending = fixture(child, false, {
      signal: abort.signal,
      beforeListen(profileDir) {
        setupReady.resolve(profileDir);
        return release.promise;
      },
    });
    await assert.rejects(pending, { name: 'AbortError' });
  });
  const profileDir = await Promise.race([
    setupReady.promise, subtest.then(() => assert.fail('setup did not reach the listen boundary')),
  ]);
  abort.abort();
  release.resolve();
  await subtest;
  assert.equal(fs.existsSync(profileDir), false);
});

test('local companion creation writes on the Host and rejects drafts and profile hold', { timeout: 12_000 }, async t => {
  const f = await fixture(t, false);
  const create = 'local-db:bots:create';
  const countProfiles = () => f.opened.db.prepare('SELECT COUNT(*) FROM bot_profiles').pluck().get();
  const before = f.writes();
  const beforeCount = countProfiles();

  await assert.rejects(
    f.invoke(create, { name: 'Draft', creationDraftToken: 'another-process' }),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  assert.equal(f.writes(), before);
  assert.equal(countProfiles(), beforeCount);

  const directCreate = companionProfileIpcBindings(f.profileDir, f.ports)[create]!;
  await assert.rejects(
    async () => directCreate([{ name: 'Bypass Draft', creationDraftToken: 'another-process' }], {
      owner: f.ports.readOwnerStamp(),
      caller: 'local',
      callerDocument: 'forged-doc',
      signal: t.signal,
    }),
    { code: 'PERMISSION_DENIED' },
  );
  assert.equal(f.writes(), before);
  assert.equal(countProfiles(), beforeCount);

  f.hold(true);
  await assert.rejects(f.invoke(create, { name: 'Held companion' }), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.writes(), before);
  assert.equal(countProfiles(), beforeCount);

  f.hold(false);
  const profile = await f.invoke(create, { id: 'host-created', name: 'New companion', capabilities: { modelChain: [route] } });
  assert.ok(profile && typeof profile === 'object');
  assert.equal(Reflect.get(profile, 'id'), 'host-created');
  assert.equal(Reflect.get(profile, 'name'), 'New companion');
  assert.equal(Reflect.get(profile, 'capabilities').projectMode, true);
  assert.equal(f.opened.db.prepare('SELECT COUNT(*) FROM bot_profiles WHERE id = ?').pluck().get('host-created'), 1);
  assert.equal(countProfiles(), Number(beforeCount) + 1);
});

test('rejects an unavailable invitation route before persisting a profile', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const ports = { ...host.ports, async resolveTaskModel() { return null; } };
  const create = companionProfileIpcBindings(host.profileDir, ports)['local-db:bots:create'];
  const before = host.writes();
  await assert.rejects(async () => create([{ id: 'no-harness', name: 'Unavailable', prepareInvitation: true }], {
    owner: ports.readOwnerStamp(), caller: 'local', signal: t.signal,
  }), /Model route unavailable/);
  assert.equal(host.writes(), before);
});

test('retries a failed ordinary invitation through the Host IPC only while writable', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const client = getDbClient();
  const botId = 'failed-invitation';
  const retry = 'local-db:bots:retry-invitation';
  const writer = createHostCompanionProfileWriter({ ...host.ports, profileDir: host.profileDir,
    captureOwner: () => ({ client, userDataDir: host.ownerRoot, assertCurrent() {} }),
    queueBotInvitation() {},
  });
  await writer.createBotProfile({ id: botId, name: 'Failed invitation', prepareInvitation: true,
    userContextSource: 'Retry user context', capabilities: { projectMode: true, modelChain: [staleGroupRoute] } });
  const home = botProfileDir(host.ownerRoot, botId);
  await fs.promises.mkdir(home, { recursive: true });
  await fs.promises.writeFile(path.join(home, 'SOUL.md'), 'Edited identity');
  const version = and(eq(botProfileVersions.botId, botId), eq(botProfileVersions.version, 1));
  const [pending] = await client.drizzle.select({ json: botProfileVersions.capabilitiesJson }).from(botProfileVersions).where(version);
  const config = JSON.parse(pending.json);
  await client.drizzle.update(botProfileVersions).set({ capabilitiesJson: JSON.stringify({
    ...config, invitation: { ...config.invitation, stage: 'failed' },
  }) }).where(version).run();
  const readProfile = async () => (await client.drizzle.select({ json: botProfileVersions.capabilitiesJson, sessionId: botProfiles.canonicalSessionId })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)))[0];
  const ready = Promise.withResolvers<void>();
  host.ports.onChanged = id => {
    if (id !== botId) return;
    void readProfile().then(profile => {
      if (profile && JSON.parse(profile.json).invitation?.stage === 'ready') ready.resolve();
    }).catch(ready.reject);
  };
  const before = host.writes();
  host.hold(true);
  await assert.rejects(host.invoke(retry, botId), /PRECONDITION_FAILED/);
  assert.equal(host.writes(), before);
  host.hold(false);
  await assert.rejects(host.invoke(retry, 'fixture'), /PRECONDITION_FAILED/);
  await host.invoke(retry, botId);
  await ready.promise;
  const completed = await readProfile();
  assert.ok(completed.sessionId);
  assert.equal(JSON.parse(completed.json).userContextSource, 'Retry user context');
  assert.deepEqual(readExplicitBotModelChain(JSON.parse(completed.json)), [staleGroupRoute]);
  const [session] = await client.drizzle.select().from(sessions).where(eq(sessions.id, completed.sessionId));
  assert.equal(session.model, activeGroupRoute.model);
  assert.equal(session.providerId, activeGroupRoute.providerId);
  const folder = await readBotProfileFolder(host.ownerRoot, botId);
  assert.equal(folder.identitySource, 'Edited identity');
  assert.equal(folder.userContextSource, 'Retry user context');
  assert.equal(folder.config.projectMode, true);
  assert.deepEqual(host.ensuredAuthorities, [{ botId, displayName: 'Failed invitation' }]);
  assert.equal(host.messageEvents.length, 1);
});

test('Host continues a committed ordinary invitation after the renderer request is cancelled', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const abort = new AbortController();
  const client = getDbClient();
  const botId = 'cancelled-create';
  const ready = Promise.withResolvers<void>();
  const readProfile = async () => (await client.drizzle.select({ json: botProfileVersions.capabilitiesJson, sessionId: botProfiles.canonicalSessionId })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)))[0];
  const ports = { ...host.ports,
    async readEffectiveBotModelChain() { return [staleGroupRoute]; },
    onChanged(id: string, change?: 'created' | 'updated') {
      if (id !== botId) return;
      if (change === 'created') abort.abort();
      void readProfile().then(profile => {
        if (profile && JSON.parse(profile.json).invitation?.stage === 'ready') ready.resolve();
      }).catch(ready.reject);
    },
  };
  const create = companionProfileIpcBindings(host.profileDir, ports)['local-db:bots:create'];
  await assert.rejects(async () => create([{ id: botId, name: 'Cancelled creation', prepareInvitation: true,
    identitySource: 'Fixture identity', userContextSource: 'Creation user context' }], {
    owner: ports.readOwnerStamp(), caller: 'local', signal: abort.signal,
  }), { name: 'AbortError' });
  await ready.promise;
  const completed = await readProfile();
  assert.ok(completed.sessionId);
  const [session] = await client.drizzle.select().from(sessions).where(eq(sessions.id, completed.sessionId));
  assert.equal(session.model, activeGroupRoute.model);
  assert.equal(session.providerId, activeGroupRoute.providerId);
  assert.equal(JSON.parse(completed.json).userContextSource, 'Creation user context');
  const folder = await readBotProfileFolder(host.ownerRoot, botId);
  assert.equal(folder.identitySource, 'Fixture identity');
  assert.equal(folder.userContextSource, 'Creation user context');
  assert.equal(folder.config.projectMode, true);
  assert.equal(host.messageEvents.length, 1);
});

test('legacy teammate files, history and repository are readable in hold without writes', { timeout: 12_000 }, async t => {
  const host = await fixture(t, true);
  const snapshot = () => fs.readdirSync(host.ownerRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.endsWith('-shm'))
    .map(entry => path.join(entry.parentPath, entry.name)).sort()
    .map(file => [file, fs.readFileSync(file).toString('base64')]);
  const before = snapshot();
  const folderBefore = await readBotProfileFolder(host.ownerRoot, 'fixture');
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: host.workspace }).toString();
  const writes = host.writes();
  host.hold(true);
  const rows = await host.invoke(history, 'fixture') as Array<{ id: string }>;
  assert.deepEqual(rows.map(row => row.id), [host.previousId]);
  const result = await host.invoke(search, { botId: 'fixture', query: '"Fixture historical"' }) as { results: Array<{ session: { id: string } }> };
  assert.deepEqual(result.results.map(row => row.session.id), [host.previousId]);
  assert.equal(await host.invoke(ownsProject, host.workspace), true);
  assert.equal(await host.invoke(repo, 'fixture', false), 'ready');
  await assert.rejects(host.invoke(repo, 'fixture', true), /PRECONDITION_FAILED|hold/i);
  assert.deepEqual(snapshot(), before);
  assert.equal(host.writes(), writes);
  assert.equal(folderBefore.identitySource, 'Fixture SOUL');
  assert.deepEqual(await readBotProfileFolder(host.ownerRoot, 'fixture'), folderBefore);
  assert.equal(await readWorkspaceRepositoryStatus(host.workspace), 'ready');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: host.workspace }).toString(), headBefore);
});

test('hold during model resolution fences the pending canonical write', { timeout: 12_000 }, async t => {
  const modelRead = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => { release.resolve(); });
  const host = await fixture(t);
  host.onModelRead(async () => { modelRead.resolve(); await release.promise; });
  const pending = host.renew();
  const settled = assert.rejects(pending, /PRECONDITION_FAILED|hold/i);
  await Promise.race([modelRead.promise, settled.then(() => assert.fail('model resolution was never reached'))]);
  host.hold(true);
  release.resolve();
  await settled;
  const id = host.opened.db.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id = ?').pluck().get('fixture');
  assert.equal(id, null);
});

test('a hold queued at SQLite admission runs after the canonical transaction', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  let held = false;
  let inspections = 0;
  const seen: boolean[] = [];
  host.onModelRead(async () => {
    host.onAdmission(() => {
      inspections++;
      queueMicrotask(() => { held = true; host.hold(true); });
    });
  });
  host.opened.db.function('record_hold', () => { seen.push(held); return 0; });
  host.opened.db.exec('CREATE TEMP TRIGGER record_replacement BEFORE UPDATE OF canonical_session_id ON bot_profiles BEGIN SELECT record_hold(); END');
  const reply = await host.renew() as { created: boolean };
  assert.equal(inspections, 1);
  assert.deepEqual(seen, [false]);
  assert.equal(reply.created, true);
});

test('same owner hold still delivers the commit but a different owner cannot read the old reply', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  host.onReply(() => host.hold(true));
  const result = await host.renew() as { created: boolean };
  assert.equal(result.created, true);
  host.onReply(() => host.switchOwner());
  await assert.rejects(host.invoke(history, 'fixture'), /OWNER|account changed/i);
});

async function atLatch<T>(signal: Promise<T>, pending: Promise<unknown>, name: string): Promise<T> {
  return Promise.race([signal, pending.then(
    result => { throw new Error(name + ' not reached, returned ' + JSON.stringify(result)); },
    cause => { throw new Error(name + ' not reached: ' + String(cause)); },
  )]);
}

test('custom workspace preserves another writer’s new document at hold', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const custom = fs.mkdtempSync(path.join(tmpdir(), 'review-custom-buddy-'));
  t.after(() => fs.rmSync(custom, { recursive: true, force: true }));
  fs.renameSync(host.workspace, path.join(host.ownerRoot, 'original-fixture-workspace'));
  fs.writeFileSync(path.join(host.ownerRoot, 'buddy-workspace-settings.json'), JSON.stringify({ directory: custom }));
  const linked = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const symlink = fs.promises.symlink;
  t.mock.method(fs.promises, 'symlink', async function (...args: Parameters<typeof symlink>) {
    const result = await symlink(...args);
    if (String(args[1]) === host.workspace) { linked.resolve(String(args[0])); await release.promise; }
    return result;
  });
  const pending = host.renew();
  try {
    const target = await atLatch(linked.promise, pending, 'publish workspace link');
    const file = path.join(target, 'user-document.txt');
    fs.writeFileSync(path.join(host.workspace, 'user-document.txt'), 'separate fixture writer');
    assert.equal(fs.readFileSync(file, 'utf8'), 'separate fixture writer');
    host.hold(true);
    release.resolve();
    await assert.rejects(pending, /PRECONDITION_FAILED|hold/i);
    const canonicalId = host.opened.db.prepare('SELECT canonical_session_id FROM bot_profiles WHERE id=?').pluck().get('fixture');
    assert.equal(canonicalId, null);
    assert.equal(fs.readFileSync(file, 'utf8'), 'separate fixture writer');
    host.hold(false);
    assert.equal((await host.renew() as { created: boolean }).created, true);
    assert.equal(fs.realpathSync(host.workspace), target);
    assert.equal(fs.readFileSync(path.join(host.workspace, 'user-document.txt'), 'utf8'), 'separate fixture writer');
  } finally { release.resolve(); await pending.catch(() => {}); }
});

test('legacy ownership claim publishes no owner after account switch', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const legacy = botProfileDir(host.profileDir, 'fixture');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'SOUL.md'), 'legacy fixture');
  const claim = path.join(legacy, '.cindy-owner-claim-v1.json');
  const reserved = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const lstat = fs.promises.lstat;
  let paused = false;
  t.mock.method(fs.promises, 'lstat', async function (...args: Parameters<typeof lstat>) {
    if (!paused && String(args[0]) === claim) { paused = true; reserved.resolve(); await release.promise; }
    return lstat(...args);
  });
  const pending = host.renew();
  try {
    await atLatch(reserved.promise, pending, 'inspect the ownership claim before reserving it');
    host.switchOwner();
    release.resolve();
    await assert.rejects(pending, /OWNER|account changed/i);
    assert.equal(fs.existsSync(claim), false);
    const bRoot = ownerScopedUserDataPath();
    assert.equal(await migrateLegacyBotProfileFolder(bRoot, host.profileDir, 'fixture'), true);
  } finally { release.resolve(); await pending.catch(() => {}); }
});

async function secondDatabase(host: Awaited<ReturnType<typeof fixture>>, secondOwner = ownerId) {
  const layout = hostRuntimeLayout();
  const distinctProfile = fs.mkdtempSync(path.join(tmpdir(), 'independent-second-profile-'));
  host.addCleanup(() => fs.rmSync(distinctProfile, { recursive: true, force: true }));
  const other = await openOwnerDatabase({ userDataDir: secondOwner === ownerId ? distinctProfile : host.profileDir, ownerId: secondOwner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  host.addCleanup(() => { other.db.close(); });
  const client = createDbClientForHandle({ db: other.db, drizzle: other.drizzle });
  host.addCleanup(() => clearCurrentDbClient(client));
  return { client, other };
}

test('database switch rejects completed errors as well as successful replies', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const { client, other } = await secondDatabase(host);
  other.db.prepare('INSERT INTO bot_profiles (id, display_name, created_at, updated_at) VALUES (?, ?, 1, 1)').run('missing', 'present in reopened database');
  assert.equal(other.db.prepare('SELECT count(*) FROM bot_profiles WHERE id=?').pluck().get('missing'), 1);
  host.onReply(() => setCurrentDbClient(client, ownerId));
  await assert.rejects(host.invoke(repo, 'missing', false), /OWNER_CHANGED|account changed/i);
});

test('legacy skill migration resumes after hold and preserves edited content', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const folder = botProfileDir(host.ownerRoot, 'fixture');
  const old = path.join(host.profileDir, 'bot-skills', path.basename(folder));
  const targetSkills = path.join(folder, 'skills');
  if (fs.existsSync(targetSkills)) fs.renameSync(targetSkills, path.join(host.ownerRoot, 'saved-fixture-skills'));
  const soul = path.join(folder, 'SOUL.md');
  if (fs.existsSync(soul)) fs.renameSync(soul, path.join(host.ownerRoot, 'saved-fixture-soul'));
  for (const name of ['alpha', 'bravo']) {
    fs.mkdirSync(path.join(old, 'skills', name), { recursive: true });
    fs.writeFileSync(path.join(old, 'skills', name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Fixture skill\n---\nBody for ' + name + '\n');
  }
  const first = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  const copy = fs.promises.copyFile; let stopped = false;
  t.mock.method(fs.promises, 'copyFile', async function (...args: Parameters<typeof copy>) {
    await copy(...args);
    if (!stopped && String(args[0]).startsWith(path.join(old, 'skills') + path.sep)) {
      stopped = true; first.resolve(); await release.promise;
    }
  });
  const pending = host.renew();
  try {
    await atLatch(first.promise, pending, 'first legacy skill copied');
    host.hold(true);
    release.resolve();
    await assert.rejects(pending, /PRECONDITION_FAILED|hold/i);
    const alpha = path.join(targetSkills, 'alpha', 'SKILL.md');
    fs.mkdirSync(path.dirname(alpha), { recursive: true });
    const edited = fs.readFileSync(path.join(old, 'skills', 'alpha', 'SKILL.md'), 'utf8') + 'User edit\n';
    fs.writeFileSync(alpha, edited);
    host.hold(false);
    const result = await host.renew() as { created: boolean };
    assert.equal(result.created, true);
    const available = (await listBotSkillsForBot('fixture')).map(skill => skill.slug)
      .filter(slug => slug === 'alpha' || slug === 'bravo').sort();
    assert.deepEqual(available, ['alpha', 'bravo']);
    assert.equal(fs.readFileSync(alpha, 'utf8'), edited);
  } finally { release.resolve(); await pending.catch(() => {}); }
});

test('search on A issues no SQL against owner B after FTS returns', { timeout: 12_000 }, async t => {
  const host = await fixture(t, true);
  const a = getDbClient(); const b = await secondDatabase(host, 'other-owner');
  const sqlOnB: string[] = [];
  const prepare = b.other.db.prepare;
  t.mock.method(b.other.db, 'prepare', function (sql: string) {
    if (/^\s*select/i.test(sql)) sqlOnB.push(sql);
    return prepare.call(b.other.db, sql);
  });
  const query = a.query.bind(a); let changed = false;
  t.mock.method(a, 'query', function (sql: string, args: unknown[]) {
    const result = query(sql, args);
    if (!changed && /FROM messages_fts/i.test(sql)) {
      changed = true;
      queueMicrotask(() => { host.switchOwner(); setCurrentDbClient(b.client, 'other-owner'); });
    }
    return result;
  });
  await assert.rejects(host.invoke(search, { botId: 'fixture', query: 'Fixture historical' }), /OWNER|account changed/i);
  assert.equal(changed, true);
  assert.equal(sqlOnB.length, 0, 'search dispatched SQL on the new owner’s handle');
});

test('retries a breaker-paused ordinary invitation through the Host IPC even when DB stage is not failed', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const client = getDbClient();
  const botId = 'paused-invitation';
  const retry = 'local-db:bots:retry-invitation';
  const writer = createHostCompanionProfileWriter({ ...host.ports, profileDir: host.profileDir,
    captureOwner: () => ({ client, userDataDir: host.ownerRoot, assertCurrent() {} }),
    queueBotInvitation() {},
  });
  await writer.createBotProfile({ id: botId, name: 'Paused invitation', prepareInvitation: true,
    userContextSource: 'Paused user context', capabilities: { projectMode: true, modelChain: [staleGroupRoute] } });

  await assert.rejects(host.invoke(retry, botId), /PRECONDITION_FAILED/);

  const originalTx = client.tx.bind(client);
  let failWrites = true;
  let failedAttempts = 0;
  const attempt1 = Promise.withResolvers<void>();
  const attempt2 = Promise.withResolvers<void>();
  t.mock.method(client, 'tx', async (name: string, args: unknown, ...rest: unknown[]) => {
    if (failWrites && name === 'bots.updateProfile') {
      failedAttempts += 1;
      if (failedAttempts === 1) attempt1.resolve();
      if (failedAttempts === 2) attempt2.resolve();
      throw new Error('UNIQUE constraint failed: bot_profile_versions.bot_id, bot_profile_versions.version');
    }
    return (originalTx as (...params: unknown[]) => Promise<unknown>)(name, args, ...rest);
  });

  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const paused = Promise.withResolvers<void>();
  host.ports.onChanged = id => {
    if (id === botId && isBotInvitationPersistencePaused(botId, client)) paused.resolve();
  };

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    await recoverHostCompanionInvitations(host.profileDir, host.ports);
    await attempt1.promise;
    await flushMicrotasks();
    assert.equal(failedAttempts, 1);
    assert.equal(isBotInvitationPersistencePaused(botId, client), false);

    t.mock.timers.tick(2_000);
    await attempt2.promise;
    await flushMicrotasks();
    assert.equal(failedAttempts, 2);
    assert.equal(isBotInvitationPersistencePaused(botId, client), false);

    t.mock.timers.tick(10_000);
    await paused.promise;
    assert.equal(failedAttempts, 3);
    assert.equal(isBotInvitationPersistencePaused(botId, client), true);
  } finally {
    t.mock.timers.reset();
  }

  const readProfile = async () => (await client.drizzle.select({ json: botProfileVersions.capabilitiesJson, sessionId: botProfiles.canonicalSessionId })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)))[0];
  const beforeRetry = await readProfile();
  assert.equal(JSON.parse(beforeRetry.json).invitation?.stage, 'skills');

  await client.drizzle.update(botProfiles).set({ hiddenAt: Date.now() }).where(eq(botProfiles.id, botId)).run();
  await assert.rejects(host.invoke(retry, botId), /PRECONDITION_FAILED/);
  assert.equal(isBotInvitationPersistencePaused(botId, client), true);
  await client.drizzle.update(botProfiles).set({ hiddenAt: null }).where(eq(botProfiles.id, botId)).run();

  const ready = Promise.withResolvers<void>();
  host.ports.onChanged = id => {
    if (id !== botId) return;
    void readProfile().then(profile => {
      if (profile && JSON.parse(profile.json).invitation?.stage === 'ready') ready.resolve();
    }).catch(ready.reject);
  };

  failWrites = false;
  await host.invoke(retry, botId);
  await ready.promise;
  assert.equal(isBotInvitationPersistencePaused(botId, client), false);
  const completed = await readProfile();
  assert.ok(completed.sessionId);
  assert.equal(JSON.parse(completed.json).invitation?.stage, 'ready');
});

test('does not penalize hold-invalidated Host invitations with persistence backoff on quick hold release', { timeout: 12_000 }, async t => {
  const host = await fixture(t);
  const client = getDbClient();
  const botId = 'hold-invalidated-invitation';
  const writer = createHostCompanionProfileWriter({ ...host.ports, profileDir: host.profileDir,
    captureOwner: () => ({ client, userDataDir: host.ownerRoot, assertCurrent() {} }),
    queueBotInvitation() {},
  });
  await writer.createBotProfile({ id: botId, name: 'Hold invalidated', prepareInvitation: true,
    userContextSource: 'Hold context', capabilities: { projectMode: true, modelChain: [staleGroupRoute] } });

  const readProfile = async () => (await client.drizzle.select({ json: botProfileVersions.capabilitiesJson, sessionId: botProfiles.canonicalSessionId })
    .from(botProfiles).innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion))).where(eq(botProfiles.id, botId)))[0];

  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    await recoverHostCompanionInvitations(host.profileDir, host.ports, botId);
    host.hold(true);
    await flushMicrotasks();
    assert.equal(isBotInvitationPersistencePaused(botId, client), false);
    assert.equal(JSON.parse((await readProfile()).json).invitation?.stage, 'skills');

    host.hold(false);
    t.mock.timers.tick(500);
    const ready = Promise.withResolvers<void>();
    host.ports.onChanged = id => {
      if (id !== botId) return;
      void readProfile().then(profile => {
        if (profile && JSON.parse(profile.json).invitation?.stage === 'ready') ready.resolve();
      }).catch(ready.reject);
    };
    await recoverHostCompanionInvitations(host.profileDir, host.ports, botId);
    await ready.promise;
    const completed = await readProfile();
    assert.ok(completed.sessionId);
    assert.equal(JSON.parse(completed.json).invitation?.stage, 'ready');
  } finally {
    t.mock.timers.reset();
  }
});
