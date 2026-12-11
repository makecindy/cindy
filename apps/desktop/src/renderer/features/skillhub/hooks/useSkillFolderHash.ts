import { useEffect, useState } from 'react';
import { invalidatePublishComparison } from './useSkillPublishComparison';

const HASH_TTL_MS = 30_000;

interface FolderManifestEntry {
  path: string;
  sha256: string;
}

interface HashCacheEntry {
  hash: string;
  manifest: FolderManifestEntry[] | null;
  at: number;
}

const hashCache = new Map<string, HashCacheEntry>();

const invalidationListeners = new Map<string, Set<() => void>>();

function notifyInvalidation(absolutePath: string): void {
  invalidationListeners.get(absolutePath)?.forEach((cb) => cb());
}

export function invalidateHash(absolutePath: string): void {
  invalidatePublishComparison(absolutePath);
  hashCache.delete(absolutePath);
  notifyInvalidation(absolutePath);
}

export async function prefetchFolderHash(absolutePath: string): Promise<void> {
  if (!absolutePath) return;
  const cached = hashCache.get(absolutePath);
  if (cached && Date.now() - cached.at < HASH_TTL_MS) return;
  try {
    const res = await window.electronAPI.skillhub.getFolderHash(absolutePath);
    if (res.success && res.folderHash) {
      hashCache.set(absolutePath, {
        hash: res.folderHash,
        manifest: res.manifest ?? null,
        at: Date.now(),
      });
    }
  } catch {
  }
}

interface UseSkillFolderHashResult {
  folderHash: string | null;
  manifest: FolderManifestEntry[] | null;
  loading: boolean;
  error: string | null;
}

export function useSkillFolderHash(
  absolutePath: string | null | undefined,
  options?: { force?: boolean },
): UseSkillFolderHashResult {
  const [folderHash, setFolderHash] = useState<string | null>(null);
  const [manifest, setManifest] = useState<FolderManifestEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalidationBump, setInvalidationBump] = useState(0);
  const force = options?.force ?? false;

  const [trackedPath, setTrackedPath] = useState(absolutePath ?? null);
  if ((absolutePath ?? null) !== trackedPath) {
    setTrackedPath(absolutePath ?? null);
    const cached = absolutePath ? hashCache.get(absolutePath) : null;
    const fresh = cached && Date.now() - cached.at < HASH_TTL_MS ? cached : null;
    setFolderHash(fresh?.hash ?? null);
    setManifest(fresh?.manifest ?? null);
    setError(null);
    setLoading(absolutePath != null && fresh === null);
  }

  useEffect(() => {
    if (!absolutePath) return;
    const listener = () => setInvalidationBump((n) => n + 1);
    let set = invalidationListeners.get(absolutePath);
    if (!set) {
      set = new Set();
      invalidationListeners.set(absolutePath, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) invalidationListeners.delete(absolutePath);
    };
  }, [absolutePath]);

  useEffect(() => {
    if (!absolutePath) {
      setFolderHash(null);
      setManifest(null);
      setLoading(false);
      setError(null);
      return;
    }

    if (!force) {
      const cached = hashCache.get(absolutePath);
      if (cached && Date.now() - cached.at < HASH_TTL_MS) {
        setFolderHash(cached.hash);
        setManifest(cached.manifest);
        setLoading(false);
        setError(null);
        return;
      }
    }

    let cancelled = false;
    const seeded = hashCache.get(absolutePath);
    const seededFresh = seeded && Date.now() - seeded.at < HASH_TTL_MS ? seeded : null;
    if (seededFresh === null) setLoading(true);
    setError(null);

    window.electronAPI.skillhub
      .getFolderHash(absolutePath)
      .then((res) => {
        if (cancelled) return;
        if (res.success && res.folderHash) {
          const m = res.manifest ?? null;
          hashCache.set(absolutePath, { hash: res.folderHash, manifest: m, at: Date.now() });
          setFolderHash(res.folderHash);
          setManifest(m);
        } else {
          setError(res.error ?? 'hash computation failed');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [absolutePath, invalidationBump, force]);

  return { folderHash, manifest, loading, error };
}
