import { describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { ANTIGRAVITY_MARK_DATA_URL, GOOGLE_GEMINI_MARK_DATA_URL, pluginEngineHarnessIconDataUrl, pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { setMobileAuthOwner, getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { activateColdStartScope, installColdStartStorage, putColdStartValue } from '@/session/mobileColdStartCache';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  applyPluginEnginePick,
  applyRemoteAgentPick,
  buildRemoteCreateSessionOptions,
  type NewSessionDraft,
} from '@/session/newSession';
import {
  buildPluginEngineGroups,
  CONTROLLED_CATALOG_FAILURE_BACKOFF_MS,
  CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY,
  formatPluginEngineModelQuota,
  formatPluginEnginePickerQuota,
  MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  getCachedControlledPluginEngines,
  hasSettledControlledPluginEngineCatalogue,
  hasSettledPluginEngineCatalogue,
  getCachedPluginEngines,
  invalidateControlledPluginEnginesCache,
  invalidatePluginEnginesCache,
  isPluginEngineSwitchSourceAllowed,
  isPureHostRoutedPluginEngine,
  matchingHostRoutedPluginHarnesses,
  loadControlledPluginEngineLocations,
  loadControlledPluginEngines,
  loadPluginEngines,
  prefetchControlledPluginEngineIcons,
  prefetchPluginEngineIcons,
  normalizeOfferedRemotePluginEngines,
  normalizePluginEngines,
  parseControlledModelLocations,
  pluginEngineChoiceKey,
  pluginEngineExecutionDeviceId,
  pluginEngineSessionCapabilities,
  resetControlledPluginEnginesBackoff,
  retainActiveControlledPluginEngineReader,
  resolveMobilePluginEngineFavorite,
  resolveNewSessionPluginEngineSelection,
  matchesPluginEngineFavoriteQuery,
  setCachedPluginEngines,
  setMobileAppForegroundForPluginEngines,
  type MobilePluginEngine,
  boundByokPickerEngines,
  pluginEngineModelRows,
  isBoundByokSelectionAvailable,
} from '@/session/pluginEngines';
import { sessionAgentSwitchIntentPatch } from '@/session/sessionAgentSwitch';

const DSH = 'acp-plugin:_ns__local__dsh-acp:dsh';
const desktopView = {
  key: '_ns__local__dsh-acp:dsh',
  providerId: DSH,
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  iconDataUrl: 'data:image/png;base64,AAAA',
  availability: { state: 'available', version: '0.2.2' },
  models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
  permissionModes: [
    { id: 'default', displayName: 'Default' },
    { id: 'plan', displayName: 'Plan' },
    { id: 'bypassPermissions', displayName: 'Allow all' },
  ],
  defaultPermissionMode: 'default',
};

it('projects the legacy Antigravity engine as Google Gemini and preserves other artwork', () => {
  const legacy = { ...desktopView, providerId: 'acp-plugin:legacy:cli', ghostId: 'legacy', name: 'Antigravity' };
  const [antigravity, other] = normalizePluginEngines([legacy, desktopView]);
  expect(antigravity?.name).toBe('Google Gemini');
  expect(antigravity?.iconDataUrl).toBe(GOOGLE_GEMINI_MARK_DATA_URL);
  const [roundTripped] = normalizePluginEngines([antigravity]);
  expect(pluginEngineHarnessName(roundTripped!)).toBe('Antigravity');
  expect(pluginEngineHarnessIconDataUrl(roundTripped!)).toBe(ANTIGRAVITY_MARK_DATA_URL);
  expect(other?.iconDataUrl).toBe(desktopView.iconDataUrl);
});

describe('reading the engines of the controlled computer', () => {
  it('reads the list over device-link and keeps only well-formed engines', async () => {
    const invoke = vi.fn(async () => [
      desktopView,
      { ...desktopView, providerId: 'anthropic', name: 'Not an engine' },
      { providerId: 'acp-plugin:broken', name: 'No harness id' },
      'garbage',
    ]) as unknown as RemoteInvoke;
    const engines = await createMobileMakerTransport({ deviceId: 'desk', invoke }).listPluginEngines();
    expect(invoke).toHaveBeenCalledWith('desk', 'maker:list-plugin-engines', []);
    expect(engines).toEqual([expect.objectContaining({
      providerId: DSH, name: 'DeepSeek Harness', iconDataUrl: 'data:image/png;base64,AAAA',
      models: [{ id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high' }],
      defaultPermissionMode: 'default',
    })]);
  });

  it('reads usage from the named computer only and keeps it out of shared tasks', async () => {
    const data = { updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] };
    const invoke = vi.fn(async () => ({ ...data, identity: 'private' })) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'desk', invoke });
    expect(await maker.getPluginEngineUsage('demo:engine')).toEqual(data);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desk', 'maker:get-plugin-engine-usage', ['demo:engine']);
    const guest = createMobileMakerTransport({ deviceId: sharedTaskHostPeer('task', 'desk'), invoke });
    expect(await guest.getPluginEngineUsage('demo:engine')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('shares a usage read between menus and expires it without a background invoke', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(async () => ({ updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] })) as unknown as RemoteInvoke;
      const read = (deviceId = 'menu-desk', key = 'demo:engine') =>
        createMobileMakerTransport({ deviceId, invoke }).getPluginEngineUsage(key);
      const [a, b] = await Promise.all([read(), read()]);
      expect(a).toEqual(b);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(await read()).toEqual(a);
      expect(invoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await read()).toEqual(a);
      expect(invoke).toHaveBeenCalledTimes(2);
      await Promise.all([read('other-desk'), read('menu-desk', 'demo:other')]);
      expect(invoke).toHaveBeenCalledTimes(4);
      setCachedPluginEngines('menu-desk', [], false);
      await read();
      await read('other-desk');
      expect(invoke).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves a pending balance only for engines that keep reporting it', async () => {
    const device = 'changing-catalogue';
    const second = { ...desktopView, providerId: 'acp-plugin:second:engine' };
    const catalogue = (reportsUsage: boolean) => normalizePluginEngines([
      { ...desktopView, reportsUsage: true }, { ...second, reportsUsage },
    ]);
    const [first, other] = catalogue(true);
    setCachedPluginEngines(device, catalogue(true), true);
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const invoke = vi.fn(() => pending) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: device, invoke });
    const keep = maker.getPluginEngineUsage(first!.key);
    const revoke = maker.getPluginEngineUsage(other!.key);
    await Promise.resolve();
    setCachedPluginEngines(device, catalogue(false), true);
    setCachedPluginEngines(device, catalogue(true), true);
    const balance = { updatedAt: 1234, balances: [{ currency: 'USD', amount: '0' }] };
    finish(balance);
    expect(await Promise.all([keep, revoke])).toEqual([balance, null]);
    expect(await maker.getPluginEngineUsage(first!.key)).toEqual(balance);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('treats an older computer without the channel as having no engines', async () => {
    const invoke = vi.fn(async () => {
      throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] maker:list-plugin-engines'), { code: 'CHANNEL_NOT_ALLOWED' });
    }) as unknown as RemoteInvoke;
    const maker = createMobileMakerTransport({ deviceId: 'old-desk', invoke });
    await expect(maker.listPluginEngines()).resolves.toEqual([]);
    await expect(maker.refreshPluginEngines()).resolves.toBeUndefined();
    await expect(maker.getPluginEngineUsage("demo:engine")).resolves.toBeNull();
  });

  it('keeps the last known usage capability through a temporary connection failure', async () => {
    setMobileAuthOwner('catalogue-owner');
    const deviceId = 'interrupted-refresh';
    try {
      const invoke = vi.fn().mockResolvedValueOnce([{ ...desktopView, reportsUsage: true }])
        .mockRejectedValueOnce(new Error('connection unavailable')).mockResolvedValueOnce([]);
      const maker = createMobileMakerTransport({ deviceId, invoke });
      await loadPluginEngines(deviceId, maker);
      await loadPluginEngines(deviceId, maker);
      expect(getCachedPluginEngines(deviceId)[0]?.reportsUsage).toBe(true);
      await loadPluginEngines(deviceId, maker);
      expect(getCachedPluginEngines(deviceId)).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
    }
  });

  it('discards a late engine list when the mobile account changes', async () => {
    setMobileAuthOwner('older-account');
    const [oldEngine] = normalizePluginEngines([desktopView]);
    let finishOld!: (engines: MobilePluginEngine[]) => void;
    const oldRequest = new Promise<MobilePluginEngine[]>((resolve) => { finishOld = resolve; });
    const refreshPluginEngines = vi.fn(async () => undefined);
    const deviceId = 'same-catalogue-device';
    try {
      const before = loadPluginEngines(deviceId, { listPluginEngines: () => oldRequest, refreshPluginEngines });
      setMobileAuthOwner('current-account');
      const listPluginEngines = vi.fn(async () => []);
      const after = loadPluginEngines(deviceId, { listPluginEngines, refreshPluginEngines });
      finishOld([oldEngine!]);
      await Promise.all([before, after]);
      expect(listPluginEngines).toHaveBeenCalledOnce();
      expect(getCachedPluginEngines(deviceId)).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
    }
  });
});

describe('the pending engine switch the computer projects', () => {
  it('routes a plugin-engine intent to its own field and keeps built-in intents unchanged', () => {
    expect(sessionAgentSwitchIntentPatch({ targetAgentKind: 'acp', model: 'deepseek-v4', providerId: DSH, effort: 'max' }))
      .toEqual({ agentSwitchIntent: null, pluginEngineSwitchIntent: { providerId: DSH, model: 'deepseek-v4', effort: 'max' } });
    expect(sessionAgentSwitchIntentPatch({ targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null }))
      .toEqual({ agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-5.5', providerId: null }, pluginEngineSwitchIntent: null });
    expect(sessionAgentSwitchIntentPatch({ targetAgentKind: 'acp', model: 'default', providerId: 'openai' }))
      .toEqual({ agentSwitchIntent: null, pluginEngineSwitchIntent: null });
  });

  it('retains preparation progress and failure details in the plugin selection patch', () => {
    const choice = { targetAgentKind: 'acp', model: 'deepseek-v4', providerId: DSH };
    for (const preparation of ['preparing', 'failed'] as const) {
      const { agentSwitchIntent, pluginEngineSwitchIntent } = sessionAgentSwitchIntentPatch({
        ...choice, preparation, ...(preparation === 'failed' ? { preparationError: 'target unavailable' } : {}),
        resumeFallbackRecovery: { handoff: 'host-only' },
      });
      expect(agentSwitchIntent).toBeNull();
      expect(pluginEngineSwitchIntent).toEqual({ providerId: DSH, model: choice.model, preparation,
        ...(preparation === 'failed' ? { preparationError: 'target unavailable' } : {}) });
    }
  });

  it.each([
    [{ agentDeviceId: 'studio' }, 'studio'],
    [{ agentDeviceId: null }, null],
    [{}, 'original'],
  ] as const)('keeps the execution computer for %j', (location, expectedDeviceId) => {
    const { pluginEngineSwitchIntent } = sessionAgentSwitchIntentPatch({
      targetAgentKind: 'acp', model: 'deepseek-v4', providerId: DSH, ...location,
    });
    expect(pluginEngineSwitchIntent).toEqual({ providerId: DSH, model: 'deepseek-v4', ...location });
    expect(pluginEngineExecutionDeviceId('original', pluginEngineSwitchIntent)).toBe(expectedDeviceId);
  });
});

describe('creating a task on a plugin engine', () => {
  const draft: NewSessionDraft = {
    agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo', model: 'claude-fable-5',
    providerId: 'xd', effort: 'high', permissionMode: 'bypassPermissions', fastMode: true, firstMessage: 'hi',
    agentDeviceId: 'mac-mini',
  };

  it('sends the engine fields instead of the built-in route, on this computer and without Fast', () => {
    const opts = buildRemoteCreateSessionOptions(applyPluginEnginePick(draft, {
      providerId: DSH, model: 'deepseek-v4', effort: 'max', permissionMode: 'default',
    }));
    expect(opts).toMatchObject({
      agentKind: 'acp', providerId: DSH, model: 'deepseek-v4', effort: 'max', permissionMode: 'default',
      fastMode: false, workspaceKind: 'project', workingDir: '/repo',
    });
    expect(opts).not.toHaveProperty('agentDeviceId');
  });

  it('creates a task with the bound host source and concrete model of a catalog-less harness', () => {
    const engines = normalizePluginEngines([{
      ...desktopView,
      models: [],
      defaultModelAllowed: false,
      hostModelRouting: { protocols: ['openai-chat'], providers: ['xai'] },
    }]);
    const providerId = DSH + '@xai';
    const model = 'grok-4';
    const active = resolveNewSessionPluginEngineSelection(engines, { providerId, modelId: model, effort: 'high' }, 'default');
    expect(active?.engine.providerId).toBe(DSH);
    expect(buildRemoteCreateSessionOptions(applyPluginEnginePick(draft, active ? {
      providerId: active.providerId, model: active.modelId, effort: active.effort ?? '', permissionMode: active.permissionMode,
    } : null))).toMatchObject({ agentKind: 'acp', providerId, model, effort: 'high' });
    expect(resolveNewSessionPluginEngineSelection(engines, { providerId, modelId: model }, 'default')?.effort).toBeNull();
  });

  it('classifies declared pure host-routed harnesses while preserving account-backed and standalone engines', () => {
    const [grokUnavailable, agyAccounts, dshStandalone] = normalizePluginEngines([
      {
        ...desktopView,
        providerId: 'acp-plugin:grok-acp:grok',
        name: 'Grok Harness',
        models: [],
        availability: { state: 'unavailable', message: 'not-installed' },
        hostModelRoutingDeclared: true,
      },
      {
        ...desktopView,
        providerId: 'acp-plugin:cindy-antigravity-acp:agy',
        name: 'Antigravity',
        models: [],
        accounts: { methods: [{ id: 'google', label: 'Google', kind: 'browser' }] },
        hostModelRoutingDeclared: true,
      },
      desktopView,
    ]);
    expect(isPureHostRoutedPluginEngine(grokUnavailable!)).toBe(true);
    expect(isPureHostRoutedPluginEngine(agyAccounts!)).toBe(false);
    expect(isPureHostRoutedPluginEngine(dshStandalone!)).toBe(false);
  });

  it.each([{ disabledModels: desktopView.models }, { standaloneProvider: true }])('keeps a routed provider with no enabled model: %o', providerEvidence => {
    const [engine] = normalizePluginEngines([{
      ...desktopView,
      models: [],
      hostModelRouting: { protocols: ['openai-responses'] },
      hostModelRoutingDeclared: true,
      ...providerEvidence,
    }]);
    expect(isPureHostRoutedPluginEngine(engine!)).toBe(false);
    expect(engine?.hostModelRouting?.protocols).toEqual(['openai-responses']);
  });

  it('does not send extra directories the engine cannot use', () => {
    const opts = buildRemoteCreateSessionOptions(applyPluginEnginePick({ ...draft, extraDirs: ['/docs'] }, {
      providerId: DSH, model: 'deepseek-v4', effort: '', permissionMode: 'default',
    }));
    expect(opts).not.toHaveProperty('extraDirs');
    expect(buildRemoteCreateSessionOptions({ ...draft, extraDirs: ['/docs'] })).toMatchObject({ extraDirs: ['/docs'] });
  });

  it('leaves the built-in options untouched when no engine is picked', () => {
    expect(buildRemoteCreateSessionOptions(applyPluginEnginePick(draft, null))).toMatchObject({
      agentKind: 'claude-code', providerId: 'xd', model: 'claude-fable-5', fastMode: true, agentDeviceId: 'mac-mini',
    });
  });

  it('clears a stale pluginEngine when switching back to a local or remote built-in model', () => {
    const poisoned = applyPluginEnginePick(draft, {
      providerId: DSH, model: 'deepseek-v4', effort: 'high', permissionMode: 'default', agentDeviceId: 'mac-studio',
    });
    const localOpts = buildRemoteCreateSessionOptions(applyPluginEnginePick(poisoned, null));
    expect(localOpts).toMatchObject({
      agentKind: 'claude-code', providerId: 'xd', model: 'claude-fable-5', fastMode: true,
    });
    expect(localOpts).not.toHaveProperty('agentDeviceId');

    const remoteOpts = buildRemoteCreateSessionOptions(
      applyPluginEnginePick(
        applyRemoteAgentPick(poisoned, {
          deviceId: 'mac-mini', agentKind: 'codex', model: 'gpt-6', providerId: 'openai', effort: 'medium', fastMode: false,
        }),
        null,
      ),
    );
    expect(remoteOpts).toMatchObject({
      agentKind: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'medium', fastMode: false, agentDeviceId: 'mac-mini',
    });
  });
});

describe('a task running on a plugin engine', () => {
  const [engine] = normalizePluginEngines([desktopView]) as [MobilePluginEngine];
  const labels = { defaultModel: 'Default model', effort: (id: string) => `level:${id}` };

  it('shows the engine models, levels and modes, keeps host switches, has no Fast, and enables plan mode only when declared', () => {
    const host = {
      availableModels: [{ id: 'claude-fable-5', label: 'Fable', efforts: ['high'], effortDisplayNames: {}, defaultEffort: 'high', supportsFastMode: true }],
      effortLevels: [], permissionModes: [{ id: 'acceptEdits', label: 'Accept edits' }],
      hasFastMode: true, planModeSupported: true, supportsSessionAgentSwitch: true,
    };
    const caps = pluginEngineSessionCapabilities(host, engine, labels);
    expect(caps).toMatchObject({
      hasFastMode: false, planModeSupported: true, supportsSessionAgentSwitch: true,
      permissionModes: [{ id: 'default' }, { id: 'plan' }, { id: 'bypassPermissions' }],
    });
    expect(caps.availableModels).toEqual([expect.objectContaining({
      id: 'deepseek-v4', label: 'DeepSeek-V4-Pro', efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsFastMode: false,
    })]);
    const [withoutPlan] = normalizePluginEngines([{
      ...desktopView,
      permissionModes: [{ id: 'default', displayName: 'Default' }, { id: 'bypassPermissions', displayName: 'Allow all' }],
    }]) as [MobilePluginEngine];
    expect(pluginEngineSessionCapabilities(host, withoutPlan, labels).planModeSupported).toBe(false);

    const [fallbackOnly] = normalizePluginEngines([{
      ...desktopView,
      permissionModes: [],
    }]) as [MobilePluginEngine];
    expect(fallbackOnly.permissionModes.map((m) => m.id)).toEqual(['ask', 'auto', 'bypassPermissions']);
  });

  it('does not recreate a default when the host has turned it off', () => {
    const engines = normalizePluginEngines([{ ...desktopView, models: [], defaultModelAllowed: false }]);
    expect(engines[0]).toMatchObject({ defaultModelAllowed: false, models: [] });
    expect(buildPluginEngineGroups({ engines, active: null }, '', { ...labels, unavailable: () => '' })).toEqual([]);
  });

  it('omits an unavailable engine unless it is already the active selection', () => {
    const [unavailable] = normalizePluginEngines([{ ...desktopView, providerId: 'acp-plugin:_ns__local__agy:agy',
      name: 'Antigravity', availability: { state: 'unavailable', message: 'Install agy' } }]);
    const groups = buildPluginEngineGroups({ engines: [unavailable!, engine], active: { providerId: DSH, modelId: 'deepseek-v4' } }, '', {
      ...labels,
      unavailable: (name, hint) => `${name} unavailable: ${hint}`,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows[0]).toMatchObject({ disabled: false, selected: true, effort: 'high', effortLabel: 'level:high' });

    const activeUnavailable = buildPluginEngineGroups(
      { engines: [unavailable!], active: { providerId: unavailable!.providerId, modelId: 'default' } },
      '',
      { ...labels, unavailable: (name, hint) => `${name} unavailable: ${hint}` },
    );
    expect(activeUnavailable[0]?.rows[0]).toMatchObject({ disabled: true, notice: 'Google Gemini unavailable: Install agy', selected: true });
    expect(buildPluginEngineGroups({ engines: [engine], active: null }, 'nothing matches', {
      ...labels, unavailable: () => '',
    })).toEqual([]);
  });

  it('omits an engine hidden on its computer unless the task is already on it', () => {
    const [hidden, notHidden] = normalizePluginEngines([
      { ...desktopView, hidden: true },
      { ...desktopView, providerId: 'acp-plugin:_ns__local__agy:agy', name: 'Antigravity', hidden: 'yes' },
    ]);
    expect(hidden).toMatchObject({ providerId: DSH, hidden: true });
    expect(notHidden).not.toHaveProperty('hidden');
    const picker = (active: { providerId: string; modelId: string } | null) =>
      buildPluginEngineGroups({ engines: [hidden!, notHidden!], active }, '', { ...labels, unavailable: () => '' })
        .map((group) => group.title);
    expect(picker(null)).toEqual(['Google Gemini']);
    expect(picker({ providerId: DSH, modelId: 'deepseek-v4' })).toEqual(['DeepSeek Harness', 'Google Gemini']);
  });

  it('formats plugin engine picker quota from weekly window (with reset-soon metadata) or currency balance', () => {
    const now = 1_700_000_000_000;
    const countdown = (resetsAtSec: number) => `${Math.round((resetsAtSec * 1000 - now) / 3_600_000)}h`;
    expect(formatPluginEnginePickerQuota({
      updatedAt: now,
      windows: [
        { label: 'Weekly', remainingPercent: 80, resetsAt: now + 24 * 3_600_000 },
        { label: '5h', remainingPercent: 20, resetsAt: now + 2 * 3_600_000 },
        { label: 'Expired', remainingPercent: 0, resetsAt: now - 1000 },
      ],
    }, now, 'en-US', countdown, {
      formatRemaining: (percent) => `${percent}% left`,
      formatResetIn: (duration) => `Resets in ${duration}`,
      resetSoonLabel: 'Resets soon',
    })).toEqual({
      summary: '80%',
      sourceLabel: '24h · 80% left',
      remaining: 80,
      level: 'normal',
      resetSoon: true,
      reset: { remaining: 80, time: '24h', level: 'warn' },
      resetParts: ['Resets in ', ''],
      resetDescription: 'Resets in 24h · 80% left',
      accessibilityLabel: 'Weekly · 80% left · Resets soon · Resets in 24h',
    });

    const agyUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 89, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', remainingPercent: 8.4, resetsAt: now + 3_600_000 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 84.09, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', remainingPercent: 100 },
      ],
    };
    expect(formatPluginEnginePickerQuota(agyUsage, now, 'en-US', countdown)).toEqual({
      summary: 'Gemini 89% · Claude & GPT 84%',
      sourceLabel: 'Gemini 89% · Claude & GPT 84%',
      remaining: 84,
      level: 'warn',
      accessibilityLabel: 'Gemini · 89% · 144h · Claude & GPT · 84% · 144h',
      isMultiGroup: true,
      groups: [
        {
          id: 'label:gemini models',
          label: 'Gemini',
          remaining: 89,
          level: 'warn',
          reset: '144h',
          summary: '89% · 144h',
          accessibilityLabel: 'Gemini · 89% · 144h',
        },
        {
          id: 'label:claude and gpt models',
          label: 'Claude & GPT',
          remaining: 84,
          level: 'normal',
          reset: '144h',
          summary: '84% · 144h',
          accessibilityLabel: 'Claude & GPT · 84% · 144h',
        },
      ],
    });
    const partialExhaustedUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', remainingPercent: 19, resetsAt: now + 4 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', remainingPercent: 97, resetsAt: now + 3 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', remainingPercent: 50, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 92 * 60_000 },
      ],
    };
    expect(formatPluginEnginePickerQuota(
      partialExhaustedUsage,
      now,
      'en-US',
      countdown,
      undefined,
      {
        models: [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
        ],
        activeModelId: 'gemini-4-neon',
      },
    )).toMatchObject({
      summary: 'Gemini 19%',
      remaining: 19,
      level: 'warn',
      groups: [{ id: 'label:gemini models', label: 'Gemini', remaining: 19 }],
    });
    expect(formatPluginEnginePickerQuota(
      partialExhaustedUsage,
      now,
      'en-US',
      countdown,
      {
        formatResetIn: (duration) => `Resets in ${duration}`,
        exhaustedLabel: 'Quota exhausted',
        fallbackWindowLabel: (minutes, raw) => (minutes === 300 ? '5 hours' : raw),
      },
      {
        models: [{ id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' }],
        activeModelId: 'claude-opus-4-6',
      },
    )).toMatchObject({
      summary: 'Claude & GPT · 5 hours · Quota exhausted · Resets in 2h',
      level: 'normal',
      groups: [{
        id: 'label:claude and gpt models',
        label: 'Claude & GPT',
        remaining: 50,
        level: 'normal',
        statusText: '5 hours · Quota exhausted · Resets in 2h',
      }],
    });
    expect(formatPluginEnginePickerQuota(
      {
        updatedAt: now,
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 50, resetsAt: now + 4 * 24 * 3_600_000 },
          { label: 'Claude and GPT models · weekly', remainingPercent: 10, resetsAt: now + 6 * 24 * 3_600_000 },
          { label: 'Claude and GPT models · 5h', remainingPercent: 0, resetsAt: now + 92 * 60_000 },
        ],
      },
      now,
      'en-US',
      countdown,
    )).toMatchObject({
      remaining: 50,
      level: 'normal',
    });
    expect(formatPluginEnginePickerQuota(
      {
        updatedAt: now,
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: 19, resetsAt: now - 60_000 },
          { label: 'Claude and GPT models · weekly', remainingPercent: 50, resetsAt: now + 6 * 24 * 3_600_000 },
        ],
      },
      now,
      'en-US',
      countdown,
      undefined,
      {
        models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        activeModelId: 'gemini-4-neon',
      },
    )).toBeUndefined();
    expect(formatPluginEnginePickerQuota(
      {
        updatedAt: now,
        windows: [
          { label: 'Weekly', remainingPercent: 80, resetsAt: now + 24 * 3_600_000 },
          { label: '5h', remainingPercent: 0, resetsAt: now + 2 * 3_600_000 },
        ],
      },
      now,
      'en-US',
      countdown,
      {
        formatResetIn: (duration) => `Resets in ${duration}`,
        exhaustedLabel: 'Quota exhausted',
        fallbackWindowLabel: (minutes, raw) => (minutes === 300 ? '5 hours' : raw),
      },
    )).toEqual({
      summary: '5 hours · Quota exhausted · Resets in 2h',
      statusText: '5 hours · Quota exhausted · Resets in 2h',
      sourceLabel: '5 hours · Quota exhausted · Resets in 2h',
      remaining: 0,
      cycleRemaining: 80,
      level: 'normal',
      accessibilityLabel: '5 hours · Quota exhausted · Resets in 2h',
    });

    expect(formatPluginEngineModelQuota(agyUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon')).toBe('144h · 89%');
    expect(formatPluginEngineModelQuota(agyUsage, 'gemini-pro-orchestrator-neon', now, countdown, 'Orchestrator (Neon)')).toBe('144h · 89%');
    expect(formatPluginEngineModelQuota(agyUsage, 'claude-sonnet-5-5', now, countdown, 'Claude Sonnet 5.5')).toBe('144h · 84%');
    expect(formatPluginEngineModelQuota(agyUsage, 'gpt-oss-120b-medium', now, countdown, 'GPT-OSS 120B (Medium)')).toBe('144h · 84%');
    expect(formatPluginEngineModelQuota(partialExhaustedUsage, 'claude-opus-4-6', now, countdown, 'Claude Opus 4.6', 'Quota exhausted')).toBe('2h · Quota exhausted');

    expect(formatPluginEnginePickerQuota({
      updatedAt: now,
      windows: [{ label: 'Expired', remainingPercent: 0, resetsAt: now - 1000 }],
      balances: [{ currency: 'USD', amount: '12.50' }],
    }, now, 'en-US', countdown)).toMatchObject({
      level: 'normal',
      summary: expect.stringContaining('12.50'),
      sourceLabel: expect.stringContaining('12.50'),
    });

    expect(formatPluginEnginePickerQuota({
      updatedAt: now,
      balances: [{ currency: 'CNY', amount: '0' }],
    }, now, 'zh-CN', countdown)).toMatchObject({
      level: 'normal',
    });

    expect(formatPluginEnginePickerQuota(null, now, 'en-US', countdown)).toBeUndefined();
  });

  it.each([
    ['desktop', true],
    ['bot', true],
    ['x', true],
    ['feishu', true],
    ['telegram', true],
    ['discord', true],
    ['discord-hook', true],
    ['slack', true],
    ['wechat', true],
    ['dingtalk', true],
    ['wecom', true],
    ['imessage', true],
    ['learn', true],
    ['cindy-make', true],
    ['scheduler', true],
    [null, true],
    ['review', false],
  ] as const)('switch source allowlist: %s -> %s', (source, allowed) => {
    expect(isPluginEngineSwitchSourceAllowed(source)).toBe(allowed);
  });

  it('resolves plugin engine favorites including hidden engines while rejecting unavailable or disallowed models', () => {
    const [hidden] = normalizePluginEngines([{ ...desktopView, hidden: true }]) as [MobilePluginEngine];
    const [unavailable] = normalizePluginEngines([{
      ...desktopView,
      providerId: 'acp-plugin:_ns__local__agy:agy',
      name: 'Antigravity',
      availability: { state: 'unavailable', message: 'Install agy' },
    }]) as [MobilePluginEngine];
    const [noDefault] = normalizePluginEngines([{
      ...desktopView,
      providerId: 'acp-plugin:nodefault:cli',
      name: 'NoDefault',
      defaultModelAllowed: false,
    }]) as [MobilePluginEngine];

    const fav = {
      uid: 'fav-1',
      providerId: hidden.providerId,
      modelId: 'deepseek-v4',
      agent: 'claude-code' as const,
      effort: 'max',
      fast: false,
    };
    const resolved = resolveMobilePluginEngineFavorite(fav, [hidden, unavailable, noDefault], labels);
    expect(resolved).toMatchObject({
      key: 'fav-1',
      providerId: hidden.providerId,
      modelId: 'deepseek-v4',
      title: 'DeepSeek-V4-Pro',
      subtitle: 'DeepSeek Harness',
      effort: 'max',
      effortLabel: 'level:max',
      selected: false,
      disabled: false,
      favorite: fav,
    });
    expect(matchesPluginEngineFavoriteQuery(resolved!, 'deepseek')).toBe(true);
    expect(matchesPluginEngineFavoriteQuery(resolved!, 'nonexistent')).toBe(false);
    expect(resolveMobilePluginEngineFavorite({ ...fav, providerId: unavailable.providerId }, [hidden, unavailable], labels)).toBeNull();
    expect(resolveMobilePluginEngineFavorite({ ...fav, modelId: 'removed' }, [hidden], labels)).toBeNull();
    expect(resolveMobilePluginEngineFavorite({ ...fav, providerId: noDefault.providerId, modelId: 'default' }, [noDefault], labels)).toBeNull();
  });

  it('filters remote model locations, normalizes offered remote engines, and formats per-model quotas', async () => {
    const locations = parseControlledModelLocations('host-a', {
      locations: [
        { agentDeviceId: 'studio', name: 'Studio Mac' },
        {
          agentDeviceId: 'share:plugin-1',
          name: 'Alice DSH',
          favoriteSource: { shareId: 'plugin-1', memberId: 'alice', providerId: DSH, owner: { region: 'global' } },
        },
        {
          agentDeviceId: 'share:builtin-1',
          name: 'Built-in Share',
          favoriteSource: { shareId: 'builtin-1', memberId: 'bob', providerId: 'openai', owner: { region: 'global' } },
        },
      ],
    });
    expect(locations.map((loc) => loc.agentDeviceId)).toEqual(['studio', 'share:plugin-1']);

    const offered = normalizeOfferedRemotePluginEngines(
      [
        { ...desktopView, remoteUse: { supported: true, enabled: true }, hidden: true, reportsUsage: true },
        { ...desktopView, providerId: 'acp-plugin:local-only:eng', remoteUse: { supported: true, enabled: false } },
      ],
      { deviceId: 'studio', deviceName: 'Studio Mac' },
    );
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({ providerId: DSH, deviceId: 'studio', deviceName: 'Studio Mac', reportsUsage: true });
    expect(offered[0]).not.toHaveProperty('hidden');
    expect(pluginEngineChoiceKey(offered[0]!)).toBe(`studio\n${DSH}`);

    const sharedOffered = normalizeOfferedRemotePluginEngines(
      [{ ...desktopView, remoteUse: { supported: true, enabled: true }, reportsUsage: true }],
      { deviceId: 'share:plugin-1', deviceName: 'Alice DSH' },
    );
    expect(sharedOffered[0]?.reportsUsage).toBeUndefined();

    setMobileAuthOwner('remote-plugin-owner');
    try {
      const invoke = vi.fn(async () => [
        { ...desktopView, remoteUse: { supported: true, enabled: true } },
      ]) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', invoke, {
        deviceName: 'Studio Mac',
        force: true,
      });
      expect(invoke).toHaveBeenCalledWith('host-a', 'maker:model-catalog:read', [{
        op: 'read',
        agentDeviceId: 'studio',
        channel: 'maker:list-plugin-engines',
        args: [],
      }]);
      const loaded = getCachedControlledPluginEngines('host-a', 'studio');
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({
        providerId: DSH,
        deviceId: 'studio',
        deviceName: 'Studio Mac',
      });

      const timeoutInvoke = vi.fn(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', timeoutInvoke, { force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

      const revokedInvoke = vi.fn(async () => {
        throw Object.assign(new Error('[PRECONDITION_FAILED] Model source is no longer available'), {
          code: 'PRECONDITION_FAILED',
        });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', revokedInvoke, { force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
    }

    const now = 1_700_000_000_000;
    const countdown = (resetsAtSec: number) => {
      const hours = Math.round((resetsAtSec * 1000 - now) / 3_600_000);
      return hours >= 24 ? `${Math.round(hours / 24)}d` : `${hours}h`;
    };
    const usage = {
      updatedAt: now,
      windows: [
        { label: 'V4-5h', remainingPercent: 42, resetsAt: now + 3 * 3_600_000, models: ['deepseek-v4'] },
        { label: 'Global', remainingPercent: 80, resetsAt: now + 5 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(usage, 'deepseek-v4', now, countdown)).toBe('3h · 42%');
    expect(formatPluginEngineModelQuota(usage, 'other-model', now, countdown)).toBe('5h · 80%');
    expect(formatPluginEngineModelQuota(usage, 'default', now, countdown)).toBeNull();
    expect(formatPluginEngineModelQuota({
      updatedAt: now,
      windows: [{ label: 'V4-5h', remainingPercent: 42, resetsAt: now + 3 * 3_600_000, models: ['deepseek-v4'] }],
    }, 'other-model', now, countdown)).toBeNull();
    const antigravityUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 7 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 4 * 3_600_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 20, resetsAt: now + 2 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(antigravityUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon')).toBe('7d · 95%');
    expect(formatPluginEngineModelQuota(antigravityUsage, 'claude-opus-4-7', now, countdown, 'Claude Opus 4.7')).toBe('6d · 60%');
    expect(formatPluginEngineModelQuota(antigravityUsage, 'unknown-model', now, countdown, 'Mystery')).toBeNull();
    const geminiExpiredUsage = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 10, resetsAt: now - 60_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now - 60_000 },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 20, resetsAt: now + 2 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(geminiExpiredUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon')).toBeNull();
    expect(formatPluginEngineModelQuota(geminiExpiredUsage, 'unknown-model', now, countdown, 'Mystery')).toBeNull();
    expect(formatPluginEngineModelQuota(geminiExpiredUsage, 'claude-opus-4-7', now, countdown, 'Claude Opus 4.7')).toBe('6d · 60%');
    const claudeOnlyLegacyUsage = {
      updatedAt: now,
      windows: [
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 0, resetsAt: now + 6 * 24 * 3_600_000 },
      ],
    };
    expect(formatPluginEngineModelQuota(claudeOnlyLegacyUsage, 'gemini-4-neon', now, countdown, 'Gemini 4 Neon', undefined, true)).toBeNull();
    expect(formatPluginEngineModelQuota(claudeOnlyLegacyUsage, 'claude-opus-4-7', now, countdown, 'Claude Opus 4.7', 'Exhausted', true)).toBe('6d · Exhausted');

    const remoteCreateOpts = buildRemoteCreateSessionOptions(applyPluginEnginePick({
      agentKind: 'claude-code', workspaceKind: 'project', workingDir: '/repo', model: 'claude-fable-5',
      providerId: 'xd', effort: 'high', permissionMode: 'ask', fastMode: true, firstMessage: 'hi',
    }, {
      providerId: DSH, model: 'deepseek-v4', effort: 'high', permissionMode: 'default', agentDeviceId: 'share:plugin-1',
    }));
    expect(remoteCreateOpts).toMatchObject({
      agentKind: 'acp',
      providerId: DSH,
      model: 'deepseek-v4',
      agentDeviceId: 'share:plugin-1',
      fastMode: false,
    });
  });

  it('retains cached engines on push invalidation, keeps stale on failure, stops trailing reads when inactive, and rereads when active', async () => {
    vi.useFakeTimers();
    try {
      setMobileAuthOwner('acct-push-invalidation');
      const [engine] = normalizePluginEngines([desktopView]);
      setCachedPluginEngines('desk-push', [engine!], true);

      invalidatePluginEnginesCache('desk-push');
      expect(getCachedPluginEngines('desk-push')).toEqual([engine]);

      const failingList = vi.fn<() => Promise<MobilePluginEngine[]>>()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce([engine!]);
      const failingReader = { listPluginEngines: failingList, refreshPluginEngines: async () => undefined };
      await prefetchPluginEngineIcons('desk-push', failingReader);
      expect(failingList).toHaveBeenCalledTimes(1);
      await prefetchPluginEngineIcons('desk-push', failingReader);
      expect(failingList).toHaveBeenCalledTimes(2);
      await prefetchPluginEngineIcons('desk-push', failingReader);
      expect(failingList).toHaveBeenCalledTimes(2);

      setCachedPluginEngines('desk-empty', [], true);
      const emptyList = vi.fn<() => Promise<MobilePluginEngine[]>>(async () => []);
      const emptyReader = { listPluginEngines: emptyList, refreshPluginEngines: async () => undefined };
      await prefetchPluginEngineIcons('desk-empty', emptyReader, { onlyStale: true });
      expect(emptyList).toHaveBeenCalledTimes(0);
      await prefetchPluginEngineIcons('desk-empty', emptyReader);
      expect(emptyList).toHaveBeenCalledTimes(1);
      invalidatePluginEnginesCache('desk-empty');
      await prefetchPluginEngineIcons('desk-empty', emptyReader, { onlyStale: true });
      expect(emptyList).toHaveBeenCalledTimes(2);

      const controlledInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
      await prefetchControlledPluginEngineIcons('host-empty', 'studio-empty', controlledInvoke, { onlyStale: true });
      expect(controlledInvoke).toHaveBeenCalledTimes(0);
      invalidateControlledPluginEnginesCache('host-empty', 'studio-empty');
      await prefetchControlledPluginEngineIcons('host-empty', 'studio-empty', controlledInvoke, { onlyStale: true });
      expect(controlledInvoke).toHaveBeenCalledTimes(1);

      let resolveInactive!: (list: MobilePluginEngine[]) => void;
      const inactiveList = vi.fn<() => Promise<MobilePluginEngine[]>>()
        .mockImplementationOnce(() => new Promise<MobilePluginEngine[]>((resolve) => { resolveInactive = resolve; }));
      let stillActive = true;
      const inactiveRun = loadPluginEngines(
        'desk-push',
        { listPluginEngines: inactiveList, refreshPluginEngines: async () => undefined },
        { isActive: () => stillActive },
      );
      invalidatePluginEnginesCache('desk-push');
      stillActive = false;
      resolveInactive([engine!]);
      await inactiveRun;
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
      expect(inactiveList).toHaveBeenCalledTimes(1);

      let resolveFirst!: (list: MobilePluginEngine[]) => void;
      const updatedEngine: MobilePluginEngine = { ...engine!, name: 'DeepSeek Harness v2' };
      const listPluginEngines = vi.fn<() => Promise<MobilePluginEngine[]>>()
        .mockImplementationOnce(() => new Promise<MobilePluginEngine[]>((resolve) => { resolveFirst = resolve; }))
        .mockImplementationOnce(async () => [updatedEngine]);
      const reader = { listPluginEngines, refreshPluginEngines: async () => undefined };

      const first = loadPluginEngines('desk-push', reader, { isActive: () => true });
      expect(listPluginEngines).toHaveBeenCalledTimes(1);
      invalidatePluginEnginesCache('desk-push');
      resolveFirst([engine!]);
      await first;
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);

      expect(listPluginEngines).toHaveBeenCalledTimes(2);
      expect(getCachedPluginEngines('desk-push')).toEqual([updatedEngine]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('retries a returning source after an evicted read times out (cached: %s)', async (cached) => {
    setMobileAuthOwner('acct-catalog-eviction');
    try {
      const offeredReply = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
      const catalogMock = vi.fn().mockResolvedValue(offeredReply);
      const catalogInvoke = catalogMock as unknown as RemoteInvoke;
      const locations = [{ agentDeviceId: 'studio', name: 'Studio Mac' }];
      const locationsInvoke = vi.fn()
        .mockResolvedValueOnce({ locations })
        .mockResolvedValueOnce({ locations: [] })
        .mockResolvedValueOnce({ locations }) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      if (cached) await loadControlledPluginEngines('host-a', 'studio', catalogInvoke);

      let rejectStale!: (reason: unknown) => void;
      catalogMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectStale = reject; }));
      const staleRead = loadControlledPluginEngines('host-a', 'studio', catalogInvoke, { force: true });
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toEqual([]);
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      rejectStale(Object.assign(new Error('slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      await staleRead;

      await loadControlledPluginEngines('host-a', 'studio', catalogInvoke);
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);
    } finally {
      setMobileAuthOwner(null);
    }
  });

  it('ignores a late successful catalog read after the source disappears and returns', async () => {
    setMobileAuthOwner('acct-catalog-eviction');
    try {
      const offeredReply = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
      const locations = [{ agentDeviceId: 'studio', name: 'Studio Mac' }];
      const locationsInvoke = vi.fn()
        .mockResolvedValueOnce({ locations: [] })
        .mockResolvedValueOnce({ locations }) as unknown as RemoteInvoke;
      let resolveStale!: (reply: unknown) => void;
      const catalogInvoke = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
        .mockResolvedValueOnce(offeredReply) as unknown as RemoteInvoke;

      const staleRead = loadControlledPluginEngines('host-a', 'studio', catalogInvoke, { deviceName: 'Old name' });
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      await loadControlledPluginEngineLocations('host-a', locationsInvoke, true);
      const freshRead = loadControlledPluginEngines('host-a', 'studio', catalogInvoke, { deviceName: 'Studio Mac' });
      resolveStale(offeredReply);
      await Promise.all([staleRead, freshRead]);

      expect(getCachedControlledPluginEngines('host-a', 'studio')).toMatchObject([{ deviceName: 'Studio Mac' }]);
    } finally {
      setMobileAuthOwner(null);
    }
  });

  it('backs off transient maker:model-catalog:read failures per peer/route with force bypass and reset on success, reconnect and invalidation', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    setMobileAuthOwner('acct-catalog-backoff');
    try {
      const timeoutError = () => Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      const offeredReply = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];

      const seedInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', seedInvoke, { deviceName: 'Studio', force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(16_000);

      const failingMock = vi.fn(async () => { throw timeoutError(); });
      const failingInvoke = failingMock as unknown as RemoteInvoke;
      const expectedSteps = [...CONTROLLED_CATALOG_FAILURE_BACKOFF_MS, CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.at(-1)!];
      for (let i = 0; i < expectedSteps.length; i++) {
        const callsBefore = failingMock.mock.calls.length;
        await loadControlledPluginEngines('host-a', 'studio', failingInvoke);
        expect(failingMock).toHaveBeenCalledTimes(callsBefore + 1);
        expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

        const stepMs = expectedSteps[i]!;
        await vi.advanceTimersByTimeAsync(stepMs - 1);
        await loadControlledPluginEngines('host-a', 'studio', failingInvoke);
        await prefetchControlledPluginEngineIcons('host-a', 'studio', failingInvoke);
        expect(failingMock).toHaveBeenCalledTimes(callsBefore + 1);

        await vi.advanceTimersByTimeAsync(1);
      }

      await loadControlledPluginEngines('host-a', 'studio', failingInvoke);
      const otherRouteInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'laptop', otherRouteInvoke);
      await loadControlledPluginEngines('host-b', 'studio', otherRouteInvoke);
      expect(otherRouteInvoke).toHaveBeenCalledTimes(2);

      const recoverInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', recoverInvoke, { force: true });
      expect(recoverInvoke).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(16_000);
      const resetCheckInvoke = vi.fn(async () => { throw timeoutError(); }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_999);
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(2);

      invalidateControlledPluginEnginesCache('host-a', 'studio');
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(3);

      invalidatePluginEnginesCache('studio');
      await loadControlledPluginEngines('host-a', 'studio', resetCheckInvoke);
      expect(resetCheckInvoke).toHaveBeenCalledTimes(4);

      let rejectStale!: (reason?: unknown) => void;
      const inFlightInvoke = vi.fn()
        .mockImplementationOnce(() => new Promise((_res, rej) => { rejectStale = rej; }))
        .mockResolvedValueOnce(offeredReply) as unknown as RemoteInvoke;
      resetControlledPluginEnginesBackoff('host-a');
      const staleRead = loadControlledPluginEngines('host-a', 'studio', inFlightInvoke, { force: true });
      resetControlledPluginEnginesBackoff('host-a');
      rejectStale(timeoutError());
      await staleRead;
      await loadControlledPluginEngines('host-a', 'studio', inFlightInvoke);
      expect(inFlightInvoke).toHaveBeenCalledTimes(2);

      const permInvoke = vi.fn(async () => {
        throw Object.assign(new Error('[PRECONDITION_FAILED] revoked'), { code: 'PRECONDITION_FAILED' });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', permInvoke, { force: true });
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toEqual([]);
      invalidateControlledPluginEnginesCache('host-a', 'studio');
      const afterPermInvoke = vi.fn(async () => offeredReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', afterPermInvoke);
      expect(afterPermInvoke).toHaveBeenCalledTimes(1);
      expect(getCachedControlledPluginEngines('host-a', 'studio')).toHaveLength(1);

      const locReply = { locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] };
      const locSeed = vi.fn(async () => locReply) as unknown as RemoteInvoke;
      expect(await loadControlledPluginEngineLocations('host-loc-a', locSeed, true)).toEqual([
        { agentDeviceId: 'studio', name: 'Studio Mac' },
      ]);
      await vi.advanceTimersByTimeAsync(16_000);

      const locFailMock = vi.fn(async () => { throw timeoutError(); });
      const locFail = locFailMock as unknown as RemoteInvoke;
      for (const stepMs of CONTROLLED_CATALOG_FAILURE_BACKOFF_MS) {
        const before = locFailMock.mock.calls.length;
        expect(await loadControlledPluginEngineLocations('host-loc-a', locFail)).toEqual([
          { agentDeviceId: 'studio', name: 'Studio Mac' },
        ]);
        expect(locFailMock).toHaveBeenCalledTimes(before + 1);
        await vi.advanceTimersByTimeAsync(stepMs - 1);
        expect(await loadControlledPluginEngineLocations('host-loc-a', locFail)).toEqual([
          { agentDeviceId: 'studio', name: 'Studio Mac' },
        ]);
        expect(locFailMock).toHaveBeenCalledTimes(before + 1);
        await vi.advanceTimersByTimeAsync(1);
      }
      await loadControlledPluginEngineLocations('host-loc-a', locFail);
      const locOther = vi.fn(async () => locReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-loc-b', locOther);
      expect(locOther).toHaveBeenCalledTimes(1);

      const locRecover = vi.fn(async () => locReply) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-loc-a', locRecover, true);
      expect(locRecover).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(16_000);
      const locAfterRecoverFail = vi.fn(async () => { throw timeoutError(); }) as unknown as RemoteInvoke;
      await loadControlledPluginEngineLocations('host-loc-a', locAfterRecoverFail);
      expect(locAfterRecoverFail).toHaveBeenCalledTimes(1);
      resetControlledPluginEnginesBackoff('host-loc-a');
      await loadControlledPluginEngineLocations('host-loc-a', locAfterRecoverFail);
      expect(locAfterRecoverFail).toHaveBeenCalledTimes(2);

      const locPerm = vi.fn(async () => {
        throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] unsupported'), { code: 'CHANNEL_NOT_ALLOWED' });
      }) as unknown as RemoteInvoke;
      expect(await loadControlledPluginEngineLocations('host-loc-a', locPerm, true)).toEqual([]);
    } finally {
      setMobileAuthOwner(null);
      vi.useRealTimers();
    }
  });

  it('rounds fractional controlled retry delays up to the next millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    setMobileAuthOwner('acct-fractional-backoff');
    try {
      const timeoutError = () => Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      const invoke = vi.fn(async () => { throw timeoutError(); }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines('host-a', 'studio', invoke, { force: true, isActive: () => false });
      expect(invoke).toHaveBeenCalledTimes(1);
      const monoNow = performance.now();
      const perfSpy = vi.spyOn(performance, 'now').mockReturnValue(monoNow + 0.5);
      const delays: number[] = [];
      const fakeSetTimeout = globalThis.setTimeout;
      const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        delays.push(delay ?? 0);
        return fakeSetTimeout(fn, delay, ...args);
      }) as typeof setTimeout);
      await loadControlledPluginEngines('host-a', 'studio', invoke, { isActive: () => true });
      expect(delays).toContain(5000);
      timerSpy.mockRestore();
      perfSpy.mockRestore();
    } finally {
      setMobileAuthOwner(null);
      vi.useRealTimers();
    }
  });

  it.each([
    ['locations', false],
    ['catalog', false],
    ['locations', true],
    ['catalog', true],
  ] as const)('retries %s after suspension with cached data: %s', async (kind, cached) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    setMobileAuthOwner('acct-suspended-catalog');
    try {
      const reply = kind === 'locations'
        ? { locations: [{ agentDeviceId: 'studio', name: 'Studio' }] }
        : [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
      const invoke = vi.fn();
      if (cached) invoke.mockResolvedValueOnce(reply);
      invoke.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'DEVICE_LINK_TIMEOUT' }))
        .mockResolvedValueOnce(reply);
      const read = async (force = false) => {
        if (kind === 'locations') return loadControlledPluginEngineLocations('suspended-host', invoke as RemoteInvoke, force);
        await loadControlledPluginEngines('suspended-host', 'studio', invoke as RemoteInvoke, { force });
        return getCachedControlledPluginEngines('suspended-host', 'studio');
      };

      if (cached) expect(await read()).toHaveLength(1);
      expect(await read(cached)).toHaveLength(cached ? 1 : 0);
      const callsBeforeRetry = cached ? 2 : 1;
      expect(invoke).toHaveBeenCalledTimes(callsBeforeRetry);

      const wallAtFailure = Date.now();
      const monoAtFailure = performance.now();
      const retryAfterMs = cached ? 15_000 : CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0];
      vi.setSystemTime(wallAtFailure + retryAfterMs - 1);
      expect(await read()).toHaveLength(cached ? 1 : 0);
      expect(invoke).toHaveBeenCalledTimes(callsBeforeRetry);

      vi.setSystemTime(wallAtFailure + retryAfterMs);
      expect(performance.now()).toBe(monoAtFailure);
      expect(await read()).toHaveLength(1);
      expect(invoke).toHaveBeenCalledTimes(callsBeforeRetry + 1);
    } finally {
      setMobileAuthOwner(null);
      vi.useRealTimers();
    }
  });

  it.each(['locations', 'catalog'] as const)('expires %s backoff on elapsed time after the wall clock moves backwards', async (kind) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
    setMobileAuthOwner('acct-clock-backoff');
    try {
      const reply = kind === 'locations'
        ? { locations: [{ agentDeviceId: 'studio', name: 'Studio' }] }
        : [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
      const invoke = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'DEVICE_LINK_TIMEOUT' }))
        .mockResolvedValueOnce(reply);
      const read = async () => {
        if (kind === 'locations') return loadControlledPluginEngineLocations('clock-host', invoke as RemoteInvoke);
        await loadControlledPluginEngines('clock-host', 'studio', invoke as RemoteInvoke);
        return getCachedControlledPluginEngines('clock-host', 'studio');
      };

      expect(await read()).toEqual([]);
      vi.setSystemTime(Date.now() - 300_000);
      await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - 1);
      expect(await read()).toEqual([]);
      expect(invoke).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(await read()).toHaveLength(1);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      setMobileAuthOwner(null);
      vi.useRealTimers();
    }
  });
});

