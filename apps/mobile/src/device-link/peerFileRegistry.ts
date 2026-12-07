import { FILE_PEER_MAX_BYTES } from '@cindy/device-link';
import type { InvokeResultPayload, DeviceFileResult } from '@cindy/device-link';
import type { FilePeerPreview, FilePeerRange } from '@cindy/device-link';
import type { PeerAttachment } from '@cindy/device-link';
type PeerUpload = (device: string, uri: string, metadata: Omit<PeerAttachment, 'ticket'>, signal?: AbortSignal) => Promise<string | null>;
let upload: PeerUpload | null = null;
let reset: ((device: string) => void) | null = null;
export function installPeerReset(value: (device: string) => void) {
  reset = value;
  return () => { if (reset === value) reset = null; };
}
export function resetMobilePeer(device: string) { reset?.(device); }
/**
 * Whether file bytes to this computer may go on its Agent-Net session instead of WebRTC (DeviceLinkContext: a same-account
 * computer whose calls go on the session right now). The computer must also offer `streamTransport` in its `caps`.
 */
let streamTransport: ((device: string) => boolean) | null = null;
export function installPeerStreamTransport(value: (device: string) => boolean) {
  streamTransport = value;
  return () => { if (streamTransport === value) streamTransport = null; };
}
export function peerStreamTransport(device: string): boolean { return streamTransport?.(device) === true; }
export function installPeerUpload(value: PeerUpload) {
  upload = value;
  return () => { if (upload === value) upload = null; };
}
export async function tryMobilePeerUpload(...args: Parameters<PeerUpload>) { return upload?.(...args) ?? null; }
/** 读整份文件之前确认直连可用(只查对端能力,不传字节);没有可用传输时视为不可直连。 */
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
  /** True only when the peer returned a transcoded preview rendition instead of the original file. */
  preview?: boolean;
}
const localUris = new WeakMap<object, { uri: string; expiresAt: string }>();
const owned = new Map<
  string,
  { size: number; dispose(): void; timer: ReturnType<typeof setTimeout> }
>();
let ownedBytes = 0;
export const peerMediaUri = (value: object) => localUris.get(value)?.uri;
export const peerMediaExpiry = (value: object) =>
  localUris.get(value)?.expiresAt;
export function releasePeerMedia(uri: string) {
  const entry = owned.get(uri);
  if (!entry) return;
  owned.delete(uri);
  ownedBytes -= entry.size;
  clearTimeout(entry.timer);
  try {
    entry.dispose();
  } catch {
    /* The next process sweeps interrupted staging files. */
  }
}
export function clearPeerMedia() {
  for (const uri of owned.keys()) releasePeerMedia(uri);
}
/** Short-lived staging only. Consumers copy into their existing preview/cache ownership. */
export function recordPeerMedia(
  value: LocalPeerMedia,
  uri: string,
  dispose: () => void,
) {
  if (!canStagePeerMedia(value.size)) return false;
  const timer = setTimeout(() => releasePeerMedia(uri), 5 * 60_000);
  owned.set(uri, { size: value.size, dispose, timer });
  ownedBytes += value.size;
  localUris.set(value, {
    uri,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  });
  return true;
}
type FileVersionMetadata = Pick<DeviceFileResult, 'version' | 'size' | 'mimeType'> & { skipCache?: boolean };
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
) => Promise<LocalPeerMedia | null>;
let download: Download | null = null;
export function installPeerFileDownload(value: Download) {
  download = value;
  return () => {
    if (download === value) download = null;
  };
}
export async function tryMobilePeerFile(
  device: string,
  url: string,
  signal?: AbortSignal,
  trace?: number,
  metadata?: FileVersionMetadata,
  onProgress?: (loaded: number, total: number) => void,
  preview?: FilePeerPreview,
) {
  if (preview) {
    return download?.(device, url, signal, trace, metadata, onProgress, undefined, undefined, preview) ?? null;
  }
  return download?.(device, url, signal, trace, metadata, onProgress) ?? null;
}

/** Budget includes retained files; reserve room for the consumer copy and keep 256 MiB free. */
export function canStagePeerMedia(size: number, availableBytes = Infinity): boolean {
  return Number.isSafeInteger(size) && size >= 0 && size <= FILE_PEER_MAX_BYTES &&
    ownedBytes + size <= 4 * 1024 * 1024 * 1024 &&
    availableBytes >= 2 * size + PEER_FILE_DISK_RESERVE_BYTES;
}

/** Keep the existing transfer reserve free even when keeping reusable disk copies. */
export const PEER_FILE_DISK_RESERVE_BYTES = 256 * 1024 * 1024;

/** A range is transient and must never enter the complete-file/version cache. */
export async function tryMobilePeerFileRange(device: string, url: string, range: FilePeerRange, signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void, onStart?: () => void) {
  return download?.(device, url, signal, undefined, undefined, onProgress, range, onStart) ?? null;
}

type PeerMediaPlayback = Pick<import('@cindy/agent-net/portable').NativeMediaStream, 'url' | 'isOpen' | 'close' | 'retain'>;
const streamReceipts = new WeakMap<object, PeerMediaPlayback>();
export function recordPeerMediaPlayback(result: object, stream: PeerMediaPlayback) { streamReceipts.set(result, stream); }
export const peerMediaPlayback = (value: object) => streamReceipts.get(value);
