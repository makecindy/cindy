import { FILE_PEER_MAX_BYTES } from '@cindy/device-link';
import type { InvokeResultPayload, DeviceFileResult } from '@cindy/device-link';
import type { FilePeerPreview, FilePeerRange, FilePeerVideoCompat } from '@cindy/device-link';
import type { PeerAttachment } from '@cindy/device-link';
export interface PeerUploadOptions {
  trace?: number;
  requireDirectStream?: boolean;
  requireAgentNetStream?: boolean;
  assertCurrent?: () => void;
  onScopeCheck?: (check: () => boolean) => void;
}
type PeerUpload = (
  device: string,
  uri: string,
  metadata: Omit<PeerAttachment, 'ticket'>,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
  options?: PeerUploadOptions,
) => Promise<string | null>;
let upload: PeerUpload | null = null;
const uploadWaiters = new Set<() => void>();
type PeerUploadAvailability = (device: string, size: number) => boolean;
let uploadAvailability: PeerUploadAvailability | null = null;
let reset: ((device: string) => void) | null = null;
export function installPeerReset(value: (device: string) => void) {
  reset = value;
  return () => { if (reset === value) reset = null; };
}
export function resetMobilePeer(device: string) { reset?.(device); }
let streamTransport: ((device: string) => boolean) | null = null;
let streamRtt: ((device: string) => number | null) | null = null;
let streamPath: ((device: string) => 'direct' | 'relay' | null) | null = null;
export function installPeerStreamTransport(
  value: (device: string) => boolean,
  pathOf: (device: string) => 'direct' | 'relay' | null = () => null,
  rttOf: (device: string) => number | null = () => null,
) {
  streamTransport = value;
  streamRtt = rttOf;
  streamPath = pathOf;
  return () => {
    if (streamTransport === value) {
      streamTransport = null;
      streamPath = null;
      streamRtt = null;
    }
  };
}
export function peerStreamTransport(device: string): boolean { return streamTransport?.(device) === true; }
export function peerStreamRtt(device: string) { return streamRtt?.(device) ?? null; }
export function peerStreamPath(device: string): 'direct' | 'relay' | null { return streamPath?.(device) ?? null; }
export function installPeerUpload(value: PeerUpload, available?: PeerUploadAvailability) {
  upload = value;
  uploadAvailability = available ?? null;
  for (const ready of uploadWaiters) ready();
  return () => {
    if (upload === value) {
      upload = null;
      uploadAvailability = null;
    }
  };
}
export async function waitForMobilePeerUpload(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (upload || signal?.aborted) return;
  await new Promise<void>(resolve => {
    const ready = () => {
      clearTimeout(timer);
      uploadWaiters.delete(ready);
      signal?.removeEventListener('abort', ready);
      resolve();
    };
    const timer = setTimeout(ready, timeoutMs);
    uploadWaiters.add(ready);
    signal?.addEventListener('abort', ready, { once: true });
  });
}
export function canAttemptMobilePeerUpload(device: string, size: number): boolean {
  if (!upload) return false;
  if (!uploadAvailability) return true;
  try { return uploadAvailability(device, size) === true; } catch { return true; }
}
export async function tryMobilePeerUpload(...args: Parameters<PeerUpload>) { return upload?.(...args) ?? null; }
type PeerUploadProbe = (device: string, size: number) => Promise<boolean>;
let uploadProbe: PeerUploadProbe | null = null;
export function installPeerUploadProbe(value: PeerUploadProbe) {
  uploadProbe = value;
  return () => { if (uploadProbe === value) uploadProbe = null; };
}
export async function canMobilePeerUpload(device: string, size: number) {
  return uploadProbe ? uploadProbe(device, size).catch(() => false) : false;
}
type PeerInvoke = (device: string, channel: string, args: unknown[]) => Promise<InvokeResultPayload | null>;
let invoke: PeerInvoke | null = null;
export function installPeerInvoke(value: PeerInvoke) {
  invoke = value;
  return () => { if (invoke === value) invoke = null; };
}
export async function tryMobilePeerInvoke(device: string, channel: string, args: unknown[]) {
  return invoke?.(device, channel, args) ?? null;
}
export interface LocalPeerMedia {
  ossKey: string;
  size: number;
  mimeType: string;
  version?: string;
  preview?: boolean;
}
const PEER_MEDIA_TTL_MS = 5 * 60_000;
const localUris = new WeakMap<object, { uri: string; expiresAt: string }>();
interface OwnedPeerMedia {
  size: number;
  dispose(): void;
  timer: ReturnType<typeof setTimeout> | null;
  protections: number;
  releaseWhenUnprotected: boolean;
}
const owned = new Map<string, OwnedPeerMedia>();
let ownedBytes = 0;
export const peerMediaUri = (value: object) => localUris.get(value)?.uri;
export const peerMediaExpiry = (value: object) =>
  localUris.get(value)?.expiresAt;
