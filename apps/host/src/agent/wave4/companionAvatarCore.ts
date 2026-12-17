import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DL_MEDIA_FETCH_CHANNEL } from '@cindy/device-link';
import { BOT_AVATAR_MAX_BYTES } from '../../../../desktop/src/shared/botAvatarValue.js';
import { createAvatarCacheHost } from '../../../../desktop/src/main/companion-cloud/avatarCacheHostCore.js';
import { companionAvatarKey, type AvatarAccess } from '../../../../desktop/src/main/companion-cloud/avatarCache.js';
import { createIntegrationCache } from '../../../../desktop/src/main/cindy-media/integrationCacheCore.js';
import type { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import type { createMediaIngest } from '../../../../desktop/src/main/cindy-media/ingestCore.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { fetchPublicImageBytes, type GuardedImageFetch } from '../../../../desktop/src/main/im/publicImageFetch.js';
import { getActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

type Check = () => void;

export interface RemoteAvatarMediaFetchResult {
  ossKey?: string;
  mimeType?: string;
  size?: number;
  inlineBase64?: string;
}

export interface CompanionAvatarRemoteTransport {
  capturePeerScope?(deviceId: string): { key: number | string; current(): boolean };
  invokeMediaFetch(deviceId: string, url: string, check: Check): Promise<RemoteAvatarMediaFetchResult>;
  downloadToBuffer(ossKey: string): Promise<{ bytes: Buffer; contentType: string | null }>;
  removeRemote(ossKey: string): Promise<void>;
}

export interface CompanionAvatarCorePorts {
  profileDir: string;
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'getBlobsRoot' | 'resolveSafe' | 'resolveHashRef' | 'blobUrl'>;
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
  guardedFetch?: GuardedImageFetch;
  remoteTransport?: () => CompanionAvatarRemoteTransport | null;
  lockWaitMs?: number;
  timeoutMs?: number;
}

export interface CompanionAvatarCallScope {
  readonly key: string;
  readonly signal: AbortSignal;
  assertDeliveryCurrent(): void;
  assertWritable(): void;
}

const AVATAR_FETCH_TIMEOUT_MS = 15_000;
const AVATAR_LOCK_WAIT_MS = 10_000;

export function createHostRemoteAvatarTransport(ports: {
  invokeRemoteWorker(peer: string, channel: string, args: unknown[], check?: Check): Promise<{
    ok: boolean;
    result?: unknown;
    error?: { code?: string; message?: string };
  }>;
  getRemoteLinkCloseEpoch?(deviceId: string): number;
  downloadToBuffer(ossKey: string): Promise<{ bytes: Buffer; contentType: string | null }>;
  removeRemote(ossKey: string): Promise<void>;
}): CompanionAvatarRemoteTransport {
  return {
    capturePeerScope(deviceId: string) {
      const epoch = ports.getRemoteLinkCloseEpoch?.(deviceId) ?? 0;
      return {
        key: `${deviceId}:${epoch}`,
        current: () => (ports.getRemoteLinkCloseEpoch?.(deviceId) ?? 0) === epoch,
      };
    },
    async invokeMediaFetch(deviceId, url, check) {
      check();
      const response = await ports.invokeRemoteWorker(deviceId, DL_MEDIA_FETCH_CHANNEL, [{ url }], check);
      check();
      if (!response.ok || !response.result || typeof response.result !== 'object') {
        throw new Error(`media:fetch ${response.error?.code ?? 'FAIL'}`);
      }
      return response.result as RemoteAvatarMediaFetchResult;
    },
    downloadToBuffer: ports.downloadToBuffer,
    removeRemote: ports.removeRemote,
  };
}

export function createCompanionAvatarCore(ports: CompanionAvatarCorePorts) {
  const rawCache = createIntegrationCache({
    blobStore: ports.blobStore,
    ingestMedia: ports.ingestMedia,
  });
  const lockWaitMs = ports.lockWaitMs ?? AVATAR_LOCK_WAIT_MS;
  const timeoutMs = ports.timeoutMs ?? AVATAR_FETCH_TIMEOUT_MS;
  const lockDir = path.join(ports.profileDir, 'cindy-media');
  const lockFile = path.join(lockDir, '.companion-avatar.lock');

  const lockedCache: ReturnType<typeof createIntegrationCache> = {
    integrationCacheGet: rawCache.integrationCacheGet,
    integrationCachePut(input, db) {
      const admit = () => {
        input.assertStillValid?.();
        input.assertDeliveryCurrent?.();
      };
      admit();
      mkdirSync(lockDir, { recursive: true });
      return withCrossProcessLock(
        lockFile,
        { label: 'companion-avatar', waitMs: lockWaitMs, beforeAttempt: admit },
        async status => {
          if (!status.held) throw new Error('AVATAR_LOCK_BUSY');
          admit();
          return rawCache.integrationCachePut(input, db);
        },
      );
    },
  };

  const activeCall = new AsyncLocalStorage<{
    scope: CompanionAvatarCallScope;
    transport: CompanionAvatarRemoteTransport | null;
    writeDenied?: unknown;
  }>();

  const host = createAvatarCacheHost({
    cache: lockedCache,
    getBlobsRoot: () => ports.blobStore.getBlobsRoot(),
    resolveSafe: url => ports.blobStore.resolveSafe(url),
    capture(device, access) {
      const call = activeCall.getStore();
      if (!call) throw new Error('AVATAR_OWNER_CHANGED');
      const { scope, transport } = call;
      const session = getActiveAppSession();
      const dbSnapshot = getCurrentDbClientSnapshot();
      if (!dbSnapshot) throw new Error('AVATAR_OWNER_CHANGED');
      const peer = device && transport?.capturePeerScope ? transport.capturePeerScope(device) : null;
      const assertDeliveryCurrent = () => {
        scope.signal.throwIfAborted();
        access?.assertCurrent();
        scope.assertDeliveryCurrent();
        const latestSession = getActiveAppSession();
        if (latestSession.mode !== session.mode
          || latestSession.dataOwnerId !== session.dataOwnerId
          || latestSession.generation !== session.generation) {
          throw new Error('AVATAR_OWNER_CHANGED');
        }
        if (getCurrentDbClientSnapshot() !== dbSnapshot) {
          throw new Error('AVATAR_OWNER_CHANGED');
        }
        if (peer && !peer.current()) {
          throw new Error('AVATAR_DEVICE_CHANGED');
        }
      };
      const assertWritable = () => {
        assertDeliveryCurrent();
        try {
          scope.assertWritable();
        } catch (error) {
          call.writeDenied ??= error;
          throw error;
        }
      };
      return {
        key: JSON.stringify([
          session.mode,
          session.dataOwnerId,
          session.generation,
          dbSnapshot.clientEpoch,
          scope.key,
          device ?? null,
          peer?.key ?? null,
          access?.key ?? null,
        ]),
        db: dbSnapshot.client.drizzle,
        profile: ports.profileDir,
        assertDeliveryCurrent,
        assertWritable,
      };
    },
    async fetchPublic(url, check) {
      check();
      const call = activeCall.getStore();
      const fetched = await fetchPublicImageBytes(url, BOT_AVATAR_MAX_BYTES, ports.guardedFetch, {
        timeoutMs,
        signal: call?.scope.signal,
      });
      check();
      return fetched;
    },
    async fetchFromDevice(deviceId, url, check) {
      check();
      const transport = activeCall.getStore()?.transport;
      if (!transport) throw new Error('DEVICE_LINK_UNAVAILABLE');
      const fetched = await transport.invokeMediaFetch(deviceId, url, check);
      check();
      if (typeof fetched.inlineBase64 === 'string') {
        const buffer = Buffer.from(fetched.inlineBase64, 'base64');
        if (buffer.byteLength === 0 || buffer.byteLength > BOT_AVATAR_MAX_BYTES) {
          throw new Error('INVALID_AVATAR');
        }
        return { buffer, mimeType: fetched.mimeType };
      }
      if (!fetched.ossKey || typeof fetched.ossKey !== 'string') {
        throw new Error('INVALID_AVATAR');
      }
      if (typeof fetched.size === 'number' && fetched.size > BOT_AVATAR_MAX_BYTES) {
        await transport.removeRemote(fetched.ossKey).catch(() => undefined);
        throw new Error('INVALID_AVATAR');
      }
      try {
        const { bytes, contentType } = await transport.downloadToBuffer(fetched.ossKey);
        check();
        if (bytes.byteLength === 0 || bytes.byteLength > BOT_AVATAR_MAX_BYTES) {
          throw new Error('INVALID_AVATAR');
        }
        return { buffer: bytes, mimeType: fetched.mimeType ?? contentType ?? undefined };
      } finally {
        await transport.removeRemote(fetched.ossKey).catch(() => undefined);
      }
    },
  });

  return {
    async resolve(raw: unknown, scope: CompanionAvatarCallScope): Promise<string | null> {
      const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
      if (!input) throwIpcError('INVALID_PARAMS', 'avatar required');
      const { avatar, deviceId, fetch } = input;
      if (typeof avatar !== 'string' || !avatar || avatar.length > 2048) {
        throwIpcError('INVALID_PARAMS', 'avatar required');
      }
      if (deviceId !== undefined && deviceId !== null && (typeof deviceId !== 'string' || deviceId.length > 200)) {
        throwIpcError('INVALID_PARAMS', 'Invalid deviceId');
      }
      if (fetch !== undefined && typeof fetch !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'Invalid fetch flag');
      }
      const normalizedDevice = typeof deviceId === 'string' && deviceId ? deviceId : null;
      const shouldFetch = fetch === true;
      scope.assertDeliveryCurrent();
      if (shouldFetch) scope.assertWritable();
      if (!companionAvatarKey(avatar, normalizedDevice)) return null;
      const transport = normalizedDevice ? (ports.remoteTransport?.() ?? null) : null;
      const access: AvatarAccess = {
        key: scope.key,
        assertCurrent: () => scope.assertDeliveryCurrent(),
      };
      const state: { scope: CompanionAvatarCallScope; transport: CompanionAvatarRemoteTransport | null; writeDenied?: unknown } = {
        scope,
        transport,
      };
      return activeCall.run(state, async () => {
        const resolved = await host.resolve({
          avatar,
          deviceId: normalizedDevice,
          fetch: shouldFetch,
        }, access);
        if (state.writeDenied !== undefined) throw state.writeDenied;
        scope.assertDeliveryCurrent();
        return resolved;
      });
    },
  };
}
