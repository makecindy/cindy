import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  __testing as authOwnerTesting,
  getMobileAuthOwner,
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  createRemoteMediaDiskCache,
  type RemoteMediaDiskCacheIO,
} from '@/session/remoteMediaDiskCache';
import {
  __testing as diskCacheTesting,
  createScopedMcpAppFileCache,
  openMobileMcpAppFileCache,
  type McpAppDiskBackend,
} from '@/session/mcpAppFileDiskCache';

function createMemoryDiskBackend(options: {
  maxBytes?: number;
  availableBytes?: () => number;
  reserveBytes?: number;
  now?: () => number;
} = {}) {
  let indexText: string | null = null;
  const files = new Map<string, Buffer>();
  const uriPrefix = 'memory://mcp-app-cache/';
  const io: RemoteMediaDiskCacheIO = {
    ensureDir() {},
    async readIndexText() {
      return indexText;
    },
    writeIndexText(text) {
      indexText = text;
    },
    fileExists(name) {
      return files.has(name);
    },
    fileSize(name) {
      return files.get(name)?.byteLength ?? -1;
    },
    fileUri(name) {
      return uriPrefix + name;
    },
    deleteFile(name) {
      files.delete(name);
    },
    async download() {
      return null;
    },
    writeFileBase64(name, base64) {
      const buf = Buffer.from(base64, 'base64');
      files.set(name, buf);
      return buf.byteLength;
    },
    listFiles() {
      return [...files.keys()];
    },
  };
  const disk = createRemoteMediaDiskCache(io, {
    maxBytes: options.maxBytes ?? 64 * 1024,
    availableBytes: options.availableBytes,
    reserveBytes: options.reserveBytes,
    now: options.now,
    persistAccess: true,
  });
  const backend: McpAppDiskBackend = {
    disk,
    async readBase64(uri) {
      const name = uri.startsWith(uriPrefix) ? uri.slice(uriPrefix.length) : uri;
      const buf = files.get(name);
      return buf ? buf.toString('base64') : null;
    },
  };
  return { backend, files };
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

beforeEach(() => {
  authOwnerTesting.reset();
  diskCacheTesting.reset();
});

afterEach(() => {
  authOwnerTesting.reset();
  diskCacheTesting.reset();
});

it('isolates cached plugin files by account, device, and plugin scope and blocks access after account switch', async () => {
  const backends = new Map<string, ReturnType<typeof createMemoryDiskBackend>>();
  diskCacheTesting.setBackendOpener(async accountKey => {
    let entry = backends.get(accountKey);
    if (!entry) {
      entry = createMemoryDiskBackend();
      backends.set(accountKey, entry);
    }
    return entry.backend;
  });

  const scopeA = sha(Buffer.from('plugin-a'));
  const scopeB = sha(Buffer.from('plugin-b'));
  const bodyA = Buffer.from('alpha-model-bytes');
  const versionA = sha(bodyA);
  const bodyB = Buffer.from('beta-model-bytes!');
  const versionB = sha(bodyB);

  setMobileAuthOwner('account-one');
  const ownerOne = getMobileAuthOwner();
  const cacheOneA = openMobileMcpAppFileCache(ownerOne, 'device-1', scopeA)!;
  const cacheOneB = openMobileMcpAppFileCache(ownerOne, 'device-1', scopeB)!;
  const cacheOneOtherDevice = openMobileMcpAppFileCache(ownerOne, 'device-2', scopeA)!;

  expect(await cacheOneA.storeBase64('library:model.glb', bodyA.toString('base64'), 'model/gltf-binary', bodyA.length, versionA)).toBe(true);
  expect(await cacheOneA.peek('library:model.glb')).toEqual({ version: versionA, size: bodyA.length });
  expect(await cacheOneA.readBase64('library:model.glb', versionA, bodyA.length)).toBe(bodyA.toString('base64'));

  expect(await cacheOneB.peek('library:model.glb')).toBeNull();
  expect(await cacheOneOtherDevice.peek('library:model.glb')).toBeNull();
  expect(await cacheOneB.storeBase64('library:model.glb', bodyB.toString('base64'), 'model/gltf-binary', bodyB.length, versionB)).toBe(true);
  expect(await cacheOneA.readBase64('library:model.glb', versionA, bodyA.length)).toBe(bodyA.toString('base64'));
  expect(await cacheOneB.readBase64('library:model.glb', versionB, bodyB.length)).toBe(bodyB.toString('base64'));

  setMobileAuthOwner('account-two');
  const ownerTwo = getMobileAuthOwner();
  const cacheTwoA = openMobileMcpAppFileCache(ownerTwo, 'device-1', scopeA)!;
  expect(await cacheTwoA.peek('library:model.glb')).toBeNull();
  expect(await cacheOneA.peek('library:model.glb')).toBeNull();
  expect(await cacheOneA.readBase64('library:model.glb', versionA, bodyA.length)).toBeNull();
  expect(await cacheOneA.storeBase64('library:other.glb', bodyA.toString('base64'), 'model/gltf-binary', bodyA.length, versionA)).toBe(false);

  invalidateMobileAuthOwnerForSwitch();
  expect(openMobileMcpAppFileCache(getMobileAuthOwner(), 'device-1', scopeA)).toBeNull();
});

it('enforces maxBytes LRU eviction, free disk space reserve, and corrupt entry cleanup', async () => {
  let clock = 1_000;
  let freeBytes = 1_000;
  const reserveBytes = 400;
  const mem = createMemoryDiskBackend({
    maxBytes: 250,
    availableBytes: () => freeBytes,
    reserveBytes,
    now: () => ++clock,
  });
  const pendingWrites = new Map<string, Promise<boolean>>();
  const scope = sha(Buffer.from('plugin-lru'));
  const cache = createScopedMcpAppFileCache(
    async () => mem.backend,
    pendingWrites,
    'device-1',
    scope,
    () => true,
    250,
  );

  const file1 = Buffer.alloc(100, 1);
  const file2 = Buffer.alloc(100, 2);
  const file3 = Buffer.alloc(100, 3);
  const v1 = sha(file1);
  const v2 = sha(file2);
  const v3 = sha(file3);

  expect(await cache.storeBase64('library:1.bin', file1.toString('base64'), 'application/octet-stream', 100, v1)).toBe(true);
  expect(await cache.storeBase64('library:2.bin', file2.toString('base64'), 'application/octet-stream', 100, v2)).toBe(true);
  expect(await cache.readBase64('library:1.bin', v1, 100)).toBe(file1.toString('base64'));
  expect(await cache.storeBase64('library:3.bin', file3.toString('base64'), 'application/octet-stream', 100, v3)).toBe(true);

  expect(await cache.peek('library:2.bin')).toBeNull();
  expect(await cache.peek('library:1.bin')).toEqual({ version: v1, size: 100 });
  expect(await cache.peek('library:3.bin')).toEqual({ version: v3, size: 100 });

  freeBytes = reserveBytes + 50;
  const file4 = Buffer.alloc(100, 4);
  expect(await cache.storeBase64('library:4.bin', file4.toString('base64'), 'application/octet-stream', 100, sha(file4))).toBe(false);
  expect(await cache.peek('library:4.bin')).toBeNull();

  freeBytes = 10_000;
  expect(await cache.storeBase64('library:3.bin', file3.toString('base64'), 'application/octet-stream', 100, v3)).toBe(true);
  for (const [name, buf] of mem.files) {
    if (buf.equals(file3)) mem.files.set(name, Buffer.from('corrupt'));
  }
  expect(await cache.readBase64('library:3.bin', v3, 100)).toBeNull();
  expect(await cache.peek('library:3.bin')).toBeNull();
});
