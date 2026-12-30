import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as favs from '@/state/modelFavorites';
import * as draft from '@/state/newMakerDraft';
import * as memory from '@/state/providerModelMemory';
import * as deviceMemory from '@/state/agentDeviceModelMemory';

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
});