it('stops accepting controlled catalogue retries once every retry budget slot holds an active timer', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
  setMobileAuthOwner('acct-catalog-retry-budget');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seedInvoke = vi.fn(async () => offered) as unknown as RemoteInvoke;
    const failingMock = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    });
    const failingInvoke = failingMock as unknown as RemoteInvoke;
    const routeCount = 257;
    for (let index = 0; index < routeCount; index += 1) {
      await loadControlledPluginEngines(`host-budget-${index}`, 'studio', seedInvoke, { isActive: () => true });
    }
    for (let index = 0; index < routeCount; index += 1) {
      invalidateControlledPluginEnginesCache(`host-budget-${index}`, 'studio');
    }
    for (let index = 0; index < routeCount; index += 1) {
      await loadControlledPluginEngines(`host-budget-${index}`, 'studio', failingInvoke, { isActive: () => true });
    }
    expect(failingMock).toHaveBeenCalledTimes(routeCount);

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(failingMock.mock.calls.length).toBeLessThanOrEqual(routeCount * 5);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('keeps the retry budget while every slot holds a read that is still in flight', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
  setMobileAuthOwner('acct-catalog-retry-inflight-budget');
  const pending = new Map<string, (reason?: unknown) => void>();
  try {
    const timeoutError = () => Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seedInvoke = vi.fn(async () => offered) as unknown as RemoteInvoke;
    const reads = new Map<string, number>();
    const invokeMock = vi.fn((deviceId: string) => {
      reads.set(deviceId, (reads.get(deviceId) ?? 0) + 1);
      if (reads.get(deviceId) === 2) {
        return new Promise((_resolve, reject) => { pending.set(deviceId, reject); });
      }
      return Promise.reject(timeoutError());
    });
    const invoke = invokeMock as unknown as RemoteInvoke;
    const routeCount = 257;

    for (let index = 0; index < routeCount; index += 1) {
      await loadControlledPluginEngines(`host-inflight-${index}`, 'studio', seedInvoke, { isActive: () => true });
    }
    for (let index = 0; index < routeCount; index += 1) {
      invalidateControlledPluginEnginesCache(`host-inflight-${index}`, 'studio');
    }
    for (let index = 0; index < routeCount; index += 1) {
      await loadControlledPluginEngines(`host-inflight-${index}`, 'studio', invoke, { isActive: () => true });
    }

    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(pending.size).toBe(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);

    for (let index = 0; index < 10; index += 1) {
      await loadControlledPluginEngines(`host-inflight-late-${index}`, 'studio', seedInvoke, { isActive: () => true });
      invalidateControlledPluginEnginesCache(`host-inflight-late-${index}`, 'studio');
      await loadControlledPluginEngines(`host-inflight-late-${index}`, 'studio', invoke, { isActive: () => true });
    }
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);

    expect(reads.get('host-inflight-late-0')).toBe(1);
  } finally {
    setMobileAuthOwner(null);
    for (const reject of pending.values()) reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    for (let index = 0; index < 1000; index += 1) await Promise.resolve();
    vi.useRealTimers();
  }
});

