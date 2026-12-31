import { DeviceLinkError } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearModelVisibilityMirror, setModelVisibilityMirror } from '../model-visibility-mirror.js';

const h = vi.hoisted(() => ({
  catalog: { modelRegistry: {} },
  listProviders: vi.fn(),
  effectiveSourceIdForModel: vi.fn(),
  readDeviceProviderViews: vi.fn(),
  refreshCodexModels: vi.fn(),
}));


vi.mock('@cindy/model-providers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/model-providers')>()),
  effectiveSourceIdForModel: h.effectiveSourceIdForModel,
  getModel: vi.fn(() => null),
  isExclusiveXaiModelId: (model: string | null | undefined) =>
    typeof model === 'string'
    && (model.startsWith('grok') || model.startsWith('xai/grok')),
  isModelDisabled: vi.fn(() => false),
  isModelSelectableForNewRoute: vi.fn(() => true),
  isProviderDisabled: vi.fn(() => false),
  modelSupportsFastMode: vi.fn(() => false),
  nativeDefaultSourceId: vi.fn(() => null),
  sourcesForModel: vi.fn(() => []),
}));

vi.mock('../createDesktopProviderService.js', () => ({
  getDesktopProviderService: () => ({ listProviders: h.listProviders }),
}));
vi.mock('../../subscription-accounts/runtime.js', () => ({
  refreshSubscriptionPoolCodexModels: h.refreshCodexModels,
}));

vi.mock('../active-catalog.js', () => ({
  getActiveCatalog: () => h.catalog,
}));

vi.mock('../model-disable-store.js', () => ({
  readModelDisableOverrides: vi.fn(() => ({})),
}));

vi.mock('../model-plane/modelPlanePolicy.js', () => ({
  isRegistryTombstoneForConsumer: vi.fn(() => false),
  MODEL_PLANE_POLICIES: new Map(),
}));

import {
  resolveDefaultScheduleRoute,
  resolveScheduledModelSelectionLive,
  resolveLenientSessionRoute,
} from '../model-route-guard-live.js';

describe('scheduled remote model catalog', () => {
  it.each(['codex', 'claude-code'] as const)('reports remote %s catalog timeouts as route unavailability', async agentKind => {
    const error = new DeviceLinkError('BACKPRESSURE', 'remote invoke expired before dispatch');
    const readProviders = vi.fn().mockRejectedValue(error);
    await expect(resolveScheduledModelSelectionLive({
      agentKind, agentDeviceId: 'other-device', model: 'remote-model', providerId: null, effort: null, fastMode: false,
    }, readProviders)).rejects.toThrow('Scheduled remote model route unavailable: unreachable');
    expect(readProviders).toHaveBeenCalledOnce();
  });

  it('resolves only the selected computer catalog and preserves its axes', async () => {
    vi.clearAllMocks();
    h.readDeviceProviderViews.mockResolvedValue([{ id: 'shared-provider', connected: true, agents: ['pi'], routing: { pi: {} },
      models: { pi: [{ id: 'remote-model', efforts: ['high'], defaultEffort: 'high', supportsFastMode: false }] } }]);
    const choice = { agentKind: 'pi' as const, agentDeviceId: 'shared:owner', model: 'remote-model',
      providerId: 'shared-provider', effort: 'ultra' as const, fastMode: true };
    await expect(resolveScheduledModelSelectionLive(choice, h.readDeviceProviderViews)).resolves.toMatchObject({ ...choice, effort: 'high', fastMode: false });
    expect(h.listProviders).not.toHaveBeenCalled();
    expect(h.readDeviceProviderViews).toHaveBeenCalledWith('shared:owner');
    h.readDeviceProviderViews.mockRejectedValueOnce(new Error('[REMOTE_AGENT_SHARE_REMOVED] removed'));
    await expect(resolveScheduledModelSelectionLive(choice, h.readDeviceProviderViews)).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
    expect(h.listProviders).not.toHaveBeenCalled();
  });
});

