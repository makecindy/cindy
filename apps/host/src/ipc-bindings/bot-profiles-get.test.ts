import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botProfiles, botProfileVersions, botSessionLinks, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostBotDirectory } from '../agent/bot-directory.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { botProfilesIpcBindings, createBotProfilesDeviceLinkBindings } from './bot-profiles.js';
import { HOST_IPC_RESULT_FIELDS, type HostIpcHandlerContext } from './index.js';

const ownerId = 'fixture-companion-profile-get';
const bot = 'fixture-at';
const route = { harness: 'claude' as const, model: 'fixture-model', providerId: null as string | null, effort: '', fastMode: false };
const log = { info() {}, debug() {}, warn() {}, error() {} };
const get = 'local-db:bots:get';

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bot-get-')));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  cleanup.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const directory = createHostBotDirectory({
    profileDir,
    readEffectiveBotModelChain: async () => [route],
    validateTaskModel: async () => true,
    closeSession: async () => {},
    onChanged() {},
    onProjectAliasesChanged() {},
    log,
    canProvision: () => false,
    holdGeneration: () => 0,
    isTurnRunning: () => false,
    modelProjection: async () => [route],
  });
  const bindings = botProfilesIpcBindings({ botDirectory: directory });
  const deviceLink = createBotProfilesDeviceLinkBindings({
    botDirectory: directory,
    captureWrite: () => () => {},
    captureHome: async () => () => {},
    createPorts: () => ({
      readPrimaryRoute: async () => null,
      onCreated() {},
      userDataDir: profileDir,
      syncBotLanePermission: async () => {},
      syncBotLinkedLanePermissions: async () => {},
      syncBotPermissionsByBotId: async () => {},
    }),
    isTurnRunning: () => false,
  });
  const invoke = (botId: unknown, ctx: HostIpcHandlerContext = {
    caller: 'local', owner: getActiveDataOwnerPushStamp(),
    signal: new AbortController().signal,
  }) => {
    const binding = bindings[get];
    assert.ok(binding, `${get} binding is missing`);
    return binding([botId], ctx) as Promise<Record<string, unknown>>;
  };
  async function addBot(id: string, hidden = false) {
    await client.drizzle.insert(sessions).values({ id: id + '-session', source: 'bot', title: id, createdAt: 1, updatedAt: 1 }).run();
    await client.drizzle.insert(botProfiles).values({ id, displayName: id, description: 'Fixture companion',
      canonicalSessionId: id + '-session', hiddenAt: hidden ? 5 : null, createdAt: 1, updatedAt: 2 }).run();
    await client.drizzle.insert(botSessionLinks).values({ id: id + '-canonical', botId: id, sessionId: id + '-session',
      role: 'canonical', createdAt: 1 }).run();
    await client.drizzle.insert(botProfileVersions).values({ id: id + '-v1', botId: id, version: 1,
      identitySource: 'Fixture identity', createdAt: 1, capabilitiesJson: JSON.stringify({ projectMode: false }) }).run();
  }
  return { profileDir, client, invoke, addBot, bindings, deviceLink };
}

test('client mode serves the companion profile the session gate asks for', { timeout: 20_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(bot);

  const profile = await host.invoke(bot);
  assert.equal(profile.id, bot);
  assert.equal(profile.name, bot);
  assert.equal(profile.description, 'Fixture companion');
  assert.equal(profile.status, 'active');
  assert.equal(profile.enabled, true);
  assert.equal(profile.currentVersion, 1);
  assert.equal(profile.canonicalSessionId, bot + '-session');
  assert.equal(path.basename(profile.homeDir as string), bot);
  assert.deepEqual((profile.capabilities as Record<string, unknown>).permissions, 'ask');
  assert.deepEqual((profile.sessions as Array<{ id: string; role: string }>).map(session => [session.id, session.role]),
    [[bot + '-session', 'canonical']]);
});

test('hides nothing: a companion hidden from the sidebar still reads by id', { timeout: 20_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(bot, true);

  const profile = await host.invoke(bot);
  assert.equal(profile.hiddenAt, 5);
});

test('rejects an unknown companion with NOT_FOUND instead of an empty profile', { timeout: 20_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(bot);

  await assert.rejects(host.invoke('missing'), /\[NOT_FOUND\]/);
  await assert.rejects(host.invoke('  '), /\[INVALID_PARAMS\]/);
});

test('lists and reopens existing private topics through device-link while the companion is paused', { timeout: 20_000 }, async t => {
  const host = await fixture(t);
  await host.addBot(bot);
  const root = bot + '-session';
  const topic = bot + '-topic';
  await host.client.drizzle.insert(messages).values({ id: 'own', clientId: 'own', sessionId: root, role: 'user',
    content: JSON.stringify({ text: 'Own message' }), createdAt: 100 }).run();
  await host.client.drizzle.insert(sessions).values({ id: topic, source: 'bot', status: 'active', title: 'Topic',
    createdAt: 1, updatedAt: 2 }).run();
  await host.client.drizzle.insert(botSessionLinks).values({ id: 'topic-link', botId: bot, sessionId: topic, role: 'thread',
    routeKey: `dm-thread:${root}:own`, createdAt: 2 }).run();
  await host.client.drizzle.insert(messages).values({ id: 'reply', clientId: 'reply', sessionId: topic, role: 'user',
    content: JSON.stringify({ text: 'Topic reply' }), createdAt: 200 }).run();
  await host.client.drizzle.update(botProfiles).set({ status: 'paused' }).where(eq(botProfiles.id, bot)).run();

  const listed = await host.deviceLink['local-db:bots:dm-thread:list']([{ botId: bot, rootSessionId: root }], () => {}) as
    Array<{ sessionId: string; replyCount: number }>;
  assert.deepEqual(listed.map(item => [item.sessionId, item.replyCount]), [[topic, 1]]);
  const reopened = await host.deviceLink['local-db:bots:dm-thread:ensure'](
    [{ botId: bot, rootSessionId: root, rootClientId: 'own' }], () => {});
  assert.deepEqual(reopened, { ok: true, sessionId: topic, created: false });

  await host.client.drizzle.update(botProfiles).set({ status: 'archived' }).where(eq(botProfiles.id, bot)).run();
  await assert.rejects(host.deviceLink['local-db:bots:dm-thread:list']([{ botId: bot, rootSessionId: root }], () => {}),
    /\[NOT_FOUND\]/);
});

test('registers the gate channel in the Host contract with its result shape', () => {
  const entry = findHostIpcEntry(get);
  assert.ok(entry, `${get} is not in the Host IPC contract`);
  assert.equal(entry.access, 'read');
  assert.equal(entry.contractVersion, 1);
  assert.deepEqual(entry.params.map(param => param.type), ['string']);
  assert.equal(entry.result.type, 'object');
  const fields = HOST_IPC_RESULT_FIELDS[get];
  assert.ok(fields, `${get} has no result shape table`);
  assert.equal(fields.result.currentVersion, 'required');
  assert.equal(fields.result.templateId, 'optional');
  assert.equal(fields['result.capabilities'].permissions, 'required');
  assert.equal(fields['result.sessions[]'].id, 'required');
});
