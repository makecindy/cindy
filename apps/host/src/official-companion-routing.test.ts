import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { officialCompanionLane } from '../../desktop/src/main/hook-control/officialCompanionLane.js';
import { createSlackHookStore } from '../../desktop/src/main/hook-control/store.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../desktop/src/main/localDb/schema.js';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostSessionReader } from './agent/companion-assembly.js';
import { createHostFeishuCompanionRoutes, isHostRunnableCompanionLane } from './feishu-companion-routes.js';
import { hostOfficialHookConnection } from './official-telegram-runtime.js';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createFakeMaker } from './test-support/input-queue-maker.mjs';

const ownerId = 'fixture-official-companion-routing';
const bot = 'fixture-companion';
const route = { harness: 'claude' as const, model: 'fixture-model', providerId: null as string | null, effort: '', fastMode: false };
const wecomKey = 'wecom:dm:aib-fixture-bot:member-1:g0';
const dingtalkKey = 'dingtalk:dm:dingrobotfixture:staff-1:g0';
const taptapKey = 'taptap:thr:9001:10001:0123456789abcdef0123456789abcdef:g0';
const unused = (): never => assert.fail('unexpected companion port');

function tempDir(t: TestContext, prefix: string) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function routesFixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profileDir = tempDir(t, 'cindy-official-companion-');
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
  setSessionOpeningModelAdmission(async body => body);
  await client.drizzle.insert(botProfiles).values({ id: bot, displayName: bot, createdAt: 1, updatedAt: 1 }).run();
  await client.drizzle.insert(botProfileVersions).values({ id: bot + '-v1', botId: bot, version: 1,
    identitySource: 'Fixture identity', createdAt: 1, capabilitiesJson: JSON.stringify({ projectMode: false }) }).run();
  const homes: string[] = [];
  const created: string[] = [];
  const routes = createHostFeishuCompanionRoutes({
    owner: getCurrentDbClientSnapshot()!, root: ownerScopedUserDataPath(), check() {},
    maker: createFakeMaker() as unknown as Parameters<typeof createHostFeishuCompanionRoutes>[0]['maker'],
    created: id => { created.push(id); }, patch() {},
    captureHome: async id => { homes.push(id); return { assertCurrent() {} }; },
    canRun: id => id === bot, primaryRoute: async () => route,
    cardHome: unused, ensureCanonical: unused,
  });
  const link = async (sessionId: string) => (await client.drizzle.select({ role: botSessionLinks.role, routeKey: botSessionLinks.routeKey })
    .from(botSessionLinks).where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.botId, bot))))[0];
  return { client, routes, homes, created, link };
}

test('a Host companion runs canonical, Feishu, WeCom, DingTalk, TapTap, Slack and X official lanes but no other official or personal lane', () => {
  const wecom = officialCompanionLane('wecom', wecomKey).routeKey;
  const dingtalk = officialCompanionLane('dingtalk', dingtalkKey).routeKey;
  const taptap = officialCompanionLane('taptap', taptapKey).routeKey;
  for (const link of [
    { role: 'canonical', routeKey: null },
    { role: 'channel', routeKey: officialCompanionLane('feishu', 'feishu:dm:cli_fixture:ou_1:g0').routeKey },
    { role: 'channel', routeKey: 'im:feishu:cli_fixture:g:oc_fixture' },
    { role: 'channel', routeKey: wecom },
    { role: 'channel', routeKey: dingtalk },
    { role: 'channel', routeKey: taptap },
    { role: 'channel', routeKey: officialCompanionLane('slack', wecomKey).routeKey },
    { role: 'channel', routeKey: officialCompanionLane('x', wecomKey).routeKey },
  ]) assert.equal(isHostRunnableCompanionLane(link), true, JSON.stringify(link));
  for (const link of [
    { role: 'channel', routeKey: 'im:wecom:aib-fixture-bot:g:wrchat-1' },
    { role: 'channel', routeKey: 'im:wecom:official:' },
    { role: 'channel', routeKey: 'im:dingtalk:official:' },
    { role: 'channel', routeKey: 'im:dingtalk:dingrobotfixture:g:cid-1' },
    { role: 'channel', routeKey: dingtalk + ':t:topic' },
    { role: 'group', routeKey: dingtalk },
    { role: 'channel', routeKey: 'im:taptap:official:' },
    { role: 'channel', routeKey: taptap + ':t:topic' },
    { role: 'channel', routeKey: wecom + ':t:topic' },
    { role: 'channel', routeKey: officialCompanionLane('telegram', wecomKey).routeKey },
    { role: 'channel', routeKey: officialCompanionLane('discord', wecomKey).routeKey },
    { role: 'channel', routeKey: 'im:slack:official:' },
    { role: 'channel', routeKey: officialCompanionLane('x', wecomKey).routeKey + ':t:topic' },
    { role: 'channel', routeKey: null },
    { role: 'group', routeKey: wecom },
    { role: 'thread', routeKey: wecom },
    { role: null, routeKey: wecom },
  ]) assert.equal(isHostRunnableCompanionLane(link), false, JSON.stringify(link));
});

