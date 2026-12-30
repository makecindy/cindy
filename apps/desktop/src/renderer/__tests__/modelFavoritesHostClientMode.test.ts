import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { __testing as dataOwnerGenerationTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as favs from '@/state/modelFavorites';
import * as draft from '@/state/newMakerDraft';
import * as memory from '@/state/providerModelMemory';
import * as deviceMemory from '@/state/agentDeviceModelMemory';
import {
  beginHostDefaultsImportRecording,
  cancelHostDefaultsImportRecording,
  consumeHostDefaultsImportActions,
  runHostDefaultsImportReplay,
} from '@/state/hostDefaultsImportReplay';
import {
  __resetHostNewMakerDefaultsSyncForTests,
  canSendHostDefaultsSync,
  hydrateHostNewMakerDefaults,
  syncHostDefaultsRecordingForOwner,
  syncNewMakerPrefs,
} from '@/state/hostNewMakerDefaultsSync';

class MemLocalStorage {
  private store = new Map<string, string>();
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, v);
  }
  removeItem(k: string): void {
    this.store.delete(k);
  }
  clear(): void {
    this.store.clear();
  }
}

let memStorage: MemLocalStorage;

beforeEach(() => {
  memStorage = new MemLocalStorage();
  vi.stubGlobal('window', { localStorage: memStorage, location: { search: '' } });
  vi.stubGlobal('localStorage', memStorage);
  dataOwnerGenerationTesting.reset();
  __resetHostNewMakerDefaultsSyncForTests();
  favs.__resetForTest();
  draft.__resetForTest();
  memory.__resetForTest();
  deviceMemory.__resetForTest();
});

afterEach(() => {
  dataOwnerGenerationTesting.reset();
  __resetHostNewMakerDefaultsSyncForTests();
  favs.__resetForTest();
  draft.__resetForTest();
  memory.__resetForTest();
  deviceMemory.__resetForTest();
});

