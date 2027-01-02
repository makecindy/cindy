import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { botProfiles, botProfileVersions, botSessionLinks, botRuntimeSnapshots, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostBotDirectory } from '../agent/bot-directory.ts';
import { holdError } from '../agent/profile-hold.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostIpcBindings } from './index.ts';

const OWNER = 'bot-roster-owner';
const LIST = 'local-db:bots:list';
const GET = 'local-db:bots:get';
const SCOPES = 'local-db:bots:workbench:follow-scopes';
const READ = 'local-db:bots:read-state:get';
const UPDATE = 'local-db:bots:read-state:update';
const INSTANCE = 'bot-profiles-fixture';
const TOKEN = 'local-fixture';
const ROUTE = { harness: 'claude', model: 'fixture-model', providerId: null, effort: '', fastMode: false };
const log = { info() {}, debug() {}, warn() {}, error() {} };

async function fixture(t, legacy = false) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(tmpdir(), 'cindy-bot-profiles-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: OWNER,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const ownerRoot = ownerScopedUserDataPath();
  let held = false;
  let holdGeneration = 0;
  let modelProjection = async () => [ROUTE];
  const changes = [];
  const createDirectory = () => createHostBotDirectory({
    profileDir, canProvision: () => !held, holdGeneration: () => holdGeneration,
    isTurnRunning: () => true,
    modelProjection: config => modelProjection(config),
    readEffectiveBotModelChain: async () => { throw new Error('Expected read-only model projection'); },
    validateTaskModel: async () => false, closeSession: async () => {},
    onProjectAliasesChanged() {}, onChanged: id => changes.push(id), log,
  });
  const botDirectory = createDirectory();
  const assertWritable = () => { if (held) throw holdError('desktop-handover'); };
  const events = [], replies = [];
  const getAuthState = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const ipcRoute = createHostIpcRoute({
    instanceId: INSTANCE, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    log: event => events.push(event),
    bindings: createHostIpcBindings({
      botDirectory, assertWritable, isOwnerBoundaryPending: () => false,
      capturePushStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => holdGeneration,
      isOwnerCurrent(stamp) {
        const active = getActiveDataOwnerPushStamp();
        return stamp.dataOwnerId === active.dataOwnerId && stamp.ownerGeneration === active.ownerGeneration;
      },
      broadcastBotReadStateChanged() {},
      skillhub: { getMaker: () => null },
    }, testAssemblyContext({ profileDir, assertWritable })),
  });
  const server = createHostServer({ token: TOKEN, instanceId: INSTANCE, getAuthState,
    ipcRoute, probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: TOKEN, instanceId: INSTANCE,
    readOwner: getAuthState, applyAuthState() {},
    async fetch(input, options) {
      const response = await fetch(input, options);
      if (legacy && String(input).endsWith('/control/ipc-manifest')) {
        const manifest = await response.json();
        return Response.json({ ...manifest, entries: manifest.entries.filter(row =>
          row.channel !== LIST + ':v2' && row.channel !== GET + ':v2') });
      }
      if (String(input).includes('/api/ipc/')) replies.push({ status: response.status, body: await response.clone().json() });
      return response;
    },
  });
  function profileFacts() {
    const files = fs.existsSync(ownerRoot) ? fs.readdirSync(ownerRoot, { recursive: true }).sort() : [];
    return {
      files: files.map(file => {
        const absolute = path.join(ownerRoot, file);
        const stat = fs.statSync(absolute);
        return stat.isFile() ? [file, stat.mtimeMs, createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')] : [file];
      }),
      writes: opened.db.prepare('SELECT total_changes() count').get().count,
    };
  }
  return {
    ownerRoot, profileDir, botDirectory, createDirectory, db: client.drizzle, changes, replies, profileFacts,
    hold(value) { held = value; holdGeneration++; },
    useModelProjection(fn) { modelProjection = fn; },
    changeOwner() {
      configureHostOwner({ userDataDir: profileDir, ownerId: 'next-bot-roster-owner' });
      setCurrentDbClient(client, 'next-bot-roster-owner');
    },
    invoke: (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args),
    assertShape: () => assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []),
  };
}

