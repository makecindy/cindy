import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { randomUUID } from 'expo-crypto';
import { File, Directory, Paths } from 'expo-file-system';
import { buildAgentNetMediaKey, parseAgentNetMediaKey } from '@cindy/agent-net-protocol';
import { isScopedPeer } from '@cindy/device-link';
import { uploadNativeMedia, readNativeMedia, openNativeMediaStream, type NativeMediaStream, utf8 } from '@cindy/agent-net/portable';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm, getOfficialAgentNetApiBaseUrl } from '@/config/env';
import { createRemoteMediaDiskCache } from '@/session/remoteMediaDiskCache';
import { createExpoRemoteMediaDiskCacheIO } from '@/session/remoteMediaDiskCacheExpo';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';
import { currentMobileAgentNetIdentity, ensureMobileAgentNetIdentity, type MobileAgentNetCryptoLease, type MobileAgentNetEnrollmentOptions, type PreparedMobileAgentNetIdentity } from './agentNetIdentity';
import { getMobileAgentNetPreferences, mobileAgentNetRequiresEncryption, subscribeMobileAgentNetPreferences } from './agentNetPreferences';
import { mobileAgentNetMediaPeer, isMobileAgentNetActive } from './agentNetRuntime';
import { PEER_FILE_DISK_RESERVE_BYTES } from './peerFileRegistry';
import { localAgentNetMediaReceipt } from './agentNetLocalMediaReceipt';
import { mobileAgentNetSharingMediaSource, mobileAgentNetSharingMediaTarget } from './agentNetSharing';
import { MobileAgentNetEngine } from './agentNetNative';

