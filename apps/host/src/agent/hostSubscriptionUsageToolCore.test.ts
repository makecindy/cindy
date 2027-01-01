import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { InvokeResultPayload } from '@cindy/device-link';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { beginChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostScriptSubscriptionUsage, type HostScriptUsageLink } from './hostScriptSubscriptionUsageCore.js';
import { createHostToolService } from './host-tools.js';

const OWNER = 'host-sub-usage-owner';

function makeAccount(providerId = 'anthropic') {
  return {
    providerId,
    provider: providerId === 'openai' ? 'openai' : 'anthropic',
    accountId: 'default',
    status: 'connected',
    plan: { type: 'max', tier: '5x' },
    windows: [{ id: 'five_hour', usedPercent: 32, windowMinutes: 300, resetsAt: 1_900_000_000, updatedAt: 1_800_000_000 }],
    updatedAt: 1_800_000_000,
    usageStatus: 'available',
  };
}

function makeBoundSessionAccount(providerId: 'anthropic' | 'openai') {
  const now = Date.now();
  const updatedAt = now - 10_000;
  const resetsAtSec = Math.floor((now + 3_600_000) / 1000);
  return {
    providerId,
    routeProviderId: providerId,
    state: 'bound',
    account: {
      isDefault: true,
      number: 1,
      status: 'ready',
      usageUpdatedAt: now,
      usage: providerId === 'anthropic'
        ? { claude: { source: 'oauth-endpoint', updatedAt, fiveHour: { utilization: 25, resetsAt: resetsAtSec } } }
        : { codex: { buckets: { codex: { updatedAt, primary: { usedPercent: 18, windowMinutes: 300, resetsAt: resetsAtSec } } } } },
    },
  };
}

async function setupUsageFixture(context: test.TestContext, options?: { wireSubscriptionUsage?: boolean }) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-usage-tool-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(appData);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const dbPath = path.join(profile, `cindy-${OWNER}.db`);
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });

  const nowMs = Date.now();
  await db.insert(schema.sessions).values([
    {
      id: 'caller-local',
      title: 'Local Claude Task',
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'remote-codex',
      title: 'Remote Codex Task',
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5',
      agentDeviceId: 'peer-mac',
      sdkSessionId: 'native-codex-1',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'deleted-session',
      title: 'Deleted Task',
      agentKind: 'cc',
      providerId: 'anthropic',
      workingDir: root,
      projectDir: root,
      status: 'deleted',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'guest-session',
      title: 'Guest Session',
      agentKind: 'cc',
      providerId: 'anthropic',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'feishu',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'owner-im-direct',
      title: 'Owner Direct IM Session',
      agentKind: 'cc',
      providerId: 'anthropic',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'feishu',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'guest-im-direct',
      title: 'Guest Direct IM Session',
      agentKind: 'cc',
      providerId: 'anthropic',
      workingDir: root,
      projectDir: root,
      status: 'active',
      source: 'feishu',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  ]);

  const state = {
    current: true,
    remoteCalls: [] as Array<{ peer: string; channel: string; args: unknown[] }>,
    localCalls: [] as Array<string | undefined>,
  };

  const link: HostScriptUsageLink = {
    captureRemoteAgentAccess() {
      const check = () => {};
      return Object.assign(check, { assertDeliveryCurrent() {} });
    },
    async invokeRemoteAgent(peer, channel, args, opts): Promise<InvokeResultPayload> {
      opts?.beforeDispatch?.();
      state.remoteCalls.push({ peer, channel, args });
      const payload = args[0] as { action?: string; providerId?: string };
      if (payload?.action === 'session') {
        return { ok: true, result: makeBoundSessionAccount('openai') };
      }
      return { ok: true, result: { accounts: [makeAccount(payload?.providerId ?? 'anthropic')] } };
    },
  };

  const liveSessions = new Map<string, { instanceId: string }>([
    ['owner-im-direct', { instanceId: 'inst-owner-im' }],
    ['guest-im-direct', { instanceId: 'inst-guest-im' }],
  ]);

  const toolService = createHostToolService({
    profileDir: profile,
    ownerId: OWNER,
    owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    current: () => state.current,
    deviceId: () => 'host-self',
    getGhost: () => null,
    getSession: id => liveSessions.get(id) as never,
    confirmations: createHostConfirmations({ current: () => state.current }),
    isSessionCallerBlocked: id => id === 'guest-session' || id === 'owner-im-direct' || id === 'guest-im-direct',
    taskActions: { input: id => ({ key: 'input', ownerInput: id !== 'guest-session' && id !== 'guest-im-direct', boundary: 'input' }) },
    ...(options?.wireSubscriptionUsage === false
      ? {}
      : {
          subscriptionUsage: {
            isCallerBlocked: id => id === 'guest-session',
            readLocal: async providerId => {
              state.localCalls.push(providerId);
              return { scope: 'local', accounts: [makeAccount(providerId ?? 'anthropic')] };
            },
            readProviderAccountUsage: async () => ({ status: 'unavailable', accounts: [] }),
            readSessionAccount: async provider => makeBoundSessionAccount(provider),
            scriptUsage: () => createHostScriptSubscriptionUsage({
              ownerKey: () => `cloud:${OWNER}:1`,
              boundaryPending: () => false,
              held: () => false,
              holdGeneration: () => 1,
              selfDeviceId: () => 'host-self',
              readLocal: async providerId => ({ accounts: [makeAccount(providerId ?? 'anthropic')] }),
              link: () => link,
            }),
            link: () => link,
          },
        }),
    t: k => k,
  });
  t.after(() => toolService.close());

  const helperProvider = toolService.providers.find(p => p.name === 'cindy_helper');
  assert.ok(helperProvider?.toHostTools);

  const openRuntime = (sessionId: string) => {
    const rt = helperProvider.toHostTools!({
      sessionId,
      agentKind: 'claude-code',
      workingDir: root,
    });
    t.after(() => rt.close());
    return async (name: string, args: Record<string, unknown> = {}) => {
      const res = await rt.call(name, args);
      return JSON.parse((res.content.find(item => item.type === 'text') as { text: string }).text);
    };
  };

  return { state, openRuntime };
}

