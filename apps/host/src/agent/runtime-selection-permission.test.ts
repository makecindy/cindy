import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { bindModelGroupSession, readModelGroupSessionBinding } from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';
import { getSessionRuntimeControlSnapshot, recordUserSessionRuntimeAxisMutation } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';

async function setup(t: TestContext) {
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
    inputQueue: {
      contextRecoveryRollover: () => null,
      isTurnRunning: () => false, isTurnSettling: () => false, isTurnContinuationPending: () => false,
      hasPendingQueuedWork: () => false, hasQueuedItems: () => false, isHeldForDesktop: () => false,
    } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });
  return { selection, events, ownerStamp, database, root };
}

test('a new model group binding blocks Host batch switches but permits permission-only edits', async t => {
  const { selection, database, root } = await setup(t);
  const id = 'bound-task';
  const profile = { agentKind: 'codex', providerId: 'local', model: 'demo', effort: 'high', fastMode: false } as const;
  await database.drizzle.insert(sessions).values({
    id, ...profile, title: 'Bound', permissionMode: 'ask', workingDir: root, createdAt: 1, updatedAt: 1,
  });
  const expected = { ...getActiveDataOwnerPushStamp(), ...profile, permissionMode: 'ask', activeTurnStartedAt: null,
    runtimeGeneration: getSessionRuntimeControlSnapshot(id).generation } as const;
  const group = { type: 'route', id: 'coding' } as const;
  assert.equal(bindModelGroupSession(id, group, modelGroupCandidateKey(profile)), true);
  await assert.rejects(selection.switchAgent({
    sessionId: id, targetAgentKind: 'pi', model: 'next', providerId: 'local', batchExpected: expected,
  }), { code: 'PRECONDITION_FAILED', message: /model group binding/ });
  assert.equal(await selection.setPermissionMode(id, { mode: 'bypassPermissions', expected }, () => false), true);
  assert.deepEqual(readModelGroupSessionBinding(id, { repair: false })?.selection, group);
  const row = await database.queryOne('SELECT model, permission_mode, pending_model_choice FROM sessions WHERE id = ?', [id]);
  assert.deepEqual(row, { model: 'demo', permission_mode: 'bypassPermissions', pending_model_choice: null });
});

test('runtime-only changes invalidate Host batch permission writes', async t => {
  const { selection, database, root } = await setup(t);
  const id = 'runtime-bound-task';
  const profile = { agentKind: 'codex', providerId: 'local', model: 'demo', effort: 'high', fastMode: false } as const;
  await database.drizzle.insert(sessions).values({
    id, ...profile, title: 'Runtime changed', permissionMode: 'ask', workingDir: root, createdAt: 1, updatedAt: 1,
  });
  const expected = { ...getActiveDataOwnerPushStamp(), ...profile, permissionMode: 'ask', activeTurnStartedAt: null,
    runtimeGeneration: getSessionRuntimeControlSnapshot(id).generation } as const;
  recordUserSessionRuntimeAxisMutation(id, { effort: 'xhigh' });
  await assert.rejects(selection.setPermissionMode(id, { mode: 'bypassPermissions', expected }, () => false),
    { code: 'PRECONDITION_FAILED', message: /runtime changed/ });
  const row = await database.queryOne('SELECT model, permission_mode, effort FROM sessions WHERE id = ?', [id]);
  assert.deepEqual(row, { model: 'demo', permission_mode: 'ask', effort: 'high' });
});

test('给伙伴换模型时保留当前权限：对话权限真正变化时只通知一次名册刷新', async t => {
  const { selection, events, ownerStamp, database } = await setup(t);
  await selection.setPermissionMode('chat', 'ask');
  await selection.setPermissionMode('chat', 'ask');
  assert.deepEqual(events.filter(event => event.type === 'plugin_push'), [{
    type: 'plugin_push', channel: 'maker:bot-profile:changed', payload: { botId: 'bot-1', change: 'updated' }, ownerStamp,
  }]);
  assert.deepEqual(await database.drizzle.select({ config: botProfileVersions.capabilitiesJson }).from(botProfileVersions),
    [{ config: '{"permissions":"ask"}' }]);
});