const addProfile = (h, id, fields = {}) => h.db.insert(botProfiles).values({
  id, displayName: id, createdAt: 1, updatedAt: 2, ...fields,
}).run();
const addTask = (h, id, source = 'bot') => h.db.insert(sessions).values({
  id, source, title: id, createdAt: 1, updatedAt: 2,
}).run();
const writeScope = (h, botId, tasks) => {
  const dir = botProfileDir(h.ownerRoot, botId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task-responsibility.v1.json'), JSON.stringify({ version: 1, tasks }));
};
const responsibility = (responsible = true) => ({ responsible, created: true, updatedAt: '2026-01-02T00:00:00Z' });

test('malformed modelOverride values are projected as null', async t => {
  const h = await fixture(t);
  await addProfile(h, 'existing');
  await h.db.insert(botProfileVersions).values({
    id: 'malformed-model-override', botId: 'existing', version: 1, identitySource: 'synthetic', createdAt: 1,
    capabilitiesJson: JSON.stringify({ modelOverride: ['unexpected'] }),
  }).run();
  const [row] = await h.invoke(LIST);
  assert.equal(row.capabilities.modelOverride, null);
  h.assertShape();
});

test('directory IPC preserves valid private-chat topic roots and omits other roots', async t => {
  const h = await fixture(t);
  const root = { rootSessionId: 'private-chat', rootClientId: 'message:opening' };
  for (const sessionId of [root.rootSessionId, 'private-topic', 'archived-topic', 'topic-without-root', 'topic-with-failed-root']) await addTask(h, sessionId);
  await h.db.update(sessions).set({ status: 'archived' }).where(eq(sessions.id, 'archived-topic')).run();
  for (const [clientId, agentMeta] of [[root.rootClientId, null], ['older', null], ['failed', JSON.stringify({ failedSamplingAttempt: { threadId: 't', turnId: 'turn', attempt: 1, itemId: 'failed' } })]]) {
    await h.db.insert(messages).values({ id: clientId, clientId, sessionId: root.rootSessionId,
      role: 'assistant', content: JSON.stringify(clientId), createdAt: 1, agentMeta }).run();
  }
  await addProfile(h, 'existing', { canonicalSessionId: root.rootSessionId });
  for (const [sessionId, role, routeKey, archivedAt] of [
    [root.rootSessionId, 'canonical', null],
    ['private-topic', 'thread', 'dm-thread:private-chat:message:opening'],
    ['archived-topic', 'thread', 'dm-thread:private-chat:older', 2],
    ['topic-without-root', 'thread', 'dm-thread:private-chat:'],
    ['topic-with-failed-root', 'thread', 'dm-thread:private-chat:failed'],
  ]) {
    await h.db.insert(botSessionLinks).values({
      id: sessionId, botId: 'existing', sessionId, role, routeKey, archivedAt, createdAt: 1,
    }).run();
  }

  const [profile] = await h.invoke(LIST);
  assert.deepEqual(await h.invoke(GET, 'existing'), profile);
  await assert.rejects(h.invoke(GET, 'missing'), { code: 'NOT_FOUND' });
  const byId = new Map(profile.sessions.map(session => [session.id, session]));
  assert.deepEqual(byId.get('private-topic').threadRoot, root);
  assert.deepEqual(byId.get('archived-topic').threadRoot, { ...root, rootClientId: 'older' });
  assert.equal(byId.get('archived-topic').status, 'archived');
  assert.equal(byId.has('topic-with-failed-root'), false);
  assert.equal(Object.hasOwn(byId.get('archived-topic'), 'threadLinkArchived'), false);
  assert.equal(Object.hasOwn(byId.get('private-topic'), 'threadLinkArchived'), false);
  for (const field of ['unreadCount', 'lastMessagePreview', 'lastMessageAt']) {
    assert.equal(Object.hasOwn(byId.get('private-topic'), field), false, `Node Host does not offer ${field} for a topic`);
  }
  assert.equal(Object.hasOwn(byId.get(root.rootSessionId), 'threadRoot'), false);
  assert.equal(byId.has('topic-without-root'), false);
  const topic = { ...byId.get('private-topic'), unreadCount: 1, unreadMessageIds: ['reply'],
    unreadMessageTimes: [10], lastMessageAt: 10, lastMessagePreview: 'answer' };
  for (const channel of [GET, LIST]) {
    const check = extra => {
      const value = { ...profile, sessions: [{ ...topic, ...extra }] };
      return checkHostIpcValue(findHostIpcEntry(channel + ':v2').result, channel === LIST ? [value] : value);
    };
    assert.equal(check({}), null);
    assert.ok(check({ unreadMessageIds: [10] }));
    assert.ok(check({ unreadMessageTimes: ['10'] }));
    assert.ok(check({ extra: true }));
  }
  h.assertShape();
});

test('held directory reads keep profiles and join 5B acknowledgement without repair or writes', async t => {
  const h = await fixture(t);
  for (const id of ['canonical-task', 'legacy-mirror']) await addTask(h, id);
  const legacyAvatar = 'cindy://avatar/preset/lizi';
  await addProfile(h, 'cin', { pinnedAt: 2, canonicalSessionId: 'legacy-mirror', avatar: legacyAvatar });
  await addProfile(h, 'hidden-buddy', { hiddenAt: 3, status: 'archived' });
  await h.db.insert(botProfileVersions).values({
    id: 'version-cin', botId: 'cin', version: 1, identitySource: 'An existing identity', createdAt: 1,
    capabilitiesJson: JSON.stringify({ invitation: { stage: 'welcome', draft: 'unpublished' }, gender: 'female',
      mcpServerNames: { fixture: 'Tool' }, toolCapabilityVersion: 1, inputHandoff: false, allowSchedulerFollow: true }),
  }).run();
  await h.db.insert(botSessionLinks).values({
    id: 'canonical-link', botId: 'cin', sessionId: 'canonical-task', role: 'canonical', createdAt: 1,
  }).run();
  await h.db.insert(botRuntimeSnapshots).values({
    id: 'runtime', botId: 'cin', sessionId: 'canonical-task', profileVersion: 1, agentKind: 'claude-code',
    workingDir: h.ownerRoot, status: 'applied', preparedAt: 100,
  }).run();
  for (const [createdAt, txt, sealed] of [[1000, 'first', true], [3000, 'answer', true], [4000, 'working', false]]) {
    await h.db.insert(messages).values({ id: String(createdAt), clientId: String(createdAt), sessionId: 'canonical-task',
      role: 'assistant', content: JSON.stringify(txt), createdAt,
      agentMeta: sealed ? '{"turnCompleted":true}' : '{}' }).run();
  }
  await h.invoke(UPDATE, { ownerId: OWNER, seed: { cin: 2500 } });
  await h.invoke(UPDATE, { ownerId: OWNER, mark: { cin: 800 } });
  const ledger = await h.invoke(READ);
  assert.deepEqual(ledger.positions, { cin: 2500 });
  assert.deepEqual(ledger.acknowledgedPositions, { cin: 800 });
  h.hold(true);
  const before = h.profileFacts();
  const profiles = await h.invoke(LIST, { lastReadAtByBotId: { cin: 900 }, welcomeContext: { timeZone: 'UTC' }, locale: 'en' });
  const current = profiles.find(row => row.id === 'cin');
  assert.equal(current.canonicalSessionId, 'canonical-task');
  assert.equal(current.lastMessagePreview, 'answer');
  assert.equal(current.unreadCount, 2, 'a later Host seed does not hide the first reply');
  assert.deepEqual(current.unreadMessageIds.slice().sort(), ['1000', '3000']);
  assert.deepEqual(current.unreadMessageTimes.slice().sort(), [1000, 3000]);
  assert.equal(current.pinnedAt, 2);
  assert.equal(current.avatar, legacyAvatar);
  assert.equal(current.sessions[0].runtimeSnapshot.status, 'applied');
  assert.deepEqual(current.invitation, { stage: 'welcome', avatarRequested: false });
  assert.equal(profiles.find(row => row.id === 'hidden-buddy').hiddenAt, 3);
  const archived = await h.invoke(GET, 'hidden-buddy');
  assert.equal(archived.status, 'archived');
  assert.equal(archived.hiddenAt, 3);
  assert.deepEqual((await h.invoke(GET, 'cin')).sessions, current.sessions);
  assert.deepEqual(h.profileFacts(), before);
  h.hold(false);
  await h.invoke(UPDATE, { ownerId: OWNER, mark: { cin: 1500 } });
  const [row] = (await h.invoke(LIST, { lastReadAtByBotId: { cin: 900 } })).filter(item => item.id === 'cin');
  assert.equal(row.unreadCount, 1, 'an explicit acknowledgement from the Host advances the window seed');
  h.assertShape();
});

test('scope read under a hold keeps the creator of a released task and excludes deleting profiles', async t => {
  const h = await fixture(t);
  for (const id of ['active', 'broken', 'retired']) await addProfile(h, id, id === 'retired' ? { status: 'deleting' } : {});
  writeScope(h, 'active', { followed: responsibility(), released: responsibility(false) });
  writeScope(h, 'retired', { stale: responsibility() });
  writeScope(h, 'broken', { unclear: { responsible: 'bad' } });
  h.hold(true);
  const before = h.profileFacts();
  assert.deepEqual(await h.invoke(SCOPES), [{
    botId: 'active', directories: [], sessionIds: ['followed'], delegatedSessionIds: ['followed', 'released'],
  }]);
  assert.deepEqual(h.profileFacts(), before);
  h.assertShape();
});

test('fresh roster is pending and only the writable owner lifecycle prepares the default', async t => {
  const h = await fixture(t);
  h.hold(true);
  const before = h.profileFacts();
  const blocked = h.botDirectory.prepareDefault();
  await blocked;
  assert.equal(Boolean(blocked), false);
  await assert.rejects(h.invoke(LIST), { code: 'PRECONDITION_FAILED', message: /Default companion preparation is pending/ });
  assert.deepEqual(h.profileFacts(), before);
  h.hold(false);
  await assert.rejects(h.invoke(LIST), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(h.profileFacts(), before, 'an ordinary list also does not start initialization');
  const flight = h.botDirectory.prepareDefault();
  assert.equal(h.botDirectory.prepareDefault(), flight);
  await flight;
  assert.deepEqual((await h.invoke(LIST)).map(p => [p.id, p.name, p.sessions]), [['cindy-default', 'Cindy', []]]);
  assert.deepEqual(h.changes, ['cindy-default']);
  assert.equal(fs.readFileSync(path.join(h.ownerRoot, 'bots', '.initial-companion'), 'utf8'), '1\n');
  await h.db.delete(botProfiles).where(eq(botProfiles.id, 'cindy-default')).run();
  await h.createDirectory().prepareDefault();
  assert.deepEqual(await h.invoke(LIST), []);
  assert.deepEqual(h.changes, ['cindy-default']);
  h.assertShape();
});

test('an old owner with Bot history stays empty and is never offered a second default', async t => {
  const h = await fixture(t);
  await addTask(h, 'old-conversation');
  const before = h.profileFacts();
  assert.deepEqual(await h.invoke(LIST), []);
  assert.deepEqual(h.profileFacts(), before);
  await h.botDirectory.prepareDefault();
  assert.deepEqual(await h.invoke(LIST), []);
  assert.deepEqual(h.changes, []);
});

test('directory reads straddling a switch are refused by the real route with HTTP 409', { timeout: 10_000 }, async t => {
  for (const channel of [GET, LIST, SCOPES]) await t.test(channel, async subtest => {
    const h = await fixture(subtest);
    await addProfile(h, 'cin');
    writeScope(h, 'cin', { followed: responsibility() });
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const wait = async () => { started.resolve(); await release.promise; };
    if (channel !== SCOPES) h.useModelProjection(async () => { await wait(); return [ROUTE]; });
    else {
      const read = fsp.readFile;
      subtest.mock.method(fsp, 'readFile', async (file, ...args) => {
        if (String(file).endsWith('task-responsibility.v1.json')) await wait();
        return read(file, ...args);
      });
    }
    const result = channel === GET ? h.invoke(GET, 'cin') : h.invoke(channel);
    await started.promise;
    h.changeOwner();
    release.resolve();
    await assert.rejects(result, { code: 'OWNER_CHANGED' });
    assert.deepEqual(h.replies, [{
      status: 409, body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } },
    }]);
  });
});

