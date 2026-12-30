import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as favs from '@/state/modelFavorites';
import * as draft from '@/state/newMakerDraft';
import * as memory from '@/state/providerModelMemory';
import * as deviceMemory from '@/state/agentDeviceModelMemory';
import { mergeInterveningWindowDefaults } from '@/state/appDefaultModelMirror';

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
  vi.stubGlobal('window', { localStorage: memStorage });
  vi.stubGlobal('localStorage', memStorage);
  favs.__resetForTest();
  draft.__resetForTest();
  memory.__resetForTest();
  deviceMemory.__resetForTest();
});

afterEach(() => {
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

  it('preserves local agentDeviceModelMemory when Host snapshot omits the field', () => {
    deviceMemory.setAgentDeviceModelMemoryOwner('owner-a');
    deviceMemory.setAgentDeviceModelEffort('peer-mac-1', 'codex', 'openai', 'gpt-5-4', 'high');
    deviceMemory.setAgentDeviceModelFast('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);
    deviceMemory.setAgentDeviceModelThinking('peer-mac-1', 'codex', 'openai', 'gpt-5-4', true);

    deviceMemory.applyHostAgentDeviceModelMemory('owner-a', undefined);
    const preserved = deviceMemory.snapshotAllAgentDeviceModelMemoryForOwner('owner-a');
    expect(preserved?.['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    expect(preserved?.['peer-mac-1']?.['codex:openai']?.fastByModel['gpt-5-4']).toBe(true);
    expect(preserved?.['peer-mac-1']?.['codex:openai']?.thinkingByModel['gpt-5-4']).toBe(true);
  });

  it('hydrates and clears selectedOverlay.pluginModel alongside the Host route', () => {
    draft.setNewMakerDraftOwner('owner-a');
    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: { pluginId: 'plugin-alpha', modelId: 'alpha-1' },
      },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', providerId: 'anthropic' },
      },
      worktreeEnabled: true,
    });
    expect(draft.getDraft().pluginModel).toEqual({ pluginId: 'plugin-alpha', modelId: 'alpha-1' });
    expect(draft.getDraft().defaultTupleCustomized).toBe(true);

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: null,
      },
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', providerId: 'openai' },
      },
      worktreeEnabled: true,
    });
    expect(draft.getDraft().vendor).toBe('codex');
    expect(draft.getDraft().pluginModel).toBeNull();
    expect(draft.getDraft().sourcePinned).toBe(true);
    expect(draft.getDraft().pluginEngineSourcePinned).toBe(false);

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      selectedModelGroup: { type: 'route', id: 'group-auto' },
      selectedOverlay: { modelGroupId: 'group-auto', pluginModel: null },
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', providerId: 'openai' },
      },
      worktreeEnabled: true,
    });
    expect(draft.getDraft().sourcePinned).toBe(false);

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', providerId: 'openai' },
      },
      worktreeEnabled: true,
    });
    expect(draft.getDraft().sourcePinned).toBe(true);

    draft.applyHostNewMakerDefaultsSnapshot('owner-a', {
      selectedPluginEngine: { providerId: 'acp-plugin:cindy-codex-acp:codex', modelId: 'gpt-5-4' },
      selectedAppDefaultRoute: {
        harness: 'acp',
        providerId: 'acp-plugin:cindy-codex-acp:codex',
        model: 'gpt-5-4',
        fastMode: false,
      },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      worktreeEnabled: true,
    });
    expect(draft.getDraft().pluginEngineSourcePinned).toBe(true);
  });

  it('keeps Host route intact when intervening local edit only changes overlay or modelGroup', () => {
    const preWindow = {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'ask', providerId: 'anthropic' },
      },
      providerModelMemory: {},
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
    };
    const hostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      lastByVendor: {
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
      },
      providerModelMemory: {},
      worktreeEnabled: false,
      windowImported: true,
    };
    const postPluginOverlay = {
      ...structuredClone(preWindow),
      selectedOverlay: {
        modelGroupId: null,
        pluginModel: { pluginId: 'plugin-beta', modelId: 'beta-1' },
      },
    };
    const mergedOverlay = mergeInterveningWindowDefaults(hostSnapshot, preWindow, postPluginOverlay);
    expect((mergedOverlay.selectedRoute as { harness?: string }).harness).toBe('codex');
    expect((mergedOverlay.selectedAppDefaultRoute as { harness?: string }).harness).toBe('codex');
    expect(mergedOverlay.selectedOverlay).toEqual({
      modelGroupId: null,
      pluginModel: { pluginId: 'plugin-beta', modelId: 'beta-1' },
    });

    const postGroup = {
      ...structuredClone(preWindow),
      selectedModelGroup: { type: 'route', id: 'group-fast' },
      selectedOverlay: { modelGroupId: 'group-fast', pluginModel: null },
      selectedAppDefaultRoute: {
        harness: 'claude',
        providerId: 'anthropic',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        fastMode: false,
        modelGroup: 'group-fast',
      },
    };
    const mergedGroup = mergeInterveningWindowDefaults(hostSnapshot, preWindow, postGroup);
    expect((mergedGroup.selectedRoute as { harness?: string }).harness).toBe('codex');
    expect((mergedGroup.selectedAppDefaultRoute as { harness?: string; modelGroup?: string })).toMatchObject({
      harness: 'codex',
      model: 'gpt-5-4',
      modelGroup: 'group-fast',
    });
    expect(mergedGroup.selectedModelGroup).toEqual({ type: 'route', id: 'group-fast' });
  });

  it('merges imported Host defaults with intervening local edits without erasing Host-only preferences', () => {
    const preWindow = {
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      permissionMode: 'ask',
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'ask', providerId: 'anthropic' },
        codex: { model: 'gpt-5-4', effort: 'medium', permissionMode: 'ask', providerId: 'openai' },
        pi: { model: 'glm-5', effort: 'medium', permissionMode: 'ask', providerId: null },
      },
      modelChosenByVendor: { cc: true, codex: false, pi: false },
      fastModeByModel: {},
      effortByModel: { 'claude-sonnet-4-6': 'medium' },
      providerModelMemory: {
        'claude-code:anthropic': { effortByModel: { 'claude-sonnet-4-6': 'medium' }, fastByModel: {}, thinkingByModel: {} },
      },
      agentDeviceModelMemory: {},
      worktreeEnabled: true,
      worktreeMode: 'on-demand',
    };
    const hostSnapshot = {
      selectedRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedAppDefaultRoute: { harness: 'codex', providerId: 'openai', model: 'gpt-5-4', effort: 'high', fastMode: true },
      selectedOverlay: { modelGroupId: null, pluginModel: null },
      permissionMode: 'auto',
      lastByVendor: {
        cc: { model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'auto', providerId: 'anthropic' },
        codex: { model: 'gpt-5-4', effort: 'high', permissionMode: 'auto', providerId: 'openai' },
      },
      modelChosenByVendor: { cc: true, codex: true, pi: false },
      fastModeByModel: { 'gpt-5-4': true },
      effortByModel: { 'gpt-5-4': 'high', 'claude-sonnet-4-6': 'medium' },
      providerModelMemory: {
        'codex:openai': { effortByModel: { 'gpt-5-4': 'high' }, fastByModel: { 'gpt-5-4': true }, thinkingByModel: {} },
        'claude-code:anthropic': { effortByModel: { 'claude-sonnet-4-6': 'medium' }, fastByModel: {}, thinkingByModel: {} },
      },
      agentDeviceModelMemory: {
        'peer-mac-1': {
          'codex:openai': { effortByModel: { 'gpt-5-4': 'max' }, fastByModel: {}, thinkingByModel: {} },
        },
      },
      worktreeEnabled: false,
      worktreeCustomized: true,
      windowImported: true,
    };
    const postWindow = {
      ...structuredClone(preWindow),
      selectedRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'max', fastMode: false },
      selectedAppDefaultRoute: { harness: 'claude', providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'max', fastMode: false },
      effortByModel: { 'claude-sonnet-4-6': 'max' },
      lastByVendor: {
        ...structuredClone(preWindow.lastByVendor),
        cc: { model: 'claude-sonnet-4-6', effort: 'max', permissionMode: 'ask', providerId: 'anthropic' },
      },
      providerModelMemory: {
        'claude-code:anthropic': { effortByModel: { 'claude-sonnet-4-6': 'max' }, fastByModel: {}, thinkingByModel: {} },
      },
    };

    const merged = mergeInterveningWindowDefaults(hostSnapshot, preWindow, postWindow);
    expect(merged.worktreeEnabled).toBe(false);
    expect(merged.permissionMode).toBe('auto');
    expect((merged.selectedRoute as { harness?: string }).harness).toBe('codex');
    expect((merged.fastModeByModel as Record<string, unknown>)['gpt-5-4']).toBe(true);
    expect((merged.effortByModel as Record<string, unknown>)['gpt-5-4']).toBe('high');
    expect((merged.effortByModel as Record<string, unknown>)['claude-sonnet-4-6']).toBe('max');
    const mergedMemory = merged.providerModelMemory as Record<string, { effortByModel: Record<string, string> }>;
    expect(mergedMemory['codex:openai']?.effortByModel['gpt-5-4']).toBe('high');
    expect(mergedMemory['claude-code:anthropic']?.effortByModel['claude-sonnet-4-6']).toBe('max');
    const mergedDevice = merged.agentDeviceModelMemory as Record<string, Record<string, { effortByModel: Record<string, string> }>>;
    expect(mergedDevice['peer-mac-1']?.['codex:openai']?.effortByModel['gpt-5-4']).toBe('max');
  });
});