const caches = new Map<string, ReturnType<typeof createRemoteMediaDiskCache>>();
const MAX_IDLE_PREVIEWS = 4;
const MAX_RETAINED_PREVIEWS = 6;
interface PreviewEntry {
  promise: Promise<NativeMediaStream>;
  stream?: NativeMediaStream;
  retainers: number;
}
const previews = new Map<string, PreviewEntry>();
function stopPreviews(): void {
  for (const entry of previews.values()) void entry.promise.then(stream => stream.close(), () => undefined);
  previews.clear();
}
subscribeMobileAuthOwner(stopPreviews);
subscribeMobileAgentNetPreferences(stopPreviews);
const stagingFiles = new Set<string>();
let stagingSweptAt = 0;
function slot(): string {
  const relay = getActiveSelfHostedRelay(); if (relay) return relay.relayId;
  const bytes = sha256(utf8(JSON.stringify(['cindy-agent-net/official-vault/2', getActiveMobileSessionRealm(), getOfficialAgentNetApiBaseUrl()]))).slice(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x40; bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function scopeGuard(signal?: AbortSignal, caller?: () => void) {
  const owner = getMobileAuthOwner(), route = getSelfHostedRelayRouteGeneration(), preferences = getMobileAgentNetPreferences().generation;
  return () => {
    caller?.();
    if (signal?.aborted || !owner.accountId || !isMobileAuthOwnerCurrent(owner) || route !== getSelfHostedRelayRouteGeneration()
      || preferences !== getMobileAgentNetPreferences().generation) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
}
async function identityFor(enrollment?: MobileAgentNetEnrollmentOptions): Promise<PreparedMobileAgentNetIdentity> {
  const identity = enrollment ? await ensureMobileAgentNetIdentity(enrollment) : currentMobileAgentNetIdentity();
  if (!identity) throw new Error('AGENT_NET_IDENTITY_REQUIRED');
  identity.signer.assertCurrent(); return identity;
}
function isBrokenCryptoEngineError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return message === 'AGENT_NET_ENGINE_CLOSED'
    || message === 'AGENT_NET_COMMAND_FAILED'
    || message === 'AGENT_NET_NATIVE_COMMAND_FAILED'
    || message === 'AGENT_NET_OWNER_CHANGED'
    || message === 'MEDIA_SESSION_LIMIT'
    || message === 'NATIVE_ENGINE_FAILURE';
}
function matchingCurrentIdentity(
  initial: PreparedMobileAgentNetIdentity,
  expectedNetworkId = initial.api.certificate.networkId,
): PreparedMobileAgentNetIdentity {
  const current = currentMobileAgentNetIdentity();
  if (
    current
    && current !== initial
    && current.scope === initial.scope
    && current.api.rootPublicKey === initial.api.rootPublicKey
    && current.api.certificate.networkId === expectedNetworkId
  ) {
    return current;
  }
  return initial;
}
async function acquireMediaCryptoEngine<
  T extends Pick<PreparedMobileAgentNetIdentity, 'api' | 'newCryptoEngine'>
    & Partial<Pick<PreparedMobileAgentNetIdentity, 'acquireCryptoEngine'>>,
>(
  identity: T,
  guard: () => void,
  refresh?: () => T,
): Promise<{ identity: T; lease: MobileAgentNetCryptoLease }> {
  const acquireOnce = async (target: T): Promise<MobileAgentNetCryptoLease> => {
    if (typeof target.acquireCryptoEngine === 'function') {
      return target.acquireCryptoEngine(guard);
    }
    const engine = await target.newCryptoEngine(guard);
    return { engine, release: () => engine.destroy() };
  };
  const primary = refresh ? refresh() : identity;
  try {
    return { identity: primary, lease: await acquireOnce(primary) };
  } catch (error) {
    if (refresh && error instanceof Error && error.message === 'AGENT_NET_OWNER_CHANGED') {
      guard();
      const next = refresh();
      if (next !== primary) {
        return { identity: next, lease: await acquireOnce(next) };
      }
    }
    throw error;
  }
}
export { canUploadMobileAgentNetMedia } from './agentNetRuntime';
export async function uploadMobileAgentNetMedia(deviceId: string | undefined, size: number, contentType: string,
  read: (offset: number, length: number) => Promise<Uint8Array>, options: { signal?: AbortSignal; assertCurrent?(): void; onProgress?(loaded: number, total: number): void } = {},
): Promise<{ key: string; sha256: string } | null> {
  const scoped = deviceId ? mobileAgentNetSharingMediaTarget(deviceId) : null;
  if (scoped) {
    const guard = scopeGuard(options.signal, options.assertCurrent); guard();
    const engine = await MobileAgentNetEngine.create({ ...scoped.native, udp: false }, () => { guard(); scoped.signer.assertCurrent(); });
    try {
      const result = await uploadNativeMedia(scoped.api, engine, scoped.recipient, scoped.transportKey, size, read,
        { ...options, assertCurrent: guard, binding: scoped.binding }); guard();
      return { key: buildAgentNetMediaKey({ slot: scoped.slot, networkId: scoped.api.certificate.networkId,
        grantId: scoped.api.delegation!.id, sharedTask: { sharedTaskId: scoped.sharedTaskId, deviceId: scoped.api.identity.deviceId },
        id: result.id, headerSha256: result.headerSha256, contentType }), sha256: result.sha256 };
    } finally { await engine.destroy(); }
  }
  if (deviceId && isScopedPeer(deviceId)) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  const peer = deviceId && isMobileAgentNetActive() ? mobileAgentNetMediaPeer(deviceId) : null;
  if (!peer) {
    if (mobileAgentNetRequiresEncryption()) throw new Error('AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED');
    return null;
  }
  const guard = scopeGuard(options.signal, options.assertCurrent); guard();
  const identity = await identityFor(); guard();
  const { identity: activeIdentity, lease } = await acquireMediaCryptoEngine(
    identity,
    guard,
    () => matchingCurrentIdentity(identity),
  );
  let broken = false;
  try {
    const result = await uploadNativeMedia(activeIdentity.api, lease.engine, deviceId!, peer.certificate.transportKey, size, read, { ...options, assertCurrent: guard });
    guard();
    return { key: buildAgentNetMediaKey({ slot: slot(), networkId: activeIdentity.api.certificate.networkId,
      id: result.id, headerSha256: result.headerSha256, contentType }), sha256: result.sha256 };
  } catch (error) {
    broken = isBrokenCryptoEngineError(error);
    throw error;
  } finally { await lease.release(broken); }
}
function cacheFor(identity: Pick<PreparedMobileAgentNetIdentity, 'api'>) {
  const key = bytesToHex(sha256(utf8(JSON.stringify([getMobileAuthOwner().accountKey, identity.api.base,
    identity.api.rootPublicKey, identity.api.certificate.networkId]))));
  let cache = caches.get(key);
  if (!cache) {
    cache = createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO('agent-net-' + key), {
      maxBytes: 4 * 1024 * 1024 * 1024, availableBytes: () => Paths.availableDiskSpace,
      reserveBytes: PEER_FILE_DISK_RESERVE_BYTES, persistAccess: true,
    });
    caches.set(key, cache);
  }
  return cache;
}
export interface MobileAgentNetMediaReceipt {
  getUrl: string;
  size: number;
  mimeType: string;
  expiresAt: string;
  isAvailable?: () => boolean;
  protectLocalFile: () => () => void;
}
export async function openMobileAgentNetMedia(key: string, options: { signal?: AbortSignal; assertCurrent?(): void;
  enrollment?: MobileAgentNetEnrollmentOptions; onProgress?(loaded: number, total: number): void } = {}): Promise<MobileAgentNetMediaReceipt> {
  const reference = parseAgentNetMediaKey(key); if (!reference) throw new Error('INVALID_MEDIA_KEY');
  const guard = scopeGuard(options.signal, options.assertCurrent); guard();
  const scoped = mobileAgentNetSharingMediaSource(reference.slot, reference.networkId, reference.sharedTask?.sharedTaskId);
  if (reference.sharedTask && !scoped) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  const stableGuard = scopeGuard();
  const identity = scoped ? { api: scoped.api, newCryptoEngine: (extra: () => void) => MobileAgentNetEngine.create({ ...scoped.native, udp: false },
    () => { stableGuard(); extra(); scoped.signer.assertCurrent(); }) } : await identityFor(options.enrollment); guard();
  if (!scoped && (reference.slot !== slot() || reference.networkId !== identity.api.certificate.networkId || reference.grantId)) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  const cache = cacheFor(identity), cached = await cache.lookup(key); guard();
  const receipt = (uri: string, size: number) => localAgentNetMediaReceipt({ getUrl: uri, size, mimeType: reference.contentType,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(), protectLocalFile: () => cache.protect(key) });
  if (cached) return receipt(cached.uri, cached.size);
  if (/^(video|audio)\//.test(reference.contentType)) {
    const previewKey = bytesToHex(sha256(utf8(JSON.stringify([getMobileAuthOwner(), getSelfHostedRelayRouteGeneration(),
      getMobileAgentNetPreferences().generation, key]))));
    let entry = previews.get(previewKey);
    if (entry && !(await entry.promise).isOpen()) {
      if (previews.get(previewKey) === entry) previews.delete(previewKey);
      entry = undefined;
    }
    if (!entry) {
      for (const [candidateKey, candidate] of [...previews.entries()]) {
        const closed = candidate.stream !== undefined && !candidate.stream.isOpen();
        if (!closed && previews.size < MAX_IDLE_PREVIEWS) continue;
        if (!closed && candidate.retainers > 0) continue;
        previews.delete(candidateKey);
        if (!closed) void candidate.promise.then(stream => stream.close(), () => undefined);
      }
      if (previews.size >= MAX_RETAINED_PREVIEWS) throw new Error('MEDIA_SESSION_LIMIT');
      const promise = (async () => {
        const engine = await identity.newCryptoEngine(stableGuard);
        const currentApi = () => {
          stableGuard();
          const current = scoped ? mobileAgentNetSharingMediaSource(reference.slot, reference.networkId, reference.sharedTask?.sharedTaskId)?.api
            : currentMobileAgentNetIdentity()?.api;
          if (!current || current.rootPublicKey !== identity.api.rootPublicKey || current.certificate.networkId !== reference.networkId
            || scoped && current.delegation?.id !== reference.grantId) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
          return current;
        };
        return openNativeMediaStream(currentApi, engine, reference.id, reference.headerSha256, reference.contentType,
          { assertCurrent: stableGuard, ...(scoped ? { binding: scoped.binding } : {}) });
      })();
      const created: PreviewEntry = { promise, retainers: 0 };
      entry = created;
      previews.set(previewKey, created);
      void promise.then(
        resolved => { created.stream = resolved; },
        () => { if (previews.get(previewKey) === created) previews.delete(previewKey); },
      );
    }
    const activeEntry = entry;
    const stream = await activeEntry.promise;
    activeEntry.stream = stream;
    try { guard(); }
    catch (error) { await stream.close(); throw error; }
    return localAgentNetMediaReceipt({
      getUrl: stream.url,
      size: stream.size,
      mimeType: reference.contentType,
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      isAvailable: () => stream.isOpen(),
      protectLocalFile: () => {
        const release = stream.retain?.();
        activeEntry.retainers += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeEntry.retainers = Math.max(0, activeEntry.retainers - 1);
          release?.();
        };
      },
    });
  }
  const directory = new Directory(Paths.cache, 'agent-net-staging');
  directory.create({ intermediates: true, idempotent: true });
  if (Date.now() - stagingSweptAt > 60 * 60_000) {
    stagingSweptAt = Date.now();
    for (const entry of directory.list()) {
      if (entry instanceof File && /^[a-f0-9-]{36}$/i.test(entry.name) && !stagingFiles.has(entry.uri)
        && entry.modificationTime !== null && Date.now() - entry.modificationTime > 24 * 60 * 60_000) {
        try { entry.delete(); } catch { }
      }
    }
  }
  const file = new File(directory, randomUUID());
  const { identity: activeIdentity, lease } = await acquireMediaCryptoEngine(
    identity,
    guard,
    scoped ? undefined : () => matchingCurrentIdentity(identity as PreparedMobileAgentNetIdentity, reference.networkId),
  );
  let handle: ReturnType<File['open']> | undefined;
  let broken = false;
  try {
    stagingFiles.add(file.uri); file.create(); handle = file.open();
    const result = await readNativeMedia(activeIdentity.api, lease.engine, reference.id, reference.headerSha256, async (bytes, offset) => {
      guard();
      if (Paths.availableDiskSpace < bytes.length + PEER_FILE_DISK_RESERVE_BYTES) throw new Error('INSUFFICIENT_STORAGE');
      handle!.offset = offset; handle!.writeBytes(bytes);
    }, { signal: options.signal, assertCurrent: guard, onProgress: options.onProgress, ...(scoped ? { binding: scoped.binding } : {}) });
    handle.close(); handle = undefined; guard();
    if (file.size !== result.size || !(await cache.prune(result.size, key))) throw new Error('INSUFFICIENT_STORAGE');
    await cache.store(key, file.uri, reference.contentType, result.size); guard();
    const saved = await cache.lookup(key); guard();
    if (!saved || saved.size !== result.size) throw new Error('MEDIA_CACHE_WRITE_FAILED');
    return receipt(saved.uri, saved.size);
  } catch (error) {
    broken = isBrokenCryptoEngineError(error);
    throw error;
  } finally { handle?.close(); await lease.release(broken); stagingFiles.delete(file.uri); if (file.exists) file.delete(); }
}
export async function deleteMobileAgentNetMedia(key: string, enrollment?: MobileAgentNetEnrollmentOptions): Promise<void> {
  const reference = parseAgentNetMediaKey(key); if (!reference) throw new Error('INVALID_MEDIA_KEY');
  const guard = scopeGuard(); guard();
  const scoped = mobileAgentNetSharingMediaSource(reference.slot, reference.networkId, reference.sharedTask?.sharedTaskId);
  if (reference.sharedTask && !scoped) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  if (scoped) { await scoped.api.request('DELETE', '/media/' + reference.id); guard(); return; }
  const identity = await identityFor(enrollment); guard();
  if (reference.slot !== slot() || reference.networkId !== identity.api.certificate.networkId || reference.grantId) throw new Error('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  await identity.api.request('DELETE', '/media/' + reference.id); guard();
}