test('the Host official connection carries the chosen companion for every lane it can run', t => {
  const store = createSlackHookStore({ filePath: path.join(tempDir(t, 'cindy-official-connection-'), 'slack-hook.json'),
    defaultUrl: () => '', getAccountFingerprint: () => 'fixture-account', log: { info() {}, warn() {} } });
  for (const provider of ['slack', 'x', 'telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'] as const) {
    store.setProviderEnabled(provider, true);
    store.setCompanionBotId(provider, `${provider}-companion`);
  }
  const urls = {
    getTelegramUrl: () => 'wss://telegram.invalid/hook', getFeishuUrl: () => 'wss://feishu.invalid/hook',
    getDiscordUrl: () => 'wss://discord.invalid/hook', getWecomUrl: () => 'wss://wecom.invalid/hook',
    getDingtalkUrl: () => 'wss://dingtalk.invalid/hook', getTaptapUrl: () => 'wss://taptap.invalid/hook',
    getSlackUrl: () => 'wss://slack.invalid/hook',
    getXUrl: () => 'wss://x.invalid/hook',
  };
  const connection = (provider: string) => hostOfficialHookConnection(`slack:fixture-account:${provider}`, store.get(), urls);
  assert.deepEqual(
    (({ url, enabled, companionBotId }) => ({ url, enabled, companionBotId }))(connection('wecom')!),
    { url: 'wss://wecom.invalid/hook', enabled: true, companionBotId: 'wecom-companion' },
  );
  assert.deepEqual(
    (({ url, enabled, companionBotId }) => ({ url, enabled, companionBotId }))(connection('dingtalk')!),
    { url: 'wss://dingtalk.invalid/hook', enabled: true, companionBotId: 'dingtalk-companion' },
  );
  assert.deepEqual(
    (({ url, enabled, companionBotId }) => ({ url, enabled, companionBotId }))(connection('taptap')!),
    { url: 'wss://taptap.invalid/hook', enabled: true, companionBotId: 'taptap-companion' },
  );
  assert.equal(connection('feishu')?.companionBotId, 'feishu-companion');
  assert.equal(Object.hasOwn(connection('telegram')!, 'companionBotId'), false);
  assert.equal(Object.hasOwn(connection('discord')!, 'companionBotId'), false);
  for (const provider of ['slack', 'x']) {
    assert.deepEqual(
      (({ url, enabled, companionBotId }) => ({ url, enabled, companionBotId }))(connection(provider)!),
      { url: `wss://${provider}.invalid/hook`, enabled: true, companionBotId: `${provider}-companion` },
    );
  }
  assert.equal(connection('unknown'), null);
  store.setCompanionBotId('wecom', null);
  assert.equal(connection('wecom')?.companionBotId, null);
  assert.equal(connection('dingtalk')?.companionBotId, 'dingtalk-companion');
});