async function holdInitialCompanionLock(t, h) {
  const bots = path.join(h.ownerRoot, 'bots');
  fs.mkdirSync(bots, { recursive: true });
  const released = Promise.withResolvers();
  const held = Promise.withResolvers();
  const holding = withCrossProcessLock(path.join(bots, '.initial-companion.lock'), { label: 'initial-companion-fixture' }, async status => {
    assert.equal(status.held, true);
    held.resolve();
    await released.promise;
  });
  t.after(async () => { released.resolve(); await holding; });
  await held.promise;
  return async () => { released.resolve(); await holding; };
}

const companionRows = h => h.db.select({ id: botProfiles.id }).from(botProfiles).all();

test('retiring the directory collects a preparation replaced in its slot by the next hold and seals new ones', async t => {
  const h = await fixture(t);
  const release = await holdInitialCompanionLock(t, h);
  const settled = [];
  const replaced = h.botDirectory.prepareDefault();
  assert.ok(replaced);
  replaced.then(() => settled.push('replaced'));
  h.hold(false);
  const current = h.botDirectory.prepareDefault();
  assert.ok(current && current !== replaced);
  current.then(() => settled.push('current'));
  await h.botDirectory.drain();
  assert.deepEqual(settled.sort(), ['current', 'replaced'], 'shutdown waits for every preparation it started, not only the newest');
  assert.equal(h.botDirectory.prepareDefault(), undefined, 'a retired directory starts no new preparation');
  await release();
  assert.deepEqual(companionRows(h), []);
  assert.equal(fs.existsSync(botProfileDir(h.ownerRoot, 'cindy-default')), false);
  assert.equal(fs.existsSync(path.join(h.ownerRoot, 'bots', '.initial-companion')), false);
});

