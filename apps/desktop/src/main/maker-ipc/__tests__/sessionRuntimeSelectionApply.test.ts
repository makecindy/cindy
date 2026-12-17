import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, type Catalog, type CatalogModel } from '@cindy/model-providers';
import {
  getActiveCatalog, getActiveCatalogWithCodexModels, setActiveCatalog, setDiscoveredCodexModels,
} from '../../maker-host/active-catalog.js';
import { projectSubscriptionPoolCatalog } from '../../maker-host/subscriptionPoolCatalog.js';
import { createSessionContextBudget } from '../../maker-host/sessionContextBudgetCore.js';
import { createModelContextProviderResolver } from '../../maker-host/modelContextProvider.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { createPendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { clearSessionRuntimeControlState } from '../sessionRuntimeControl.js';
import { createHandleSetModel, type SessionRuntimeSelectionPorts } from '../sessionRuntimeSelectionApply.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';

const limits = vi.hoisted(() => ({ target: 272_000 as number | null }));
vi.mock('../../maker-host/model-context-limit-store.js', () => ({
  readModelContextLimit: (_agent: string, _provider: string, model: string) =>
    model === 'chatgpt/gpt-pool-window-fixture' ? limits.target : null,
  readModelContextLimits: () => ({}),
}));

const target = 'chatgpt/gpt-pool-window-fixture';
const current = 'chatgpt/gpt-current-window-fixture';

afterEach(() => {
  clearCurrentDbClient();
  clearSessionProvider('pi-pool-window');
  clearSessionRuntimeControlState('pi-pool-window');
  setDiscoveredCodexModels([]);
  setActiveCatalog(BUNDLED_CATALOG);
  limits.target = 272_000;
});

function pooledCatalog(): Catalog {
  const catalog = structuredClone(BUNDLED_CATALOG);
  const openai = catalog.providers.find(provider => provider.id === 'openai')!;
  openai.models.pi = [{ id: current, name: 'Current', contextWindow: 250_000,
    contextWindowVerified: true, efforts: [], defaultEffort: null, piApi: 'openai-responses' }];
  setDiscoveredCodexModels([]);
  setActiveCatalog(catalog, { authorityCatalog: catalog });
  const models: CatalogModel[] = [{ id: target.slice('chatgpt/'.length), name: 'Pool target',
    contextWindow: 500_000, contextWindowVerified: false, efforts: [], defaultEffort: null,
    discoveredMetadata: { contextWindow: 500_000 } }];
  return projectSubscriptionPoolCatalog(getActiveCatalog(), {
    readPool: () => null,
    codexAccountState: () => ({ authenticated: true }),
    readSubscriptionPoolCodexModels: () => models,
    getActiveCatalogWithCodexModels,
    readSubscriptionPoolClaudeModels: () => null,
    getActiveCatalogWithClaudeModels: () => { throw new Error('unexpected Claude projection'); },
    readMergedProviderAccount: () => undefined,
    accountProviderId: () => 'openai',
    readProviderBoundAccountIds: () => new Set(),
  }, true);
}

