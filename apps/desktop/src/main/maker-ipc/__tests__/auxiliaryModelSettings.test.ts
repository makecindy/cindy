import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { ipcMain } from 'electron';
import { notifyAppSettingsChanged } from '../../app-settings/changes.js';
import { getDesktopSelectableCatalog } from '../../maker-host/createDesktopProviderService.js';
import { readAuxiliaryModelSettings, readAuxiliaryModelSettingsState, writeAuxiliaryModelSettingsPatch } from '../../utility-model/auxiliary-model-settings-store.js';
import { readAuxiliaryModelHealth } from '../../utility-model/auxiliaryModelHealthService.js';
import { reportAuxiliaryChainOutcome } from '../../utility-model/auxiliaryChainOutcomeSink.js';
import { hasOneshotProviderCredential } from '../../utility-model/oneshotProviderUsability.js';
import { MAKER_INVOKE } from '../channels.js';

vi.mock('../../app-settings/changes.js', () => ({ notifyAppSettingsChanged: vi.fn() }));
const remote = vi.hoisted(() => ({
  options: vi.fn<() => import('../../../shared/auxiliaryModelSettings.js').AuxiliaryModelOption[]>(() => []),
  describe: vi.fn<import('../../utility-model/remoteUtilityText.js').RemoteUtilityText['describe']>(),
  refresh: vi.fn(async () => false),
}));
vi.mock('../../utility-model/remoteUtilityText.js', () => ({ remoteUtilityText: remote }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => {
  const catalog = vi.fn(() => ({ providers: [] }));
  return { getDesktopSelectableCatalog: catalog, getDesktopAuxiliaryRoutingCatalog: catalog };
});

vi.mock('../../cindyAiProviderName.js', () => ({ getCindyAiProviderName: () => 'Cindy AI · 心动' }));

vi.mock('../../maker-host/index.js', () => ({ getMaker: () => ({}) }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [] }),
  isXdGatewayPaymentRequiredRoute: () => false,
}));

vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({ disabledModels: {}, disabledProviders: {} }),
}));

vi.mock('../../maker-host/provider-order-store.js', () => ({
  readProviderOrder: () => [],
}));

vi.mock('../../utility-model/auxiliary-model-settings-store.js', () => ({
  readAuxiliaryModelSettings: vi.fn(),
  readAuxiliaryModelSettingsState: vi.fn(),
  onAuxiliaryModelSettingsRead: vi.fn(),
  writeAuxiliaryModelSettingsPatch: vi.fn(),
}));

vi.mock('../../utility-model/oneshotProviderUsability.js', () => {
  const credential = vi.fn(() => false);
  return { hasOneshotProviderCredential: credential, hasAuxiliaryRoutingCredential: credential };
});

vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  captureAuxiliaryRoutes: () => () => true,
  isUtilityRouteDisabled: () => false,
  isUtilityRoutePaymentRequired: () => false,
  requestUtilityText: vi.fn(),
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

import {
  buildAuxiliaryModelOptions,
  parseAuxiliaryModelSettingsPatch,
  saveAuxiliaryModelSettings,
  testAuxiliaryModelSettings,
  registerAuxiliaryModelSettingsIpc,
} from '../auxiliary-model-settings.js';
import { requestUtilityText } from '../../utility-model/oneShotCandidates.js';

const PIN = 'cat:openrouter:codex:openai/gpt-5-mini';
const PROFILE = 'codex-gpt-5.4-mini';
const requestText = vi.mocked(requestUtilityText);
const writeSettings = vi.mocked(writeAuxiliaryModelSettingsPatch);

function catalog() {
  return {
    providers: [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        source: 'user',
        agents: ['codex'],
        auth: { method: 'apiKey' },
        routing: {
          codex: {
            upstream: 'https://openrouter.example/v1',
            authStrategy: 'api-key-header',
            wireProtocol: 'openai-chat',
          },
        },
        models: {
          codex: [
            {
              id: 'openai/gpt-5-mini',
              name: 'GPT 5 mini',
              contextWindow: 100_000,
              group: 'custom:openrouter',
            },
          ],
        },
      },
    ],
  } as never;
}

function builtinCodexCatalog() {
  return {
    providers: [
      {
        id: 'openai',
        name: 'OpenAI',
        source: 'builtin',
        agents: ['codex'],
        auth: { method: 'oauth' },
        routing: {
          codex: {
            upstream: 'https://openai.example/v1',
            authStrategy: 'oauth-passthrough',
          },
        },
        models: { codex: [] },
      },
    ],
  } as never;
}

