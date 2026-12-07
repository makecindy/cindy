/**
 * projectIconDiskCacheExpo.ts — Expo FileSystem binding for mobile project icon disk cache.
 *
 * Stores binary icon files under `Paths.cache/project-icons/<sha256(ownerKey)>/` so each
 * account has an isolated cache directory and React Native renders local `file://` URIs
 * directly instead of decoding 100–200 KB base64 strings on every mount.
 */
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import {
  createProjectIconDiskCache,
  type ProjectIconDiskCache,
  type ProjectIconDiskCacheIO,
} from './projectIconDiskCache';

const ROOT_DIR_NAME = 'project-icons';
const INDEX_FILE_NAME = 'index.json';
const INDEX_TMP_NAME = 'index.json.tmp';

type DiskCacheFactory = (ownerKey: string) => ProjectIconDiskCache | null;

const caches = new Map<string, Promise<ProjectIconDiskCache | null>>();
let clearing: Promise<void> | null = null;
let customFactory: DiskCacheFactory | null = null;
const deviceEvictListeners = new Set<(deviceId: string) => void>();

export function registerProjectIconDeviceEvictor(
  listener: (deviceId: string) => void,
): () => void {
  deviceEvictListeners.add(listener);
  return () => {
    deviceEvictListeners.delete(listener);
  };
}

function ownerDirName(ownerKey: string): string {
  return `owner-${bytesToHex(sha256(utf8ToBytes(ownerKey)))}`;
}

async function createExpoIO(ownerKey: string): Promise<ProjectIconDiskCacheIO | null> {
  try {
    const { Directory, File, Paths } = await import('expo-file-system');
    if (!Directory || !File || !Paths?.cache) return null;
    const root = new Directory(Paths.cache, ROOT_DIR_NAME);
    const dir = new Directory(root, ownerDirName(ownerKey));
    return {
      ensureDir() {
        dir.create({ intermediates: true, idempotent: true });
      },
      async readIndexText() {
        const file = new File(dir, INDEX_FILE_NAME);
        if (!file.exists) return null;
        return file.text();
      },
      writeIndexText(text) {
        const tmp = new File(dir, INDEX_TMP_NAME);
        tmp.writeSync(text);
        tmp.moveSync(new File(dir, INDEX_FILE_NAME), { overwrite: true });
      },
      fileExists(name) {
        return new File(dir, name).exists;
      },
      fileUri(name) {
        return new File(dir, name).uri;
      },
      deleteFile(name) {
        const file = new File(dir, name);
        if (file.exists) file.delete();
      },
      async writeFileBase64(name, base64) {
        const tmp = new File(dir, `${name}.wb.tmp`);
        try {
          const FileSystem = await import('expo-file-system/legacy');
          await FileSystem.writeAsStringAsync(tmp.uri, base64, {
            encoding: FileSystem.EncodingType.Base64,
          });
          const size = tmp.size ?? 0;
          if (size <= 0) {
            if (tmp.exists) tmp.delete();
            return null;
          }
          tmp.moveSync(new File(dir, name), { overwrite: true });
          return size;
        } catch {
          try {
            if (tmp.exists) tmp.delete();
          } catch {
            /* best-effort temp cleanup */
          }
          return null;
        }
      },
      listFiles() {
        return dir
          .list()
          .filter((item): item is InstanceType<typeof File> => item instanceof File)
          .map((file) => file.name)
          .filter((name) => name !== INDEX_FILE_NAME && name !== INDEX_TMP_NAME);
      },
    };
  } catch {
    return null;
  }
}

export function extractMobileProjectIconOwnerKey(owner: unknown): string | null {
  if (!owner || typeof owner !== 'object') return null;
  const record = owner as { accountKey?: unknown; accountId?: unknown; switching?: unknown };
  if (record.switching === true) return null;
  if (typeof record.accountKey === 'string' && record.accountKey.trim()) {
    return record.accountKey.trim();
  }
  if (typeof record.accountId === 'string' && record.accountId.trim()) {
    return record.accountId.trim();
  }
  return null;
}

export async function openMobileProjectIconDiskCache(
  owner: unknown,
): Promise<ProjectIconDiskCache | null> {
  const ownerKey = extractMobileProjectIconOwnerKey(owner);
  if (!ownerKey) return null;
  while (clearing) await clearing;
  const existing = caches.get(ownerKey);
  if (existing) return existing;
  const factory = customFactory;
  const pending = Promise.resolve().then(async () => {
    if (factory) return factory(ownerKey);
    const io = await createExpoIO(ownerKey);
    return io ? createProjectIconDiskCache(io) : null;
  }).catch(() => null).then((cache) => {
    if (caches.get(ownerKey) !== pending) return null;
    if (!cache) caches.delete(ownerKey);
    return cache;
  });
  caches.set(ownerKey, pending);
  return pending;
}

export async function evictMobileProjectIconDiskCacheForDevice(
  deviceId: string,
): Promise<void> {
  const trimmed = deviceId.trim();
  if (!trimmed) return;
  for (const listener of deviceEvictListeners) {
    try {
      listener(trimmed);
    } catch {
      /* isolate listener errors */
    }
  }
  await Promise.all(
    [...caches.values()].map(async (pending) => {
      const cache = await pending;
      await cache?.clearDevice(trimmed).catch(() => undefined);
    }),
  );
}

export function clearProjectIconDiskCache(): Promise<void> {
  if (clearing) return clearing;
  const activeCaches = [...caches.values()];
  caches.clear();
  const factory = customFactory;
  clearing = (async () => {
    await Promise.all(activeCaches.map(async (pending) => {
      const cache = await pending;
      await cache?.clearAll().catch(() => undefined);
    }));
    if (factory) return;
    try {
      const { Directory, Paths } = await import('expo-file-system');
      if (!Directory || !Paths?.cache) return;
      const root = new Directory(Paths.cache, ROOT_DIR_NAME);
      if (root.exists) root.delete();
    } catch {
      return;
    }
  })().finally(() => { clearing = null; });
  return clearing;
}

export function setProjectIconDiskCacheFactoryForTests(
  factory: DiskCacheFactory | null,
): void {
  caches.clear();
  customFactory = factory;
}