async function selectPoolModel(
  action: 'hot' | 'rebuild',
  origin: 'owner' | 'local' = 'owner',
  options: { cold?: boolean; finalWindow?: number } = {},
) {
  const catalog = pooledCatalog();
  const id = 'pi-pool-window';
  const row = { id, status: 'active', agentKind: 'pi', sdkSessionId: 'native-history',
    model: current, providerId: 'openai', contextTokens: 147_988,
    contextWindow: 250_000, fastMode: false, effort: '', remoteHostId: null };
  const setModel = vi.fn(async (model: string) => { live.model = model; });
  const live = {
    id, agentKind: 'pi', model: current, isTurnRunning: () => false,
    getUsageSnapshot: () => ({ contextTokens: row.contextTokens,
      contextWindow: live.model === target ? options.finalWindow ?? 272_000 : 250_000 }),
    previewModelSwitch: vi.fn(async () => ({ action, targetContextWindow: 272_000,
      windowVerified: false, reason: 'Pi must load the changed native compaction settings' })),
    setModel, setEffort: vi.fn(), setFastMode: vi.fn(),
  };
  let active = options.cold ? undefined : live;
  const rehydrate = vi.fn(async () => { active = live; });
  const prepareModelWindowSwitch = vi.fn(async () => 'not-needed' as const);
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const budget = createSessionContextBudget({
    resolveContextProviderId: createModelContextProviderResolver({
      readGatewayKey: () => null, hasClaudeNativeLogin: () => false, hasCodexOAuthLogin: () => true,
    }),
    readSessionContextWindowBudget: () => null,
    logger: log,
  });
  const resolveWindow = vi.fn(budget.resolveConfiguredContextWindow);
  const closeSession = vi.fn();
  const choices = testModelChoiceStore(() => 'fixture-owner');
  const { createCanApplyAutomaticRuntimeSelection } = await import('../sessionRuntimeSelectionLanding.js');
  const pendingSwitches = createPendingAgentSwitchRegistry(choices);
  const select = createHandleSetModel(() => ({
    maker: { getSession: () => active, getSessionMeta: async () => row, closeSession },
    agentSwitchPending: pendingSwitches, agentSwitchDeps: {}, log,
    canApplyAutomaticRuntimeSelection: createCanApplyAutomaticRuntimeSelection({ agentSwitchPending: pendingSwitches }),
    assertReviewSettingsUnlocked: vi.fn(), assertModelRouteUsable: vi.fn(),
    captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
    getSessionDbAgentKind: () => 'pi', isSessionInTurn: () => false,
    getCodexProxyAuthInjectionState: () => null,
    readStoredSessionContextWindowBudget: async () => null,
    resolveConfiguredContextWindow: resolveWindow,
    getDesktopProviderService: () => ({ listProviders: async () => catalog.providers }),
    localModelWindowSwitchErrorCode: (code: string) => code,
    clearPendingCredentialSwitchForSession: vi.fn(), wakeSessionInputAfterCredentialSwitch: vi.fn(),
    getPendingCredentialSwitchTarget: vi.fn(), recordSessionContextSnapshot: vi.fn(async () => {}),
    rehydrateColdPiRuntimeForWindowVerification: rehydrate,
    contextOverflowRolloverHolder: { prepareModelWindowSwitch },
    persistSessionFields: async (_id: string, patch: object) => { Object.assign(row, patch); },
    updateScheduledPreference: vi.fn(async () => {}), broadcastSessionPatched: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
  } as unknown as SessionRuntimeSelectionPorts));
  setCurrentDbClient({ drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }) } } as never, 'fixture-owner');
  setSessionProvider(id, 'openai');
  return { catalog, row, live, log, resolveWindow, closeSession, rehydrate, prepareModelWindowSwitch, choices, select,
    stage: (configStaged: boolean) => select(id, target, 'openai', undefined, undefined,
      { source: 'user', configStaged }),
    applyStored: () => select(id, target, 'openai', undefined, undefined,
      { source: 'user', applyingUserSelectionOnSend: true, requireStoredLocalModel: true }),
    apply: () => select(id, target, 'openai', undefined, undefined,
      { source: 'user', applyingUserSelectionOnSend: true,
        ...(origin === 'owner' ? { deviceLinkModelSelectionOrigin: origin } : {}) }) };
}

describe('Pi model changes under the session lock', () => {
  it.each([
    { options: { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true,
      routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } }, by: 'scheduler', reason: 'scheduled' },
    { options: { refreshPiConfiguration: true, source: 'agent' }, by: 'agent', reason: 'pi-config-refresh' },
    { options: {}, by: 'user', reason: 'explicit' },
  ] as const)('records the committed route for $by', async ({ options, by, reason }) => {
    const { piModelSelectionUnderLockOptions } = await import('../sessionRuntimeSelectionApply.js');
    const { peekSessionRouteChange } = await import('../sessionRuntimeControl.js');
    const { select, row, live } = await selectPoolModel('hot');
    const previousRoute = { model: current, providerId: 'openai' };
    const result = await select(row.id, target, 'openai', undefined, undefined,
      piModelSelectionUnderLockOptions(previousRoute, options));
    expect(result.deferred).toBe(false);
    expect(live.model).toBe(target);
    expect(peekSessionRouteChange(row.id)).toMatchObject({
      by, reason, from: previousRoute, to: { model: target, providerId: 'openai' },
    });
  });
});

describe('remembering a local model', () => {
  it.each([false, true])('persists only an explicit choice (configStaged: %s)', async configStaged => {
    const fixture = await selectPoolModel('hot');
    await expect(fixture.stage(configStaged)).resolves.toMatchObject({ deferred: true });
    const saved = await fixture.choices.read(fixture.row.id);
    if (configStaged) {
      expect(saved).toBeNull();
    } else {
      expect(saved).toMatchObject({ choice: { kind: 'manual', intent: {
        sameAgentSelection: true, targetAgentKind: 'pi', targetAgentDeviceId: null, providerId: 'openai', model: target,
        credentialSelectionAxes: { effort: false, fastMode: false },
      } } });
    }
    expect(fixture.live.setModel).not.toHaveBeenCalled();
  });

  it.each(['provider-removed', 'provider-suspended', 'account-disconnected', 'model-removed', 'model-disabled'] as const)(
    'refuses a saved choice without borrowing the model from another source (%s)', async reason => {
      const fixture = await selectPoolModel('hot');
      const provider = fixture.catalog.providers.find(item => item.id === 'openai')!;
      fixture.catalog.providers.push({ ...provider, id: 'other-account', models: structuredClone(provider.models) });
      const model = provider.models.pi!.find(item => item.id === target)!;
      switch (reason) {
        case 'provider-removed': fixture.catalog.providers.splice(fixture.catalog.providers.indexOf(provider), 1); break;
        case 'provider-suspended': Object.assign(provider, { suspended: true }); break;
        case 'account-disconnected': Object.assign(provider, { connected: false }); break;
        case 'model-removed': provider.models.pi = provider.models.pi!.filter(item => item !== model); break;
        case 'model-disabled': model.disabled = true; break;
      }
      await expect(fixture.applyStored()).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
      expect(fixture.live.setModel).not.toHaveBeenCalled();
      expect(fixture.row.model).toBe(current);
    },
  );
});