test('a preparation retired while waiting for the companion lock never writes, and the next generation prepares the default', async t => {
  const h = await fixture(t);
  const release = await holdInitialCompanionLock(t, h);
  const retired = h.botDirectory.prepareDefault();
  assert.ok(retired);
  await h.botDirectory.drain();
  assert.deepEqual(companionRows(h), [], 'the lock is still held, so the retired preparation settled without writing');
  h.botDirectory.open();
  const next = h.botDirectory.prepareDefault();
  assert.ok(next && next !== retired);
  await release();
  await next;
  assert.deepEqual(companionRows(h), [{ id: 'cindy-default' }]);
  assert.deepEqual(h.changes, ['cindy-default']);
  assert.equal(fs.readFileSync(path.join(h.ownerRoot, 'bots', '.initial-companion'), 'utf8'), '1\n');
});

test('a preparation whose owner lost write authority is refused and still drains', async t => {
  const h = await fixture(t);
  const release = await holdInitialCompanionLock(t, h);
  const flight = h.botDirectory.prepareDefault();
  assert.ok(flight);
  h.changeOwner();
  await h.botDirectory.drain();
  await release();
  assert.deepEqual(companionRows(h), []);
  assert.equal(fs.existsSync(botProfileDir(h.ownerRoot, 'cindy-default')), false);
});

test('a legacy Host still serves the original bot list and get results', async t => {
  const h = await fixture(t, true);
  await addTask(h, 'canonical-task');
  await addProfile(h, 'cin', { canonicalSessionId: 'canonical-task' });
  await h.db.insert(botSessionLinks).values({
    id: 'canonical-task', botId: 'cin', sessionId: 'canonical-task', role: 'canonical', createdAt: 1,
  }).run();
  await h.db.insert(messages).values({ id: 'reply', clientId: 'reply', sessionId: 'canonical-task',
    role: 'assistant', content: JSON.stringify('answer'), createdAt: 1000, agentMeta: '{"turnCompleted":true}' }).run();
  const profiles = await h.invoke(LIST, { lastReadAtByBotId: { cin: 900 } });
  assert.equal(profiles[0].unreadCount, 1);
  assert.equal(profiles[0].unreadMessageIds, undefined);
  assert.equal(checkHostIpcValue(findHostIpcEntry(LIST).result, profiles), null);
  assert.equal(checkHostIpcValue(findHostIpcEntry(GET).result, await h.invoke(GET, 'cin')), null);
  h.assertShape();
});
