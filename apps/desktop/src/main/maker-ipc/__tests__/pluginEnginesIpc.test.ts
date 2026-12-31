import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { GOOGLE_GEMINI_MARK_DATA_URL, GOOGLE_GEMINI_PROVIDER_NAME } from '@cindy/maker-shared/branding';
import type { ProviderView } from '@cindy/model-providers';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';
import type { PluginHarness } from '../../cindy-brain/pluginHarnesses.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-engines-ipc-test-'));
const host = vi.hoisted(() => ({
  owner: 'first',
  harnesses: [] as unknown[],
  registryListeners: new Set<() => void>(),
  cachedModels: new Map<string, Array<{
    id: string;
    displayName: string;
    description?: string;
    group?: string;
    efforts?: string[];
    speeds?: string[];
    defaultEffort?: string;
  }>>(),
  modelListeners: new Set<() => void>(),
}));

vi.mock('electron', () => ({ app: { getPath: () => path.join(tmpDir, 'never-used-here') } }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  ownerScopedPath: (name: string) => path.join(tmpDir, host.owner, name),
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({
    list: () => host.harnesses,
    onChange: (listener: () => void) => {
      host.registryListeners.add(listener);
      return () => host.registryListeners.delete(listener);
    },
  }),
  requestPluginHarnessRefresh: () => {},
  readPluginHarnessUsage: () => null,
}));
vi.mock('../../maker-host/pluginEngineModelCache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../maker-host/pluginEngineModelCache.js')>();
  return {
    ...actual,
    getCachedPluginHarnessModels: (key: string) => host.cachedModels.get(key) ?? [],
    onPluginHarnessModelsChanged: (listener: () => void) => {
      host.modelListeners.add(listener);
      return () => host.modelListeners.delete(listener);
    },
  };
});
const remoteAccess = vi.hoisted(() => ({ allowed: new Set<string>() }));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: (providerId: string) => remoteAccess.allowed.has(providerId),
  setRemoteProviderInvocationEnabled: async (providerId: string, enabled: boolean) => {
    if (enabled) remoteAccess.allowed.add(providerId);
    else remoteAccess.allowed.delete(providerId);
  },
}));
vi.mock('@cindy/maker-core', async (importOriginal) => ({
  supportsAcpAutoReview: (await importOriginal<typeof import('@cindy/maker-core')>()).supportsAcpAutoReview,
  ACP_PERMISSION_MODES: [
    { id: 'ask', displayName: 'Ask' },
    { id: 'auto', displayName: 'Auto-review' },
    { id: 'bypassPermissions', displayName: 'Allow all' },
  ],
}));

import {
  onPluginEnginePrefsChanged,
  readPluginEnginePrefs,
  updatePluginEnginePrefs,
} from '../../maker-host/plugin-engine-prefs-store.js';
import {
  PLUGIN_ENGINES_INVOKE,
  parseOfferedPluginEngines,
  type PluginEngineView,
} from '../../../shared/pluginEngines.js';
import {
  isPluginEngineModelTurnedOff,
  isPluginEngineOfferedRemotely,
  isPluginEngineOfferedToGuests,
  pluginEngineRemoteUse,
  setPluginEngineRemoteUse,
} from '../../maker-host/pluginEngineRemoteUse.js';
import { observePluginEngineModelDetails } from '../../maker-host/pluginEngineModelCache.js';
import {
  listPluginEngineViews,
  listPluginEngineViewsForAdmission,
  listPluginEngineViewsWithDetails,
  onPluginEnginesChanged,
  pluginEngineDescriptors,
  pluginEngineModelsOf,
  pluginEngineSettingsOf,
  registerPluginEnginesIpc,
} from '../pluginEnginesIpc.js';

const KEY = '_ns__local__dsh-acp:dsh';
const dsh = (extra: Partial<PluginHarness> = {}): PluginHarness => ({
  key: KEY,
  ghostId: '_ns__local__dsh-acp',
  harnessId: 'dsh',
  name: 'DeepSeek Harness',
  protocol: 'acp',
  availability: { state: 'available', version: '0.2.2' },
  remoteWorkspace: true,
  models: [
    { id: 'deepseek-v4', name: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
    { id: 'deepseek-lite', name: 'DeepSeek Lite' },
  ],
  ...extra,
});

let disposers: Array<() => void> = [];
let caseIndex = 0;

function register(
  harnesses: PluginHarness[] = [dsh()],
  accountProviders?: Parameters<typeof registerPluginEnginesIpc>[0]['accountProviders'],
) {
  host.owner = `account-${caseIndex += 1}`;
  host.harnesses = harnesses;
  const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>();
  const pushes: PluginEngineView[][] = [];
  const remoteChanged = vi.fn();
  const remoteBoundByokChanged = vi.fn();
  let deviceLink = false;
  disposers.push(registerPluginEnginesIpc({
    handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, input?: unknown) => unknown); },
    assertTrusted: () => {},
    broadcast: (_channel, payload) => { pushes.push(payload as PluginEngineView[]); },
    accountProviders: accountProviders ?? { refreshReports: async () => {}, list: () => [], models: () => [], sources: () => null, onChange: () => () => {} },
    notifyRemoteChanged: remoteChanged,
    notifyRemoteBoundByokChanged: remoteBoundByokChanged,
    isDeviceLinkInvoke: () => deviceLink,
    remoteUse: { read: pluginEngineRemoteUse, set: setPluginEngineRemoteUse, onChange: () => () => {} },
    settings: { read: readPluginEnginePrefs, update: updatePluginEnginePrefs, onChange: onPluginEnginePrefsChanged },
    currentOwnerStamp: () => ({ dataOwnerId: host.owner, ownerGeneration: 1 }),
    isCurrentOwner: (stamp) => stamp.dataOwnerId === host.owner && stamp.ownerGeneration === 1,
  }));
  const invoke = (channel: string, input?: unknown) => handlers.get(channel)!({}, input);
  return {
    pushes,
    remoteChanged,
    remoteBoundByokChanged,
    emitRegistryChange: () => {
      for (const listener of [...host.registryListeners]) listener();
    },
    list: () => invoke(PLUGIN_ENGINES_INVOKE.LIST) as PluginEngineView[],
    listFromAnotherDevice: (input?: unknown) => {
      deviceLink = true;
      try { return invoke(PLUGIN_ENGINES_INVOKE.LIST, input) as PluginEngineView[]; } finally { deviceLink = false; }
    },
    set: (input: unknown) => Promise.resolve().then(() => invoke(PLUGIN_ENGINES_INVOKE.SET_PREFS, input)) as Promise<PluginEngineView | null>,
    setFromAnotherDevice: (input: unknown) => {
      deviceLink = true;
      return Promise.resolve().then(() => invoke(PLUGIN_ENGINES_INVOKE.SET_PREFS, input)).finally(() => { deviceLink = false; });
    },
    prefsFile: () => path.join(tmpDir, host.owner, 'plugin-engine-prefs.json'),
  };
}

afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers = [];
  remoteAccess.allowed.clear();
  host.cachedModels.clear();
  host.modelListeners.clear();
  host.registryListeners.clear();
});
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('plugin engines with the settings from Settings → Model providers', () => {
  it('publishes model details locally and removes them when the ACP endpoint ends', () => {
    const ipc = register();
    const catalogueChanged = vi.fn();
    disposers.push(onPluginEnginesChanged(catalogueChanged));
    const report = observePluginEngineModelDetails(`acp-plugin:${KEY}`);
    expect(ipc.list()[0]?.reportedModelDetails).toBeUndefined();
    const data = { modelId: 'deepseek-v4', imageInput: false, contextWindow: 64000 };
    report(data);
    expect(ipc.pushes.at(-1)?.[0]?.reportedModelDetails).toEqual([data]);
    expect(ipc.list()[0]?.reportedModelDetails).toEqual([data]);
    expect(listPluginEngineViews()[0]?.reportedModelDetails).toBeUndefined();
    expect(listPluginEngineViewsWithDetails()[0]?.reportedModelDetails).toEqual([data]);
    expect(ipc.listFromAnotherDevice()[0]?.reportedModelDetails).toBeUndefined();
    report(undefined);
    expect(ipc.list()[0]?.reportedModelDetails).toBeUndefined();
    expect(listPluginEngineViewsWithDetails()[0]?.reportedModelDetails).toBeUndefined();
    expect(ipc.pushes.at(-1)?.[0]?.reportedModelDetails).toBeUndefined();
    expect(catalogueChanged).not.toHaveBeenCalled();
  });

  it('lists an engine exactly as its plugin declares it until the user changes something', () => {
    const ipc = register();
    const unchanged: PluginEngineView = {
      key: KEY,
      providerId: `acp-plugin:${KEY}`,
      ghostId: '_ns__local__dsh-acp',
      harnessId: 'dsh',
      name: 'DeepSeek Harness',
      availability: { state: 'available', version: '0.2.2' },
      models: [
        { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'deepseek-lite', displayName: 'DeepSeek Lite' },
      ],
      permissionModes: [
        { id: 'ask', displayName: 'Ask' },
        { id: 'auto', displayName: 'Auto-review' },
        { id: 'bypassPermissions', displayName: 'Allow all' },
      ],
      defaultPermissionMode: 'ask',
      remoteUse: { supported: true, enabled: false, shareSupported: false },
    };
    expect(JSON.stringify(ipc.list())).toBe(JSON.stringify([unchanged]));
    expect(JSON.stringify(ipc.listFromAnotherDevice())).toBe(JSON.stringify([unchanged]));
    expect(fs.existsSync(ipc.prefsFile())).toBe(false);
  });

  it('includes Cindy auto permission mode for engines whose declared modes omit auto', () => {
    const ipc = register([dsh({ modes: ['default', 'plan'], defaultMode: 'default' })]);
    expect(ipc.list()[0]?.permissionModes.map((m) => m.id)).toEqual(['default', 'auto', 'plan', 'bypassPermissions']);
    expect(ipc.list()[0]?.defaultPermissionMode).toBe('default');

    const withAuto = register([dsh({ modes: ['default', 'auto', 'acceptEdits', 'plan'], defaultMode: 'default' })]);
    expect(withAuto.list()[0]?.permissionModes.map((m) => m.id)).toEqual([
      'default', 'auto', 'acceptEdits', 'plan', 'bypassPermissions',
    ]);
  });

  it('omits Cindy auto-review for a plan-capable engine without a compatible mode', () => {
    const ipc = register([dsh({ modes: ['acceptEdits', 'plan'] })]);
    expect(ipc.list()[0]?.permissionModes.map((m) => m.id)).toEqual(['acceptEdits', 'plan', 'bypassPermissions']);
  });

  it('leaves artwork out of remote model-only replies without changing the picker catalog', () => {
    const iconDataUrl = 'data:image/png;base64,AA==';
    const ipc = register([dsh({ iconDataUrl })]);
    const [picker] = ipc.listFromAnotherDevice();
    expect(picker).toHaveProperty('iconDataUrl', iconDataUrl);
    const { iconDataUrl: _icon, ...metadata } = picker!;
    expect(ipc.listFromAnotherDevice({ includeIcons: false })).toStrictEqual([metadata]);
    expect(ipc.listFromAnotherDevice()).toStrictEqual([picker]);
  });

  it('waits for remote model refresh by default and only serves stale models when requested', async () => {
    const refresh = Promise.withResolvers<void>();
    let models: Array<{ id: string; displayName: string; efforts?: ('high' | 'low' | 'max' | 'medium' | 'minimal' | 'xhigh')[] }> = [
      { id: 'retired', displayName: 'Retired model', efforts: ['high'] },
    ];
    host.harnesses = [dsh({ models: [], accounts: { methods: [{ id: 'api-key', label: 'API key', kind: 'secret' }] } })];
    const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>();
    disposers.push(registerPluginEnginesIpc({
      handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, input?: unknown) => unknown); },
      assertTrusted: () => {},
      broadcast: () => {},
      isDeviceLinkInvoke: () => true,
      remoteUse: { read: pluginEngineRemoteUse, set: setPluginEngineRemoteUse, onChange: () => () => {} },
      settings: { read: readPluginEnginePrefs, update: updatePluginEnginePrefs, onChange: onPluginEnginePrefsChanged },
      accountProviders: {
        refreshReports: async () => {},
        list: () => [],
        models: (_providerId, pending, options) => {
          if (!options?.allowStale) pending?.push(refresh.promise);
          return models;
        },
        sources: () => null,
        onChange: () => () => {},
      },
      currentOwnerStamp: () => ({ dataOwnerId: host.owner, ownerGeneration: 1 }),
      isCurrentOwner: (stamp) => stamp.dataOwnerId === host.owner && stamp.ownerGeneration === 1,
    }));
    const list = handlers.get(PLUGIN_ENGINES_INVOKE.LIST)!;
    const stale = list({}, { includeIcons: false, staleWhileRevalidate: true }) as PluginEngineView[];
    expect(stale[0]?.models.map((model) => model.id)).toEqual(['retired']);

    const fresh = list({}, { includeIcons: false }) as Promise<PluginEngineView[]>;
    models = [];
    refresh.resolve();
    const updated = await fresh;
    expect(updated[0]?.models).toEqual([]);
  });

  it('persists and restores a per-model reasoning default and refuses invalid or stale choices', async () => {
    const ipc = register();
    const ownerStamp = { dataOwnerId: host.owner, ownerGeneration: 1 };
    const patch = { key: KEY, ownerStamp, modelEffort: { id: 'deepseek-v4', effort: 'low' } };
    await expect(ipc.set({ ...patch, modelEffort: { ...patch.modelEffort, effort: 'max' } })).rejects.toThrow('INVALID_PARAMS');
    await expect(ipc.set({ ...patch, ownerStamp: { ...ownerStamp, ownerGeneration: 0 } })).rejects.toThrow('PERMISSION_DENIED');
    await ipc.set(patch);
    expect(ipc.list()[0]).toMatchObject({ modelEfforts: { 'deepseek-v4': 'low' }, models: [{ defaultEffort: 'low', declaredDefaultEffort: 'high' }, { id: 'deepseek-lite' }] });
    expect(JSON.parse(fs.readFileSync(ipc.prefsFile(), 'utf8')).engines[KEY]).toEqual({ modelEfforts: { 'deepseek-v4': 'low' } });
    const remote = ipc.listFromAnotherDevice()[0];
    expect(remote).not.toHaveProperty('modelEfforts');
    expect(remote?.models[0]).toMatchObject({ defaultEffort: 'low', declaredDefaultEffort: 'high' });
    const other = await ipc.set({ ...patch, modelEffort: { id: 'deepseek-v4', effort: null } });
    expect(other).not.toHaveProperty('modelEfforts');
    expect(other?.models[0]?.defaultEffort).toBe('high');
    expect(other?.models[0]).not.toHaveProperty('declaredDefaultEffort');
    expect(readPluginEnginePrefs(KEY)).toEqual({});
  });

  it('shows the user’s name, hides, turns off models and suspends for every reader of this computer’s list', async () => {
    const ipc = register();
    await ipc.set({ key: KEY, name: '  Work DeepSeek  ' });
    await ipc.set({ key: KEY, hidden: true });
    const afterModelOff = await ipc.set({ key: KEY, models: { ids: ['deepseek-lite'], disabled: true } });

    const [engine] = ipc.list();
    expect(engine).toMatchObject({ name: 'Work DeepSeek', declaredName: 'DeepSeek Harness', hidden: true });
    expect(engine!.models.map((model) => model.id)).toEqual(['deepseek-v4']);
    expect(engine!.disabledModels).toEqual([{ id: 'deepseek-lite', displayName: 'DeepSeek Lite' }]);
    expect(engine!.availability.state).toBe('available');
    expect(afterModelOff).toEqual(engine);
    expect(ipc.pushes).toHaveLength(3);
    expect(ipc.pushes.at(-1)).toEqual([engine]);
    expect(pluginEngineDescriptors()).toEqual([{
      providerId: `acp-plugin:${KEY}`,
      name: 'Work DeepSeek',
      available: true,
      models: [
        { id: 'deepseek-v4', label: 'DeepSeek-V4-Pro', efforts: ['low', 'high'] },
      ],
    }]);

    await ipc.set({ key: KEY, suspended: true });
    expect(ipc.list()[0]).toMatchObject({ suspended: true, availability: { state: 'unavailable', reason: 'suspended' } });
    expect(pluginEngineDescriptors()[0]!.available).toBe(false);
    expect(pluginEngineSettingsOf({ key: KEY })).toEqual({
      name: 'Work DeepSeek', hidden: true, suspended: true, disabledModels: ['deepseek-lite'],
    });
  });

  it('ignores stale hidden/suspended prefs and omits pure host-routed harnesses from standalone descriptors', async () => {
    const grok: PluginHarness = {
      key: 'grok-acp:grok',
      ghostId: 'grok-acp',
      harnessId: 'grok',
      name: 'Grok Harness',
      protocol: 'acp',
      availability: { state: 'available' },
      hostModelRouting: { protocols: ['openai-responses'] },
      hostModelRoutingDeclared: true,
    };
    const ipc = register([dsh(), grok]);
    await ipc.set({ key: 'grok-acp:grok', hidden: true, suspended: true });
    const grokView = ipc.list().find((item) => item.key === 'grok-acp:grok');
    expect(grokView).toMatchObject({
      availability: { state: 'available' },
      hostModelRouting: { protocols: ['openai-responses'] },
      hostModelRoutingDeclared: true,
    });
    expect(grokView).not.toHaveProperty('hidden');
    expect(grokView).not.toHaveProperty('suspended');
    expect(pluginEngineDescriptors().map((item) => item.providerId)).toEqual([`acp-plugin:${KEY}`]);
  });

  it('advertises concrete host routes only for eligible local models', () => {
    const engine: PluginHarness = {
      key: 'grok-acp:grok',
      ghostId: 'grok-acp',
      harnessId: 'grok',
      name: 'Grok Harness',
      protocol: 'acp',
      availability: { state: 'available' },
      hostModelRouting: { protocols: ['openai-responses'] },
    };
    register([engine, {
      ...engine, key: 'other:other', ghostId: 'other', harnessId: 'other',
      hostModelRouting: { protocols: ['anthropic-messages'] },
    }, dsh()]);
    const models = ['xai/grok-4', 'xai/grok-disabled'].map(id => ({
      id, name: id, status: 'active' as const, contextWindow: 128000,
      piApi: 'openai-responses' as const, efforts: ['high' as const], defaultEffort: 'high' as const,
    }));
    expect(pluginEngineDescriptors(undefined, {
      providers: [{
        id: 'xai', name: 'xAI', source: 'builtin', connected: true, agents: ['pi'],
        auth: { method: 'oauth', native: 'xai' },
        routing: { pi: { upstream: 'https://api.x.ai/v1', wireProtocol: 'openai-responses', authStrategy: 'oauth-passthrough' } },
        models: { pi: models },
      }],
      access: { disabledModels: { 'xai:grok-disabled': true } },
    })).toEqual([
      expect.objectContaining({ providerId: `acp-plugin:${KEY}`, models: expect.arrayContaining([expect.objectContaining({ id: 'default' })]) }),
      {
        providerId: 'acp-plugin:grok-acp:grok@xai', name: 'Grok Harness', available: true,
        models: [{ id: 'xai/grok-4', label: 'xai/grok-4', efforts: ['high'], defaultEffort: 'high' }],
      },
    ]);
  });

  it('lists the custom provider route alongside the same engine’s subscription catalog', () => {
    const key = 'antigravity:agy';
    register([dsh({
      key, ghostId: 'antigravity', harnessId: 'agy', name: 'Google Gemini',
      hostModelRouting: { protocols: ['google-generative-ai'] },
    })]);
    const provider: ProviderView = {
      id: 'custom-gemini', name: 'Custom Gemini', source: 'user', connected: true, agents: ['pi'],
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://fixture.invalid', wireProtocol: 'google-generative-ai', authStrategy: 'api-key-header' } },
      models: { pi: ['neon', 'hidden'].map(id => ({
        id, name: id, piApi: 'google-generative-ai', contextWindow: 128000, efforts: [], defaultEffort: null,
      })) },
    };
    const engines = pluginEngineDescriptors();
    expect(engines.map(engine => engine.providerId)).toEqual([`acp-plugin:${key}`]);
    expect(pluginEngineDescriptors(undefined, {
      providers: [provider],
      visibilityOverride: (_agent, _providerId, modelId) => modelId === 'hidden' ? false : undefined,
    })).toEqual([
      ...engines,
      expect.objectContaining({
        providerId: `acp-plugin:${key}@custom-gemini`,
        models: [expect.objectContaining({ id: 'neon' })],
      }),
    ]);
  });

  it('keeps the default unavailable when all listed models are turned off', async () => {
    const ipc = register([dsh({ hostModelRouting: { protocols: ['openai-responses'] }, hostModelRoutingDeclared: true })]);
    await ipc.set({ key: KEY, models: { ids: ['deepseek-v4', 'deepseek-lite'], disabled: true } });
    expect(ipc.list()[0]).toMatchObject({ models: [], defaultModelAllowed: false });
    expect(ipc.listFromAnotherDevice()[0]).toMatchObject({ models: [], standaloneProvider: true });
    expect(ipc.listFromAnotherDevice()[0]).not.toHaveProperty('disabledModels');
    expect(pluginEngineDescriptors()[0]).toMatchObject({ available: false, models: [] });
    expect(isPluginEngineModelTurnedOff(ipc.list()[0]!.providerId, 'default')).toBe(true);
    await ipc.set({ key: KEY, models: { ids: ['deepseek-v4', 'deepseek-lite'], disabled: false } });
    expect(ipc.list()[0]).not.toHaveProperty('defaultModelAllowed');
  });

  it('gives a phone or another computer the engine as offered, without this computer’s settings details', async () => {
    const ipc = register([dsh({ hostToolsOnly: true })]);
    await ipc.set({ key: KEY, name: 'Work DeepSeek', hidden: true, models: { ids: ['deepseek-lite'], disabled: true } });
    const [remote] = ipc.listFromAnotherDevice();
    expect(remote).toMatchObject({ name: 'Work DeepSeek', hidden: true, hostToolsOnly: true });
    expect(remote!.models.map((model) => model.id)).toEqual(['deepseek-v4']);
    expect(remote).not.toHaveProperty('declaredName');
    expect(remote).not.toHaveProperty('disabledModels');

    const offered = (view: PluginEngineView) => parseOfferedPluginEngines([
      { ...view, remoteUse: { supported: true, enabled: true } },
    ]);
    expect(offered(remote!)).toHaveLength(1);
    expect(offered(remote!)[0]).not.toHaveProperty('hidden');

    await ipc.set({ key: KEY, suspended: true });
    const [suspended] = ipc.listFromAnotherDevice();
    expect(suspended!.availability.state).toBe('unavailable');
    expect(offered(suspended!)).toEqual([]);
  });

  it('stops serving other computers and shared friends while turned off, and serves them again as before once turned on', async () => {
    const providerId = `acp-plugin:${KEY}`;
    const ipc = register([dsh({ guestWorkspace: true })]);
    await setPluginEngineRemoteUse(KEY, true);
    expect([isPluginEngineOfferedRemotely(providerId), isPluginEngineOfferedToGuests(providerId)]).toEqual([true, true]);

    await ipc.set({ key: KEY, hidden: true });
    expect([isPluginEngineOfferedRemotely(providerId), isPluginEngineOfferedToGuests(providerId)]).toEqual([true, true]);

    await ipc.set({ key: KEY, suspended: true });
    expect([isPluginEngineOfferedRemotely(providerId), isPluginEngineOfferedToGuests(providerId)]).toEqual([false, false]);
    expect(ipc.list()[0]!.remoteUse).toEqual({ supported: true, enabled: true, shareSupported: true });

    await ipc.set({ key: KEY, suspended: false });
    expect([isPluginEngineOfferedRemotely(providerId), isPluginEngineOfferedToGuests(providerId)]).toEqual([true, true]);

    await ipc.set({ key: KEY, models: { ids: ['deepseek-lite'], disabled: true } });
    expect(['deepseek-lite', 'deepseek-v4', 'default'].map((model) => isPluginEngineModelTurnedOff(providerId, model)))
      .toEqual([true, false, true]);
    expect(isPluginEngineModelTurnedOff('anthropic', 'deepseek-lite')).toBe(false);
  });

  it('refuses a change from another device, a malformed request, an unlisted model and a missing engine', async () => {
    const ipc = register();
    await expect(ipc.set({ key: KEY, name: 'Stale', ownerStamp: { dataOwnerId: host.owner, ownerGeneration: 0 } }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(ipc.setFromAnotherDevice({ key: KEY, suspended: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    for (const malformed of [
      null,
      { key: KEY },
      { key: KEY, suspended: 'yes' },
      { key: KEY, name: '' },
      { key: KEY, name: 'x'.repeat(65) },
      { key: KEY, models: { ids: [], disabled: true } },
      { key: KEY, models: { ids: ['deepseek-lite'] } },
      { key: KEY, hidden: true, providerId: 'anthropic' },
      { key: 'x'.repeat(201), hidden: true },
    ]) {
      await expect(ipc.set(malformed), JSON.stringify(malformed)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    await expect(ipc.set({ key: KEY, models: { ids: ['not-listed'], disabled: true } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(ipc.set({ key: 'gone-plugin:engine', hidden: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fs.existsSync(ipc.prefsFile())).toBe(false);
    expect(ipc.pushes).toEqual([]);
    expect(ipc.list()[0]).not.toHaveProperty('suspended');
  });

  it('stores only what was changed, and going back to the default removes it, also after the plugin is gone', async () => {
    const ipc = register();
    await ipc.set({ key: KEY, name: 'Work DeepSeek', suspended: true, models: { ids: ['deepseek-lite'], disabled: true } });
    expect(JSON.parse(fs.readFileSync(ipc.prefsFile(), 'utf8'))).toEqual({
      engines: { [KEY]: { name: 'Work DeepSeek', suspended: true, disabledModels: ['deepseek-lite'] } },
    });
    await ipc.set({ key: KEY, name: 'DeepSeek Harness' });
    await ipc.set({ key: KEY, models: { ids: ['deepseek-lite'], disabled: false } });
    expect(JSON.parse(fs.readFileSync(ipc.prefsFile(), 'utf8'))).toEqual({ engines: { [KEY]: { suspended: true } } });
    expect(ipc.list()[0]).not.toHaveProperty('declaredName');

    host.harnesses = [];
    await expect(ipc.set({ key: KEY, hidden: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(ipc.set({ key: KEY, suspended: false })).resolves.toBeNull();
    expect(fs.existsSync(ipc.prefsFile())).toBe(false);

    host.harnesses = [dsh()];
    expect(ipc.list()[0]).toMatchObject({ name: 'DeepSeek Harness', availability: { state: 'available' } });
    expect(ipc.list()[0]).not.toHaveProperty('declaredName');
  });

  it('notifies remote controllers only when remote-visible plugin engine views change', async () => {
    const ipc = register();
    expect(ipc.remoteChanged).not.toHaveBeenCalled();

    const reportDetails = observePluginEngineModelDetails(`acp-plugin:${KEY}`);
    reportDetails({
      modelId: 'deepseek-v4',
      imageInput: true,
      contextWindow: 128_000,
    });
    expect(ipc.remoteChanged).not.toHaveBeenCalled();
    reportDetails(undefined);
    expect(ipc.remoteChanged).not.toHaveBeenCalled();

    await ipc.set({ key: KEY, models: { ids: ['deepseek-lite'], disabled: true } });
    expect(ipc.remoteChanged).toHaveBeenCalledTimes(1);

    await ipc.set({ key: KEY, models: { ids: ['deepseek-lite'], disabled: true } });
    expect(ipc.remoteChanged).toHaveBeenCalledTimes(1);

    await ipc.set({ key: KEY, suspended: true });
    expect(ipc.remoteChanged).toHaveBeenCalledTimes(2);
  });

  it('preserves cached defaultEffort in cache-fallback views and per-model effort overrides', async () => {
    host.cachedModels.set(KEY, [
      { id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'deepseek-legacy', displayName: 'DeepSeek Legacy', efforts: ['low', 'high'] },
      { id: 'deepseek-bad-default', displayName: 'DeepSeek Bad Default', efforts: ['low', 'high'], defaultEffort: 'max' },
    ]);
    const harness = dsh({ models: undefined });
    const ipc = register([harness]);

    const expectedModels = [
      { id: 'deepseek-v4', displayName: 'DeepSeek V4', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      { id: 'deepseek-legacy', displayName: 'DeepSeek Legacy', efforts: ['low', 'high'] },
      { id: 'deepseek-bad-default', displayName: 'DeepSeek Bad Default', efforts: ['low', 'high'] },
    ];
    expect(pluginEngineModelsOf(harness)).toEqual(expectedModels);
    expect(ipc.list()[0]?.models).toEqual(expectedModels);
    expect(ipc.listFromAnotherDevice()[0]?.models).toEqual(expectedModels);

    const ownerStamp = { dataOwnerId: host.owner, ownerGeneration: 1 };
    await ipc.set({ key: KEY, ownerStamp, modelEffort: { id: 'deepseek-v4', effort: 'low' } });
    expect(ipc.list()[0]?.models[0]).toEqual({
      id: 'deepseek-v4',
      displayName: 'DeepSeek V4',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'low',
      declaredDefaultEffort: 'high',
    });

    const reset = await ipc.set({ key: KEY, ownerStamp, modelEffort: { id: 'deepseek-v4', effort: null } });
    expect(reset?.models[0]).toEqual({
      id: 'deepseek-v4',
      displayName: 'DeepSeek V4',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
    });
    expect(reset?.models[0]).not.toHaveProperty('declaredDefaultEffort');
  });

  it('publishes declared speeds, fills undeclared ones from the last session and checks them at start', () => {
    host.cachedModels.set(KEY, [
      { id: 'declared', displayName: 'Declared', speeds: ['standard', 'fast'] },
      { id: 'learned', displayName: 'Learned', speeds: ['standard', 'fast'] },
      { id: 'withdrawn', displayName: 'Withdrawn', speeds: ['standard', 'fast'] },
    ]);
    const harness = dsh({
      models: [
        { id: 'declared', name: 'Declared', speeds: ['standard', 'ultrafast'] },
        { id: 'learned', name: 'Learned' },
        { id: 'plain', name: 'Plain' },
        { id: 'withdrawn', name: 'Withdrawn', speeds: ['standard'] },
      ],
    });
    const ipc = register([harness]);
    const expected = [
      { id: 'declared', displayName: 'Declared', speeds: ['standard', 'ultrafast'] },
      { id: 'learned', displayName: 'Learned', speeds: ['standard', 'fast'] },
      { id: 'plain', displayName: 'Plain' },
      { id: 'withdrawn', displayName: 'Withdrawn' },
    ];
    expect(ipc.list()[0]?.models).toEqual(expected);
    expect(ipc.listFromAnotherDevice()[0]?.models).toEqual(expected);
  });

  it('merges live-discovered cached efforts and defaultEffort onto published models that omit efforts without overriding published declarations', async () => {
    host.cachedModels.set(KEY, [
      { id: 'deepseek-v4', displayName: 'Cached V4', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'low' },
      { id: 'deepseek-lite', displayName: 'Cached Lite', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'deepseek-no-default', displayName: 'Cached No Default', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'cache-only-model', displayName: 'Cache Only', efforts: ['low', 'high'], defaultEffort: 'high' },
    ]);
    const harness = dsh({
      models: [
        { id: 'deepseek-v4', name: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'deepseek-no-default', name: 'DeepSeek No Default', efforts: ['low', 'high'] },
        { id: 'deepseek-lite', name: 'DeepSeek Lite' },
      ],
    });
    const ipc = register([harness]);

    expect(ipc.list()[0]?.models).toEqual([
      { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'deepseek-no-default', displayName: 'DeepSeek No Default', efforts: ['low', 'high'] },
      { id: 'deepseek-lite', displayName: 'DeepSeek Lite', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);

    const ownerStamp = { dataOwnerId: host.owner, ownerGeneration: 1 };
    await ipc.set({ key: KEY, ownerStamp, modelEffort: { id: 'deepseek-lite', effort: 'high' } });
    expect(ipc.list()[0]?.models[2]).toEqual({
      id: 'deepseek-lite',
      displayName: 'DeepSeek Lite',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      declaredDefaultEffort: 'medium',
    });

    host.cachedModels.set(KEY, [
      { id: 'deepseek-lite', displayName: 'Cached Lite' },
    ]);
    for (const listener of host.modelListeners) listener();
    expect(ipc.pushes.at(-1)?.[0]?.models[2]).toEqual({
      id: 'deepseek-lite',
      displayName: 'DeepSeek Lite',
    });
  });
});

describe('plugin engines with accounts', () => {
  it('lists a provider taken out of an engine on its own, closed to other computers, and reads a task account usage', async () => {
    host.owner = `account-${caseIndex += 1}`;
    host.harnesses = [dsh({ accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } })];
    const handlers = new Map<string, (event: unknown, ...input: unknown[]) => unknown>();
    const readTaskUsage = vi.fn(async () => ({ updatedAt: 1, balances: [{ currency: 'CNY', amount: '1.00' }] }));
    let deviceLink = false;
    disposers.push(registerPluginEnginesIpc({
      handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, ...input: unknown[]) => unknown); },
      assertTrusted: () => {},
      broadcast: () => {},
      isDeviceLinkInvoke: () => deviceLink,
      remoteUse: { read: pluginEngineRemoteUse, set: setPluginEngineRemoteUse, onChange: () => () => {} },
      settings: { read: readPluginEnginePrefs, update: updatePluginEnginePrefs, onChange: onPluginEnginePrefsChanged },
      accountProviders: { refreshReports: async () => {}, list: () => [{ suffix: 'ab12cd34', identity: 'b@example.com' }], models: () => [], sources: () => null, onChange: () => () => {} },
      readTaskUsage,
      currentOwnerStamp: () => ({ dataOwnerId: host.owner, ownerGeneration: 1 }),
      isCurrentOwner: (stamp) => stamp.dataOwnerId === host.owner && stamp.ownerGeneration === 1,
    }));
    await setPluginEngineRemoteUse(KEY, true);
    const list = () => handlers.get(PLUGIN_ENGINES_INVOKE.LIST)!({}) as PluginEngineView[];
    const [engine, separate] = list();
    expect(engine).toMatchObject({ key: KEY, remoteUse: { enabled: true } });
    expect(engine).not.toHaveProperty('accountProviderOf');
    expect(separate).toMatchObject({
      key: `${KEY}~ab12cd34`, providerId: `acp-plugin:${KEY}~ab12cd34`, name: 'DeepSeek Harness · b@example.com',
      accountProviderOf: KEY, remoteUse: { supported: false, enabled: false }, models: engine!.models,
    });
    expect(isPluginEngineOfferedRemotely(separate!.providerId)).toBe(false);

    await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: `${KEY}~ab12cd34`, name: 'Work key' });
    expect(list().map(view => view.name)).toEqual(['DeepSeek Harness', 'Work key']);

    await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: KEY, models: { ids: ['deepseek-lite'], disabled: true } });
    await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: `${KEY}~ab12cd34`, models: { ids: ['deepseek-v4'], disabled: true } });
    let [base, own] = list();
    expect(base!.models.map(model => model.id)).toEqual(['deepseek-v4']);
    expect(own!.models.map(model => model.id)).toEqual(['deepseek-lite']);
    expect(own).toMatchObject({ defaultModelAllowed: false, disabledModels: [{ id: 'deepseek-v4' }] });
    await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: `${KEY}~ab12cd34`, suspended: true });
    [base, own] = list();
    expect(base!.availability.state).toBe('available');
    expect(own).toMatchObject({ suspended: true, availability: { state: 'unavailable', reason: 'suspended' } });

    const usage = handlers.get(PLUGIN_ENGINES_INVOKE.USAGE)!;
    await usage({}, KEY, { sessionId: 's1' });
    expect(readTaskUsage).toHaveBeenLastCalledWith(KEY, 's1', { fallbackToOriginal: false });
    deviceLink = true;
    await usage({}, KEY, { sessionId: 's1' });
    expect(readTaskUsage).toHaveBeenLastCalledWith(KEY, 's1', { fallbackToOriginal: true });
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'desk', channel: PLUGIN_ENGINES_INVOKE.USAGE },
      () => usage({}, KEY, { sessionId: 's1', hosted: true, controllerDeviceId: 'other', hostedForDeviceId: 'other' }));
    expect(readTaskUsage).toHaveBeenLastCalledWith(KEY, hostSessionIdFor('desk', 's1'), { fallbackToOriginal: true });
    deviceLink = false;
    await usage({}, KEY, { sessionId: 's1', hosted: true, hostedForDeviceId: 'desk' });
    expect(readTaskUsage).toHaveBeenLastCalledWith(KEY, hostSessionIdFor('desk', 's1'), { fallbackToOriginal: false });
    expect(await usage({}, KEY, { sessionId: 's1', hosted: true })).toBeNull();
    expect(await usage({}, KEY, { sessionId: 's1', hosted: true, hostedForDeviceId: 'share:other' })).toBeNull();
    expect(await usage({}, KEY)).toBeNull();
    expect(readTaskUsage).toHaveBeenCalledTimes(4);
  });

  it('refreshes dynamic and declared remote catalogs concurrently before admission', async () => {
    vi.useFakeTimers();
    try {
      const accounts: PluginHarness['accounts'] = { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] };
      let dynamicReady = false;
      let declaredReady = false;
      const ipc = register([dsh({ accounts }), dsh({ key: 'fixture:dynamic', accounts, models: [] })], {
        list: () => [],
        models: (_id, pending) => {
          if (!dynamicReady) pending?.push(new Promise<void>(resolve => setTimeout(() => {
            dynamicReady = true;
            resolve();
          }, 1_200)));
          return dynamicReady ? [{ id: 'extra', displayName: 'Extra' }] : [];
        },
        sources: () => [declaredReady ? { admissible: true, supportedModelIds: new Set(['neon']) } : { needsModelRefresh: true }],
        refreshReports: async () => {
          await new Promise<void>(resolve => setTimeout(resolve, 1_200));
          declaredReady = true;
        },
        onChange: () => () => {},
      });
      remoteAccess.allowed.add('acp-plugin:' + KEY);
      remoteAccess.allowed.add('acp-plugin:fixture:dynamic');
      const listed = vi.fn();
      void Promise.resolve(ipc.listFromAnotherDevice({ includeIcons: false })).then(listed);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(listed).toHaveBeenCalledOnce();
      const views: PluginEngineView[] = listed.mock.calls[0]![0];
      expect(views[0]?.models.map(model => model.id)).toContain('neon');
      expect(views[1]?.models.map(model => model.id)).toEqual(['extra']);
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });

  it('keeps the remote catalog available when independent account reports share one deadline', async () => {
    vi.useFakeTimers();
    try {
      const keys = ['fixture:first', 'fixture:second', 'fixture:slow'];
      const ready = new Set<string>();
      const ipc = register(keys.map(key => dsh({
        key, accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] },
      })), {
        list: () => [],
        models: () => [],
        sources: id => [ready.has(id) ? { admissible: true, supportedModelIds: new Set(['neon']) } : { needsModelRefresh: true }],
        refreshReports: async id => {
          await new Promise<void>(resolve => setTimeout(resolve, id.endsWith(':slow') ? 3_000 : 1_200));
          ready.add(id);
        },
        onChange: () => () => {},
      });
      for (const key of keys) remoteAccess.allowed.add('acp-plugin:' + key);
      const listed = vi.fn();
      void Promise.resolve(ipc.listFromAnotherDevice()).then(listed);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(listed).toHaveBeenCalledOnce();
      const views: PluginEngineView[] = listed.mock.calls[0]![0];
      expect(views.map(view => view.models.some(model => model.id === 'neon'))).toEqual([true, true, false]);
      expect(views[2]?.models.map(model => model.id)).toContain('deepseek-v4');
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });

  it.each(['remote', 'disable', 'withdrawn', 'owner'])('revalidates expired reports for %s', async mode => {
    const provider = 'acp-plugin:' + KEY;
    const models = new Set(['neon']);
    let stale = true;
    const refreshReports = vi.fn(async () => {
      stale = false;
      if (mode === 'withdrawn') models.clear();
      if (mode === 'owner') host.owner += '-changed';
    });
    const ipc = register([dsh({ accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] } })], {
      list: () => [],
      models: () => [],
      sources: () => [stale ? { admissible: true, needsModelRefresh: true } : { admissible: true, supportedModelIds: models }],
      refreshReports,
      onChange: () => () => {},
    });
    await ipc.listFromAnotherDevice();
    expect(refreshReports).not.toHaveBeenCalled();
    if (mode === 'remote') {
      remoteAccess.allowed.add(provider);
      const views = await ipc.listFromAnotherDevice({ includeIcons: false });
      expect(views[0]?.models.map(model => model.id)).toContain('neon');
      await ipc.listFromAnotherDevice();
    } else {
      const request = ipc.set({ key: KEY, models: { ids: ['neon'], disabled: true } });
      if (mode === 'disable') await request;
      else await expect(request).rejects.toThrow(mode === 'owner' ? /account changed/ : /Unknown plugin engine model/);
      expect(isPluginEngineModelTurnedOff(provider, 'neon')).toBe(mode === 'disable');
    }
    expect(refreshReports).toHaveBeenCalledExactlyOnceWith(provider);
  });

  it('refreshes expired account reports in listPluginEngineViewsForAdmission even when declared models have efforts', async () => {
    const key = 'fixture:agy';
    const baseProvider = 'acp-plugin:' + key;
    const separateProvider = `${baseProvider}~ab12cd34`;
    const stale = new Set([baseProvider, separateProvider]);
    const refreshReports = vi.fn(async (id: string) => {
      stale.delete(id);
    });
    register([dsh({
      key,
      ghostId: 'fixture',
      harnessId: 'agy',
      models: [{ id: 'hydrogen', name: 'Hydrogen', efforts: ['low', 'high'], defaultEffort: 'high' }],
      accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] },
    })], {
      list: () => [{ suffix: 'ab12cd34' }],
      models: () => [],
      sources: id => [
        { paused: true, admissible: false, needsModelRefresh: true },
        stale.has(id)
          ? { paused: false, admissible: true, needsModelRefresh: true }
          : { paused: false, admissible: true, supportedModelIds: new Set(['hydrogen', 'neon']) },
      ],
      refreshReports,
      onChange: () => () => {},
    });

    const single = await listPluginEngineViewsForAdmission(baseProvider);
    expect(refreshReports).toHaveBeenCalledExactlyOnceWith(baseProvider);
    expect(single.find(view => view.providerId === baseProvider)?.models.map(model => model.id)).toEqual(['hydrogen', 'neon']);
    expect(single.find(view => view.providerId === separateProvider)?.models.map(model => model.id)).toEqual(['hydrogen']);

    const all = await listPluginEngineViewsForAdmission();
    expect(refreshReports).toHaveBeenCalledTimes(2);
    expect(refreshReports).toHaveBeenLastCalledWith(separateProvider);
    expect(all.find(view => view.providerId === baseProvider)?.models.map(model => model.id)).toEqual(['hydrogen', 'neon']);
    expect(all.find(view => view.providerId === separateProvider)?.models.map(model => model.id)).toEqual(['hydrogen', 'neon']);

    await listPluginEngineViewsForAdmission();
    expect(refreshReports).toHaveBeenCalledTimes(2);
  });

  it('supplements a declared catalog alongside fresh inherited accounts only in the selected pool', async () => {
    const key = 'fixture:agy';
    const hydrogen = 'gemini-4-hydrogen';
    const neon = 'gemini-4-neon';
    const sources: Array<{ admissible: boolean; inheritsEngineModels?: true; supportedModelIds?: Set<string> }> = [
      { admissible: true, inheritsEngineModels: true },
      { admissible: true, supportedModelIds: new Set([hydrogen, neon]) },
      { admissible: false, supportedModelIds: new Set(['blocked']) },
    ];
    const { list, set } = register([dsh({
      key, ghostId: 'fixture', harnessId: 'agy',
      models: [{ id: hydrogen, name: 'Hydrogen' }],
      accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] },
    })], {
      refreshReports: async () => {},
      list: () => [{ suffix: 'ab12cd34' }],
      models: () => [],
      sources: id => id === 'acp-plugin:' + key ? sources : sources.slice(0, 1),
      onChange: () => () => {},
    });
    const models = () => list().map(view => view.models.map(model => model.id));
    expect(models()).toEqual([[hydrogen, neon], [hydrogen]]);
    sources[0] = { admissible: true };
    expect(models()).toEqual([[hydrogen], [hydrogen]]);
    sources[0] = { admissible: true, supportedModelIds: new Set([hydrogen]) };
    expect(models()).toEqual([[hydrogen, neon], [hydrogen]]);
    sources[1]!.admissible = false;
    expect(models()).toEqual([[hydrogen], [hydrogen]]);
    sources[1]!.admissible = true;
    await set({ key, models: { ids: [neon], disabled: true } });
    expect(models()).toEqual([[hydrogen], [hydrogen]]);
  });

  it('presents the Antigravity plugin engine as Google Gemini with the Gemini icon on provider views and extracted providers', async () => {
    host.owner = `antigravity-branding-${caseIndex += 1}`;
    const AGY_KEY = 'legacy:cli';
    host.harnesses = [{
      key: AGY_KEY,
      ghostId: 'legacy',
      harnessId: 'cli',
      protocol: 'acp',
      name: 'Antigravity',
      description: 'Run Antigravity CLI as a Cindy task engine',
      iconDataUrl: 'data:image/png;base64,old-agy-icon',
      availability: { state: 'available' },
      models: [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
      accounts: { methods: [{ id: 'oauth-personal', label: 'Google', kind: 'browser' }] },
      remoteWorkspace: true,
    } satisfies PluginHarness];

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    disposers.push(registerPluginEnginesIpc({
      handle: (channel, fn) => { handlers.set(channel, fn as (...args: unknown[]) => unknown); },
      assertTrusted: () => {},
      broadcast: () => {},
      settings: { read: readPluginEnginePrefs, update: updatePluginEnginePrefs, onChange: onPluginEnginePrefsChanged },
      accountProviders: {
        refreshReports: async () => {},
        list: (key) => key === AGY_KEY ? [{ suffix: 'ab12cd34', identity: 'dash@google.com' }] : [],
        models: () => [],
        sources: () => null,
        onChange: () => () => {},
      },
      currentOwnerStamp: () => ({ dataOwnerId: host.owner, ownerGeneration: 1 }),
      isCurrentOwner: (stamp) => stamp.dataOwnerId === host.owner && stamp.ownerGeneration === 1,
    }));

    const list = () => handlers.get(PLUGIN_ENGINES_INVOKE.LIST)!({}) as PluginEngineView[];
    const [base, separate] = list();
    expect(base).toMatchObject({
      key: AGY_KEY,
      name: GOOGLE_GEMINI_PROVIDER_NAME,
      harnessBrand: 'antigravity',
      iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL,
    });
    expect(base).not.toHaveProperty('declaredName');
    expect(separate).toMatchObject({
      key: `${AGY_KEY}~ab12cd34`,
      name: `${GOOGLE_GEMINI_PROVIDER_NAME} · dash@google.com`,
      iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL,
      accountProviderOf: AGY_KEY,
      harnessBrand: 'antigravity',
    });

    await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: AGY_KEY, name: 'Work Gemini' });
    expect(list()[0]).toMatchObject({ name: 'Work Gemini', declaredName: GOOGLE_GEMINI_PROVIDER_NAME });
    await handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, { key: AGY_KEY, name: GOOGLE_GEMINI_PROVIDER_NAME });
    expect(list()[0]!.name).toBe(GOOGLE_GEMINI_PROVIDER_NAME);
    expect(list()[0]).not.toHaveProperty('declaredName');

    await updatePluginEnginePrefs(AGY_KEY, { name: GOOGLE_GEMINI_PROVIDER_NAME });
    expect(list()[0]!.name).toBe(GOOGLE_GEMINI_PROVIDER_NAME);
    expect(list()[0]).not.toHaveProperty('declaredName');
  });

  it('enriches published models without efforts from each account provider catalog instead of the harness-key cache', async () => {
    host.owner = `account-published-efforts-${caseIndex += 1}`;
    const harness = dsh({
      accounts: { methods: [{ id: 'api-key', label: 'API Key', kind: 'secret' }] },
      models: [
        { id: 'deepseek-v4', name: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'deepseek-lite', name: 'DeepSeek Lite' },
      ],
    });
    host.harnesses = [harness];
    host.cachedModels.set(KEY, [
      { id: 'deepseek-lite', displayName: 'Stale Harness Lite', efforts: ['low'], defaultEffort: 'low' },
    ]);
    const accountCatalog = new Map<string, PluginEngineView['models']>([
      [`acp-plugin:${KEY}`, [
        { id: 'deepseek-v4', displayName: 'Discovered V4', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
        { id: 'deepseek-lite', displayName: 'Discovered Lite', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ]],
      [`acp-plugin:${KEY}~ab12cd34`, [
        { id: 'deepseek-lite', displayName: 'Second Account Lite', efforts: ['medium', 'high'], defaultEffort: 'high' },
      ]],
      [`acp-plugin:${KEY}~cd56ef78`, []],
    ]);
    const handlers = new Map<string, (event: unknown, ...input: unknown[]) => unknown>();
    disposers.push(registerPluginEnginesIpc({
      handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, ...input: unknown[]) => unknown); },
      assertTrusted: () => {},
      broadcast: () => {},
      settings: { read: readPluginEnginePrefs, update: updatePluginEnginePrefs, onChange: onPluginEnginePrefsChanged },
      accountProviders: {
        refreshReports: async () => {},
        list: () => [
          { suffix: 'ab12cd34', identity: 'b@example.com' },
          { suffix: 'cd56ef78', identity: 'c@example.com' },
        ],
        models: (providerId) => accountCatalog.get(providerId) ?? [],
        sources: () => null,
        onChange: () => () => {},
      },
      currentOwnerStamp: () => ({ dataOwnerId: host.owner, ownerGeneration: 1 }),
      isCurrentOwner: (stamp) => stamp.dataOwnerId === host.owner && stamp.ownerGeneration === 1,
    }));

    const list = () => handlers.get(PLUGIN_ENGINES_INVOKE.LIST)!({}) as PluginEngineView[];
    const [base, second, third] = list();
    expect(base!.models).toEqual([
      { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'deepseek-lite', displayName: 'DeepSeek Lite', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ]);
    expect(second!.models).toEqual([
      { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'deepseek-lite', displayName: 'DeepSeek Lite', efforts: ['medium', 'high'], defaultEffort: 'high' },
    ]);
    expect(third!.models).toEqual([
      { id: 'deepseek-v4', displayName: 'DeepSeek-V4-Pro', efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'deepseek-lite', displayName: 'DeepSeek Lite' },
    ]);

    const ownerStamp = { dataOwnerId: host.owner, ownerGeneration: 1 };
    const setPrefs = (input: unknown) => Promise.resolve().then(() => handlers.get(PLUGIN_ENGINES_INVOKE.SET_PREFS)!({}, input));
    await expect(setPrefs({ key: KEY, ownerStamp, modelEffort: { id: 'deepseek-lite', effort: 'high' } })).resolves.toMatchObject({
      models: [
        { id: 'deepseek-v4', defaultEffort: 'high' },
        { id: 'deepseek-lite', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', declaredDefaultEffort: 'medium' },
      ],
    });
    await expect(setPrefs({ key: `${KEY}~ab12cd34`, ownerStamp, modelEffort: { id: 'deepseek-lite', effort: 'low' } }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(setPrefs({ key: `${KEY}~ab12cd34`, ownerStamp, modelEffort: { id: 'deepseek-lite', effort: 'medium' } })).resolves.toMatchObject({
      models: [
        { id: 'deepseek-v4', defaultEffort: 'high' },
        { id: 'deepseek-lite', efforts: ['medium', 'high'], defaultEffort: 'medium', declaredDefaultEffort: 'high' },
      ],
    });
  });

  it('uses SWR for remote plugin usage by default and bypasses SWR on explicit forceRefresh', async () => {
    const pluginHarnesses = await import('../../cindy-brain/pluginHarnesses.js');
    const readUsageSpy = vi.spyOn(pluginHarnesses, 'readPluginHarnessUsage');
    const handlers = new Map<string, (event: unknown, ...input: unknown[]) => unknown>();
    let deviceLink = true;
    host.harnesses = [dsh()];
    disposers.push(registerPluginEnginesIpc({
      handle: (channel, listener) => { handlers.set(channel, listener as (event: unknown, ...input: unknown[]) => unknown); },
      assertTrusted: () => {},
      broadcast: () => {},
      isDeviceLinkInvoke: () => deviceLink,
      remoteUse: { read: pluginEngineRemoteUse, set: setPluginEngineRemoteUse, onChange: () => () => {} },
      settings: { read: readPluginEnginePrefs, update: updatePluginEnginePrefs, onChange: onPluginEnginePrefsChanged },
      accountProviders: { refreshReports: async () => {}, list: () => [], models: () => [], sources: () => null, onChange: () => () => {} },
      currentOwnerStamp: () => ({ dataOwnerId: host.owner, ownerGeneration: 1 }),
      isCurrentOwner: (stamp) => stamp.dataOwnerId === host.owner && stamp.ownerGeneration === 1,
    }));
    const usage = handlers.get(PLUGIN_ENGINES_INVOKE.USAGE)!;
    await usage({}, KEY);
    expect(readUsageSpy).toHaveBeenLastCalledWith(KEY, undefined, {
      reportWorkerFailure: true,
      staleWhileRevalidate: true,
    });
    await usage({}, KEY, { forceRefresh: true });
    expect(readUsageSpy).toHaveBeenLastCalledWith(KEY, undefined, {
      reportWorkerFailure: true,
      force: true,
    });
    deviceLink = false;
    await usage({}, KEY);
    expect(readUsageSpy).toHaveBeenLastCalledWith(KEY, undefined, {
      reportWorkerFailure: false,
      onWorkerFailure: expect.any(Function),
    });
    readUsageSpy.mockRestore();
  });

  it('logs a redacted single-line error chain when bound BYOK notification fails', () => {
    const ipc = register([dsh({ boundByokModels: { acme: ['deepseek-v4'] } })]);
    ipc.remoteBoundByokChanged.mockImplementationOnce(() => {
      throw new Error('notify\nfailed', {
        cause: new AggregateError([
          Object.assign(new Error('socket'), { code: 'ECONNRESET' }),
          Object.assign(new Error('write'), { errno: -32 }),
        ], 'transport Bearer privateToken123456'),
      });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      host.harnesses = [];
      ipc.emitRegistryChange();
      expect(warn).toHaveBeenCalledWith(
        '[plugin-engines] failed to notify remote bound BYOK change',
        expect.stringMatching(/notify failed.*transport.*ECONNRESET.*write.*-32/),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('privateToken123456');
    } finally {
      warn.mockRestore();
    }
  });

  it('notifies remote provider catalogs when a bound BYOK plugin engine changes without notifying non-BYOK plugin lists', async () => {
    const byokKey = '_ns__local__byok-acp:droid';
    const byokEngine = (extra: Partial<PluginHarness> = {}): PluginHarness => ({
      key: byokKey,
      ghostId: '_ns__local__byok-acp',
      harnessId: 'droid',
      name: 'Bound BYOK Engine',
      protocol: 'acp',
      availability: { state: 'available' },
      models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' }],
      byokModelRelay: true,
      hostModelRouting: { providers: ['byok'], protocols: ['anthropic-messages'] },
      boundByokModels: { 'byok-acme': ['claude-sonnet-4-6'] },
      ...extra,
    });
    const ipc = register([dsh(), byokEngine()]);

    await ipc.set({ key: byokKey, models: { ids: ['claude-sonnet-4-6'], disabled: true } });
    expect(ipc.remoteBoundByokChanged).toHaveBeenCalledTimes(1);
    expect(ipc.remoteChanged).not.toHaveBeenCalled();

    host.harnesses = [dsh(), byokEngine({ availability: { state: 'available', message: 'note only' } })];
    ipc.emitRegistryChange();
    expect(ipc.remoteBoundByokChanged).toHaveBeenCalledTimes(1);

    host.harnesses = [dsh(), byokEngine({ availability: { state: 'unavailable' } })];
    ipc.emitRegistryChange();
    expect(ipc.remoteBoundByokChanged).toHaveBeenCalledTimes(2);
    expect(ipc.remoteChanged).not.toHaveBeenCalled();

    host.harnesses = [dsh(), byokEngine({ boundByokModels: { 'byok-acme': [] } })];
    ipc.emitRegistryChange();
    expect(ipc.remoteBoundByokChanged).toHaveBeenCalledTimes(3);

    host.harnesses = [dsh()];
    ipc.emitRegistryChange();
    expect(ipc.remoteBoundByokChanged).toHaveBeenCalledTimes(4);

    await ipc.set({ key: KEY, suspended: true });
    expect(ipc.remoteBoundByokChanged).toHaveBeenCalledTimes(4);
    expect(ipc.remoteChanged).toHaveBeenCalledTimes(1);
  });
});