describe('Pi account-pool model window selection', () => {
  it('uses the account-pool row and its override before reporting a rebuild refusal', async () => {
    const fixture = await selectPoolModel('rebuild');
    expect(getActiveCatalog().providers.find(provider => provider.id === 'openai')!.models.pi?.some(model => model.id === target)).toBe(false);
    expect(fixture.catalog.providers.find(provider => provider.id === 'openai')!.models.pi?.some(model => model.id === target)).toBe(true);
    await expect(fixture.apply()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('pi-preview-rebuild') });
    expect(fixture.log.warn).toHaveBeenCalledWith(expect.stringContaining('model window gate refused'),
      expect.objectContaining({ targetContextWindow: 272_000, category: 'pi-preview-rebuild' }));
    expect(fixture.live.setModel).not.toHaveBeenCalled();
    expect(fixture.closeSession).not.toHaveBeenCalled();
    expect(fixture.row.sdkSessionId).toBe('native-history');
  });

  it.each(['owner', 'local'] as const)('retains history on a hot switch through the %s entry', async origin => {
    const fixture = await selectPoolModel('hot', origin);
    await expect(fixture.apply()).resolves.toMatchObject({ deferred: false });
    expect(fixture.live.setModel).toHaveBeenCalled();
    const targetResults = fixture.resolveWindow.mock.calls.flatMap(([, agent, , model], index) =>
      agent === 'pi' && model === target ? [fixture.resolveWindow.mock.results[index]!.value] : []);
    expect(targetResults.length).toBeGreaterThan(0);
    for (const window of targetResults) {
      expect(window).toBe(272_000);
    }
    expect(fixture.row.sdkSessionId).toBe('native-history');
    expect(fixture.closeSession).not.toHaveBeenCalled();
  });

  it('uses the pool model window before rehydrating a cold Pi session', async () => {
    const fixture = await selectPoolModel('hot', 'owner', { cold: true });
    await expect(fixture.apply()).resolves.toMatchObject({ deferred: false });
    expect(fixture.rehydrate).toHaveBeenCalledOnce();
    expect(fixture.resolveWindow.mock.results[0]!.value).toBe(272_000);
    expect(fixture.live.model).toBe(target);
    expect(fixture.row.sdkSessionId).toBe('native-history');
  });

  it('uses the pool catalog when protecting a smaller final runtime window', async () => {
    const fixture = await selectPoolModel('hot', 'owner', { finalWindow: 200_000 });
    await expect(fixture.apply()).resolves.toMatchObject({ deferred: false });
    expect(fixture.prepareModelWindowSwitch).toHaveBeenCalledWith('pi-pool-window',
      expect.objectContaining({ contextWindow: 200_000, verifiedHandoffWindow: 200_000 }));
    expect(fixture.row.sdkSessionId).toBe('native-history');
  });

  it('does not borrow another connection\'s model row to verify the target window', async () => {
    const fixture = await selectPoolModel('rebuild');
    const openai = fixture.catalog.providers.find(provider => provider.id === 'openai')!;
    fixture.catalog.providers.push({ ...openai, id: 'other-account', models: { pi: openai.models.pi } });
    openai.models = { ...openai.models, pi: openai.models.pi!.filter(model => model.id !== target) };
    await expect(fixture.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(fixture.live.setModel).not.toHaveBeenCalled();
    expect(fixture.closeSession).not.toHaveBeenCalled();
  });

  it('still rejects a pool model without a verified window or explicit model limit', async () => {
    const fixture = await selectPoolModel('rebuild');
    const model = fixture.catalog.providers.find(provider => provider.id === 'openai')!.models.pi!
      .find(model => model.id === target)!;
    model.contextWindowVerified = false;
    limits.target = null;
    await expect(fixture.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(fixture.live.setModel).not.toHaveBeenCalled();
    expect(fixture.closeSession).not.toHaveBeenCalled();
  });
});
