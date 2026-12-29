export const PARTIAL_RESUME_MAX_ENTRIES = 4;
export const PARTIAL_RESUME_MAX_BYTES = 32 * 1024 * 1024;
export const PARTIAL_RESUME_TTL_MS = 5 * 60_000;

export interface PartialPeerDownload {
  owner: string;
  device: string;
  url: string;
  uri: string;
  received: number;
  totalSize: number;
  mimeType: string;
  version: string;
  savedAt: number;
  dispose: () => void;
}

export type SavePartialPeerDownloadInput = Omit<PartialPeerDownload, 'savedAt'> & {
  savedAt?: number;
};

export interface PeerFileResumeStoreOptions {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

export function partialDownloadKey(owner: string, device: string, url: string): string {
  return JSON.stringify([owner, device, url]);
}

export function createPeerFileResumeStore(options: PeerFileResumeStoreOptions = {}) {
  const maxEntries = options.maxEntries ?? PARTIAL_RESUME_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? PARTIAL_RESUME_MAX_BYTES;
  const ttlMs = options.ttlMs ?? PARTIAL_RESUME_TTL_MS;
  const now = options.now ?? Date.now;

  const entries = new Map<string, PartialPeerDownload>();
  let totalBytes = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  const safeDispose = (entry: PartialPeerDownload) => {
    try {
      entry.dispose();
    } catch {
    }
  };

  const removeEntry = (key: string, dispose: boolean): PartialPeerDownload | null => {
    const existing = entries.get(key);
    if (!existing) return null;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.received);
    if (dispose) safeDispose(existing);
    return existing;
  };

  const pruneExpired = (): void => {
    const cutoff = now() - ttlMs;
    for (const [key, entry] of [...entries]) {
      if (entry.savedAt <= cutoff) removeEntry(key, true);
    }
  };

  const scheduleExpiry = (): void => {
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    if (entries.size === 0) return;
    const nextExpiry = Math.min(...[...entries.values()].map(entry => entry.savedAt + ttlMs));
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      pruneExpired();
      scheduleExpiry();
    }, Math.max(0, nextExpiry - now()));
  };

  return {
    save(input: SavePartialPeerDownloadInput): boolean {
      pruneExpired();
      const version = input.version.trim();
      if (
        !input.owner
        || !input.device
        || !input.url
        || !input.uri
        || !version
        || !Number.isSafeInteger(input.received)
        || !Number.isSafeInteger(input.totalSize)
        || input.received <= 0
        || input.received >= input.totalSize
        || input.received > maxBytes
        || maxEntries <= 0
      ) {
        return false;
      }
      const key = partialDownloadKey(input.owner, input.device, input.url);
      removeEntry(key, true);
      while (entries.size >= maxEntries || totalBytes + input.received > maxBytes) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        removeEntry(oldestKey, true);
      }
      if (entries.size >= maxEntries || totalBytes + input.received > maxBytes) {
        return false;
      }
      entries.set(key, {
        ...input,
        version,
        savedAt: input.savedAt ?? now(),
      });
      totalBytes += input.received;
      scheduleExpiry();
      return true;
    },

    peek(owner: string, device: string, url: string) {
      pruneExpired();
      return entries.get(partialDownloadKey(owner, device, url));
    },

    take(owner: string, device: string, url: string): PartialPeerDownload | null {
      pruneExpired();
      const key = partialDownloadKey(owner, device, url);
      const entry = removeEntry(key, false);
      scheduleExpiry();
      return entry;
    },

    discard(owner: string, device: string, url: string): void {
      pruneExpired();
      removeEntry(partialDownloadKey(owner, device, url), true);
      scheduleExpiry();
    },

    clearForDevice(device: string): void {
      for (const [key, entry] of [...entries]) {
        if (entry.device === device) removeEntry(key, true);
      }
      scheduleExpiry();
    },

    clearAll(): void {
      for (const key of [...entries.keys()]) {
        removeEntry(key, true);
      }
      scheduleExpiry();
    },

    size(): number {
      pruneExpired();
      scheduleExpiry();
      return entries.size;
    },

    bytes(): number {
      pruneExpired();
      scheduleExpiry();
      return totalBytes;
    },
  };
}

export function createPeerDownloadResumeStore() {
  const files = createPeerFileResumeStore();
  const videos = createPeerFileResumeStore({ maxBytes: 512 * 1024 ** 2, ttlMs: 6 * 60 * 60_000 });
  return {
    peekVideo: videos.peek,
    save(input: SavePartialPeerDownloadInput) {
      const video = input.mimeType.startsWith('video/');
      const saved = (video ? videos : files).save(input);
      if (saved) (video ? files : videos).discard(input.owner, input.device, input.url);
      return saved;
    },
    take(owner: string, device: string, url: string) {
      return videos.take(owner, device, url) ?? files.take(owner, device, url);
    },
    discard(owner: string, device: string, url: string) {
      videos.discard(owner, device, url);
      files.discard(owner, device, url);
    },
    clearForDevice(device: string) {
      videos.clearForDevice(device);
      files.clearForDevice(device);
    },
    clearAll() {
      videos.clearAll();
      files.clearAll();
    },
  };
}

export const peerDownloadResumes = createPeerDownloadResumeStore();
