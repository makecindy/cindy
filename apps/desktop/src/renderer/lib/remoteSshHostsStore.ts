import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const pendingRestarts = new Map<string, number>();
subscribeDataOwnerGeneration(() => pendingRestarts.clear());

function withRestartStatus(host: RemoteHostSnapshot): RemoteHostSnapshot {
  return pendingRestarts.has(host.config.id) && pendingRestarts.get(host.config.id) === host.statusChangedAt
    ? { ...host, codexRestartPending: true } : host;
}

let cache: RemoteHostSnapshot[] | null = null;
let inflight: Promise<RemoteHostSnapshot[]> | null = null;
let revision = 0;
const subscribers = new Set<() => void>();

function notify(): void {
  subscribers.forEach((subscriber) => subscriber());
}

async function fetchHosts(): Promise<RemoteHostSnapshot[]> {
  const api = typeof window !== 'undefined' ? window.electronAPI?.remoteSsh : undefined;
  if (!api) return [];
  const result = await api.list();
  return result.hosts;
}

export const remoteSshHostsStore = {
  subscribe(subscriber: () => void): () => void {
    subscribers.add(subscriber);
    return () => {
      subscribers.delete(subscriber);
    };
  },

  get(): RemoteHostSnapshot[] | null {
    return cache;
  },

  replace(hosts: readonly RemoteHostSnapshot[]): RemoteHostSnapshot[] {
    revision += 1;
    const next = hosts.map(withRestartStatus);
    cache = next;
    inflight = null;
    notify();
    return next;
  },

  remove(id: string): void {
    pendingRestarts.delete(id);
    revision += 1;
    inflight = null;
    if (cache === null) return;
    const next = cache.filter((host) => host.config.id !== id);
    if (next.length === cache.length) return;
    cache = next;
    notify();
  },

  async ensure(): Promise<void> {
    if (cache !== null) return;
    if (!inflight) {
      const requestRevision = revision;
      const request = fetchHosts();
      inflight = request;
      try {
        const hosts = await request;
        if (inflight === request && revision === requestRevision) {
          cache = hosts.map(withRestartStatus);
          notify();
        }
      } finally {
        if (inflight === request) inflight = null;
      }
      return;
    }
    await inflight;
  },

  reset(): void {
    pendingRestarts.clear();
    revision += 1;
    cache = null;
    inflight = null;
    notify();
  },
};

if (typeof window !== 'undefined') {
  const api = window.electronAPI?.remoteSsh;
  if (api) {
    api.onHostsChanged?.((result) => remoteSshHostsStore.replace(result.hosts));
    api.onStatusChanged((snapshot) => {
      if (snapshot.codexRestartPending) pendingRestarts.set(snapshot.config.id, snapshot.statusChangedAt);
      else pendingRestarts.delete(snapshot.config.id);
      if (cache === null) return;
      const index = cache.findIndex((host) => host.config.id === snapshot.config.id);
      cache =
        index === -1
          ? [...cache, snapshot]
          : cache.map((host, hostIndex) => (hostIndex === index ? snapshot : host));
      notify();
    });
  }
}
