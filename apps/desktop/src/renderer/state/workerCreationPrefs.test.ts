// @vitest-environment jsdom
import { dataOwnerStorageKey } from '../../main/dataOwnerPath';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveActivePluginEngine, restrictedPluginEngine, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import {
  DEFAULT_WORKER_CREATION_PREFS,
  applyWorkerRolesMutation,
  fromRemoteWorkerDefaults,
  fromRemoteWorkerRoles,
  leadDefaultFromDraft,
  readLocalWorkerCreationSelection,
  readWorkerCreationPrefs,
  readWorkerRolePrefs,
  rememberWorkerRoleSubmission,
  restoreWorkerPermissionModePreference,
  setWorkerPermissionModePreference,
  toRemoteWorkerRoles,
  workerModelSelectionScope,
  workerPermissionOverride,
  writeWorkerCreationPrefs,
  type WorkerModelGroupSelection,
  type WorkerModelSelection,
  type WorkerPluginEngineSelection,
} from './workerCreationPrefs';

const route: WorkerModelSelection = {
  agent: 'codex', agentDeviceId: null, model: 'test-model', effort: 'high',
  fast: false, providerId: null,
};
const scope = dataOwnerStorageKey;

beforeEach(() => {
  window.localStorage.clear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { workerPrefsOwnerScopeKey: scope };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

it('migrates legacy owner and host keys without losing roles or model selections', () => {
  const owner = 'sensitive-owner-A';
  const oldRoleKey = JSON.stringify([owner]);
  const oldModelKey = JSON.stringify([owner, 'local']);
  window.localStorage.setItem('workerCreationPrefs', JSON.stringify({
    ...DEFAULT_WORKER_CREATION_PREFS,
    modelSelectionByHost: { [oldModelKey]: route },
    rolesByOwner: { [oldRoleKey]: {
      recentRoles: ['tester'], removedBuiltinRoles: [],
      memory: { tester: { task: 'Keep this task', modelSelectionByHost: { [oldModelKey]: route } } },
    } },
  }));

  const prefs = readWorkerCreationPrefs();
  expect(readWorkerRolePrefs(prefs, owner).memory.tester?.task).toBe('Keep this task');
  expect(readWorkerRolePrefs(prefs, owner).memory.tester?.modelSelectionByHost?.[
    workerModelSelectionScope(owner, 'local')
  ]).toEqual(route);
  expect(readLocalWorkerCreationSelection(owner)).toEqual(route);
  const saved = window.localStorage.getItem('workerCreationPrefs') ?? '';
  expect(saved).not.toContain(owner);
  expect(saved).not.toContain(oldRoleKey);
  expect(saved).not.toContain(oldModelKey);
  expect(saved).toContain(scope(owner));
});

it('keeps two accounts isolated without storing either raw account id', () => {
  const ownerA = 'sensitive-owner-A';
  const ownerB = 'sensitive-owner-B';
  const first = rememberWorkerRoleSubmission(DEFAULT_WORKER_CREATION_PREFS, ownerA,
    { role: 'tester-a', task: 'Task A' });
  writeWorkerCreationPrefs(rememberWorkerRoleSubmission(first, ownerB,
    { role: 'tester-b', task: 'Task B' }));

  const prefs = readWorkerCreationPrefs();
  expect(readWorkerRolePrefs(prefs, ownerA).recentRoles).toEqual(['tester-a']);
  expect(readWorkerRolePrefs(prefs, ownerB).recentRoles).toEqual(['tester-b']);
  const saved = window.localStorage.getItem('workerCreationPrefs') ?? '';
  expect(saved).not.toContain(ownerA);
  expect(saved).not.toContain(ownerB);
});

it('preserves another owner’s preference, role and route when clearing the current override', () => {
  const ownerA = 'fixture-owner-a';
  const ownerB = 'fixture-owner-b';
  const modelScope = workerModelSelectionScope(ownerA, 'local');
  const initial = rememberWorkerRoleSubmission({
    ...DEFAULT_WORKER_CREATION_PREFS,
    workerPermissionMode: 'auto',
    modelSelectionByHost: { [modelScope]: route },
  }, ownerA, { role: 'tester', permission: 'auto' });
  writeWorkerCreationPrefs(initial);
  setWorkerPermissionModePreference(null, ownerA);
  const prefs = readWorkerCreationPrefs();
  expect(workerPermissionOverride(prefs, ownerA)).toBeNull();
  expect(workerPermissionOverride(prefs, ownerB)).toBe('auto');
  expect(readWorkerRolePrefs(prefs, ownerA).memory.tester?.permission).toBe('auto');
  expect(readLocalWorkerCreationSelection(ownerA)).toEqual(route);
});

it('rechecks the stored permission at the point of reset', () => {
  const owner = 'fixture-owner';
  setWorkerPermissionModePreference('auto', owner);
  restoreWorkerPermissionModePreference(owner, false);
  expect(workerPermissionOverride(readWorkerCreationPrefs(), owner)).toBe('auto');

  setWorkerPermissionModePreference('bypassPermissions', owner);
  restoreWorkerPermissionModePreference(owner, false);
  expect(workerPermissionOverride(readWorkerCreationPrefs(), owner)).toBeNull();
});

it.each(['missing', 'throwing'] as const)('leaves legacy preferences untouched when scope derivation is %s', mode => {
  const owner = 'owner-before-bridge';
  const legacy = JSON.stringify({
    ...DEFAULT_WORKER_CREATION_PREFS,
    rolesByOwner: { [JSON.stringify([owner])]: {
      recentRoles: ['tester'], removedBuiltinRoles: [], memory: { tester: { task: 'Keep me' } },
    } },
  });
  window.localStorage.setItem('workerCreationPrefs', legacy);
  if (mode === 'missing') delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  else (window as unknown as { electronAPI: unknown }).electronAPI = {
    workerPrefsOwnerScopeKey: () => { throw new Error('bridge unavailable'); },
  };

  const prefs = readWorkerCreationPrefs();
  expect(prefs.lastAgent).toBe(DEFAULT_WORKER_CREATION_PREFS.lastAgent);
  expect(window.localStorage.getItem('workerCreationPrefs')).toBe(legacy);
  writeWorkerCreationPrefs(prefs);
  expect(window.localStorage.getItem('workerCreationPrefs')).toBe(legacy);
});

it('persists and syncs plugin engine, custom model group, and merged built-in routes without polluting legacy slots', () => {
  const owner = 'route-owner';
  const modelScope = workerModelSelectionScope(owner, 'local');
  const pluginRoute: WorkerPluginEngineSelection = {
    agent: 'acp',
    providerId: 'acp-plugin:demo:engine',
    model: 'engine-pro',
    effort: 'high',
    agentDeviceId: null,
    modelGroup: 'src:merged:engine-pro',
  };
  const customGroupRoute: WorkerModelGroupSelection = {
    kind: 'model-group',
    modelGroup: 'route-aesthetic',
  };
  const mergedBuiltInRoute: WorkerModelSelection = {
    ...route,
    modelGroup: 'src:merged:test-model',
  };

  const afterPlugin = applyWorkerRolesMutation(
    { ...DEFAULT_WORKER_CREATION_PREFS, lastAgent: 'claude-code' },
    owner,
    {
      kind: 'remember',
      role: 'reviewer',
      pluginEngine: {
        providerId: pluginRoute.providerId,
        model: pluginRoute.model,
        effort: pluginRoute.effort,
        agentDeviceId: null,
        modelGroup: pluginRoute.modelGroup,
      },
      choice: {
        agent: 'codex',
        route: null,
        pluginEngine: {
          providerId: pluginRoute.providerId,
          model: pluginRoute.model,
          effort: pluginRoute.effort,
          agentDeviceId: null,
          modelGroup: pluginRoute.modelGroup,
        },
        modelGroup: null,
      },
    },
  );
  writeWorkerCreationPrefs(afterPlugin);
  const reloadedPlugin = readWorkerCreationPrefs();
  expect(reloadedPlugin.lastAgent).toBe('claude-code');
  expect(reloadedPlugin.modelSelectionByHost?.[modelScope]).toEqual(pluginRoute);
  expect(readWorkerRolePrefs(reloadedPlugin, owner).memory.reviewer?.modelSelectionByHost?.[modelScope]).toEqual(pluginRoute);
  expect(readLocalWorkerCreationSelection(owner)).toBeNull();

  const remotePlugin = toRemoteWorkerRoles(reloadedPlugin, owner);
  expect(fromRemoteWorkerDefaults(remotePlugin, modelScope)?.modelSelectionByHost?.[modelScope]).toEqual(pluginRoute);
  expect(fromRemoteWorkerRoles(remotePlugin, modelScope).memory.reviewer?.modelSelectionByHost?.[modelScope]).toEqual(pluginRoute);

  const afterGroup = applyWorkerRolesMutation(reloadedPlugin, owner, {
    kind: 'remember',
    role: 'developer',
    modelGroup: customGroupRoute.modelGroup,
    choice: { agent: 'codex', route: null, pluginEngine: null, modelGroup: customGroupRoute.modelGroup },
  });
  writeWorkerCreationPrefs(afterGroup);
  const reloadedGroup = readWorkerCreationPrefs();
  expect(reloadedGroup.lastAgent).toBe('claude-code');
  expect(reloadedGroup.modelSelectionByHost?.[modelScope]).toEqual(customGroupRoute);
  expect(readLocalWorkerCreationSelection(owner)).toBeNull();
  const remoteGroup = toRemoteWorkerRoles(reloadedGroup, owner);
  expect(fromRemoteWorkerDefaults(remoteGroup, modelScope)?.modelSelectionByHost?.[modelScope]).toEqual(customGroupRoute);
  expect(fromRemoteWorkerRoles(remoteGroup, modelScope).memory.developer?.modelSelectionByHost?.[modelScope]).toEqual(customGroupRoute);

  writeWorkerCreationPrefs({
    ...reloadedGroup,
    modelSelectionByHost: { [modelScope]: mergedBuiltInRoute },
  });
  expect(readWorkerCreationPrefs().modelSelectionByHost?.[modelScope]).toEqual(mergedBuiltInRoute);
  expect(readLocalWorkerCreationSelection(owner)).toEqual(route);

  const afterPermissionOnly = applyWorkerRolesMutation(reloadedGroup, owner, {
    kind: 'remember',
    role: 'reviewer',
    permission: 'auto',
    choice: { agent: reloadedGroup.lastAgent },
  });
  expect(workerPermissionOverride(afterPermissionOnly, owner)).toBe('auto');
  expect(afterPermissionOnly.modelSelectionByHost?.[modelScope]).toEqual(customGroupRoute);
  expect(afterPermissionOnly.lastAgent).toBe('claude-code');
});

it.each([
  { name: 'an empty engine list', providerId: 'acp-plugin:antigravity:agy', models: [], model: 'default' },
  { name: 'a listed model', providerId: 'acp-plugin:antigravity:agy', models: [{ id: 'saved', displayName: 'Saved' }], model: 'saved' },
  { name: 'a host-routed model', providerId: 'acp-plugin:antigravity:agy@xai', models: [], model: 'saved' },
])('gives new Workers a Lead default they can create with $name', ({ providerId, models, model }) => {
  const engine: PluginEngineChoice = {
    key: 'antigravity:agy', providerId, ghostId: 'antigravity', harnessId: 'agy', name: 'Synthetic',
    availability: { state: 'available' }, models, permissionModes: [], defaultPermissionMode: 'ask', deviceId: 'device-studio',
  };
  expect(leadDefaultFromDraft({
    pluginEngine: { engine, modelId: 'saved', permissionMode: 'ask', effort: null, fastMode: false }, agent: 'codex',
  })).toEqual({ model: { agent: 'acp', model, providerId, effort: '' }, agentDeviceId: 'device-studio' });
});

it.each([
  { list: 'an empty list', models: [] },
  { list: 'other models only', models: [{ id: 'other', displayName: 'Other' }] },
])('keeps a restricted plugin engine as the Lead default instead of a built-in model with $list', ({ models }) => {
  const providerId = 'acp-plugin:antigravity:agy';
  const engine: PluginEngineChoice = {
    key: 'antigravity:agy', providerId, ghostId: 'antigravity', harnessId: 'agy', name: 'Synthetic',
    availability: { state: 'available' }, models, defaultModelAllowed: false, permissionModes: [], defaultPermissionMode: 'ask', deviceId: 'device-studio',
  };
  const selection = { providerId, deviceId: 'device-studio', modelId: 'saved' };
  const lead = (engines: PluginEngineChoice[]) => leadDefaultFromDraft({
    pluginEngine: resolveActivePluginEngine(engines, selection),
    restrictedPluginEngine: restrictedPluginEngine(engines, selection),
    agent: 'claude-code', model: 'builtin', providerId: 'anthropic', agentDeviceId: null,
  });
  expect(lead([engine])).toEqual({ model: { agent: 'acp', model: 'default', providerId, effort: '' }, agentDeviceId: 'device-studio' });
  expect(lead([{ ...engine, models: [{ id: 'saved', displayName: 'Saved' }] }]).model).toMatchObject({ agent: 'acp', model: 'saved' });
  expect(lead([]).model).toMatchObject({ agent: 'claude-code', model: 'builtin' });
  expect(lead([{ ...engine, availability: { state: 'unavailable' } }]).model).toMatchObject({ agent: 'claude-code', model: 'builtin' });
});

it('anchors the draft Lead default to the plugin engine device, not the cleared draft agent device', () => {
  const localEngine: PluginEngineChoice = {
    key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
    name: 'Antigravity', availability: { state: 'available' }, reportsUsage: true,
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
    permissionModes: [], defaultPermissionMode: 'ask',
  };
  const engines: PluginEngineChoice[] = [
    localEngine,
    { ...localEngine, deviceId: 'device-studio', deviceName: 'Studio' },
    { ...localEngine, deviceId: 'share:dash-agy', deviceName: 'dash' },
  ];
  const leadFor = (deviceId?: string) => leadDefaultFromDraft({
    pluginEngine: resolveActivePluginEngine(engines, {
      providerId: localEngine.providerId,
      ...(deviceId ? { deviceId } : {}),
      modelId: 'gemini-4-neon',
      effort: 'high',
    }),
    agent: 'codex',
    agentDeviceId: null,
  });

  for (const deviceId of ['device-studio', 'share:dash-agy']) {
    expect(leadFor(deviceId)).toEqual({
      model: { agent: 'acp', model: 'gemini-4-neon', providerId: localEngine.providerId, effort: 'high' },
      agentDeviceId: deviceId,
    });
  }
  expect(leadFor().agentDeviceId).toBeNull();
  expect(leadDefaultFromDraft({
    pluginEngine: null, agent: 'codex', model: 'test-model', agentDeviceId: 'device-studio',
  }).agentDeviceId).toBe('device-studio');
});
