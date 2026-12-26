import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { setActiveCatalog, setDiscoveredCodexModels } from '../../maker-host/active-catalog.js';
import { clearSessionRuntimeControlState } from '../sessionRuntimeControl.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';
import { IpcHarness } from './helpers/ipcHarness.js';
import { MAKER_INVOKE } from '../channels.js';
import { registerSessionSetModelHandler } from '../sessionSetModelHandler.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  registerMakerSessionAgentSwitchHandler,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler.js';
import { createHandleSetModel, type SessionRuntimeSelectionPorts } from '../sessionRuntimeSelectionApply.js';
import {
  createCanApplyAutomaticRuntimeSelection,
  createSelectSameAgentModel,
} from '../sessionRuntimeSelectionLanding.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { clearCodexSourceReselection, readCodexSourceReselection } from '../../subscription-accounts/codexSourceReselection.js';
import { providerShareHostPeer } from '@cindy/device-link';

const fixture = vi.hoisted(() => ({
  owner: 'owner-a:1',
  dataOwnerId: 'owner-a',
  bindings: new Map<string, { providerId: string; accountId: string; via?: string }>(),
  placement: {} as Record<string, string>,
}));

vi.mock('../../appSessionState.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  activeOwnerScopeKey: () => fixture.owner,
  getActiveAppSession: () => ({ mode: 'local' as const, dataOwnerId: fixture.dataOwnerId, generation: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../subscription-accounts/store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../subscription-accounts/store.js')>(),
  readPool: (provider: string) => provider === 'openai'
    ? { strategy: 'expiring' as const, accounts: [{ id: 'moved', paused: false, limit: 4, weight: 1 }] }
    : null,
  readAccountBinding: (key: string, provider: string) => {
    const binding = fixture.bindings.get(key);
    return binding?.providerId === provider ? binding : undefined;
  },
}));
vi.mock('../../subscription-accounts/placement.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../subscription-accounts/placement.js')>(),
  accountProviderId: (kind: string, accountId: string) =>
    fixture.placement[`${kind}:${accountId}`] ?? kind,
}));

const MODEL = 'gpt-6';
const SESSION_IDS = ['codex-reselect-set-model', 'codex-reselect-switch-agent', 'codex-reselect-desktop-owner'];

afterEach(() => {
  clearCurrentDbClient();
  setActiveCatalog(BUNDLED_CATALOG);
  setDiscoveredCodexModels([]);
  fixture.bindings.clear();
  for (const key of Object.keys(fixture.placement)) delete fixture.placement[key];
  for (const id of SESSION_IDS) {
    clearSessionProvider(id);
    clearSessionRuntimeControlState(id);
    clearCodexSourceReselection(id);
  }
});