describe('resolveDefaultScheduleRoute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.listProviders.mockImplementation(async (opts: { getCatalog?: () => unknown }) => {
      const dynamicModel = {
        id: 'claude-first-fire',
        supportsFastMode: false,
      };
      h.catalog = { modelRegistry: { revision: 'fresh-after-claim' } };
      const freshCatalog = opts.getCatalog?.();
      expect(freshCatalog).toBe(h.catalog);
      return [
        {
          id: 'anthropic',
          name: 'Anthropic',
          connected: true,
          source: 'bundled',
          agents: ['claude-code'], routing: { 'claude-code': {} },
          models: { 'claude-code': [dynamicModel] },
        },
      ];
    });
    h.effectiveSourceIdForModel.mockImplementation(
      (
        views: Array<{ id: string; models: Record<string, Array<{ id: string }>> }>,
        _preferred: unknown,
        model: string,
      ) =>
        views.some((provider) =>
          Object.values(provider.models).some((models) =>
            models.some((entry) => entry.id === model),
          ),
        )
          ? 'anthropic'
          : null,
    );
  });

  afterEach(clearModelVisibilityMirror);

  it.each([true, false])('uses only visible Pi defaults when Flash visibility is %s', async (flashVisible) => {
    setModelVisibilityMirror({
      'pi:mimo-token-plan:mimo-v2.6-pro-ultraspeed': false,
      'pi:mimo-token-plan:mimo-v2.6-flash': flashVisible,
    });
    h.listProviders.mockResolvedValue([{
      id: 'mimo-token-plan', name: 'MiMo Token Plan', connected: true, source: 'user',
      auth: { method: 'apiKey' },
      agents: ['pi'], routing: { pi: {} }, models: { pi: [
        { id: 'mimo-v2.6-pro-ultraspeed', sortOrder: 0, newSessionDefault: ['pi'] },
        { id: 'mimo-v2.6-flash', sortOrder: 1 },
      ] },
    }]);

    await expect(resolveDefaultScheduleRoute('pi', 'mimo-token-plan')).resolves.toEqual(
      flashVisible ? { model: 'mimo-v2.6-flash', providerId: 'mimo-token-plan' } : null,
    );
  });

  it('uses a trusted provider snapshot so scheduler fire can claim native subscriptions', async () => {
    setModelVisibilityMirror({ 'claude-code:anthropic:claude-first-fire': false });
    await expect(
      resolveDefaultScheduleRoute('claude-code', null, 'claude-first-fire'),
    ).resolves.toEqual({ model: 'claude-first-fire', providerId: 'anthropic' });

    expect(h.listProviders).toHaveBeenCalledWith({
      allowSideEffects: true,
      waitForDiscovery: true,
      getCatalog: expect.any(Function),
    });
    expect(h.effectiveSourceIdForModel).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'anthropic' })],
      null,
      'claude-first-fire',
      'claude-code',
    );
  });

  it('keeps the legacy null-provider fallback for a catalog-unknown Claude model', async () => {
    h.effectiveSourceIdForModel.mockReturnValue(null);

    await expect(
      resolveDefaultScheduleRoute('claude-code', null, 'claude-from-future'),
    ).resolves.toEqual({
      model: 'claude-from-future',
      providerId: null,
      catalogKnown: false,
    });
  });

  it('does not turn a catalog-known but unavailable model into a null-provider route', async () => {
    h.effectiveSourceIdForModel.mockReturnValue(null);

    await expect(
      resolveDefaultScheduleRoute('claude-code', null, 'claude-first-fire'),
    ).resolves.toBeNull();
  });
});

describe('resolveLenientSessionRoute provider-list outage', () => {
  it('拒绝把裸 Grok 原样放行成 providerId=null', async () => {
    h.listProviders.mockRejectedValueOnce(new Error('provider list unavailable'));
    await expect(resolveLenientSessionRoute('claude-code', 'grok-4.6', null)).resolves.toEqual({
      model: undefined,
      providerId: null,
      degraded: true,
    });
  });
});


describe('scheduled selection uses the live source copy', () => {
  it.each(['openai', null])('refreshes a missing model through the native pool with source %s', async providerId => {
    vi.clearAllMocks();
    h.effectiveSourceIdForModel.mockReturnValue(null);
    const source = { id: 'openai', connected: true, agents: ['codex'], routing: { codex: {} },
      subscriptionAccountPool: 'openai', subscriptionReadUnavailable: true, models: { codex: [] } };
    const choice = { agentKind: 'codex' as const, model: 'saved-model', providerId, effort: null, fastMode: false };
    h.listProviders.mockResolvedValueOnce([source]).mockResolvedValue([{ ...source,
      subscriptionReadUnavailable: undefined, models: { codex: [{ id: 'saved-model', efforts: [], defaultEffort: null }] } }]);
    await expect(resolveScheduledModelSelectionLive(choice)).resolves.toMatchObject({ model: 'saved-model', providerId: 'openai' });
    expect(h.refreshCodexModels).toHaveBeenCalledExactlyOnceWith(true, 'openai');
    expect(h.listProviders).toHaveBeenCalledTimes(2);
  });
  it('reads the current catalog without claiming credentials and preserves the requested route', async () => {
    vi.clearAllMocks();
    const selection = { agentKind: 'pi' as const, model: 'same-model', providerId: 'selected', effort: 'ultra' as const, fastMode: true };
    h.listProviders.mockResolvedValue([
      { id: 'other', connected: true, agents: ['pi'], routing: { pi: {} }, models: { pi: [{ id: 'same-model', efforts: ['ultra'], defaultEffort: 'ultra', supportsFastMode: true }] } },
      { id: 'selected', connected: true, agents: ['pi'], routing: { pi: {} }, models: { pi: [{ id: 'same-model', efforts: ['medium'], defaultEffort: 'medium', supportsFastMode: false }] } },
    ]);
    await expect(resolveScheduledModelSelectionLive(selection)).resolves.toEqual({ ...selection, effort: 'medium', fastMode: false });
    expect(h.listProviders).toHaveBeenLastCalledWith({ allowSideEffects: false, getCatalog: expect.any(Function) });
    expect(h.listProviders.mock.calls.at(-1)?.[0].getCatalog()).toBe(h.catalog);
    expect(h.refreshCodexModels).not.toHaveBeenCalled();
    expect(selection).toMatchObject({ effort: 'ultra', fastMode: true });
  });
});