it('bounds automatic controlled catalogue retries by the fetch concurrency', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
  setMobileAuthOwner('acct-catalog-retry-concurrency');
  try {
    const timeoutError = () => Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seedInvoke = vi.fn(async () => offered) as unknown as RemoteInvoke;
    const seen = new Set<string>();
    const gates: Array<() => void> = [];
    const invokeMock = vi.fn((deviceId: string) => {
      if (!seen.has(deviceId)) {
        seen.add(deviceId);
        return Promise.reject(timeoutError());
      }
      return new Promise((resolve) => { gates.push(() => resolve(offered)); });
    });
    const invoke = invokeMock as unknown as RemoteInvoke;
    const routeCount = 20;
    for (let index = 0; index < routeCount; index += 1) {
      await loadControlledPluginEngines(`host-retry-conc-${index}`, 'studio', seedInvoke, { isActive: () => true });
      invalidateControlledPluginEnginesCache(`host-retry-conc-${index}`, 'studio');
      await loadControlledPluginEngines(`host-retry-conc-${index}`, 'studio', invoke, { isActive: () => true });
    }

    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(gates).toHaveLength(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
    gates.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(0);
    expect(gates).toHaveLength(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
    let rounds = 0;
    while (gates.length > 0 && rounds < routeCount) {
      gates.splice(0).forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
      rounds += 1;
    }
    expect(rounds).toBe(routeCount / CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY - 1);
  } finally {
    setMobileAuthOwner(null);
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  }
});

it('keeps queued controlled retries counted as active retry budget slots', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
  setMobileAuthOwner('acct-catalog-retry-queued-budget');
  const gates: Array<() => void> = [];
  const reads = new Map<string, number>();
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seedInvoke = vi.fn(async () => offered) as unknown as RemoteInvoke;
    const invokeMock = vi.fn((deviceId: string) => {
      const count = (reads.get(deviceId) ?? 0) + 1;
      reads.set(deviceId, count);
      if (count % 2 === 1) {
        return Promise.reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
      }
      return new Promise((resolve) => { gates.push(() => resolve(offered)); });
    });
    const invoke = invokeMock as unknown as RemoteInvoke;
    const routeCount = 257;
    for (let index = 0; index < routeCount; index += 1) {
      await loadControlledPluginEngines(`host-queued-${index}`, 'studio', seedInvoke, { isActive: () => true });
      invalidateControlledPluginEnginesCache(`host-queued-${index}`, 'studio');
      await loadControlledPluginEngines(`host-queued-${index}`, 'studio', invoke, { isActive: () => true });
    }
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(gates).toHaveLength(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
    const extraCallsBefore = invokeMock.mock.calls.length;
    await loadControlledPluginEngines('host-queued-extra', 'studio', seedInvoke, { isActive: () => true });
    invalidateControlledPluginEnginesCache('host-queued-extra', 'studio');
    await loadControlledPluginEngines('host-queued-extra', 'studio', invoke, { isActive: () => true });
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.at(-1)!);
    expect(invokeMock.mock.calls.length).toBe(extraCallsBefore + 1);
  } finally {
    setMobileAuthOwner(null);
    gates.splice(0).forEach((release) => release());
    for (let index = 0; index < 2000; index += 1) await Promise.resolve();
    vi.useRealTimers();
  }
});