describe('hostClientMode modelFavorites & newMakerDraft mirror sync', () => {
  it('forwards favorites mutations to Host, adopts Host truth, and never resurrects deleted favorites on seed', async () => {
    let hostItems: favs.ModelFavoriteItem[] = [
      { uid: 'fav-10', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' },
    ];
    const applied: unknown[] = [];
    const hostModelFavorites = {
      get: vi.fn(async () => hostItems),
      apply: vi.fn(async (mutation: { kind: string; item?: favs.ModelFavoriteConfig; expected?: { uid: string } }) => {
        applied.push(mutation);
        if (mutation.kind === 'add' && mutation.item) {
          hostItems = [...hostItems, { uid: 'fav-11', ...mutation.item }];
        } else if (mutation.kind === 'remove' && mutation.expected) {
          hostItems = hostItems.filter(item => item.uid !== mutation.expected!.uid);
        }
        return hostItems;
      }),
      importFromWindow: vi.fn(async () => hostItems),
      onChanged: vi.fn(() => () => {}),
    };
    vi.stubGlobal('window', {
      localStorage: memStorage,
      electronAPI: { hostClientMode: true, hostModelFavorites },
    });

    favs.setModelFavoritesOwner('owner-a');
    favs.seedDefaultFavorite({ providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex' });
    expect(favs.listModelFavorites()).toEqual([]);
    expect(applied).toHaveLength(0);

    favs.replaceModelFavoritesFromHost('owner-a', hostItems);
    favs.setModelFavoritesHostSynced('owner-a', true);
    expect(favs.listModelFavorites()).toEqual(hostItems);

    favs.removeModelFavorite('fav-10');
    await vi.waitFor(() => expect(hostModelFavorites.apply).toHaveBeenCalledTimes(1));
    expect(favs.listModelFavorites()).toEqual([]);

    favs.seedDefaultFavorite({ providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex' });
    expect(favs.listModelFavorites()).toEqual([]);
    expect(hostModelFavorites.apply).toHaveBeenCalledTimes(1);

    favs.replaceModelFavoritesFromHost('owner-b', [
      { uid: 'fav-99', providerId: 'openai', modelId: 'stale-owner-model', agent: 'codex' },
    ]);
    expect(favs.listModelFavorites()).toEqual([]);
  });

  it('reconciles back to Host truth when Host refuses a favorite write', async () => {
    const serverItems = [
      { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' as const },
    ];
    const hostModelFavorites = {
      get: vi.fn(async () => serverItems),
      apply: vi.fn(async () => {
        throw new Error('PROFILE_HELD');
      }),
      importFromWindow: vi.fn(async () => serverItems),
      onChanged: vi.fn(() => () => {}),
    };
    vi.stubGlobal('window', {
      localStorage: memStorage,
      electronAPI: { hostClientMode: true, hostModelFavorites },
    });

    favs.setModelFavoritesOwner('owner-a');
    favs.replaceModelFavoritesFromHost('owner-a', serverItems);
    favs.setModelFavoritesHostSynced('owner-a', true);

    favs.removeModelFavorite('fav-1');
    await vi.waitFor(() => expect(hostModelFavorites.get).toHaveBeenCalledTimes(1));
    expect(favs.listModelFavorites()).toEqual(serverItems);
  });

  it('adopts Host new-maker defaults snapshot and provider memory without clobbering local workingDir or leaking across owners', () => {
    vi.stubGlobal('window', { localStorage: memStorage, electronAPI: { hostClientMode: true } });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    draft.patchDraft({ workingDir: '/tmp/my-local-project' });

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      permissionMode: 'bypassPermissions',
      lastByVendor: {
        cc: { model: 'claude-opus-4-8', effort: 'max', permissionMode: 'bypassPermissions', providerId: 'anthropic' },
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'claude-opus-4-8': true },
      effortByModel: { 'gpt-5-4': 'high' },
      worktreeEnabled: false,
    });
    memory.applyHostProviderModelMemory('owner-a', {
      'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': false } },
    });

    const current = draft.getDraft();
    expect(current.workingDir).toBe('/tmp/my-local-project');
    expect(current.vendor).toBe('codex');
    expect(current.lastByVendor.codex.model).toBe('gpt-5-4');
    expect(current.lastByVendor.cc.model).toBe('claude-opus-4-8');
    expect(current.permissionMode).toBe('bypassPermissions');
    expect(current.worktreeEnabled).toBe(false);
    expect(current.worktreePreferenceCustomized).toBe(true);
    expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');

    draft.applyHostNewMakerDefaultsSnapshot('owner-b', {
      permissionMode: 'auto',
      worktreeEnabled: true,
    });
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().defaultTupleCustomized).toBe(true);
    expect(draft.getDraft().defaultTupleSelectionCustomized).toBe(true);

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedModelGroup: { type: 'route', id: 'group-1' },
      selectedPluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    });
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'group-1' });
    expect(draft.getDraft().pluginEngine?.providerId).toBe('acp-plugin:cindy-codex-acp:codex');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      permissionMode: 'auto',
      worktreeEnabled: false,
      selectedModelGroup: null,
      selectedPluginEngine: null,
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      fastModeByModel: {},
      effortByModel: {},
    });
    expect(draft.getDraft().modelGroup).toBeNull();
    expect(draft.getDraft().pluginEngine).toBeNull();
    expect(draft.getDraft().fastModeByModel).toEqual({});
    expect(draft.getDraft().effortByModel).toEqual({});

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5-4',
        agentDeviceId: 'peer-mac-1',
        effort: 'high',
        fastMode: true,
      },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      worktreeEnabled: false,
    });
    expect(draft.getDraft().agentDeviceId).toBe('peer-mac-1');
    expect(draft.getDraft().remoteModelChoice?.model).toBe('gpt-5-4');
    expect(draft.getDraft().remoteModelChoice?.deviceId).toBe('peer-mac-1');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      worktreeEnabled: false,
    });
    expect(draft.getDraft().agentDeviceId).toBeNull();
    expect(draft.getDraft().remoteModelChoice).toBeUndefined();
    expect(draft.getDraft().vendor).toBe('cc');

    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', {
      'peer-mac-1': {
        'codex:openai': {
          effortByModel: { 'gpt-5-4': 'max' },
          fastByModel: { 'gpt-5-4': true },
          thinkingByModel: { 'gpt-5-4': true },
        },
      },
    });
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
    deviceMemory.applyHostAgentDeviceModelMemory('owner-b', {});
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
  });

  it('reconciles optimistic local UID to Host-assigned UID before executing a dependent remove mutation', async () => {
    let hostItems: favs.ModelFavoriteItem[] = [];
    let releaseAdd: (() => void) | null = null;
    const seenExpectedUids: string[] = [];
    const hostModelFavorites = {
      get: vi.fn(async () => hostItems),
      importFromWindow: vi.fn(async () => hostItems),
      apply: vi.fn(async (mutation: { kind: string; item?: favs.ModelFavoriteConfig; expected?: favs.ModelFavoriteItem }) => {
        if (mutation.kind === 'add' && mutation.item) {
          await new Promise<void>(resolve => { releaseAdd = resolve; });
          hostItems = [{ uid: 'fav-99', ...mutation.item }];
          return hostItems;
        }
        if (mutation.kind === 'remove' && mutation.expected) {
          seenExpectedUids.push(mutation.expected.uid);
          const match = hostItems.find(item => item.uid === mutation.expected!.uid);
          if (!match) throw new Error('PRECONDITION_FAILED');
          hostItems = hostItems.filter(item => item.uid !== match.uid);
          return hostItems;
        }
        return hostItems;
      }),
      onChanged: vi.fn(() => () => {}),
    };
    vi.stubGlobal('window', {
      localStorage: memStorage,
      electronAPI: { hostClientMode: true, hostModelFavorites },
    });

    favs.setModelFavoritesOwner('owner-a');
    favs.replaceModelFavoritesFromHost('owner-a', []);
    favs.setModelFavoritesHostSynced('owner-a', true);

    const optimisticUid = favs.addModelFavorite({ providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' });
    expect(optimisticUid).toBe('fav-1');
    await vi.waitFor(() => expect(releaseAdd).not.toBeNull());

    favs.removeModelFavorite(optimisticUid);
    releaseAdd!();
    await vi.waitFor(() => expect(seenExpectedUids).toEqual(['fav-99']));
    expect(favs.listModelFavorites()).toEqual([]);
  });

  it('preserves both back-to-back pre-import favorite mutations when a second op queues during importFromWindow', async () => {
    const preLocal: favs.ModelFavoriteItem[] = [
      { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
      { uid: 'fav-2', providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex' },
    ];
    memStorage.setItem(`${favs.__STORAGE_KEY}:owner-a`, JSON.stringify({ uidSeq: 3, items: preLocal }));
    let hostItems: favs.ModelFavoriteItem[] = [];
    let releaseImport: (() => void) | null = null;
    const appliedKinds: string[] = [];
    const hostModelFavorites = {
      get: vi.fn(async () => hostItems),
      importFromWindow: vi.fn(async (items: readonly favs.ModelFavoriteItem[]) => {
        await new Promise<void>(resolve => { releaseImport = resolve; });
        hostItems = [...items];
        return hostItems;
      }),
      apply: vi.fn(async (mutation: { kind: string; item?: favs.ModelFavoriteConfig; expected?: { uid: string } }) => {
        appliedKinds.push(mutation.kind);
        if (mutation.kind === 'remove' && mutation.expected) {
          hostItems = hostItems.filter(item => item.uid !== mutation.expected!.uid);
        } else if (mutation.kind === 'add' && mutation.item) {
          hostItems = [...hostItems, { uid: 'fav-3', ...mutation.item }];
        }
        return hostItems;
      }),
      onChanged: vi.fn(() => () => {}),
    };
    vi.stubGlobal('window', {
      localStorage: memStorage,
      electronAPI: { hostClientMode: true, hostModelFavorites },
    });

    favs.setModelFavoritesOwner('owner-a');
    favs.removeModelFavorite('fav-1');
    await vi.waitFor(() => expect(releaseImport).not.toBeNull());
    favs.addModelFavorite({ providerId: 'moonshot', modelId: 'kimi-k3', agent: 'pi' });
    releaseImport!();
    await vi.waitFor(() => expect(appliedKinds).toEqual(['remove', 'add']));
    expect(favs.listModelFavorites().map(item => item.modelId)).toEqual(['gpt-5-4', 'kimi-k3']);
  });

  it('runs importFromWindow before applying pre-import favorite edits and preserves local favorites if import fails', async () => {
    const preLocal: favs.ModelFavoriteItem[] = [
      { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
      { uid: 'fav-2', providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex' },
    ];
    memStorage.setItem(`${favs.__STORAGE_KEY}:owner-a`, JSON.stringify({ uidSeq: 3, items: preLocal }));
    const calls: string[] = [];
    const hostModelFavorites = {
      get: vi.fn(async () => {
        calls.push('get');
        return [];
      }),
      apply: vi.fn(async () => {
        calls.push('apply');
        return [preLocal[1]!];
      }),
      importFromWindow: vi.fn(async () => {
        calls.push('import');
        throw new Error('PROFILE_HELD');
      }),
      onChanged: vi.fn(() => () => {}),
    };
    vi.stubGlobal('window', {
      localStorage: memStorage,
      electronAPI: { hostClientMode: true, hostModelFavorites },
    });

    favs.setModelFavoritesOwner('owner-a');
    favs.removeModelFavorite('fav-1');
    await vi.waitFor(() => expect(hostModelFavorites.importFromWindow).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(['import']);
    expect(hostModelFavorites.get).not.toHaveBeenCalled();
    expect(favs.listModelFavorites().map(i => i.uid)).toEqual(['fav-2']);
  });

  it('Rule 1a: adopts Host values when Host is populated and window has no prior values', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');

    const hostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' } },
      selectedModelGroup: null,
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high' },
      providerModelMemory: {
        'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
      },
      agentDeviceModelMemory: {
        'peer-mac-1': {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'max' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: { 'gpt-5-4': true } },
        },
      },
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    };
    memory.applyHostProviderModelMemory('owner-a', hostSnapshot.providerModelMemory);
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', hostSnapshot.agentDeviceModelMemory);
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', hostSnapshot);

    expect(draft.getDraft().vendor).toBe('codex');
    expect(draft.getDraft().sourcePinned).toBe(true);
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-alpha', modelId: 'alpha-1' });
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
  });

  it('Rule 1b: clears local state when complete Host snapshot carries explicit null or empty objects', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');

    draft.patchDraft({
      modelGroup: { type: 'route', id: 'group-local' },
      pluginModel: { pluginId: 'plugin-local', modelId: 'local-1' },
      pluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    });
    memory.setProviderModelEffort('codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelEffort('peer-mac-1', 'codex', 'openai', 'gpt-5-4', 'max');
    deviceMemory.setAgentDeviceModelFast('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);

    const explicitEmptyHost = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: null,
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'medium', providerId: 'openai' },
      },
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    };
    memory.applyHostProviderModelMemory('owner-a', explicitEmptyHost.providerModelMemory);
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', explicitEmptyHost.agentDeviceModelMemory);
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', explicitEmptyHost);

    expect(draft.getDraft().modelGroup).toBeNull();
    expect(draft.getDraft().pluginModel).toBeNull();
    expect(draft.getDraft().pluginEngine).toBeNull();
    expect(draft.getDraft().sourcePinned).toBe(true);
    expect(draft.getDraft().pluginEngineSourcePinned).toBe(false);
    expect(memory.snapshotForSeed('owner-a')).toEqual({});
    expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')).toEqual({});
  });

  it('Rule 1c: preserves local state for fields omitted by an older Host snapshot', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');

    draft.patchDraft({
      modelGroup: { type: 'route', id: 'group-local' },
      pluginModel: { pluginId: 'plugin-local', modelId: 'local-1' },
      pluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
    });
    memory.setProviderModelEffort('codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelEffort('peer-mac-1', 'codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelFast('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);
    deviceMemory.setAgentDeviceModelThinking('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);

    const legacyPartialHost: Record<string, unknown> = {
      worktreeEnabled: false,
    };
    memory.applyHostProviderModelMemory('owner-a', legacyPartialHost.providerModelMemory);
    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', legacyPartialHost.agentDeviceModelMemory);
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', legacyPartialHost);

    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'group-local' });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-local', modelId: 'local-1' });
    expect(draft.getDraft().pluginEngine?.providerId).toBe('acp-plugin:cindy-codex-acp:codex');
    expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    const preservedDevice = deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a');
    expect(preservedDevice?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    expect(preservedDevice?.['peer-mac-1']?.['codex:openai']?.fastByModel['gpt-5-4']).toBe(true);
    expect(preservedDevice?.['peer-mac-1']?.['codex:openai']?.thinkingByModel['gpt-5-4']).toBe(true);
  });

  it('Rule 2a: replays a model change made during import on top of Host snapshot without losing Host preferences', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    try {
      beginHostDefaultsImportRecording('owner-a:1');
      draft.applyLocalBuiltinDraftRoute('cc', { model: 'claude-opus-4-8', providerId: 'anthropic', effort: 'max' });
      memory.setProviderModelEffort('claude-code', 'anthropic', 'claude-opus-4-8', 'max');

      const actions = consumeHostDefaultsImportActions('owner-a:1');
      const hostSnapshot = {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: { 'gpt-5-4': true },
        effortByModel: { 'gpt-5-4': 'high' },
        providerModelMemory: {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
        },
        agentDeviceModelMemory: {
          'peer-mac-1': {
            'codex:openai': { effortByModel: { 'gpt-5-4': 'max' }, fastByModel: {}, thinkingByModel: {} },
          },
        },
        worktreeEnabled: false,
        worktreeMode: null,
        worktreeCustomized: true,
        windowImported: true,
      };
      memory.applyHostProviderModelMemory('owner-a', hostSnapshot.providerModelMemory);
      deviceMemory.applyHostAgentDeviceModelMemory('owner-a', hostSnapshot.agentDeviceModelMemory);
      draft.applyHostNewMakerDefaultsSnapshot('owner-a', hostSnapshot);
      runHostDefaultsImportReplay(actions);

      expect(draft.getDraft().vendor).toBe('cc');
      expect(draft.getDraft().lastByVendor.cc.model).toBe('claude-opus-4-8');
      expect(draft.getDraft().lastByVendor.cc.effort).toBe('max');
      expect(draft.getDraft().worktreeEnabled).toBe(false);
      expect(draft.getDraft().permissionMode).toBe('auto');
      expect(draft.getDraft().lastByVendor.codex.model).toBe('gpt-5-4');
      expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
      expect(memory.snapshotForSeed('owner-a')?.['claude-code:anthropic']?.effortByModel['claude-opus-4-8']).toBe('max');
      expect(deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a')?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('Rule 2b: replays a model-group change made during import without overwriting Host route or unchanged pluginModel', () => {
    draft.setNewMakerDraftOwner('owner-a');
    try {
      beginHostDefaultsImportRecording('owner-a:1');
      draft.patchDraft({ modelGroup: { type: 'route', id: 'group-fast' }, sourcePinned: false });

      const actions = consumeHostDefaultsImportActions('owner-a:1');
      draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
        selectedOverlay: { modelGroupId: null, pluginModel: { pluginId: 'plugin-host', modelId: 'host-1' } },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: {},
        effortByModel: {},
        worktreeEnabled: false,
        worktreeMode: null,
        worktreeCustomized: true,
        windowImported: true,
      });
      runHostDefaultsImportReplay(actions);

      expect(draft.getDraft().vendor).toBe('codex');
      expect(draft.getDraft().lastByVendor.codex.model).toBe('gpt-5-4');
      expect(draft.getDraft().modelGroup).toEqual({ type: 'route', id: 'group-fast' });
      expect(draft.getDraft().sourcePinned).toBe(false);
      expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-host', modelId: 'host-1' });
      expect(draft.getDraft().worktreeEnabled).toBe(false);
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('Rule 2c: replays plugin-engine effort tuning via updatePluginEngineEffortIfCurrent without resurrecting stale engine', () => {
    draft.setNewMakerDraftOwner('owner-a');
    try {
      draft.applyPluginEngineDraftRoute({
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        modelId: 'gpt-5-4',
        effort: 'medium',
      });
      beginHostDefaultsImportRecording('owner-a:1');
      expect(
        draft.updatePluginEngineEffortIfCurrent(
          {
            providerId: 'acp-plugin:cindy-codex-acp:codex',
            modelId: 'gpt-5-4',
            effort: 'high',
            fastMode: true,
          },
          { modelGroupId: null, modelGroupDeviceId: null, sourcePinned: true },
        ),
      ).toBe(true);
      const actions = consumeHostDefaultsImportActions('owner-a:1');

      draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: { codex: { model: 'gpt-5-4', effort: 'medium', providerId: 'openai' } },
        modelChosenByVendor: { codex: true },
        fastModeByModel: {},
        effortByModel: {},
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      });
      runHostDefaultsImportReplay(actions);
      expect(draft.getDraft().pluginEngine).toBeNull();
      expect(draft.getDraft().vendor).toBe('codex');

      draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
        selectedRoute: null,
        selectedAppDefaultRoute: {
          harness: 'acp',
          providerId: 'acp-plugin:cindy-codex-acp:codex',
          model: 'gpt-5-4',
          effort: 'medium',
          fastMode: false,
        },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: {
          providerId: 'acp-plugin:cindy-codex-acp:codex',
          modelId: 'gpt-5-4',
          effort: 'medium',
        },
        lastByVendor: {},
        modelChosenByVendor: {},
        fastModeByModel: {},
        effortByModel: {},
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      });
      runHostDefaultsImportReplay(actions);
      expect(draft.getDraft().pluginEngine).toMatchObject({
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        modelId: 'gpt-5-4',
        effort: 'high',
        fastMode: true,
      });
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('Rule 2d: replays multiple consecutive edits made during import in chronological order', () => {
    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    try {
      beginHostDefaultsImportRecording('owner-a:1');
      draft.setWorktreePreference(false);
      draft.setDraftPermissionMode('bypassPermissions');
      draft.setEffortForModel('claude-sonnet-4-6', 'high');
      draft.setEffortForModel('claude-sonnet-4-6', 'max');
      deviceMemory.setAgentDeviceModelEffort('peer-mac-2', 'codex', 'openai', 'gpt-5-4', 'high');

      const actions = consumeHostDefaultsImportActions('owner-a:1');
      const hostSnapshot = {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: { 'gpt-5-4': true },
        effortByModel: { 'gpt-5-4': 'medium' },
        providerModelMemory: {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'medium' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
        },
        agentDeviceModelMemory: {
          'peer-mac-1': {
            'codex:openai': { effortByModel: { 'gpt-5-4': 'low' }, fastByModel: {}, thinkingByModel: {} },
          },
        },
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      };
      memory.applyHostProviderModelMemory('owner-a', hostSnapshot.providerModelMemory);
      deviceMemory.applyHostAgentDeviceModelMemory('owner-a', hostSnapshot.agentDeviceModelMemory);
      draft.applyHostNewMakerDefaultsSnapshot('owner-a', hostSnapshot);
      runHostDefaultsImportReplay(actions);

      expect(draft.getDraft().worktreeEnabled).toBe(false);
      expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
      expect(draft.getDraft().effortByModel['claude-sonnet-4-6']).toBe('max');
      expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('medium');
      expect(draft.getDraft().fastModeByModel['gpt-5-4']).toBe(true);
      expect(memory.snapshotForSeed('owner-a')?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('medium');
      const devMem = deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a');
      expect(devMem?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('low');
      expect(devMem?.['peer-mac-2']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    } finally {
      cancelHostDefaultsImportRecording();
    }
  });

  it('preserves active remote deviceLink task target and workspace fields when hydrating Host defaults', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.patchDraft({
      deviceLinkDeviceId: 'peer-mac-remote',
      deviceLinkDeviceName: 'Studio Mac',
      workingDir: '/Users/peer/project-a',
      extraDirs: ['/Users/peer/extra'],
      writableDirs: ['/Users/peer/writable'],
    });
    expect(draft.getDraft().deviceLinkDeviceId).toBe('peer-mac-remote');
    expect(draft.getDraft().workingDir).toBe('/Users/peer/project-a');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high' },
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    });

    const after = draft.getDraft();
    expect(after.deviceLinkDeviceId).toBe('peer-mac-remote');
    expect(after.deviceLinkDeviceName).toBe('Studio Mac');
    expect(after.workingDir).toBe('/Users/peer/project-a');
    expect(after.extraDirs).toEqual(['/Users/peer/extra']);
    expect(after.writableDirs).toEqual(['/Users/peer/writable']);
    expect(after.vendor).toBe('codex');
    expect(after.worktreeEnabled).toBe(false);
    expect(after.permissionMode).toBe('auto');
  });

  it('preserves edits made before, during, and after a failed importFromWindow and replays them onto an already-migrated Host snapshot on reconnect', async () => {
    let rejectFirstImport: ((reason?: unknown) => void) | null = null;
    let attempt = 0;
    const hostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'default',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'low', permissionMode: 'default', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': false },
      effortByModel: { 'gpt-5-4': 'low' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    };
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    const importFromWindow = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<Record<string, unknown>>((_resolve, reject) => {
          rejectFirstImport = reject;
        });
      }
      return Promise.resolve(hostSnapshot);
    });
    const getSnapshot = vi.fn(async () => hostSnapshot);
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);

    draft.setWorktreePreference(false);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(false);

    const firstAttempt = hydrateHostNewMakerDefaults(true);
    draft.setEffortForModel('gpt-5-4', 'high');
    rejectFirstImport!(new Error('host offline'));
    expect(await firstAttempt).toBe(false);
    expect(syncNewMakerDraft).not.toHaveBeenCalled();

    draft.setDraftPermissionMode('bypassPermissions');
    syncNewMakerPrefs(undefined, true);
    expect(syncNewMakerDraft).not.toHaveBeenCalled();

    expect(await hydrateHostNewMakerDefaults(false)).toBe(true);
    expect(importFromWindow).toHaveBeenCalledTimes(2);
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('high');
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    const syncedPayload = syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(syncedPayload.permissionMode).toBe('bypassPermissions');
    expect(syncedPayload.worktreeEnabled).toBe(false);
    expect((syncedPayload.effortByModel as Record<string, string>)['gpt-5-4']).toBe('high');
  });

  it('clears recorded pre-import edits when switching accounts before first hydration succeeds', async () => {
    const ownerBSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'auto', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: {},
      effortByModel: { 'gpt-5-4': 'medium' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: true,
      windowImported: true,
    };
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    const importFromWindow = vi.fn()
      .mockRejectedValueOnce(new Error('offline during owner-a'))
      .mockResolvedValueOnce(ownerBSnapshot);
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot: vi.fn(async () => ownerBSnapshot), onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);
    draft.setWorktreePreference(false);
    draft.setDraftPermissionMode('bypassPermissions');
    draft.setEffortForModel('gpt-5-4', 'max');
    expect(await hydrateHostNewMakerDefaults(true)).toBe(false);

    draft.setNewMakerDraftOwner('owner-b');
    memory.setProviderModelMemoryOwner('owner-b');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-b');
    setDataOwnerGeneration('owner-b', 2);

    expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
    expect(draft.getDraft().worktreeEnabled).toBe(true);
    expect(draft.getDraft().permissionMode).toBe('auto');
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('medium');
    expect(syncNewMakerDraft).not.toHaveBeenCalled();
  });

  it('allows secondary and sidebar windows to hydrate via getSnapshot and sync local edits directly to Host without calling importFromWindow', async () => {
    for (const search of ['?secondaryWindow=1', '?sidebarWindow=1']) {
      __resetHostNewMakerDefaultsSyncForTests();
      dataOwnerGenerationTesting.reset();
      draft.__resetForTest();
      memory.__resetForTest();
      deviceMemory.__resetForTest();
      memStorage.clear();

      const hostSnapshot = {
        selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'medium', fastMode: false },
        selectedOverlay: { modelGroupId: null, pluginModel: null },
        selectedModelGroup: null,
        permissionMode: 'auto',
        selectedPluginEngine: null,
        lastByVendor: {
          codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'auto', providerId: 'openai' },
        },
        modelChosenByVendor: { codex: true },
        fastModeByModel: {},
        effortByModel: { 'gpt-5-4': 'medium' },
        providerModelMemory: {},
        agentDeviceModelMemory: {},
        worktreeEnabled: true,
        worktreeMode: 'on-demand',
        worktreeCustomized: false,
        windowImported: true,
      };
      const importFromWindow = vi.fn(async () => hostSnapshot);
      const getSnapshot = vi.fn(async () => hostSnapshot);
      const syncNewMakerDraft = vi.fn();
      const syncDesktopCcPrefs = vi.fn();
      vi.stubGlobal('window', {
        localStorage: memStorage,
        location: { search },
        electronAPI: {
          hostClientMode: true,
          hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
          syncNewMakerDraft,
          syncDesktopCcPrefs,
        },
      });

      draft.setNewMakerDraftOwner('owner-a');
      memory.setProviderModelMemoryOwner('owner-a');
      deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
      setDataOwnerGeneration('owner-a', 1);
      syncHostDefaultsRecordingForOwner();

      expect(await hydrateHostNewMakerDefaults(true)).toBe(true);
      expect(importFromWindow).not.toHaveBeenCalled();
      expect(getSnapshot).toHaveBeenCalledTimes(1);
      expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(true);

      draft.setDraftPermissionMode('bypassPermissions');
      syncNewMakerPrefs(undefined, true);
      expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
      expect((syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>).permissionMode).toBe('bypassPermissions');
    }
  });

  it('secondary window waits for primary window migration before adopting Host snapshot, then replays its edits and syncs to Host', async () => {
    let migrated = false;
    const emptyUnimportedSnapshot = {
      selectedRoute: null,
      selectedAppDefaultRoute: null,
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: null,
      selectedPluginEngine: null,
      lastByVendor: {},
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: false,
    };
    const migratedSnapshot = {
      ...emptyUnimportedSnapshot,
      permissionMode: 'auto',
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    };
    const importFromWindow = vi.fn();
    const getSnapshot = vi.fn(async () => (migrated ? migratedSnapshot : emptyUnimportedSnapshot));
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '?secondaryWindow=1' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    draft.setWorktreePreference(false);
    setDataOwnerGeneration('owner-a', 1);

    draft.setEffortForModel('gpt-5-4', 'max');
    expect(await hydrateHostNewMakerDefaults(true)).toBe(false);
    expect(importFromWindow).not.toHaveBeenCalled();
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(false);
    expect(syncNewMakerDraft).not.toHaveBeenCalled();

    migrated = true;
    expect(await hydrateHostNewMakerDefaults(false)).toBe(true);
    expect(canSendHostDefaultsSync({ dataOwnerId: 'owner-a', generation: 1 })).toBe(true);
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(draft.getDraft().permissionMode).toBe('auto');
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('max');
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    expect((syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>).effortByModel).toMatchObject({ 'gpt-5-4': 'max' });
  });

  it('refetches the latest Host snapshot when an onChanged refresh arrives during an in-flight importFromWindow', async () => {
    let resolveImport: ((snap: Record<string, unknown>) => void) | null = null;
    const staleImportSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'low', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: { codex: { model: 'gpt-5-4', effort: 'low', permissionMode: 'auto', providerId: 'openai' } },
      modelChosenByVendor: { codex: true },
      fastModeByModel: {},
      effortByModel: { 'gpt-5-4': 'low' },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: true,
      windowImported: true,
    };
    const newerHostSnapshot = {
      ...staleImportSnapshot,
      permissionMode: 'bypassPermissions',
      lastByVendor: { codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' } },
      effortByModel: { 'gpt-5-4': 'high' },
    };
    const importFromWindow = vi.fn(() => new Promise<Record<string, unknown>>((resolve) => {
      resolveImport = resolve;
    }));
    const getSnapshot = vi.fn(async () => newerHostSnapshot);
    const syncNewMakerDraft = vi.fn();
    const syncDesktopCcPrefs = vi.fn();
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: {
        hostClientMode: true,
        hostNewMakerDefaults: { importFromWindow, getSnapshot, onChanged: vi.fn(() => () => {}) },
        syncNewMakerDraft,
        syncDesktopCcPrefs,
      },
    });

    draft.setNewMakerDraftOwner('owner-a');
    memory.setProviderModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);

    const importPromise = hydrateHostNewMakerDefaults(true);
    expect(await hydrateHostNewMakerDefaults(false)).toBe(false);
    draft.setWorktreePreference(false);
    resolveImport!(staleImportSnapshot);

    expect(await importPromise).toBe(true);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().effortByModel['gpt-5-4']).toBe('high');
    expect(draft.getDraft().worktreeEnabled).toBe(false);
    expect(syncNewMakerDraft).toHaveBeenCalledTimes(1);
    const synced = syncNewMakerDraft.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(synced.permissionMode).toBe('bypassPermissions');
    expect(synced.worktreeEnabled).toBe(false);
  });

  it('preserves explicit selectedOverlay.pluginModel alongside remote device or ACP routes in Host snapshots', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: null,
      selectedAppDefaultRoute: {
        harness: 'codex',
        providerId: 'openai',
        model: 'gpt-5-4',
        effort: 'high',
        fastMode: false,
        agentDeviceId: 'peer-mac-1',
      },
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: { pluginId: 'acme.router', modelId: 'auto-smart' },
      },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: null,
      lastByVendor: {},
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'acme.router', modelId: 'auto-smart' });
    expect(draft.getDraft().remoteModelChoice?.deviceId).toBe('peer-mac-1');

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: null,
      selectedAppDefaultRoute: {
        harness: 'acp',
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        model: 'gpt-5-4',
        effort: 'medium',
        fastMode: false,
      },
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: { pluginId: 'acme.router', modelId: 'auto-acp' },
      },
      selectedModelGroup: null,
      permissionMode: 'auto',
      selectedPluginEngine: {
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        modelId: 'gpt-5-4',
        effort: 'medium',
      },
      lastByVendor: {},
      modelChosenByVendor: {},
      fastModeByModel: {},
      effortByModel: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
      worktreeCustomized: false,
      windowImported: true,
    });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'acme.router', modelId: 'auto-acp' });
    expect(draft.getDraft().pluginEngine?.providerId).toBe('acp-plugin:cindy-codex-acp:codex');
  });

  it('preserves another window newer workspace and remote target fields in shared storage when hydrating Host defaults', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.patchDraft({
      workingDir: '/Users/dash/old-window-dir',
      extraDirs: ['/Users/dash/old-extra'],
      writableDirs: ['/Users/dash/old-writable'],
    });
    const storageKey = 'xdt:newMakerDraft:v1:owner-a';
    const raw = memStorage.getItem(storageKey);
    expect(raw).not.toBeNull();
    const otherWindowRecord = {
      ...(JSON.parse(raw!) as Record<string, unknown>),
      workingDir: '/Users/dash/newer-window-dir',
      extraDirs: ['/Users/dash/newer-extra'],
      writableDirs: ['/Users/dash/newer-writable'],
      deviceLinkDeviceId: 'peer-mac-newer',
      deviceLinkDeviceName: 'Newer Mac',
    };
    memStorage.setItem(storageKey, JSON.stringify(otherWindowRecord));

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      selectedModelGroup: null,
      permissionMode: 'bypassPermissions',
      selectedPluginEngine: null,
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'bypassPermissions', providerId: 'openai' },
      },
      modelChosenByVendor: { codex: true },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high' },
      worktreeEnabled: false,
      worktreeMode: null,
      worktreeCustomized: true,
      windowImported: true,
    });

    expect(draft.getDraft().workingDir).toBe('/Users/dash/old-window-dir');
    expect(draft.getDraft().permissionMode).toBe('bypassPermissions');
    expect(draft.getDraft().worktreeEnabled).toBe(false);

    const persisted = JSON.parse(memStorage.getItem(storageKey)!) as Record<string, unknown>;
    expect(persisted.workingDir).toBe('/Users/dash/newer-window-dir');
    expect(persisted.extraDirs).toEqual(['/Users/dash/newer-extra']);
    expect(persisted.writableDirs).toEqual(['/Users/dash/newer-writable']);
    expect(persisted.deviceLinkDeviceId).toBe('peer-mac-newer');
    expect(persisted.deviceLinkDeviceName).toBe('Newer Mac');
    expect(persisted.permissionMode).toBe('bypassPermissions');
    expect(persisted.worktreeEnabled).toBe(false);
  });

  it('does not remap a previously confirmed favorite UID to a sibling favorite with the same config, while still remapping pending optimistic additions', async () => {
    const configA: favs.ModelFavoriteConfig = {
      providerId: 'openai',
      modelId: 'gpt-5-4',
      agent: 'codex',
      effort: 'medium',
    };
    const configB: favs.ModelFavoriteConfig = {
      providerId: 'openai',
      modelId: 'gpt-5-4',
      agent: 'codex',
      effort: 'high',
    };
    let hostItems: favs.ModelFavoriteItem[] = [
      { uid: 'fav-1', ...configB },
      { uid: 'fav-2', ...configA },
    ];
    const applyCalls: Array<{ kind: string; expected?: favs.ModelFavoriteItem; item?: favs.ModelFavoriteConfig }> = [];
    const hostModelFavorites = {
      get: vi.fn(async () => hostItems),
      apply: vi.fn(async (mutation: { kind: string; expected?: favs.ModelFavoriteItem; item?: favs.ModelFavoriteConfig }) => {
        applyCalls.push(mutation);
        if (mutation.kind === 'remove' && mutation.expected) {
          const target = hostItems.find(item => item.uid === mutation.expected!.uid);
          if (!target || target.effort !== mutation.expected.effort) {
            throw new Error('Favorite changed; refresh before retrying');
          }
          hostItems = hostItems.filter(item => item.uid !== target.uid);
          return hostItems;
        }
        if (mutation.kind === 'add' && mutation.item) {
          hostItems = [...hostItems, { uid: 'fav-99', ...mutation.item }];
          return hostItems;
        }
        if (mutation.kind === 'update' && mutation.expected && mutation.item) {
          const target = hostItems.find(item => item.uid === mutation.expected!.uid);
          if (!target || target.effort !== mutation.expected.effort) {
            throw new Error('Favorite changed; refresh before retrying');
          }
          hostItems = hostItems.map(item => (item.uid === target.uid ? { uid: target.uid, ...mutation.item! } : item));
          return hostItems;
        }
        return hostItems;
      }),
      importFromWindow: vi.fn(async () => hostItems),
      onChanged: vi.fn(() => () => {}),
    };
    vi.stubGlobal('window', {
      localStorage: memStorage,
      location: { search: '' },
      electronAPI: { hostClientMode: true, hostModelFavorites },
    });

    favs.setModelFavoritesOwner('owner-a');
    setDataOwnerGeneration('owner-a', 1);
    favs.replaceModelFavoritesFromHost('owner-a', [{ uid: 'fav-1', ...configA }]);
    favs.setModelFavoritesHostSynced('owner-a', true, 1);

    favs.recordHostConfirmedFavorites('owner-a', 1, hostItems);
    favs.removeModelFavorite('fav-1');
    await vi.waitFor(() => expect(hostModelFavorites.get).toHaveBeenCalledTimes(1));
    expect(applyCalls[0]?.kind).toBe('remove');
    expect(applyCalls[0]?.expected?.uid).toBe('fav-1');
    expect(favs.listModelFavorites()).toEqual(hostItems);

    const optimisticUid = favs.addModelFavorite({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      agent: 'cc',
      effort: 'low',
    });
    expect(optimisticUid).not.toBe('fav-99');
    favs.updateModelFavorite(optimisticUid, { effort: 'high' });
    favs.removeModelFavorite(optimisticUid);
    await vi.waitFor(() => expect(applyCalls).toHaveLength(4));
    expect(applyCalls[2]?.kind).toBe('update');
    expect(applyCalls[2]?.expected?.uid).toBe('fav-99');
    expect(applyCalls[3]?.kind).toBe('remove');
    expect(applyCalls[3]?.expected?.uid).toBe('fav-99');
    expect(favs.listModelFavorites()).toEqual([
      { uid: 'fav-1', ...configB },
      { uid: 'fav-2', ...configA },
    ]);
  });
});