test('a WeCom official companion reply resolves to its own Host channel lane', { timeout: 20_000 }, async t => {
  const f = await routesFixture(t);
  const first = await f.routes.official(bot, wecomKey, 'Plan the launch', 'wecom');
  assert.equal(first.initialTopicTitle !== undefined, true);
  assert.deepEqual(f.created, [first.sessionId]);
  assert.deepEqual(await f.link(first.sessionId),
    { role: 'channel', routeKey: officialCompanionLane('wecom', wecomKey).routeKey });
  assert.equal(isHostRunnableCompanionLane((await f.link(first.sessionId))!), true);
  const [row] = await f.client.drizzle.select({ source: sessions.source, workingDir: sessions.workingDir })
    .from(sessions).where(eq(sessions.id, first.sessionId));
  assert.deepEqual(row, { source: 'bot', workingDir: first.workingDir });

  const again = await f.routes.official(bot, wecomKey, 'Follow up', 'wecom');
  assert.deepEqual(again, { sessionId: first.sessionId, workingDir: first.workingDir });
  assert.deepEqual(f.homes, [bot, bot]);

  const read = createHostSessionReader(id => id === bot);
  assert.equal((await read(first.sessionId))?.companionReady, true);
  await f.client.drizzle.update(botSessionLinks).set({ routeKey: 'im:wecom:aib-fixture-bot:g:wrchat-1' })
    .where(eq(botSessionLinks.sessionId, first.sessionId)).run();
  assert.equal((await read(first.sessionId))?.companionReady, false);
});

test('a DingTalk official companion reply resolves to its own Host channel lane', { timeout: 20_000 }, async t => {
  const f = await routesFixture(t);
  const first = await f.routes.official(bot, dingtalkKey, 'Plan the launch', 'dingtalk');
  assert.deepEqual(await f.link(first.sessionId),
    { role: 'channel', routeKey: officialCompanionLane('dingtalk', dingtalkKey).routeKey });
  assert.equal(isHostRunnableCompanionLane((await f.link(first.sessionId))!), true);
  const again = await f.routes.official(bot, dingtalkKey, 'Follow up', 'dingtalk');
  assert.deepEqual(again, { sessionId: first.sessionId, workingDir: first.workingDir });
  const wecomTurn = await f.routes.official(bot, wecomKey, 'Plan the launch', 'wecom');
  assert.notEqual(wecomTurn.sessionId, first.sessionId);
});

test('a TapTap official companion reply resolves to its own Host channel lane', { timeout: 20_000 }, async t => {
  const f = await routesFixture(t);
  const first = await f.routes.official(bot, taptapKey, 'Change the map', 'taptap');
  assert.deepEqual(await f.link(first.sessionId),
    { role: 'channel', routeKey: officialCompanionLane('taptap', taptapKey).routeKey });
  assert.equal(isHostRunnableCompanionLane((await f.link(first.sessionId))!), true);
  const again = await f.routes.official(bot, taptapKey, 'Follow up', 'taptap');
  assert.deepEqual(again, { sessionId: first.sessionId, workingDir: first.workingDir });
});

test('Slack and X official companion replies resolve to their own Host channel lanes', { timeout: 20_000 }, async t => {
  const f = await routesFixture(t);
  const lanes: string[] = [];
  for (const [provider, key] of [['slack', 'slack:T1:C1:171.1'], ['x', 'x:fixture-binding:user-1:conv-1']] as const) {
    const first = await f.routes.official(bot, key, 'Plan the launch', provider);
    assert.deepEqual(await f.link(first.sessionId), { role: 'channel', routeKey: officialCompanionLane(provider, key).routeKey });
    assert.equal(isHostRunnableCompanionLane((await f.link(first.sessionId))!), true);
    assert.deepEqual(await f.routes.official(bot, key, 'Follow up', provider),
      { sessionId: first.sessionId, workingDir: first.workingDir });
    lanes.push(first.sessionId);
  }
  assert.equal(new Set(lanes).size, 2);
});

test('official companion replies for Telegram and Discord stay unavailable on the Host', { timeout: 20_000 }, async t => {
  const f = await routesFixture(t);
  for (const provider of ['telegram', 'discord']) {
    await assert.rejects(f.routes.official(bot, wecomKey, 'hello', provider), /COMPANION_UNAVAILABLE/);
  }
  assert.deepEqual(f.homes, []);
  assert.deepEqual(f.created, []);
});