async function setupCodexReselectionFixture(id: string) {
  const catalog = structuredClone(BUNDLED_CATALOG);
  const openai = catalog.providers.find(provider => provider.id === 'openai')!;
  Object.assign(openai, { connected: true });
  openai.models.codex = [{
    id: MODEL, name: MODEL, contextWindow: 272_000, contextWindowVerified: true,
    efforts: ['high'], defaultEffort: 'high',
  }];
  setDiscoveredCodexModels([]);
  setActiveCatalog(catalog, { authorityCatalog: catalog });

  const row = {
    id, status: 'active', agentKind: 'codex', sdkSessionId: 'old-codex-thread',
    model: MODEL, providerId: 'openai', contextTokens: 100, contextWindow: 272_000,
    fastMode: false, effort: 'high', remoteHostId: null, agentDeviceId: null,
    workingDir: '/work', orcaRole: null as string | null, source: null, scheduledModelBaseline: null,
  };
  const live = {
    id, agentKind: 'codex', model: MODEL, isTurnRunning: () => false,
    getUsageSnapshot: () => ({ contextTokens: row.contextTokens, contextWindow: 272_000 }),
    previewModelSwitch: vi.fn(async () => ({
      action: 'hot', targetContextWindow: 272_000, windowVerified: true, reason: '',
    })),
    setModel: vi.fn(async (model: string) => { live.model = model; }),
    setEffort: vi.fn(),
    setFastMode: vi.fn(),
  };
  let active: typeof live | undefined = live;
  const closeSession = vi.fn(async () => { active = undefined; });
  const choices = testModelChoiceStore(() => fixture.owner);
  const pendingSwitches = createPendingAgentSwitchRegistry(choices);
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const persistSessionFields = vi.fn(async (
    _sessionId: string,
    patch: object,
    options?: { modelChoiceCommit?: Parameters<typeof choices.land>[1] },
  ) => {
    if (options?.modelChoiceCommit) choices.land(id, options.modelChoiceCommit);
    Object.assign(row, patch);
  });
  const select = createHandleSetModel(() => ({
    maker: {
      getSession: () => active,
      getSessionMeta: async () => row,
      closeSession,
      requiresCodexThreadHostTransfer: vi.fn(async () => false),
      listActiveSessions: () => active ? [active] : [],
    },
    needsSubscriptionAccountHandoff: vi.fn(async () => false),
    agentSwitchPending: pendingSwitches,
    agentSwitchDeps: {},
    log,
    canApplyAutomaticRuntimeSelection: createCanApplyAutomaticRuntimeSelection({ agentSwitchPending: pendingSwitches }),
    assertReviewSettingsUnlocked: vi.fn(),
    assertModelRouteUsable: vi.fn(async () => undefined),
    captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
    getSessionDbAgentKind: () => row.agentKind,
    isSessionInTurn: () => false,
    getCodexProxyAuthInjectionState: () => null,
    readStoredSessionContextWindowBudget: async () => null,
    resolveConfiguredContextWindow: () => 272_000,
    getDesktopProviderService: () => ({ listProviders: async () => catalog.providers }),
    localModelWindowSwitchErrorCode: (code: string) => code,
    clearPendingCredentialSwitchForSession: vi.fn(),
    wakeSessionInputAfterCredentialSwitch: vi.fn(),
    getPendingCredentialSwitchTarget: vi.fn(),
    recordSessionContextSnapshot: vi.fn(async () => {}),
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(),
    contextOverflowRolloverHolder: { prepareModelWindowSwitch: vi.fn(async () => 'not-needed') },
    persistSessionFields,
    updateScheduledPreference: vi.fn(async () => {}),
    broadcastSessionPatched: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
    markRemoteSettingPersistedInsideHandler: vi.fn(),
  } as unknown as SessionRuntimeSelectionPorts));

  setCurrentDbClient({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [row],
            orderBy: () => ({ limit: async () => [] }),
          }),
        }),
      }),
    },
  } as never, fixture.owner);
  setSessionProvider(id, 'openai');
  fixture.bindings.set(`task:${id}`, { providerId: 'openai', accountId: 'moved', via: 'openai' });
  fixture.bindings.set('native:old-codex-thread', { providerId: 'openai', accountId: 'moved', via: 'openai' });
  fixture.placement['openai:moved'] = 'openai-sub-12345678';

  const selectSameAgentModel = createSelectSameAgentModel({
    applySessionRuntimeSelection: (sessionId, model, providerId, selection, options) =>
      select(sessionId, model, providerId, undefined, selection, options),
  });
  const deps = {
    pendingSwitches,
    getSessionRow: async () => row,
    getLiveSession: () => active,
    selectSameAgentModel,
    log,
  } as unknown as MakerSessionAgentSwitchHandlerDeps;
  return { id, row, live, choices, pendingSwitches, select, deps };
}

