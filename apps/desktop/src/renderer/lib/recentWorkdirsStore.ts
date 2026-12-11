import {
  getDataOwnerGeneration,
  isDataOwnerPushCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

export interface RecentWorkdirEntry {
  path: string;
  lastUsedAt: string;
  exists: boolean;
  knownAgentKinds?: readonly string[];
}

let cache: RecentWorkdirEntry[] | null = null;
let activeOwner = getDataOwnerGeneration();
let requestGeneration = 0;
let inflight: { generation: number; promise: Promise<RecentWorkdirEntry[]> } | null = null;
const subs = new Set<() => void>();

function notify(): void {
  subs.forEach((fn) => fn());
}

async function fetchList(): Promise<RecentWorkdirEntry[]> {
  const api =
    typeof window !== 'undefined' ? window.electronAPI?.localDb?.recentWorkdirs : undefined;
  if (!api) return [];
  return api.list();
}

export const recentWorkdirsStore = {
  subscribe(fn: () => void): () => void {
    subs.add(fn);
    return () => {
      subs.delete(fn);
    };
  },

  get(): RecentWorkdirEntry[] | null {
    return cache;
  },

  async ensure(): Promise<void> {
    if (cache !== null) return;
    if (!inflight) {
      const generation = requestGeneration;
      const promise = fetchList()
        .then((data) => {
          if (generation !== requestGeneration) return data;
          cache = data;
          if (inflight?.generation === generation) inflight = null;
          notify();
          return data;
        })
        .catch((e) => {
          if (generation !== requestGeneration) return [];
          if (generation === requestGeneration && inflight?.generation === generation) {
            inflight = null;
          }
          throw e;
        });
      inflight = { generation, promise };
    }
    await inflight.promise;
  },

  async forceRefresh(): Promise<RecentWorkdirEntry[]> {
    requestGeneration += 1;
    cache = null;
    inflight = null;
    await this.ensure();
    return cache ?? [];
  },

  setDataOwner(owner: DataOwnerGeneration): void {
    if (
      activeOwner.dataOwnerId === owner.dataOwnerId &&
      activeOwner.generation === owner.generation
    ) {
      return;
    }
    activeOwner = { ...owner };
    requestGeneration += 1;
    cache = null;
    inflight = null;
    notify();
  },

  async remove(path: string): Promise<void> {
    if (cache) {
      cache = cache.filter((e) => e.path !== path);
      notify();
    }
    const api =
      typeof window !== 'undefined' ? window.electronAPI?.localDb?.recentWorkdirs : undefined;
    if (!api) return;
    try {
      await api.remove({ path });
    } catch {
      void this.forceRefresh().catch(() => {});
    }
  },

  reset(): void {
    requestGeneration += 1;
    cache = null;
    inflight = null;
    notify();
  },
};

if (typeof window !== 'undefined') {
  const sessionsPush = window.electronAPI?.localDb?.sessionsPush;
  if (sessionsPush) {
    sessionsPush.onCreated((_payload, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      void recentWorkdirsStore.forceRefresh().catch(() => {
      });
    });
  }
  const recentApi = window.electronAPI?.localDb?.recentWorkdirs;
  if (recentApi?.onChanged) {
    recentApi.onChanged((_payload, ownerStamp) => {
      if (!isDataOwnerPushCurrent(ownerStamp)) return;
      void recentWorkdirsStore.forceRefresh().catch(() => {
      });
    });
  }
}
