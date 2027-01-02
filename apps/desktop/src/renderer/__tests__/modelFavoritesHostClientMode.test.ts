import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { __testing as dataOwnerGenerationTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as favs from '@/state/modelFavorites';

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
  favs.__resetForTest();
});

afterEach(() => {
  dataOwnerGenerationTesting.reset();
  favs.__resetForTest();
});

describe('hostClientMode modelFavorites sync', () => {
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
    expect(favs.isModelFavoritesHostSynced('owner-a')).toBe(false);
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