describe('deviceLink owner builtin OpenAI reselection', () => {
  it('hands off the moved Codex account when the phone owner reselects builtin OpenAI via set-model', async () => {
    const f = await setupCodexReselectionFixture(SESSION_IDS[0]);
    const ipc = new IpcHarness();
    registerSessionSetModelHandler(ipc, {
      isDeviceLinkInvoke: () => true,
      assertTrustedSender: vi.fn(),
      apply: (sessionId, model, providerId, revision, selection) =>
        f.select(sessionId, model, providerId, revision, selection, { source: 'user' }),
    });

    await runDeviceLinkInvokeContext({
      controllerDeviceId: providerShareHostPeer('share-fixture', 'phone-1'),
      controllerPlatform: 'ios',
      channel: MAKER_INVOKE.SET_MODEL,
    }, async () => {
      await expect(ipc.invoke(
        MAKER_INVOKE.SET_MODEL, f.id, MODEL, 'openai', null, { effort: 'high', fastMode: false },
      )).resolves.toMatchObject({ deferred: true, pendingUntilSend: true });
      expect(f.pendingSwitches.get(f.id)).toMatchObject({ sameAgentSelection: true, providerId: 'openai' });
      expect(f.pendingSwitches.get(f.id)?.reselectBuiltinCodexSource).toBeUndefined();
    });

    await runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone-1',
      controllerPlatform: 'ios',
      channel: MAKER_INVOKE.SET_MODEL,
    }, async () => {
      await expect(ipc.invoke(
        MAKER_INVOKE.SET_MODEL, f.id, MODEL, 'openai', null, { effort: 'high', fastMode: false },
      )).resolves.toMatchObject({ deferred: true, pendingUntilSend: true });
    });
    const staged = await f.choices.read(f.id);
    expect(staged?.choice).toMatchObject({
      kind: 'manual',
      intent: {
        sameAgentSelection: true, providerId: 'openai', model: MODEL,
        reselectBuiltinCodexSource: true,
      },
    });

    await runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone-1',
      controllerPlatform: 'ios',
      channel: MAKER_INVOKE.INPUT_ENQUEUE,
    }, async () => {
      await applyPendingAgentSwitchIfIdle(f.deps, f.id);
    });
    expect(readCodexSourceReselection(f.id)).toMatchObject({
      accountId: 'moved', accountProvider: 'openai-sub-12345678', model: MODEL,
      nativeSessionId: 'old-codex-thread',
    });
    expect((await f.choices.read(f.id))?.choice).toMatchObject({
      kind: 'applied', binding: null,
      codexSourceReselection: {
        dataOwnerId: fixture.dataOwnerId, model: MODEL, accountId: 'moved',
        accountProvider: 'openai-sub-12345678', nativeSessionId: 'old-codex-thread',
      },
    });
  });

  it('accepts desktop remote OpenAI selection but does not treat an Orca worker effort write as reselection', async () => {
    const f = await setupCodexReselectionFixture(SESSION_IDS[2]);
    const ipc = new IpcHarness();
    registerSessionSetModelHandler(ipc, {
      isDeviceLinkInvoke: () => true,
      assertTrustedSender: vi.fn(),
      apply: (sessionId, model, providerId, revision, selection) =>
        f.select(sessionId, model, providerId, revision, selection, { source: 'user' }),
    });
    const select = (selection: Record<string, unknown>) => runDeviceLinkInvokeContext({
      controllerDeviceId: 'desktop-1',
      controllerPlatform: 'darwin',
      channel: MAKER_INVOKE.SET_MODEL,
    }, () => ipc.invoke(
      MAKER_INVOKE.SET_MODEL, f.id, MODEL, 'openai', null, selection,
    ));

    await expect(select({ effort: 'high', fastMode: false })).resolves.toMatchObject({ deferred: true });
    expect(f.pendingSwitches.get(f.id)?.reselectBuiltinCodexSource).toBe(true);
    f.row.orcaRole = 'worker';
    await expect(select({ effort: 'high', fastMode: false })).resolves.toMatchObject({ deferred: true });
    expect(f.pendingSwitches.get(f.id)?.reselectBuiltinCodexSource).toBeUndefined();
    await expect(select({ effort: 'high', fastMode: false, taskChoice: true })).resolves.toMatchObject({ deferred: true });
    expect(f.pendingSwitches.get(f.id)?.reselectBuiltinCodexSource).toBe(true);
    expect((await f.choices.read(f.id))?.choice).toMatchObject({
      kind: 'manual', intent: { reselectBuiltinCodexSource: true },
    });
  });

  it('hands off the moved Codex account when the phone owner reselects builtin OpenAI via switch-session-agent', async () => {
    const f = await setupCodexReselectionFixture(SESSION_IDS[1]);
    const ipc = new IpcHarness();
    registerMakerSessionAgentSwitchHandler(ipc, f.deps, vi.fn());

    await runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone-1',
      controllerPlatform: 'ios',
      channel: MAKER_INVOKE.SWITCH_SESSION_AGENT,
    }, async () => {
      await expect(ipc.invoke(
        MAKER_INVOKE.SWITCH_SESSION_AGENT, f.id, 'codex', MODEL, 'openai', 'high', false,
      )).resolves.toMatchObject({ switched: false, deferred: true });
    });
    const staged = await f.choices.read(f.id);
    expect(staged?.choice).toMatchObject({
      kind: 'manual',
      intent: {
        sameAgentSelection: true, providerId: 'openai', model: MODEL,
        reselectBuiltinCodexSource: true,
      },
    });

    await runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone-1',
      controllerPlatform: 'ios',
      channel: MAKER_INVOKE.INPUT_ENQUEUE,
    }, async () => {
      await applyPendingAgentSwitchIfIdle(f.deps, f.id);
    });
    expect(readCodexSourceReselection(f.id)).toMatchObject({
      accountId: 'moved', accountProvider: 'openai-sub-12345678', model: MODEL,
      nativeSessionId: 'old-codex-thread',
    });
    expect((await f.choices.read(f.id))?.choice).toMatchObject({
      kind: 'applied', binding: null,
      codexSourceReselection: {
        dataOwnerId: fixture.dataOwnerId, model: MODEL, accountId: 'moved',
        accountProvider: 'openai-sub-12345678', nativeSessionId: 'old-codex-thread',
      },
    });
  });
});