function disposeOwnedPeerMedia(uri: string, entry: OwnedPeerMedia) {
  owned.delete(uri);
  ownedBytes -= entry.size;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  try {
    entry.dispose();
  } catch {
  }
}
export function releasePeerMedia(uri: string, force = false) {
  const entry = owned.get(uri);
  if (!entry) return;
  if (entry.protections > 0 && !force) {
    entry.releaseWhenUnprotected = true;
    return;
  }
  disposeOwnedPeerMedia(uri, entry);
}
export function protectPeerMedia(uri: string, releaseOnClose = true): () => void {
  const entry = owned.get(uri);
  if (!entry) return () => undefined;
  entry.protections += 1;
  if (releaseOnClose) entry.releaseWhenUnprotected = true;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (owned.get(uri) !== entry) return;
    entry.protections = Math.max(0, entry.protections - 1);
    if (entry.protections > 0) return;
    if (entry.releaseWhenUnprotected) {
      disposeOwnedPeerMedia(uri, entry);
      return;
    }
    entry.timer = setTimeout(() => releasePeerMedia(uri), PEER_MEDIA_TTL_MS);
  };
}
export function clearPeerMedia() {
  for (const uri of [...owned.keys()]) releasePeerMedia(uri, true);
}
export function recordPeerMedia(
  value: LocalPeerMedia,
  uri: string,
  dispose: () => void,
) {
  if (!canStagePeerMedia(value.size)) return false;
  const timer = setTimeout(() => releasePeerMedia(uri), PEER_MEDIA_TTL_MS);
  owned.set(uri, { size: value.size, dispose, timer, protections: 0, releaseWhenUnprotected: false });
  ownedBytes += value.size;
  localUris.set(value, {
    uri,
    expiresAt: new Date(Date.now() + PEER_MEDIA_TTL_MS).toISOString(),
  });
  return true;
}
type FileVersionMetadata = Pick<DeviceFileResult, 'version' | 'size' | 'mimeType'> & {
  skipCache?: boolean;
  yieldsToReads?: boolean;
};
type Download = (
  device: string,
  url: string,
  signal?: AbortSignal,
  trace?: number,
  metadata?: FileVersionMetadata,
  onProgress?: (loaded: number, total: number) => void,
  range?: FilePeerRange,
  onStart?: () => void,
  preview?: FilePeerPreview,
  videoCompat?: FilePeerVideoCompat,
) => Promise<LocalPeerMedia | null>;
let download: Download | null = null;
const downloadWaiters = new Set<() => void>();
export function installPeerFileDownload(value: Download) {
  download = value;
  for (const ready of [...downloadWaiters]) ready();
  return () => {
    if (download === value) download = null;
  };
}
export function waitForPeerFileDownload(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (download || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      downloadWaiters.delete(finish);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    downloadWaiters.add(finish);
    signal?.addEventListener('abort', finish, { once: true });
  });
}
export async function tryMobilePeerFile(
  device: string,
  url: string,
  signal?: AbortSignal,
  trace?: number,
  metadata?: FileVersionMetadata,
  onProgress?: (loaded: number, total: number) => void,
  preview?: FilePeerPreview,
  videoCompat?: FilePeerVideoCompat,
) {
  if (videoCompat) {
    return download?.(device, url, signal, trace, metadata, onProgress, undefined, undefined, preview, videoCompat) ?? null;
  }
  if (preview) {
    return download?.(device, url, signal, trace, metadata, onProgress, undefined, undefined, preview) ?? null;
  }
  return download?.(device, url, signal, trace, metadata, onProgress) ?? null;
}

export function canStagePeerMedia(size: number, availableBytes = Infinity): boolean {
  return Number.isSafeInteger(size) && size >= 0 && size <= FILE_PEER_MAX_BYTES &&
    ownedBytes + size <= 4 * 1024 * 1024 * 1024 &&
    availableBytes >= 2 * size + PEER_FILE_DISK_RESERVE_BYTES;
}

export const PEER_FILE_DISK_RESERVE_BYTES = 256 * 1024 * 1024;

export async function tryMobilePeerFileRange(
  device: string,
  url: string,
  range: FilePeerRange,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
  onStart?: () => void,
  videoCompat?: FilePeerVideoCompat,
) {
  if (videoCompat) {
    return download?.(device, url, signal, undefined, undefined, onProgress, range, onStart, undefined, videoCompat) ?? null;
  }
  return download?.(device, url, signal, undefined, undefined, onProgress, range, onStart) ?? null;
}

type PeerMediaPlayback = Pick<import('@cindy/agent-net/portable').NativeMediaStream, 'url' | 'isOpen' | 'close' | 'retain'>;
const streamReceipts = new WeakMap<object, PeerMediaPlayback>();
export function recordPeerMediaPlayback(result: object, stream: PeerMediaPlayback) { streamReceipts.set(result, stream); }
export const peerMediaPlayback = (value: object) => streamReceipts.get(value);
