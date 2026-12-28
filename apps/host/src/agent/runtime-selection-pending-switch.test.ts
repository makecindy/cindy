import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { ScheduledModelSelectionBusyError } from '../../../desktop/src/main/maker-ipc/modelSelectionBusyError.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';

test('Host scheduled prepareBoundScheduleForSend defers with ScheduledModelSelectionBusyError while a pending credential switch is registered', async t => {
  const ownerId = 'owner-pending-switch';
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pending-switch-'));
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

  const sessionId = 'host-hb-pending-switch';
  const now = Date.now();
  await database.drizzle.insert(sessions).values({
    id: sessionId,
    title: 'Heartbeat',
    agentKind: 'pi',
    model: 'deepseek-v4.1-flash-eco-1214',
    providerId: 'open-design',
    permissionMode: 'bypassPermissions',
    source: 'desktop',
    workingDir: root,
    createdAt: now,
    updatedAt: now,
  });

  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const maker = {
    getSession: () => null,
    getSessionMeta: async () => null,
  } as unknown as ReturnType<Parameters<typeof createHostRuntimeSelection>[0]['getMaker']>;
  let evaluateCalls = 0;
  const profileSignal = new AbortController().signal;
  const selection = createHostRuntimeSelection({
    userDataDir: profile,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    getMaker: () => maker,
    getMakerIfReady: () => maker,
    publish: () => {},
    readOwnerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    createDbMessage: async () => {},
    pendingHandoff: createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish: () => {}, log: quiet }),
    listProviderViews: async () => [],
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    modelGroups: {
      readBeforeSendSessionRow: async () => ({
        source: 'desktop',
        agentKind: 'pi',
        providerId: 'open-design',
        model: 'deepseek-v4.1-flash-eco-1214',
        effort: 'high',
        fastMode: false,
        agentDeviceId: null,
      }),
      evaluateTurnRouting: async () => {
        evaluateCalls += 1;
        return { action: 'keep', reason: 'current-optimal' };
      },
      describeTurnSwitchCause: () => '',
      commitTurnRoutePick: () => {},
      projectBinding: () => null,
      readFallbackCandidate: async () => null,
    },
    inputQueue: {
      isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => profileSignal,
      sessionDbAgentKind: () => 'pi',
      canSettleTurnControls: () => true,
      contextRecoveryRollover: () => null,
    } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });

  t.after(() => {
    selection.disposeTurnSettlements();
  });

  assert.equal(selection.hasPendingCredentialSwitch(sessionId), false);
  await selection.prepareBoundScheduleForSend(sessionId, {
    modelOverride: false,
    assertCurrent: () => {},
  });
  assert.equal(evaluateCalls, 1);

  await selection.registerPendingCredentialSwitch(sessionId, {
    model: 'deepseek-v4.1-flash',
    providerId: 'opencode-go',
  });
  assert.equal(selection.hasPendingCredentialSwitch(sessionId), true);

  await assert.rejects(
    selection.prepareBoundScheduleForSend(sessionId, {
      modelOverride: false,
      assertCurrent: () => {},
    }),
    ScheduledModelSelectionBusyError,
  );
  assert.equal(evaluateCalls, 1);
});
