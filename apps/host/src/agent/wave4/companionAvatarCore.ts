import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DL_MEDIA_FETCH_CHANNEL, isSharedTaskMediaKey } from '@cindy/device-link';
import { BOT_AVATAR_MAX_BYTES } from '../../../../desktop/src/shared/botAvatarValue.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { requireAppCapability } from '../../../../desktop/src/main/appCapabilities.js';
import { createAvatarCacheHost } from '../../../../desktop/src/main/companion-cloud/avatarCacheHostCore.js';
import { companionAvatarKey, type AvatarAccess } from '../../../../desktop/src/main/companion-cloud/avatarCache.js';
import { createIntegrationCache } from '../../../../desktop/src/main/cindy-media/integrationCacheCore.js';
import type { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import type { createMediaIngest } from '../../../../desktop/src/main/cindy-media/ingestCore.js';
import { isAgentNetMediaReference } from '../../../../desktop/src/main/device-link/agentNetMediaRouting.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { fetchPublicImageBytes, type GuardedImageFetch } from '../../../../desktop/src/main/im/publicImageFetch.js';
import { collectStreamWithLimit } from '../../../../desktop/src/main/lightboxMediaActions.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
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
  capturePeerScope(deviceId: string): { key: number | string; current(): boolean };
  invokeMediaFetch(deviceId: string, url: string, check: Check): Promise<RemoteAvatarMediaFetchResult>;
  openMediaStream(ossKey: string, check: Check, signal?: AbortSignal): Promise<Response>;
  removeRemote(ossKey: string, check: Check, signal?: AbortSignal): Promise<void>;
}

export type CompanionAvatarOutboundFetch = (url: string, init: RequestInit, beforeDispatch: () => void) =>
  Promise<{ response: Response; release(): Promise<void> }>;

