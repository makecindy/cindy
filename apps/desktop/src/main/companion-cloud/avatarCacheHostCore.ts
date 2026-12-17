import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { access as fileAccess } from 'node:fs/promises';
import path from 'node:path';
import type { createIntegrationCache } from '../cindy-media/integrationCacheCore.js';
import type { LedgerDb } from '../cindy-media/ledger.js';
import { captureBotResourceRoot } from '../maker-ipc/botReadStateCore.js';
import { COMPANION_AVATAR_CACHE, companionAvatarKey, createCompanionAvatarCache, type AvatarAccess, type CompanionAvatarRequest } from './avatarCache.js';
import { BOT_AVATAR_MAX_BYTES } from '../../shared/botAvatarValue.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';

type Check = () => void;
type Bytes = { buffer: Uint8Array; mimeType?: string };
interface AvatarCapture {
  key: string;
  profile: string;
  db: LedgerDb;
  assertWritable(): void;
  assertDeliveryCurrent(): void;
}
interface MediaPorts {
  cache: ReturnType<typeof createIntegrationCache>;
  getBlobsRoot(): string;
  resolveSafe(url: string): { absPath: string };
  fetchPublic(url: string, check: Check): Promise<Bytes>;
  fetchFromDevice(device: string, url: string, check: Check): Promise<Bytes>;
}

function pinPhysicalProfile(logical: string, physical: string) {
  const guard = captureBotResourceRoot(physical);
  return (target: string, file = false) => guard(path.join(physical, path.relative(logical, target)), file);
}

export function captureAvatarMedia(ports: MediaPorts, scope: AvatarCapture, device?: string | null, ticket?: AvatarAccess) {
  scope.assertDeliveryCurrent();
  const { profile, db } = scope;
  const resolveProfile = () => {
    if (!lstatSync(profile, { bigint: true, throwIfNoEntry: false })) return undefined;
    return realpathSync.native(profile);
  };
  const root = resolveProfile();
  const physical = root === undefined ? undefined : lstatSync(root, { bigint: true });
  if (physical && (!physical.isDirectory() || !physical.ino)) throw Error('AVATAR_DIRECTORY_UNVERIFIED');
  const pin = root === undefined ? undefined : pinPhysicalProfile(profile, root);
  function requireDirectory() {
    if (!pin) throw Error('AVATAR_DIRECTORY_UNVERIFIED');
    return pin;
  }
  const blobs = path.join(profile, 'cindy-media', 'blobs');
  function delivery() {
    ticket?.assertCurrent();
    scope.assertDeliveryCurrent();
    if (pin) {
      if (path.resolve(ports.getBlobsRoot()) !== blobs || resolveProfile() !== root) throw Error('AVATAR_DIRECTORY_CHANGED');
      pin(blobs);
    }
    else if (resolveProfile() !== undefined) throw Error('AVATAR_DIRECTORY_CHANGED');
  }
  function admit() { delivery(); scope.assertWritable(); }
  delivery();
  return {
    scopeKey: JSON.stringify([scope.key, device, ticket?.key, physical?.dev.toString(), physical?.ino.toString()]),
    assertDeliveryCurrent: delivery,
    async localBlob(url: string) {
      delivery();
      if (!pin) return null;
      const file = ports.resolveSafe(url).absPath;
      pin(file, true);
      await fileAccess(file);
      delivery();
      pin(file, true);
      return url;
    },
    async get(key: string) {
      delivery();
      if (!pin) return null;
      const hit = await ports.cache.integrationCacheGet(key, db, delivery, { readOnly: true });
      delivery();
      if (hit) pin(hit.absPath, true);
      return hit?.url ?? null;
    },
    async put(key: string, buffer: Uint8Array, mimeType: string, finalCheck: Check) {
      const directory = requireDirectory();
      if (buffer.byteLength > BOT_AVATAR_MAX_BYTES || !mimeType.startsWith('image/') || sniffMediaMime(buffer) !== mimeType) throw Error('INVALID_AVATAR');
      const prefix = createHash('sha256').update(buffer).digest('hex').slice(0, 2);
      const checkPath = () => { delivery(); directory(path.join(blobs, prefix)); };
      const write = () => { finalCheck(); admit(); checkPath(); };
      write();
      const stored = await ports.cache.integrationCachePut({ cacheKey: key, integration: COMPANION_AVATAR_CACHE,
        buffer, mimeType, assertStillValid: write, assertDeliveryCurrent: checkPath }, db);
      checkPath();
      return stored.url;
    },
    async fetchPublic(url: string, check: Check) {
      const current = () => { check(); admit(); };
      current();
      const reply = await ports.fetchPublic(url, current);
      current();
      return reply;
    },
    async fetchFromDevice(id: string, url: string, check: Check) {
      requireDirectory();
      if (id !== device) throw Error('AVATAR_DEVICE_CHANGED');
      const current = () => { check(); admit(); };
      current();
      const reply = await ports.fetchFromDevice(id, url, current);
      current();
      return reply;
    },
  };
}

export function createAvatarCacheHost(ports: MediaPorts & {
  capture(device?: string | null, access?: AvatarAccess): AvatarCapture;
}) {
  const active = new AsyncLocalStorage<ReturnType<typeof captureAvatarMedia>>();
  const source = () => {
    const ctx = active.getStore();
    if (!ctx) throw Error('AVATAR_OWNER_CHANGED');
    return ctx;
  };
  const cache = createCompanionAvatarCache({
    localBlob: url => source().localBlob(url),
    scope() {
      const ctx = source();
      return { key: ctx.scopeKey, assertCurrent: ctx.assertDeliveryCurrent, get: ctx.get,
        put: (key, bytes, mime) => ctx.put(key, bytes, mime, ctx.assertDeliveryCurrent) };
    },
    fetchFromDevice: (id, url) => source().fetchFromDevice(id, url, source().assertDeliveryCurrent),
    fetchPublic: url => source().fetchPublic(url, source().assertDeliveryCurrent),
    sniff: sniffMediaMime,
  });
  return {
    async resolve(input: CompanionAvatarRequest, access?: AvatarAccess) {
      if (!companionAvatarKey(input.avatar, input.deviceId)) return null;
      const ctx = captureAvatarMedia(ports, ports.capture(input.deviceId, access), input.deviceId, access);
      return active.run(ctx, () => cache.resolve(input, access));
    },
  };
}