describe('auxiliary model settings IPC helpers', () => {
  beforeEach(() => {
    requestText.mockReset();
    writeSettings.mockReset();
    remote.options.mockReset().mockReturnValue([]);
    remote.describe.mockReset().mockReturnValue({ status: 'offline', modelName: 'GPT 5 mini', sourceName: 'Team AI · Alice' });
    remote.refresh.mockReset().mockResolvedValue(false);
  });
  it.each(['config', 'runtime'])('announces recovery after a verified save for a %s failure', async kind => {
    const missing = 'cat:missing:codex:old-model';
    const store = vi.mocked(readAuxiliaryModelSettings);
    const state = vi.mocked(readAuxiliaryModelSettingsState);
    const write = vi.mocked(writeAuxiliaryModelSettingsPatch);
    const catalogRead = vi.mocked(getDesktopSelectableCatalog);
    const credentials = vi.mocked(hasOneshotProviderCredential);
    requestText.mockResolvedValue({ ok: true, text: 'New title', providerId: 'openrouter', model: 'openai/gpt-5-mini', transport: 'litellm-chat-completions' });
    store.mockReturnValue({ models: [kind === 'config' ? missing : PIN] });
    const saved = { value: { models: [PIN] }, isCustomized: true, customizedKeys: ['models'], defaults: { models: [] } };
    state.mockReturnValue(saved);
    write.mockImplementation(async () => {
      store.mockReturnValue({ models: [PIN] });
      return true;
    });
    catalogRead.mockReturnValue(catalog());
    credentials.mockReturnValue(true);
    try {
      registerAuxiliaryModelSettingsIpc();
      if (kind === 'config') {
        reportAuxiliaryChainOutcome('no_candidate');
      } else {
        for (let i = 0; i < 3; i++) reportAuxiliaryChainOutcome('failed');
      }
      const notify = vi.mocked(notifyAppSettingsChanged);
      expect(notify).toHaveBeenCalledWith('auxiliary-model-health');
      notify.mockClear();

      const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_SET)?.[1];
      expect(handler).toBeDefined();
      const save = () => handler!({} as Electron.IpcMainInvokeEvent, { models: [PIN] });
      const outage = readAuxiliaryModelHealth();
      expect(outage).toMatchObject({ status: 'unavailable', kind });
      write.mockRejectedValueOnce(new Error('write failed'));
      await expect(save()).rejects.toThrow('[INTERNAL] Failed to save auxiliary model settings');
      expect(readAuxiliaryModelHealth()).toEqual(outage);
      expect(notify).not.toHaveBeenCalled();

      await expect(save()).resolves.toMatchObject({ models: [PIN] });
      expect(readAuxiliaryModelHealth()).toEqual({ status: 'ok' });
      expect(notify).toHaveBeenCalledExactlyOnceWith('auxiliary-model-health');
      reportAuxiliaryChainOutcome('failed');
      expect(readAuxiliaryModelHealth()).toEqual({ status: 'ok' });
    } finally {
      reportAuxiliaryChainOutcome('success');
      store.mockReset();
      state.mockReset();
      write.mockReset();
      catalogRead.mockReset();
      credentials.mockReset();
    }
  });

  it('checks a settings save against its read where the chain is written', async () => {
    const write = vi.mocked(writeAuxiliaryModelSettingsPatch);
    const store = vi.mocked(readAuxiliaryModelSettings);
    store.mockReturnValue({ models: [] });
    try {
      const stale = { assertUnchanged: () => { throw new Error('CONFLICT'); } };
      await expect(saveAuxiliaryModelSettings({ models: [] }, new Set(), new Set(), undefined, stale)).rejects.toThrow('CONFLICT');
      expect(write).not.toHaveBeenCalled();
      const current = { assertUnchanged: vi.fn() };
      await saveAuxiliaryModelSettings({ models: [] }, new Set(), new Set(), undefined, current);
      const inLock = write.mock.calls[0]![1]!;
      current.assertUnchanged.mockImplementation(() => { throw new Error('CONFLICT'); });
      expect(() => inLock()).toThrow('CONFLICT');
    } finally {
      write.mockReset();
      store.mockReset();
    }
  });

  describe('models on another computer', () => {
    const pin = 'remote-cat:other:' + PIN;
    const option = {
      id: pin, label: 'Codex · GPT 5 mini · Team AI · Alice', group: 'Team AI · Alice', providerId: 'openrouter',
      agentKind: 'codex' as const, modelId: 'openai/gpt-5-mini', modelName: 'GPT 5 mini', budget: false, subscription: false,
      agentSuffix: 'Codex', available: true,
    };
    const build = () => buildAuxiliaryModelOptions({ settings: { models: [pin] }, catalog: catalog(),
      overrides: undefined, hasCredential: () => true });
    const invoke = (channel: string, ...args: unknown[]) => {
      vi.mocked(ipcMain.handle).mockClear();
      registerAuxiliaryModelSettingsIpc();
      const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel)![1];
      return handler({} as Electron.IpcMainInvokeEvent, ...args);
    };

    beforeEach(() => {
      vi.mocked(readAuxiliaryModelSettings).mockReset().mockReturnValue({ models: [] });
      vi.mocked(readAuxiliaryModelSettingsState).mockReset().mockReturnValue({
        value: { models: [pin] }, isCustomized: true, customizedKeys: ['models'], defaults: { models: [] },
      });
      vi.mocked(getDesktopSelectableCatalog).mockReset().mockReturnValue(catalog());
    });

    it('offers them next to the same local model and names an unavailable saved one', () => {
      remote.options.mockReturnValue([option]);
      expect(build().map(({ id, available }) => [id, available])).toEqual([[PIN, true], [pin, true]]);
      remote.options.mockReturnValue([]);
      expect(build().find(item => item.id === pin)).toMatchObject({ available: false, group: 'Team AI · Alice', modelName: 'GPT 5 mini' });
      remote.describe.mockReturnValue({ status: 'unknown', modelName: 'openai/gpt-5-mini', sourceName: 'Team AI · Alice' });
      expect(build().find(item => item.id === pin)?.available).toBe(true);
    });

    it('only accepts a new remote pin that a connected computer offers', () => {
      expect(() => parseAuxiliaryModelSettingsPatch({ models: [pin] }, new Set([PIN]))).toThrow();
      expect(parseAuxiliaryModelSettingsPatch({ models: [] }, new Set([PIN]), new Set([pin]))).toEqual({ models: [] });
    });

    it('returns the page immediately and announces models found afterwards', async () => {
      const notify = vi.mocked(notifyAppSettingsChanged);
      notify.mockClear();
      let found!: (changed: boolean) => void;
      remote.refresh.mockReturnValue(new Promise(resolve => { found = resolve; }));
      await expect(invoke(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_GET)).resolves.toMatchObject({ models: [pin] });
      expect(notify).not.toHaveBeenCalled();
      found(true);
      await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('auxiliary-models'));
    });

    it('loads an unseen remote model, tests it on its own computer, then saves it', async () => {
      requestText.mockResolvedValue({ ok: true, text: 'New title', providerId: 'openrouter', model: 'openai/gpt-5-mini', transport: 'codex-responses' });
      remote.refresh.mockImplementation(async () => { remote.options.mockReturnValue([option]); return true; });
      await expect(invoke(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_SET, { models: [pin] })).resolves.toMatchObject({ models: [pin] });
      expect(requestText).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.any(String), expect.objectContaining({
        agentDeviceId: 'other', providerId: 'openrouter', agentKind: 'codex', model: 'openai/gpt-5-mini',
      }));
      expect(writeSettings).toHaveBeenCalledWith({ models: [pin] }, expect.any(Function));
    });

    it('keeps a later reset when an earlier save was still looking up its remote model', async () => {
      requestText.mockResolvedValue({ ok: true, text: 'New title', providerId: 'openrouter', model: 'openai/gpt-5-mini', transport: 'codex-responses' });
      let found!: () => void;
      remote.refresh.mockReturnValueOnce(new Promise(resolve => {
        found = () => { remote.options.mockReturnValue([option]); resolve(true); };
      }));
      const older = invoke(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_SET, { models: [pin] });
      const rejected = expect(older).rejects.toThrow('A newer auxiliary model configuration was requested');
      await expect(invoke(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_SET, { models: [] })).resolves.toBeDefined();
      found();
      await rejected;
      expect(requestText).not.toHaveBeenCalled();
      expect(writeSettings.mock.calls.map(([patch]) => patch)).toEqual([{ models: [] }]);
    });

    it('does not save when the other computer cannot answer', async () => {
      remote.options.mockReturnValue([option]);
      requestText.mockResolvedValue({ ok: false, reason: 'no_candidate', attempts: [{
        providerId: 'openrouter', model: 'openai/gpt-5-mini', transport: 'codex-responses', status: 'skipped', reason: 'agent_unavailable',
      }] });
      await expect(invoke(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_SET, { models: [pin] })).resolves.toMatchObject({
        ok: false, model: pin, reason: 'agent_unavailable',
      });
      expect(writeSettings).not.toHaveBeenCalled();
    });
  });

  it('round-trips a Pi-only HTTP choice while retaining old catalog pins', () => {
    const preset = BUNDLED_CATALOG.presets!.find((entry) => entry.id === 'opencode-go')!;
    const provider = buildUserProvider({ id: 'go', name: 'Go', runtimes: {
      pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }] },
    } }, { presets: BUNDLED_CATALOG.presets });
    const pin = `cat:${provider.id}:pi:deepseek-v4.1-flash`;
    const options = buildAuxiliaryModelOptions({
      settings: { models: [PIN] }, catalog: { ...BUNDLED_CATALOG, providers: [provider] },
      overrides: undefined, hasCredential: () => true,
    });
    expect(options).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: pin, defaultEnabled: true, available: true }),
      expect.objectContaining({ id: PIN, available: false }),
    ]));
    expect(parseAuxiliaryModelSettingsPatch({ models: [pin, PIN] }, new Set([pin]), new Set([PIN]))).toEqual({ models: [pin, PIN] });
    expect(() => parseAuxiliaryModelSettingsPatch({ models: ['cat:unknown:pi:model'] }, new Set([pin]))).toThrow(/not currently routable/);
  });
  it('accepts a unique models list and empty automatic reset', () => {
    const allowed = new Set([PIN]);
    expect(parseAuxiliaryModelSettingsPatch({ models: [PIN] }, allowed)).toEqual({
      models: [PIN],
    });
    expect(parseAuxiliaryModelSettingsPatch({ models: [] }, allowed)).toEqual({
      models: [],
    });
    expect(parseAuxiliaryModelSettingsPatch({ models: [PROFILE] }, allowed)).toEqual({
      models: [PROFILE],
    });
  });

  it('keeps a persisted catalog pin removable even when it left the live allowlist', () => {
    expect(
      parseAuxiliaryModelSettingsPatch({ models: [PIN] }, new Set(), new Set([PIN])),
    ).toEqual({ models: [PIN] });
  });

  it('rejects unknown keys, padded refs, and unroutable catalog pins', () => {
    const allowed = new Set([PIN]);
    expect(() =>
      parseAuxiliaryModelSettingsPatch({ sessionTitleModel: PIN }, allowed),
    ).toThrow(/invalid keys/);
    expect(() =>
      parseAuxiliaryModelSettingsPatch({ models: [` ${PIN}`] }, allowed),
    ).toThrow(/unique list of at most 3/);
    expect(() =>
      parseAuxiliaryModelSettingsPatch({ models: ['cat:other:codex:model'] }, allowed),
    ).toThrow(/not currently routable/);
  });

  it('keeps a selected but credential-unavailable route visible and removable', () => {
    const options = buildAuxiliaryModelOptions({
      settings: { models: [PIN] },
      catalog: catalog(),
      overrides: { disabledModels: {}, disabledProviders: {} },
      hasCredential: () => false,
    });

    expect(options).toEqual([
      expect.objectContaining({
        id: PIN,
        providerId: 'openrouter',
        modelId: 'openai/gpt-5-mini',
        available: false,
      }),
    ]);
  });

  it('routes pi-runtime options through toWireOption without throwing', () => {
    const piCatalog = {
      providers: [
        {
          id: 'opencode-go',
          name: 'OpenCode Go',
          source: 'user',
          agents: ['pi'],
          auth: { method: 'apiKey' },
          routing: {
            pi: {
              upstream: 'https://opencode.example/zen/go/v1',
              authStrategy: 'api-key-header',
              wireProtocol: 'openai-chat',
            },
          },
          models: {
            pi: [
              {
                id: 'step-5-preview-free',
                name: 'Step 5 preview free',
                contextWindow: 200_000,
                group: 'custom:opencode-go',
              },
            ],
          },
        },
      ],
    } as never;
    const pin = 'cat:opencode-go:pi:step-5-preview-free';
    const unselected = buildAuxiliaryModelOptions({
      settings: { models: [] },
      catalog: piCatalog,
      overrides: { disabledModels: {}, disabledProviders: {} },
      hasCredential: () => true,
    });
    expect(unselected.map((o) => [o.id, o.available, o.agentSuffix])).toEqual([
      [pin, true, 'Pi'],
    ]);

    const options = buildAuxiliaryModelOptions({
      settings: { models: [pin] },
      catalog: piCatalog,
      overrides: { disabledModels: {}, disabledProviders: {} },
      hasCredential: () => true,
    });

    expect(options).toEqual([
      expect.objectContaining({
        id: pin,
        providerId: 'opencode-go',
        agentKind: 'pi',
        modelId: 'step-5-preview-free',
        agentSuffix: 'Pi',
        available: true,
      }),
    ]);
  });

  it('marks a migrated utility profile available when its direct route is usable', () => {
    const options = buildAuxiliaryModelOptions({
      settings: { models: [PROFILE] },
      catalog: builtinCodexCatalog(),
      overrides: { disabledModels: {}, disabledProviders: {} },
      hasCredential: () => true,
    });

    expect(options).toEqual([
      expect.objectContaining({
        id: PROFILE,
        providerId: 'openai',
        available: true,
      }),
    ]);
  });

  it('does not expose a stale selection as available when it left the catalog', () => {
    const stalePin = 'cat:removed:claude-code:old-model';
    const options = buildAuxiliaryModelOptions({
      settings: { models: [stalePin] },
      catalog: catalog(),
      overrides: { disabledModels: {}, disabledProviders: {} },
      hasCredential: () => true,
    });

    expect(options.find((option) => option.id === stalePin)).toMatchObject({
      available: false,
      providerId: 'removed',
      agentKind: 'claude-code',
      modelId: 'old-model',
    });
  });

  it('tests every selected route before allowing the chain to be saved', async () => {
    requestText.mockResolvedValue({
      ok: true,
      text: '连接测试',
      providerId: 'openrouter',
      model: 'openai/gpt-5-mini',
      transport: 'litellm-chat-completions',
    });

    const result = await testAuxiliaryModelSettings(
      { models: [PIN, PROFILE] },
      new Set([PIN]),
      new Set([PROFILE]),
      { maker: {} as never, requestText },
    );

    expect(result).toEqual({ ok: true, tested: [PIN, PROFILE] });
    expect(requestText).toHaveBeenCalledTimes(2);
    expect(requestText.mock.calls[0]?.[2]).toMatchObject({
      providerId: 'openrouter',
      agentKind: 'codex',
      model: 'openai/gpt-5-mini',
      maxTokens: 32,
      disableReasoning: true,
      bypassAuxiliaryModelHealth: true,
    });
    expect(requestText.mock.calls[1]?.[2]).toMatchObject({
      pinnedProfileId: PROFILE,
      bypassAuxiliaryModelHealth: true,
    });
  });

  it('stops at the first failed route and reports that selection', async () => {
    requestText.mockResolvedValue({ ok: false, reason: 'all_candidates_failed', attempts: [] });
    await expect(testAuxiliaryModelSettings(
      { models: [PIN, PROFILE] },
      new Set([PIN]),
      new Set([PROFILE]),
      { maker: {} as never, requestText },
    )).resolves.toEqual({ ok: false, model: PIN, reason: 'request_failed' });
    expect(requestText).toHaveBeenCalledTimes(1);
  });

  it('does not persist a chain when the save-boundary test fails', async () => {
    requestText.mockResolvedValueOnce({ ok: true, model: 'small', providerId: 'test', transport: 'litellm-chat-completions', text: 'Title' });
    requestText.mockResolvedValueOnce({ ok: false, reason: 'all_candidates_failed', attempts: [{
      status: 'failed', reason: 'http_error', httpStatus: 403,
      providerId: 'provider', model: 'backup', transport: 'codex-responses',
    }] });
    await expect(saveAuxiliaryModelSettings(
      { models: [PIN, PROFILE] }, new Set([PIN]), new Set(), { maker: {} as never, requestText },
    )).resolves.toEqual({ ok: false, model: PROFILE, reason: 'permission_denied', httpStatus: 403 });
    expect(writeSettings).not.toHaveBeenCalled();
  });
});
