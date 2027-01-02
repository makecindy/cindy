import { isMcpAppFileVersion } from '@cindy/maker-shared/mcp-apps';
import {
  isMobileAuthOwnerCurrent,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { RemoteMediaDiskCache } from './remoteMediaDiskCache';

export const MCP_APP_FILE_DISK_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024;

export interface McpAppFileCacheEntry {
  version: string;
  size: number;
}

export interface McpAppFileCache {
  peek(uri: string): Promise<McpAppFileCacheEntry | null>;
  readBase64(uri: string, version: string, expectedSize: number): Promise<string | null>;
  storeBase64(uri: string, base64: string, mimeType: string, size: number, version: string): Promise<boolean>;
  remove(uri: string): Promise<void>;
}

export interface McpAppDiskBackend {
  disk: RemoteMediaDiskCache;
  readBase64(uri: string): Promise<string | null>;
}

interface AccountDiskSlot {
  backend: Promise<McpAppDiskBackend | null>;
  pendingWrites: Map<string, Promise<boolean>>;
}

type BackendOpener = (accountKey: string) => Promise<McpAppDiskBackend>;

const defaultBackendOpener: BackendOpener = async accountKey => {
  const { openExpoMcpAppDiskCache } = await import('./mcpAppFileDiskCacheExpo');
  return openExpoMcpAppDiskCache(accountKey);
};

let backendOpener: BackendOpener = defaultBackendOpener;
const accountSlots = new Map<string, AccountDiskSlot>();

function expectedBase64Length(size: number): number {
  return Math.ceil(size / 3) * 4;
}

function sourceKeyOf(deviceId: string, fileScope: string, uri: string): string {
  return JSON.stringify([deviceId, fileScope, uri]);
}

function getAccountSlot(accountKey: string): AccountDiskSlot {
  let slot = accountSlots.get(accountKey);
  if (!slot) {
    const pendingWrites = new Map<string, Promise<boolean>>();
    const backend = backendOpener(accountKey).catch(() => {
      if (accountSlots.get(accountKey) === slot) accountSlots.delete(accountKey);
      return null;
    });
    slot = { backend, pendingWrites };
    accountSlots.set(accountKey, slot);
  }
  return slot;
}

export function createScopedMcpAppFileCache(
  getBackend: () => Promise<McpAppDiskBackend | null>,
  pendingWrites: Map<string, Promise<boolean>>,
  deviceId: string,
  fileScope: string,
  isCurrent: () => boolean,
  maxBytes = MCP_APP_FILE_DISK_CACHE_MAX_BYTES,
): McpAppFileCache {
  const waitPending = async (key: string): Promise<void> => {
    const pending = pendingWrites.get(key);
    if (pending) await pending.catch(() => false);
  };

  return {
    async peek(uri) {
      if (!isCurrent()) return null;
      const key = sourceKeyOf(deviceId, fileScope, uri);
      await waitPending(key);
      if (!isCurrent()) return null;
      const backend = await getBackend();
      if (!backend || !isCurrent()) return null;
      const hit = await backend.disk.lookup(key).catch(() => null);
      if (!hit || !isCurrent()) return null;
      if (!isMcpAppFileVersion(hit.version) || hit.size <= 0 || hit.size > MAX_SINGLE_FILE_BYTES) return null;
      return { version: hit.version, size: hit.size };
    },

    async readBase64(uri, version, expectedSize) {
      if (!isCurrent() || !isMcpAppFileVersion(version) || expectedSize <= 0 || expectedSize > MAX_SINGLE_FILE_BYTES) {
        return null;
      }
      const key = sourceKeyOf(deviceId, fileScope, uri);
      await waitPending(key);
      if (!isCurrent()) return null;
      const backend = await getBackend();
      if (!backend || !isCurrent()) return null;
      let release: (() => void) | undefined;
      const hit = await backend.disk.lookup(key, version, (_uri, protect) => {
        release = protect();
      }).catch(() => null);
      if (!hit) {
        release?.();
        return null;
      }
      try {
        if (!isCurrent() || hit.size !== expectedSize) return null;
        const data = await backend.readBase64(hit.uri).catch(() => null);
        if (!isCurrent()) return null;
        if (typeof data !== 'string' || data.length !== expectedBase64Length(expectedSize)) {
          await backend.disk.remove(key, hit).catch(() => {});
          return null;
        }
        return data;
      } finally {
        release?.();
      }
    },

    async storeBase64(uri, base64, mimeType, size, version) {
      if (
        !isCurrent() ||
        !isMcpAppFileVersion(version) ||
        size <= 0 ||
        size > MAX_SINGLE_FILE_BYTES ||
        size > maxBytes ||
        base64.length !== expectedBase64Length(size)
      ) {
        return false;
      }
      const key = sourceKeyOf(deviceId, fileScope, uri);
      const previous = pendingWrites.get(key);
      const run = async (): Promise<boolean> => {
        if (!isCurrent()) return false;
        const backend = await getBackend();
        if (!backend || !isCurrent()) return false;
        const hasSpace = await backend.disk.prune(size, key).catch(() => false);
        if (!hasSpace || !isCurrent()) return false;
        return backend.disk.storeBytes(key, base64, mimeType, version).catch(() => false);
      };
      const task = (previous ? previous.catch(() => false).then(run) : run()).finally(() => {
        if (pendingWrites.get(key) === task) pendingWrites.delete(key);
      });
      pendingWrites.set(key, task);
      return task;
    },

    async remove(uri) {
      const key = sourceKeyOf(deviceId, fileScope, uri);
      await waitPending(key);
      const backend = await getBackend();
      if (!backend) return;
      await backend.disk.remove(key).catch(() => {});
    },
  };
}

export function openMobileMcpAppFileCache(
  owner: MobileAuthOwnerGeneration,
  deviceId: string,
  fileScope: string,
  isViewLive: () => boolean = () => true,
): McpAppFileCache | null {
  if (!owner.accountKey || owner.switching || !isMobileAuthOwnerCurrent(owner) || !isMcpAppFileVersion(fileScope)) {
    return null;
  }
  const slot = getAccountSlot(owner.accountKey);
  return createScopedMcpAppFileCache(
    () => slot.backend,
    slot.pendingWrites,
    deviceId,
    fileScope,
    () => isViewLive() && isMobileAuthOwnerCurrent(owner),
  );
}

export const __testing = {
  setBackendOpener(opener?: BackendOpener): void {
    backendOpener = opener ?? defaultBackendOpener;
    accountSlots.clear();
  },
  reset(): void {
    backendOpener = defaultBackendOpener;
    accountSlots.clear();
  },
};