export interface CompanionAvatarCorePorts {
  profileDir: string;
  blobStore: Pick<ReturnType<typeof createBlobStore>, 'getBlobsRoot' | 'resolveSafe' | 'resolveHashRef' | 'blobUrl'>;
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
  outboundFetch?: CompanionAvatarOutboundFetch;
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
const OSS_KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isOwnedTemporaryAvatarOssKey(key: unknown, ownerId: string | null): key is string {
  if (typeof key !== 'string' || !key || key.length > 512 || !ownerId) return false;
  if (isSharedTaskMediaKey(key) || isAgentNetMediaReference(key)) return false;
  const parts = key.split('/');
  return parts.length === 4
    && parts[0] === 'cindy'
    && parts[1] === 'device-link'
    && parts[2] === ownerId
    && OSS_KEY_SEGMENT.test(parts[2])
    && OSS_KEY_SEGMENT.test(parts[3])
    && !parts[2].includes('..')
    && !parts[3].includes('..');
}

export function createHostRemoteAvatarTransport(ports: {
  invokeRemoteWorker(peer: string, channel: string, args: unknown[], check?: Check): Promise<{
    ok: boolean;
    result?: unknown;
    error?: { code?: string; message?: string };
  }>;
  getRemoteLinkCloseEpoch(deviceId: string): number;
  openMediaStream(ossKey: string, check: Check, signal?: AbortSignal): Promise<Response>;
  removeRemote(ossKey: string, check: Check, signal?: AbortSignal): Promise<void>;
}): CompanionAvatarRemoteTransport {
  return {
    capturePeerScope(deviceId: string) {
      const epoch = ports.getRemoteLinkCloseEpoch(deviceId);
      return {
        key: `${deviceId}:${epoch}`,
        current: () => ports.getRemoteLinkCloseEpoch(deviceId) === epoch,
      };
    },
    async invokeMediaFetch(deviceId, url, check) {
      check();
      const response = await ports.invokeRemoteWorker(deviceId, DL_MEDIA_FETCH_CHANNEL, [{ url, skipCache: true }], check);
      check();
      if (!response.ok || !response.result || typeof response.result !== 'object') {
        throw new Error(`media:fetch ${response.error?.code ?? 'FAIL'}`);
      }
      return response.result as RemoteAvatarMediaFetchResult;
    },
    openMediaStream: (ossKey, check, signal) => {
      check();
      return ports.openMediaStream(ossKey, check, signal);
    },
    removeRemote: (ossKey, check, signal) => {
      check();
      return ports.removeRemote(ossKey, check, signal);
    },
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
  const claimedOssKeys = new Set<string>();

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
    ownerId: string | null;
    denied?: unknown;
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
      const peer = device && transport ? transport.capturePeerScope(device) : null;
      const assertDeliveryCurrent = () => {
        if (call.denied !== undefined) throw call.denied;
        scope.signal.throwIfAborted();
        access?.assertCurrent();
        scope.assertDeliveryCurrent();
        if (isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'App session is switching; retry after the owner boundary settles.');
        }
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
          call.denied ??= error;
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
      const call = activeCall.getStore();
      if (!call) throw new Error('AVATAR_OWNER_CHANGED');
      try {
        check();
        const outbound = ports.outboundFetch;
        const publicFetch: GuardedImageFetch = ports.guardedFetch
          ? params => {
              check();
              return ports.guardedFetch!(params);
            }
          : outbound
            ? async ({ url: targetUrl, signal, maxRedirects }) => {
                let target = new URL(targetUrl);
                for (let hop = 0; ; hop++) {
                  if (target.protocol !== 'https:' || target.username || target.password) {
                    throwIpcError('PERMISSION_DENIED', 'Avatar redirect left the allowed boundary');
                  }
                  check();
                  const result = await outbound(target.href, { signal, credentials: 'omit', redirect: 'manual' }, check);
                  const location = result.response.status >= 300 && result.response.status < 400
                    ? result.response.headers.get('location') : null;
                  if (location === null) return { response: result.response, finalUrl: target.href, release: result.release };
                  await result.response.body?.cancel().catch(() => undefined);
                  await result.release();
                  if (hop >= maxRedirects) throwIpcError('PERMISSION_DENIED', 'Too many avatar redirects');
                  target = new URL(location, target);
                }
              }
            : () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Companion avatar public fetch unavailable');
        const fetched = await fetchPublicImageBytes(url, BOT_AVATAR_MAX_BYTES, publicFetch, {
          timeoutMs,
          signal: call.scope.signal,
        });
        check();
        return fetched;
      } catch (error) {
        if (isIpcError(error)) call.denied ??= error;
        throw error;
      }
    },
    async fetchFromDevice(deviceId, url, check) {
      const call = activeCall.getStore();
      if (!call) throw new Error('AVATAR_OWNER_CHANGED');
      const assertDeviceFetchAllowed = () => {
        try {
          requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
          check();
        } catch (error) {
          if (isIpcError(error)) call.denied ??= error;
          throw error;
        }
      };
      const deny = (code: 'PERMISSION_DENIED' | 'PRECONDITION_FAILED', message: string): never => {
        try {
          throwIpcError(code, message);
        } catch (error) {
          call.denied ??= error;
          throw error;
        }
      };
      assertDeviceFetchAllowed();
      const transport = call.transport;
      if (!transport) return deny('PERMISSION_DENIED', 'Device Link remote avatar transport unavailable');
      let fetched: RemoteAvatarMediaFetchResult;
      try {
        fetched = await transport.invokeMediaFetch(deviceId, url, assertDeviceFetchAllowed);
      } catch (error) {
        if (isIpcError(error)) call.denied ??= error;
        throw error;
      }
      assertDeviceFetchAllowed();
      if (typeof fetched.inlineBase64 === 'string') {
        const trimmed = fetched.inlineBase64.replace(/=+$/, '');
        if (Math.floor((trimmed.length * 3) / 4) > BOT_AVATAR_MAX_BYTES) {
          throw new Error('INVALID_AVATAR');
        }
        const buffer = Buffer.from(fetched.inlineBase64, 'base64');
        if (buffer.byteLength === 0 || buffer.byteLength > BOT_AVATAR_MAX_BYTES) {
          throw new Error('INVALID_AVATAR');
        }
        return { buffer, mimeType: fetched.mimeType };
      }
      const ossKey = fetched.ossKey;
      if (!isOwnedTemporaryAvatarOssKey(ossKey, call.ownerId) || claimedOssKeys.has(ossKey)) {
        return deny('PERMISSION_DENIED', 'Remote avatar object outside temporary transfer scope');
      }
      claimedOssKeys.add(ossKey);
      const cleanup = async () => {
        try {
          assertDeviceFetchAllowed();
        } catch {
          return;
        }
        await transport.removeRemote(ossKey, assertDeviceFetchAllowed, call.scope.signal).catch(() => undefined);
      };
      try {
        if (fetched.size !== undefined) {
          if (typeof fetched.size !== 'number' || !Number.isSafeInteger(fetched.size)
            || fetched.size <= 0 || fetched.size > BOT_AVATAR_MAX_BYTES) {
            throw new Error('INVALID_AVATAR');
          }
        }
        assertDeviceFetchAllowed();
        const streamAbort = new AbortController();
        const streamSignal = AbortSignal.any([call.scope.signal, streamAbort.signal]);
        let response: Response;
        try {
          response = await transport.openMediaStream(ossKey, assertDeviceFetchAllowed, streamSignal);
        } catch (error) {
          if (isIpcError(error)) call.denied ??= error;
          throw error;
        }
        assertDeviceFetchAllowed();
        if (!response.ok && response.status !== 206) {
          streamAbort.abort();
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`AVATAR_DOWNLOAD_FAILED_${response.status}`);
        }
        const declaredLength = response.headers.get('content-length');
        if (declaredLength !== null) {
          const parsedLength = Number(declaredLength);
          if (!Number.isFinite(parsedLength) || parsedLength < 0 || parsedLength > BOT_AVATAR_MAX_BYTES) {
            streamAbort.abort();
            await response.body?.cancel().catch(() => undefined);
            throw new Error('INVALID_AVATAR');
          }
        }
        if (!response.body) {
          streamAbort.abort();
          throw new Error('INVALID_AVATAR');
        }
        const reader = response.body.getReader();
        const cancelOnAbort = () => { void reader.cancel(call.scope.signal.reason).catch(() => undefined); };
        if (call.scope.signal.aborted) cancelOnAbort();
        else call.scope.signal.addEventListener('abort', cancelOnAbort, { once: true });
        let bytes: Buffer;
        try {
          bytes = await collectStreamWithLimit({
            async read() {
              assertDeviceFetchAllowed();
              const next = await reader.read();
              assertDeviceFetchAllowed();
              return next;
            },
          }, BOT_AVATAR_MAX_BYTES);
        } finally {
          call.scope.signal.removeEventListener('abort', cancelOnAbort);
          streamAbort.abort();
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
        assertDeviceFetchAllowed();
        if (bytes.byteLength === 0 || bytes.byteLength > BOT_AVATAR_MAX_BYTES) {
          throw new Error('INVALID_AVATAR');
        }
        return { buffer: bytes, mimeType: fetched.mimeType ?? response.headers.get('content-type') ?? undefined };
      } finally {
        await cleanup();
        claimedOssKeys.delete(ossKey);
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
      const session = getActiveAppSession();
      const transport = normalizedDevice ? (ports.remoteTransport?.() ?? null) : null;
      const access: AvatarAccess = {
        key: scope.key,
        assertCurrent: () => scope.assertDeliveryCurrent(),
      };
      const state: {
        scope: CompanionAvatarCallScope;
        transport: CompanionAvatarRemoteTransport | null;
        ownerId: string | null;
        denied?: unknown;
      } = {
        scope,
        transport,
        ownerId: session.mode === 'cloud' ? session.dataOwnerId : null,
      };
      return activeCall.run(state, async () => {
        let resolved: string | null;
        try {
          resolved = await host.resolve({
            avatar,
            deviceId: normalizedDevice,
            fetch: shouldFetch,
          }, access);
        } catch (error) {
          if (state.denied !== undefined && !isIpcError(error)) throw state.denied;
          throw error;
        }
        if (state.denied !== undefined) throw state.denied;
        scope.assertDeliveryCurrent();
        return resolved;
      });
    },
  };
}