test('get_subscription_usage and get_session_quota work for local and remote devices via cindy_helper', async context => {
  const f = await setupUsageFixture(context);
  const call = f.openRuntime('caller-local');

  const localUsage = await call('get_subscription_usage', {});
  assert.equal(localUsage.ok, true, JSON.stringify(localUsage));
  assert.equal(localUsage.scope, 'local');
  assert.equal(localUsage.accounts.length, 1);

  const selfDeviceUsage = await call('get_subscription_usage', { device: 'host-self', providerId: 'openai' });
  assert.equal(selfDeviceUsage.ok, true, JSON.stringify(selfDeviceUsage));
  assert.equal(selfDeviceUsage.scope, 'local');
  assert.equal(f.state.remoteCalls.length, 0);

  const remoteUsage = await call('get_subscription_usage', { device: 'peer-mac', providerId: 'anthropic' });
  assert.equal(remoteUsage.ok, true, JSON.stringify(remoteUsage));
  assert.equal(remoteUsage.scope, 'remote');
  assert.equal(f.state.remoteCalls.length, 1);
  assert.equal(f.state.remoteCalls[0].channel, SUBSCRIPTION_ACCOUNTS_CHANNEL);

  const localQuota = await call('get_session_quota', { sessionId: 'caller-local' });
  assert.equal(localQuota.ok, true, JSON.stringify(localQuota));
  assert.equal(localQuota.source, 'local');
  assert.equal(localQuota.status, 'available');
  assert.equal(localQuota.windows.length, 1);

  const remoteQuota = await call('get_session_quota', { sessionId: 'remote-codex' });
  assert.equal(remoteQuota.ok, true, JSON.stringify(remoteQuota));
  assert.equal(remoteQuota.source, 'device');
  assert.equal(remoteQuota.status, 'available');
  const deletedQuota = await call('get_session_quota', { sessionId: 'deleted-session' });
  assert.equal(deletedQuota.ok, true, JSON.stringify(deletedQuota));
  assert.equal(deletedQuota.status, 'unavailable');
});

test('owner direct IM turns can read subscription usage while guest direct IM turns and shared/guest callers are denied', async context => {
  const f = await setupUsageFixture(context);
  const t = lifoCleanup(context);

  const releaseOwnerIm = beginChannelToolScope({
    sessionId: 'owner-im-direct',
    sessionInstanceId: 'inst-owner-im',
    scope: {
      channel: 'telegram',
      botId: 'bot-1',
      laneUserId: 'owner-1',
      chatId: 'chat-owner',
      chatKind: 'direct',
      requesterIsOwner: true,
      companion: false,
    },
  });
  t.after(releaseOwnerIm);
  const ownerImCall = f.openRuntime('owner-im-direct');
  const ownerImUsage = await ownerImCall('get_subscription_usage', {});
  assert.equal(ownerImUsage.ok, true, JSON.stringify(ownerImUsage));
  assert.equal((await ownerImCall('get_provider_account_usage', {})).ok, true);
  const ownerImQuota = await ownerImCall('get_session_quota', { sessionId: 'caller-local' });
  assert.equal(ownerImQuota.ok, true, JSON.stringify(ownerImQuota));

  const releaseGuestIm = beginChannelToolScope({
    sessionId: 'guest-im-direct',
    sessionInstanceId: 'inst-guest-im',
    scope: {
      channel: 'telegram',
      botId: 'bot-1',
      laneUserId: 'guest-1',
      chatId: 'chat-guest',
      chatKind: 'group',
      requesterIsOwner: false,
      companion: false,
    },
  });
  t.after(releaseGuestIm);
  const guestImCall = f.openRuntime('guest-im-direct');
  const guestImUsage = await guestImCall('get_subscription_usage', {});
  assert.equal(guestImUsage.ok, false, JSON.stringify(guestImUsage));
  assert.equal((await guestImCall('get_provider_account_usage', {})).ok, false);
  const guestImQuota = await guestImCall('get_session_quota', { sessionId: 'caller-local' });
  assert.equal(guestImQuota.ok, false, JSON.stringify(guestImQuota));

  const guestCall = f.openRuntime('guest-session');
  const guestUsage = await guestCall('get_subscription_usage', {});
  assert.equal(guestUsage.ok, false);
  assert.equal((await guestCall('get_provider_account_usage', {})).ok, false);
  const guestQuota = await guestCall('get_session_quota', { sessionId: 'caller-local' });
  assert.equal(guestQuota.ok, false);

  const unwired = await setupUsageFixture(context, { wireSubscriptionUsage: false });
  const unwiredCall = unwired.openRuntime('caller-local');
  const missingUsage = await unwiredCall('get_subscription_usage', {});
  assert.equal(missingUsage.ok, false);
});