it('queues a trailing read when a join lands on an in-flight controlled read that then fails', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-join-inflight');
  try {
    let rejectFirst!: (error: Error) => void;
    const invoke = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(async () => [
        { ...desktopView, remoteUse: { supported: true, enabled: true } },
      ]) as unknown as RemoteInvoke;
    const active = { force: true, isActive: () => true };

    const first = loadControlledPluginEngines('host-join', 'studio-join', invoke, active);
    expect(hasSettledControlledPluginEngineCatalogue('host-join', 'studio-join')).toBe(false);
    const joined = loadControlledPluginEngines('host-join', 'studio-join', invoke, active);
    expect(invoke).toHaveBeenCalledTimes(1);

    rejectFirst(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    await Promise.all([first, joined]);
    await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-join', 'studio-join')).toBe(true);
    expect(getCachedControlledPluginEngines('host-join', 'studio-join')).toHaveLength(1);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('retries an unforced joined cold-start catalogue read after its backoff expires', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-join-unforced-backoff');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const invoke = vi.fn()
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      })
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      })
      .mockImplementationOnce(async () => offered) as unknown as RemoteInvoke;
    const options = { isActive: () => true };

    const first = loadControlledPluginEngines('host-join-unforced', 'studio', invoke, options);
    const joined = loadControlledPluginEngines('host-join-unforced', 'studio', invoke, options);
    await Promise.all([first, joined]);
    await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[1]);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(hasSettledControlledPluginEngineCatalogue('host-join-unforced', 'studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('keeps retry eligibility when a pending source epoch is evicted by unrelated invalidations', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-epoch-protected');
  const release = retainActiveControlledPluginEngineReader('host-epoch');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seed = vi.fn(async () => offered) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('host-epoch', 'studio-epoch', seed, { force: true });
    invalidateControlledPluginEnginesCache('host-epoch', 'studio-epoch');
    let rejectFirst!: (error: Error) => void;
    const invokeMock = vi.fn((deviceId: string) => {
      if (deviceId === 'host-epoch' && !rejectFirst) {
        return new Promise((_resolve, reject) => { rejectFirst = reject; });
      }
      return Promise.resolve(offered);
    });
    const invoke = invokeMock as unknown as RemoteInvoke;
    const pending = loadControlledPluginEngines('host-epoch', 'studio-epoch', invoke, { force: true });
    for (let index = 0; index < 260; index += 1) {
      invalidateControlledPluginEnginesCache(`other-${index}`, 'studio-other');
    }
    rejectFirst(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    await pending;
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(invokeMock.mock.calls.filter(([deviceId]) => deviceId === 'host-epoch')).toHaveLength(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-epoch', 'studio-epoch')).toBe(true);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('schedules a controlled catalogue retry when a reader becomes active during backoff', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-reactivate-retry');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const invoke = vi.fn()
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      })
      .mockImplementationOnce(async () => offered) as unknown as RemoteInvoke;
    let active = false;
    const options = { isActive: () => active };
    await loadControlledPluginEngines('host-reactivate', 'studio', invoke, options);
    expect(invoke).toHaveBeenCalledTimes(1);
    active = true;
    await loadControlledPluginEngines('host-reactivate', 'studio', invoke, options);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-reactivate', 'studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('re-arms the catalog retry with the monotonic remainder after the wall clock moves backwards', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-12-07T00:00:00.000Z'));
  setMobileAuthOwner('acct-rearm-clock-backoff');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const invoke = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'DEVICE_LINK_TIMEOUT' }))
      .mockResolvedValueOnce(offered) as unknown as RemoteInvoke;
    let active = false;
    const options = { isActive: () => active };
    await loadControlledPluginEngines('clock-rearm-host', 'studio', invoke, options);
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() - 300_000);
    active = true;
    await loadControlledPluginEngines('clock-rearm-host', 'studio', invoke, options);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - 1);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('clock-rearm-host', 'studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('continues bounded retry after a forced-first joined read fails twice', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-forced-first');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const invoke = vi.fn()
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      })
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
      })
      .mockImplementationOnce(async () => offered) as unknown as RemoteInvoke;
    const options = { force: true, isActive: () => true };
    const first = loadControlledPluginEngines('host-forced-first', 'studio', invoke, options);
    const joined = loadControlledPluginEngines('host-forced-first', 'studio', invoke, options);
    await Promise.all([first, joined]);
    await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(hasSettledControlledPluginEngineCatalogue('host-forced-first', 'studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('keeps a pending device-backoff epoch when unrelated devices reset', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-device-epoch-protected');
  const release = retainActiveControlledPluginEngineReader('host-device-epoch');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seed = vi.fn(async () => offered) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('host-device-epoch', 'studio-device', seed, { force: true });
    resetControlledPluginEnginesBackoff('host-device-epoch');
    invalidateControlledPluginEnginesCache('host-device-epoch', 'studio-device');
    let rejectFirst!: (error: Error) => void;
    const invokeMock = vi.fn((deviceId: string) => {
      if (deviceId === 'host-device-epoch' && !rejectFirst) {
        return new Promise((_resolve, reject) => { rejectFirst = reject; });
      }
      return Promise.resolve(offered);
    });
    const invoke = invokeMock as unknown as RemoteInvoke;
    const pending = loadControlledPluginEngines('host-device-epoch', 'studio-device', invoke, { force: true });
    for (let index = 0; index < 260; index += 1) {
      resetControlledPluginEnginesBackoff(`other-device-${index}`);
    }
    rejectFirst(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    await pending;
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(invokeMock.mock.calls.filter(([deviceId]) => deviceId === 'host-device-epoch')).toHaveLength(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-device-epoch', 'studio-device')).toBe(true);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('keeps a pending locations backoff epoch when unrelated hosts invalidate', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-locations-epoch-protected');
  const release = retainActiveControlledPluginEngineReader('host-loc-epoch');
  try {
    const locations = { locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] };
    const seed = vi.fn(async () => locations) as unknown as RemoteInvoke;
    await loadControlledPluginEngineLocations('host-loc-epoch', seed, true);
    invalidateControlledPluginEnginesCache('host-loc-epoch');
    let rejectFirst!: (error: Error) => void;
    const invokeMock = vi.fn((deviceId: string) => {
      if (deviceId === 'host-loc-epoch' && !rejectFirst) {
        return new Promise((_resolve, reject) => { rejectFirst = reject; });
      }
      return Promise.resolve(locations);
    });
    const invoke = invokeMock as unknown as RemoteInvoke;
    const pending = loadControlledPluginEngineLocations('host-loc-epoch', invoke, true);
    for (let index = 0; index < 260; index += 1) {
      invalidateControlledPluginEnginesCache(`other-loc-${index}`);
    }
    rejectFirst(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    await pending;
    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0]);
    expect(invokeMock.mock.calls.filter(([deviceId]) => deviceId === 'host-loc-epoch')).toHaveLength(2);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('preserves a forced join for the trailing read after the first unforced read fails', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-join-forced');
  try {
    let rejectFirst!: (error: Error) => void;
    const invoke = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(async () => [
        { ...desktopView, remoteUse: { supported: true, enabled: true } },
      ]) as unknown as RemoteInvoke;

    const first = loadControlledPluginEngines('host-join-force', 'studio', invoke, { isActive: () => true });
    const joined = loadControlledPluginEngines('host-join-force', 'studio', invoke, { force: true, isActive: () => true });
    expect(invoke).toHaveBeenCalledTimes(1);

    rejectFirst(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }));
    await Promise.all([first, joined]);
    await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-join-force', 'studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('bounds joined trailing catalogue rereads through the retry queue', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-joined-trailing-queue');
  const gates: Array<() => void> = [];
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const firstRejects: Array<(error: Error) => void> = [];
    const invoked = new Set<string>();
    const invoke = vi.fn((deviceId: string) => {
      if (!invoked.has(deviceId)) {
        invoked.add(deviceId);
        return new Promise((_resolve, reject) => { firstRejects.push(reject); });
      }
      return new Promise((resolve) => { gates.push(() => resolve(offered)); });
    }) as unknown as RemoteInvoke;
    const routeCount = CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY + 2;
    const loads: Promise<void>[] = [];
    for (let index = 0; index < routeCount; index += 1) {
      const host = `host-joined-${index}`;
      const options = { force: true, isActive: () => true };
      loads.push(loadControlledPluginEngines(host, 'studio', invoke, options));
      loads.push(loadControlledPluginEngines(host, 'studio', invoke, options));
    }
    expect(invoke).toHaveBeenCalledTimes(routeCount);
    firstRejects.forEach((reject) =>
      reject(Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' })));
    await Promise.all(loads);
    await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
    expect(gates).toHaveLength(CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
    gates.splice(0).forEach((release) => release());
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    expect(gates).toHaveLength(routeCount - CONTROLLED_PLUGIN_ENGINE_FETCH_CONCURRENCY);
  } finally {
    setMobileAuthOwner(null);
    gates.splice(0).forEach((release) => release());
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    vi.useRealTimers();
  }
});

it('retries a controlled catalogue read that failed after answering an invalidation', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-post-backoff-retry');
  const release = retainActiveControlledPluginEngineReader('host-retry');
  try {
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    const seed = vi.fn(async () => offered) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('host-retry', 'studio-retry', seed, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue('host-retry', 'studio-retry')).toBe(true);

    invalidateControlledPluginEnginesCache('host-retry', 'studio-retry');
    expect(hasSettledControlledPluginEngineCatalogue('host-retry', 'studio-retry')).toBe(false);
    const invoke = vi.fn()
      .mockImplementationOnce(async () => { throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }); })
      .mockImplementationOnce(async () => offered) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('host-retry', 'studio-retry', invoke);
    expect(invoke).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - 1);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(hasSettledControlledPluginEngineCatalogue('host-retry', 'studio-retry')).toBe(true);
    expect(getCachedControlledPluginEngines('host-retry', 'studio-retry')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS.at(-1)!);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('retries a controlled locations read that failed after resuming', async () => {
  vi.useFakeTimers();
  setMobileAuthOwner('acct-locations-backoff-retry');
  const release = retainActiveControlledPluginEngineReader('host-loc-retry');
  try {
    const locReply = { locations: [{ agentDeviceId: 'studio', name: 'Studio Mac' }] };
    const seed = vi.fn(async () => locReply) as unknown as RemoteInvoke;
    expect(await loadControlledPluginEngineLocations('host-loc-retry', seed, true)).toEqual([
      { agentDeviceId: 'studio', name: 'Studio Mac' },
    ]);

    invalidateControlledPluginEnginesCache('host-loc-retry');
    const invoke = vi.fn()
      .mockImplementationOnce(async () => { throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' }); })
      .mockImplementationOnce(async () => locReply) as unknown as RemoteInvoke;
    expect(await loadControlledPluginEngineLocations('host-loc-retry', invoke)).toEqual([
      { agentDeviceId: 'studio', name: 'Studio Mac' },
    ]);
    expect(invoke).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(CONTROLLED_CATALOG_FAILURE_BACKOFF_MS[0] - 1);
    expect(invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await loadControlledPluginEngineLocations('host-loc-retry', invoke)).toEqual([
      { agentDeviceId: 'studio', name: 'Studio Mac' },
    ]);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    release();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('keeps a retained source settled unavailable when a locations read omits it', async () => {
  setMobileAuthOwner('settled-absence-owner');
  try {
    const host = 'settled-absence-host';
    const source = 'share:settled-absence';
    const failingInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[REMOTE_AGENT_SHARE_PAUSED] share unavailable'), { code: 'REMOTE_AGENT_SHARE_PAUSED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(host, source, failingInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    const locationsInvoke = vi.fn(async () => ({
      locations: [{ agentDeviceId: 'other', name: 'Other' }],
    })) as unknown as RemoteInvoke;
    await loadControlledPluginEngineLocations(host, locationsInvoke, true);
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    const emptyHost = 'settled-empty-host';
    const emptySource = 'share:settled-empty';
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines(emptyHost, emptySource, emptyInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue(emptyHost, emptySource)).toBe(true);
    await loadControlledPluginEngineLocations(emptyHost, locationsInvoke, true);
    expect(hasSettledControlledPluginEngineCatalogue(emptyHost, emptySource)).toBe(true);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('settles an omitted source unavailable instead of dropping its pending reread', async () => {
  setMobileAuthOwner('omitted-pending-owner');
  try {
    const host = 'omitted-pending-host';
    const source = 'studio';
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    await loadControlledPluginEngines(host, source, vi.fn(async () => offered) as unknown as RemoteInvoke, { force: true });
    expect(getCachedControlledPluginEngines(host, source)).toHaveLength(1);

    let rejectRead!: (error: Error) => void;
    const reread = loadControlledPluginEngines(
      host,
      source,
      vi.fn(() => new Promise<never>((_resolve, reject) => { rejectRead = reject; })) as unknown as RemoteInvoke,
      { force: true, isActive: () => true },
    );
    const locationsInvoke = vi.fn(async () => ({ locations: [{ agentDeviceId: 'other', name: 'Other' }] })) as unknown as RemoteInvoke;
    await loadControlledPluginEngineLocations(host, locationsInvoke, true);

    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
    expect(getCachedControlledPluginEngines(host, source)).toEqual([]);

    rejectRead(Object.assign(new Error('[PRECONDITION_FAILED] source removed'), { code: 'PRECONDITION_FAILED' }));
    await reread;
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('does not let an older locations omission override a newer source read', async () => {
  setMobileAuthOwner('stale-locations-owner');
  try {
    const host = 'stale-locations-host';
    const source = 'studio';
    const offered = [{ ...desktopView, remoteUse: { supported: true, enabled: true } }];
    await loadControlledPluginEngines(host, source, vi.fn(async () => offered) as unknown as RemoteInvoke, { force: true });

    let resolveLocations!: (value: unknown) => void;
    const oldLocations = loadControlledPluginEngineLocations(
      host,
      vi.fn(() => new Promise<unknown>((resolve) => { resolveLocations = resolve; })) as unknown as RemoteInvoke,
      true,
    );
    invalidateControlledPluginEnginesCache(host, source);
    let resolveFresh!: (value: unknown) => void;
    const freshRead = loadControlledPluginEngines(
      host,
      source,
      vi.fn(() => new Promise<unknown>((resolve) => { resolveFresh = resolve; })) as unknown as RemoteInvoke,
      { force: true, isActive: () => true },
    );

    resolveLocations({ locations: [{ agentDeviceId: 'other', name: 'Other' }] });
    await oldLocations;
    resolveFresh([{ ...desktopView, name: 'Recovered Engine', remoteUse: { supported: true, enabled: true } }]);
    await freshRead;

    expect(getCachedControlledPluginEngines(host, source)).toMatchObject([{ name: 'Recovered Engine' }]);
    expect(hasSettledControlledPluginEngineCatalogue(host, source)).toBe(true);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('settles a source catalogue only after a successful read', async () => {
  setMobileAuthOwner('settled-owner');
  try {
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-studio')).toBe(false);
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('settled-host', 'settled-studio', emptyInvoke, { force: true });
    expect(getCachedControlledPluginEngines('settled-host', 'settled-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-studio')).toBe(true);

    const failingInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[DEVICE_LINK_TIMEOUT] slow'), { code: 'DEVICE_LINK_TIMEOUT' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('settled-host', 'settled-other', failingInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-other')).toBe(false);

    invalidateControlledPluginEnginesCache('settled-host', 'settled-studio');
    expect(getCachedControlledPluginEngines('settled-host', 'settled-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('settled-host', 'settled-studio')).toBe(false);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('settles an authoritative controlled-source removal as an empty answer', async () => {
  setMobileAuthOwner('settled-owner');
  try {
    expect(hasSettledControlledPluginEngineCatalogue('removed-host', 'removed-studio')).toBe(false);
    const removedInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[PRECONDITION_FAILED] source removed'), { code: 'PRECONDITION_FAILED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('removed-host', 'removed-studio', removedInvoke, { force: true });
    expect(getCachedControlledPluginEngines('removed-host', 'removed-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('removed-host', 'removed-studio')).toBe(true);

    invalidateControlledPluginEnginesCache('removed-host', 'removed-studio');
    expect(hasSettledControlledPluginEngineCatalogue('removed-host', 'removed-studio')).toBe(false);
  } finally {
    setMobileAuthOwner(null);
  }
});

it.each(['REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_SHARE_REMOVED', 'REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'DEVICE_LINK_ACCESS_REVOKED'])(
  'settles an authoritative %s rejection as an unavailable source',
  async (code) => {
    setMobileAuthOwner('settled-share-owner');
    try {
      const host = `share-${code}-host`;
      const studio = `share-${code}-studio`;
      expect(hasSettledControlledPluginEngineCatalogue(host, studio)).toBe(false);
      const invoke = vi.fn(async () => {
        throw Object.assign(new Error(`[${code}] share unavailable`), { code });
      }) as unknown as RemoteInvoke;
      await loadControlledPluginEngines(host, studio, invoke, { force: true });
      expect(getCachedControlledPluginEngines(host, studio)).toEqual([]);
      expect(hasSettledControlledPluginEngineCatalogue(host, studio)).toBe(true);
    } finally {
      setMobileAuthOwner(null);
    }
  },
);

it('settles an authoritative removal that answers an invalidation', async () => {
  setMobileAuthOwner('settled-owner');
  try {
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('set-then-revoked-host', 'set-then-revoked-studio', emptyInvoke, { force: true });
    expect(hasSettledControlledPluginEngineCatalogue('set-then-revoked-host', 'set-then-revoked-studio')).toBe(true);

    invalidateControlledPluginEnginesCache('set-then-revoked-host', 'set-then-revoked-studio');
    expect(hasSettledControlledPluginEngineCatalogue('set-then-revoked-host', 'set-then-revoked-studio')).toBe(false);

    const revokedInvoke = vi.fn(async () => {
      throw Object.assign(new Error('[PERMISSION_DENIED] source revoked'), { code: 'PERMISSION_DENIED' });
    }) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('set-then-revoked-host', 'set-then-revoked-studio', revokedInvoke, { force: true });

    expect(getCachedControlledPluginEngines('set-then-revoked-host', 'set-then-revoked-studio')).toEqual([]);
    expect(hasSettledControlledPluginEngineCatalogue('set-then-revoked-host', 'set-then-revoked-studio')).toBe(true);
  } finally {
    setMobileAuthOwner(null);
  }
});

it('does not treat an invalidated local catalogue as a settled answer', () => {
  setCachedPluginEngines('settled-local', [], true);
  expect(hasSettledPluginEngineCatalogue('settled-local')).toBe(true);
  invalidatePluginEnginesCache('settled-local');
  expect(hasSettledPluginEngineCatalogue('settled-local')).toBe(false);
});

it('asks every known catalogue for a re-read after the app returns to the foreground', async () => {
  setMobileAuthOwner('resume-owner');
  try {
    setCachedPluginEngines('resume-local', [], true);
    const emptyInvoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await loadControlledPluginEngines('resume-host', 'resume-studio', emptyInvoke, { force: true });
    expect(hasSettledPluginEngineCatalogue('resume-local')).toBe(true);
    expect(hasSettledControlledPluginEngineCatalogue('resume-host', 'resume-studio')).toBe(true);

    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });

    expect(hasSettledPluginEngineCatalogue('resume-local')).toBe(false);
    expect(hasSettledControlledPluginEngineCatalogue('resume-host', 'resume-studio')).toBe(false);


    vi.useFakeTimers();
    try {
      let resolveSlow!: (list: MobilePluginEngine[]) => void;
      const slowInvoke = vi.fn()
        .mockImplementationOnce(() => new Promise<MobilePluginEngine[]>((resolve) => { resolveSlow = resolve; }))
        .mockImplementation(async () => []) as unknown as RemoteInvoke;
      const slowRead = loadControlledPluginEngines('resume-host', 'resume-inflight', slowInvoke, {
        force: true,
        isActive: () => true,
      });
      setMobileAppForegroundForPluginEngines(false);
      setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
      resolveSlow([]);
      await slowRead;
      await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS);
      expect(slowInvoke).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }

    await loadPluginEngines('resume-local', {
      listPluginEngines: async () => [],
      refreshPluginEngines: async () => undefined,
    }, { isActive: () => true });
    expect(hasSettledPluginEngineCatalogue('resume-local')).toBe(true);
  } finally {
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

it('renews exhausted local retries for disk-only catalogues after the app resumes', async () => {
  vi.useFakeTimers();
  const port = {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
    getAllKeys: async () => [],
  };
  installColdStartStorage(port);
  setMobileAuthOwner('acct-resume-disk');
  await activateColdStartScope(getMobileAuthOwner().accountKey, 'official');
  try {
    const deviceId = 'resume-disk-device';
    putColdStartValue('pluginEngines', deviceId, {
      supported: true,
      engines: [{ ...desktopView, remoteUse: { supported: true, enabled: true } }],
    });
    const failing = vi.fn(async () => { throw new Error('[DEVICE_LINK_OFFLINE] offline'); });
    const reader = { listPluginEngines: failing, refreshPluginEngines: async () => {} };
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    expect(failing).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(failing).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(failing).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(failing).toHaveBeenCalledTimes(4);
    expect(hasSettledPluginEngineCatalogue(deviceId)).toBe(false);
    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    expect(failing).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(failing).toHaveBeenCalledTimes(6);
  } finally {
    await activateColdStartScope('', '');
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
    vi.useRealTimers();
  }
});

it('publishes one resume notification for every cached catalogue', async () => {
  setMobileAuthOwner('resume-coalesce-owner');
  vi.useFakeTimers();
  try {
    setCachedPluginEngines('coalesce-a', [], true);
    setCachedPluginEngines('coalesce-b', [], true);
    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
    expect(hasSettledPluginEngineCatalogue('coalesce-a')).toBe(false);
    expect(hasSettledPluginEngineCatalogue('coalesce-b')).toBe(false);

    const readers = {
      listPluginEngines: vi.fn(async () => []),
      refreshPluginEngines: async () => undefined,
    };
    await Promise.all([
      loadPluginEngines('coalesce-a', readers, { isActive: () => true }),
      loadPluginEngines('coalesce-b', readers, { isActive: () => true }),
    ]);
    expect(readers.listPluginEngines).toHaveBeenCalledTimes(2);
    expect(hasSettledPluginEngineCatalogue('coalesce-a')).toBe(true);
    expect(hasSettledPluginEngineCatalogue('coalesce-b')).toBe(true);
  } finally {
    vi.useRealTimers();
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

it('keeps catalogues settled when the app only went inactive', async () => {
  setMobileAuthOwner('inactive-owner');
  try {
    setCachedPluginEngines('inactive-local', [], true);
    expect(hasSettledPluginEngineCatalogue('inactive-local')).toBe(true);

    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true);

    expect(hasSettledPluginEngineCatalogue('inactive-local')).toBe(true);
  } finally {
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

it('retries a resume re-read that failed before the link was back', async () => {
  setMobileAuthOwner('retry-owner');
  vi.useFakeTimers();
  try {
    setCachedPluginEngines('retry-local', [], true);
    setMobileAppForegroundForPluginEngines(false);
    setMobileAppForegroundForPluginEngines(true, { resumedFromBackground: true });
    expect(hasSettledPluginEngineCatalogue('retry-local')).toBe(false);

    const reader = {
      listPluginEngines: vi.fn()
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_OFFLINE] link not ready'))
        .mockResolvedValue([]),
      refreshPluginEngines: async () => undefined,
    };
    await loadPluginEngines('retry-local', reader, { isActive: () => true });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(hasSettledPluginEngineCatalogue('retry-local')).toBe(false);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(2);
    expect(hasSettledPluginEngineCatalogue('retry-local')).toBe(true);
  } finally {
    vi.useRealTimers();
    setMobileAppForegroundForPluginEngines(true);
    setMobileAuthOwner(null);
  }
});

it('retries an active initial local catalogue read after a generation-zero failure', async () => {
  vi.useFakeTimers();
  try {
    setMobileAuthOwner('initial-local-retry-owner');
    const deviceId = 'initial-local-retry';
    const reader = {
      listPluginEngines: vi.fn()
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_OFFLINE] link not ready'))
        .mockResolvedValue([]),
      refreshPluginEngines: async () => undefined,
    };
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(hasSettledPluginEngineCatalogue(deviceId)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(2);
    expect(hasSettledPluginEngineCatalogue(deviceId)).toBe(true);
  } finally {
    vi.useRealTimers();
    setMobileAuthOwner(null);
  }
});

it('re-arms the bounded stale-read retries for a new invalidation', async () => {
  vi.useFakeTimers();
  try {
    setMobileAuthOwner('retry-rearm-owner');
    const deviceId = 'retry-rearm-local';
    const reader = {
      listPluginEngines: vi.fn(async () => { throw new Error('[DEVICE_LINK_OFFLINE] link not ready'); }),
      refreshPluginEngines: async () => undefined,
    };
    invalidatePluginEnginesCache(deviceId);
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    await vi.advanceTimersByTimeAsync(1_500 + 4_000 + 8_000);
    const usedUp = reader.listPluginEngines.mock.calls.length;
    expect(usedUp).toBe(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(usedUp);
    expect(hasSettledPluginEngineCatalogue(deviceId)).toBe(false);

    invalidatePluginEnginesCache(deviceId);
    await loadPluginEngines(deviceId, reader, { isActive: () => true });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(usedUp + 1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(usedUp + 2);
  } finally {
    vi.useRealTimers();
    setMobileAuthOwner(null);
  }
});

it('preserves google-generative-ai hostModelRouting on hybrid Antigravity engines and matches Gemini API models', () => {
  const [engine] = normalizePluginEngines([
    {
      ...desktopView,
      key: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Antigravity',
      standaloneProvider: true,
      accounts: { methods: [{ id: 'oauth-personal', label: 'Google account', kind: 'browser' }] },
      hostModelRouting: { protocols: ['google-generative-ai', 'future-proto'] },
      hostModelRoutingDeclared: true,
      models: [],
    },
  ]);
  expect(engine?.hostModelRouting).toEqual({ protocols: ['google-generative-ai'] });
  expect(isPureHostRoutedPluginEngine(engine!)).toBe(false);
  expect(
    matchingHostRoutedPluginHarnesses(
      [engine!],
      { providerId: 'google-gemini-api', capabilities: { pi: { outboundApi: 'google-generative-ai' } } },
      null,
      { source: 'user', auth: { native: null } },
    ),
  ).toEqual([engine]);
  expect(
    matchingHostRoutedPluginHarnesses(
      [engine!],
      { providerId: 'my-openai', capabilities: { codex: { outboundApi: 'openai-responses' } } },
      null,
      { source: 'user', auth: { native: null } },
    ),
  ).toEqual([]);
});


describe('enterprise BYOK model choices from the task computer', () => {
  const providerId = 'byok-fixture';
  const routeProviderId = 'acp-plugin:mock-engine:droid@byok-fixture';
  const catalog = {
    version: 1 as const,
    routes: ['plugin-only', 'mixed'].map(modelId => ({
      providerId, routeProviderId, modelId, modelName: modelId, engineName: 'Fixture Engine',
      efforts: ['low', 'high', 'max'], defaultEffort: 'high', permissionModes: [{ id: 'ask', displayName: 'Ask' }],
      defaultPermissionMode: 'ask', pluginOwnLogin: true,
    })),
  };

  it('uses only models and efforts confirmed by the computer, with the routed provider kept on selection', () => {
    expect(boundByokPickerEngines('computer', undefined)).toEqual([]);
    const engines = boundByokPickerEngines('computer', catalog);
    expect(engines).toHaveLength(1);
    expect(pluginEngineModelRows(engines[0]!)).toMatchObject([
      { id: 'plugin-only', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
      { id: 'mixed', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    ]);
    expect(resolveNewSessionPluginEngineSelection(engines, {
      providerId: routeProviderId, modelId: 'plugin-only',
    }, null)).toMatchObject({ providerId: routeProviderId, modelId: 'plugin-only', effort: 'high' });
    expect(resolveNewSessionPluginEngineSelection(engines, {
      providerId: routeProviderId, modelId: 'mixed', effort: 'max',
    }, null)).toMatchObject({ providerId: routeProviderId, modelId: 'mixed', effort: 'max' });
  });

  it('keeps a revoked route or effort invalid without substituting an engine default', () => {
    const selection = { providerId: routeProviderId, modelId: 'mixed', effort: 'max' as const };
    expect(resolveNewSessionPluginEngineSelection([], selection, null)).toBeNull();
    const engines = boundByokPickerEngines('computer', {
      ...catalog, routes: catalog.routes.map(route => ({ ...route, efforts: ['high'] })),
    });
    expect(isBoundByokSelectionAvailable(engines[0], 'mixed', 'max')).toBe(false);
    expect(resolveNewSessionPluginEngineSelection(engines, selection, null)).toBeNull();
    expect(resolveNewSessionPluginEngineSelection(engines, {
      ...selection, effort: 'high', deviceId: 'another-computer',
    }, null)).toBeNull();
  });
});
