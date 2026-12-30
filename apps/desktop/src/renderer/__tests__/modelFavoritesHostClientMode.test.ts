import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
});
