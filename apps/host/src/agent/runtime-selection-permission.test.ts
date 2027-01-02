import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';

test('给伙伴换模型时保留当前权限：对话权限真正变化时只通知一次名册刷新', async t => {
  const ownerId = 'owner-permission';
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-permission-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, ownerId);
  t.after(async () => {
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });
  const now = Date.now();
  await database.drizzle.insert(sessions).values({
    id: 'chat', title: 'Chat', agentKind: 'pi', model: 'auto', permissionMode: 'bypassPermissions',
    source: 'bot', workingDir: root, createdAt: now, updatedAt: now,
  });
  await database.drizzle.insert(botProfiles).values({ id: 'bot-1', displayName: 'Buddy', createdAt: now, updatedAt: now });
  await database.drizzle.insert(botProfileVersions).values({
    id: 'version-1', botId: 'bot-1', version: 1, capabilitiesJson: '{"permissions":"trusted"}', createdAt: now,
  });
  await database.drizzle.insert(botSessionLinks).values({ id: 'link-1', botId: 'bot-1', sessionId: 'chat', role: 'canonical', createdAt: now });

  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const maker = { getSession: () => null } as unknown as ReturnType<Parameters<typeof createHostRuntimeSelection>[0]['getMaker']>;
  const events: Record<string, unknown>[] = [];
  const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
  const selection = createHostRuntimeSelection({
    userDataDir: profile,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    getMaker: () => maker,
    getMakerIfReady: () => maker,
    publish: event => { events.push(event); },
    readOwnerStamp: () => ownerStamp,
    createDbMessage: async () => {},
    pendingHandoff: createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish: () => {}, log: quiet }),
    listProviderViews: async () => [],
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: { contextRecoveryRollover: () => null } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });

  await selection.setPermissionMode('chat', 'ask');
  await selection.setPermissionMode('chat', 'ask');
  assert.deepEqual(events.filter(event => event.type === 'plugin_push'), [{
    type: 'plugin_push', channel: 'maker:bot-profile:changed', payload: { botId: 'bot-1', change: 'updated' }, ownerStamp,
  }]);
  assert.deepEqual(await database.drizzle.select({ config: botProfileVersions.capabilitiesJson }).from(botProfileVersions),
    [{ config: '{"permissions":"ask"}' }]);
});
