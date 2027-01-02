import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostAgentHandoffPending } from './handoff-pending.ts';
import { createHostRuntimeSelection } from './runtime-selection.ts';

async function setupHostSelection(t: { after: (fn: () => Promise<void> | void) => void }, running: () => boolean) {
  const ownerId = `owner-im-codex-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-im-codex-'));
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

  const targetProviderId = await createSubscriptionProvider(
    'openai',
    'cindy-0123456789ab-00000000-0000-0000-0000-000000000002',
    'Named Codex',
    () => '12345678',
  );
  const codexModel = { id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['medium'], defaultEffort: 'medium' };
  const claudeModel = { id: 'claude-sonnet-4-6', name: 'Sonnet', efforts: ['medium'], defaultEffort: 'medium' };
  const providerViews = [
    {
      id: 'openai',
      name: 'OpenAI',
      protocol: 'openai',
      enabled: true,
      configured: true,
      connected: true,
      status: 'connected',
      source: 'builtin',
      agents: ['codex'],
      models: { codex: [codexModel] },
    },
    {
      id: targetProviderId,
      name: 'Named Codex',
      protocol: 'openai',
      enabled: true,
      configured: true,
      connected: true,
      status: 'connected',
      source: 'custom',
      subscriptionPool: 'openai',
      agents: ['codex'],
      models: { codex: [codexModel] },
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      protocol: 'anthropic',
      enabled: true,
      configured: true,
      connected: true,
      status: 'connected',
      source: 'builtin',
      agents: ['claude-code'],
      models: { 'claude-code': [claudeModel] },
    },
  ];
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const liveSessions = new Map<string, {
    id: string;
    agentKind: string;
    model: string;
    isTurnRunning: () => boolean;
    requiresModelSwitchRebuild: () => Promise<boolean>;
    close: () => Promise<void>;
  }>();
  const maker = {
    getSession: (id: string) => liveSessions.get(id) ?? null,
    getSessionMeta: async (id: string) => {
      const live = liveSessions.get(id);
      return live ? { id: live.id, agentKind: live.agentKind, model: live.model } : null;
    },
    listActiveSessions: () => [...liveSessions.values()],
    requiresCodexThreadHostTransfer: async () => false,
    setSessionModel: async () => {},
    closeSession: async (id: string) => { liveSessions.delete(id); },
    createSession: async (opts: { id: string; agentKind: string; model: string }) => {
      const created = {
        id: opts.id,
        agentKind: opts.agentKind,
        model: opts.model,
        isTurnRunning: () => running(),
        requiresModelSwitchRebuild: async () => true,
        close: async () => { liveSessions.delete(opts.id); },
      };
      liveSessions.set(opts.id, created);
      return created;
    },
  } as unknown as ReturnType<Parameters<typeof createHostRuntimeSelection>[0]['getMaker']>;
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
    listProviderViews: async () => providerViews as never,
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: {
      contextRecoveryRollover: () => null,
      accountSelectionReplay: () => undefined,
      profileRouteStartupSignal: () => new AbortController().signal,
      startPorts: () => ({
        buildCreateOptsWithStderr: (opts: unknown) => opts,
        synthesizeOrcaVendorOptionsFromDb: async () => undefined,
        readSessionExtraDirsFromDb: async () => [],
        readSessionWritableDirsFromDb: async () => [],
        checkWorkDirExists: async () => ({ ok: true }),
        ensureRemoteReadyForSessionStart: async () => {},
        bootstrapSession: async (opts: { id: string; agentKind: string; model: string }) => ({
          session: await (maker as unknown as { createSession: (input: { id: string; agentKind: string; model: string }) => Promise<unknown> }).createSession(opts),
        }),
        broadcastSessionCreated() {},
      }),
      isTurnRunning: () => running(),
      isHeldForDesktop: () => false,
      sessionDbAgentKind: () => 'codex',
      wakeSession() {},
      refreshQueuedRoute() {},
      cancelUsageLimitWait() {},
    } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });

  return { root, database, selection, targetProviderId, liveSessions };
}

test('Node Host IM 默认路由同步转发 preserveModelGroupBinding：非模型组拦截冲突，模型组放行同型号具名订阅切换', async t => {
  let busy = false;
  const { root, database, selection, targetProviderId, liveSessions } = await setupHostSelection(t, () => busy);
  const now = Date.now();
  await database.drizzle.insert(sessions).values([
    {
      id: 'im-codex',
      title: 'IM Codex',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      sdkSessionId: 'sdk-old',
      status: 'active',
      source: 'telegram',
      workingDir: root,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'im-cross',
      title: 'IM Cross',
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      status: 'active',
      source: 'telegram',
      workingDir: root,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await writeAccountBindings(['native:sdk-old', 'task:im-codex'], 'openai', 'default', 'openai');
  liveSessions.set('im-codex', {
    id: 'im-codex',
    agentKind: 'codex',
    model: 'gpt-5.4',
    isTurnRunning: () => busy,
    requiresModelSwitchRebuild: async () => true,
    close: async () => { liveSessions.delete('im-codex'); },
  });

  const targetRoute = {
    agentKind: 'codex' as const,
    model: 'gpt-5.4',
    providerId: targetProviderId,
    agentDeviceId: null,
    effort: 'medium' as const,
    fastMode: false as const,
  };

  busy = true;
  assert.equal(
    await selection.imSessionControl.applySessionRouteUnderSendLock(
      'im-cross',
      { ...targetRoute, preserveModelGroupBinding: true },
      'claude-code',
      'anthropic',
    ),
    'staged',
  );
  assert.equal(selection.pendingSwitches.get('im-cross')?.preserveModelGroupBinding, true);
  assert.equal(selection.pendingSwitches.get('im-cross')?.configStaged, true);

  assert.equal(
    await selection.imSessionControl.applySessionRouteUnderSendLock(
      'im-codex',
      { ...targetRoute, preserveModelGroupBinding: true },
      'codex',
      'openai',
    ),
    'staged',
  );
  assert.equal(selection.pendingSwitches.get('im-codex')?.preserveModelGroupBinding, true);
  assert.equal(selection.pendingSwitches.get('im-codex')?.configStaged, true);
  await selection.pendingSwitches.clear('im-codex');

  busy = false;
  await assert.rejects(
    () => selection.imSessionControl.applySessionRouteUnderSendLock('im-codex', targetRoute, 'codex', 'openai'),
    (error: { code?: string; reason?: string }) =>
      error.code === 'MODEL_SELECTION_UNAVAILABLE' && error.reason === 'BOUND_CODEX_SUBSCRIPTION',
  );
  assert.equal(selection.pendingSwitches.get('im-codex'), undefined);
  assert.equal((await database.drizzle.select().from(sessions).where(eq(sessions.id, 'im-codex')))[0]?.providerId, 'openai');

  assert.equal(
    await selection.imSessionControl.applySessionRouteUnderSendLock(
      'im-codex',
      { ...targetRoute, preserveModelGroupBinding: true },
      'codex',
      'openai',
    ),
    'applied',
  );
  assert.equal(selection.pendingSwitches.get('im-codex'), undefined);
  assert.equal(
    (await database.drizzle.select().from(sessions).where(eq(sessions.id, 'im-codex')))[0]?.providerId,
    targetProviderId,
  );
});
