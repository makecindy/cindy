import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import {
  bindModelGroupSession,
  readModelGroupBindingForDispatch,
} from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';

async function createFixture(t: TestContext) {
  const ownerId = 'owner-deferred-choice';
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-deferred-choice-'));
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
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const maker = {
    getSession: () => null,
    getSessionMeta: async () => null,
  } as unknown as ReturnType<Parameters<typeof createHostRuntimeSelection>[0]['getMaker']>;
  const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let observedBindingDuringRouting: unknown = 'not-called';
  let slowReadGate: Promise<void> | null = null;
  const selection = createHostRuntimeSelection({
    userDataDir: profile,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    getMaker: () => maker,
    getMakerIfReady: () => maker,
    publish: () => {},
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
      isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => new AbortController().signal,
      scheduledQuotaOrigin: () => false,
      accountSelectionReplay: () => undefined,
      isTurnRunning: () => false,
      canSettleTurnControls: () => true,
      retryTurnSettlement: () => {},
    } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    modelGroups: {
      projectBinding: () => null,
      readFallbackCandidate: async () => null,
      readBeforeSendSessionRow: async (sessionId) => {
        if (slowReadGate) await slowReadGate;
        const [row] = await database.drizzle.select({
          source: sessions.source,
          agentKind: sessions.agentKind,
          providerId: sessions.providerId,
          model: sessions.model,
          effort: sessions.effort,
          fastMode: sessions.fastMode,
          agentDeviceId: sessions.agentDeviceId,
          remoteHostId: sessions.remoteHostId,
          sdkSessionId: sessions.sdkSessionId,
          lastTurnEndedAt: sessions.lastTurnEndedAt,
          contextTokens: sessions.contextTokens,
          contextWindow: sessions.contextWindow,
          scheduledModelBaseline: sessions.scheduledModelBaseline,
          permissionMode: sessions.permissionMode,
        }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        if (!row) return null;
        return {
          ...row,
          fastMode: row.fastMode === 'ultrafast' ? 'ultrafast' : row.fastMode === true,
        };
      },
      evaluateTurnRouting: async (sessionId) => {
        observedBindingDuringRouting = await readModelGroupBindingForDispatch(sessionId);
        return { action: 'keep', reason: 'unbound' };
      },
      describeTurnSwitchCause: () => 'cause',
      commitTurnRoutePick: () => {},
    },
    log: quiet as never,
  });
  return {
    root,
    database,
    selection,
    setSlowReadGate: (gate: Promise<void> | null) => { slowReadGate = gate; },
    getObservedBinding: () => observedBindingDuringRouting,
  };
}

test('Host restart settles an applied model choice before model-group routing even under slow reads', async t => {
  const f = await createFixture(t);
  const now = Date.now();
  const sid = 'task-applied';
  const oldKey = modelGroupCandidateKey({ agentKind: 'pi', providerId: 'old-provider', model: 'old-model' });
  assert.equal(bindModelGroupSession(sid, { type: 'route', id: 'old-group' }, oldKey), true);
  assert.ok(await readModelGroupBindingForDispatch(sid));

  await f.database.drizzle.insert(sessions).values({
    id: sid,
    title: 'Applied Choice Task',
    agentKind: 'pi',
    providerId: 'user-provider',
    model: 'user-chosen-model',
    permissionMode: 'ask',
    source: 'desktop',
    workingDir: f.root,
    pendingModelChoice: JSON.stringify({ schema: 1, revision: 'rev-1', kind: 'applied', binding: null }),
    createdAt: now,
    updatedAt: now,
  });

  let releaseSlowRead!: () => void;
  f.setSlowReadGate(new Promise<void>(resolve => { releaseSlowRead = resolve; }));
  const running = f.selection.applyPendingAgentSwitch(sid);
  await new Promise(resolve => setImmediate(resolve));
  releaseSlowRead();
  await running;

  assert.equal(f.getObservedBinding(), null);
  assert.equal(await readModelGroupBindingForDispatch(sid), null);
  const [row] = await f.database.drizzle.select({ pendingModelChoice: sessions.pendingModelChoice })
    .from(sessions).where(eq(sessions.id, sid)).limit(1);
  assert.equal(row?.pendingModelChoice, null);
});

test('Host before-send refuses to overwrite an unresolved deferred route choice', async t => {
  const f = await createFixture(t);
  const now = Date.now();
  const sid = 'task-deferred-route';
  await f.database.drizzle.insert(sessions).values({
    id: sid,
    title: 'Deferred Route Task',
    agentKind: 'pi',
    providerId: 'old-provider',
    model: 'old-model',
    permissionMode: 'ask',
    source: 'desktop',
    workingDir: f.root,
    pendingModelChoice: JSON.stringify({
      schema: 1,
      revision: 'rev-2',
      kind: 'route',
      selection: { type: 'route', id: 'new-group' },
      options: {},
    }),
    createdAt: now,
    updatedAt: now,
  });

  await assert.rejects(f.selection.applyPendingAgentSwitch(sid), /HARNESS_SWITCH_NOT_READY/);
  assert.equal(f.getObservedBinding(), 'not-called');
});
