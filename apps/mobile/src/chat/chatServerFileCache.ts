import { File, Paths } from 'expo-file-system';
import { PEER_FILE_DISK_RESERVE_BYTES } from '@/device-link/peerFileRegistry';
import { createRemoteMediaDiskCache, type RemoteMediaDiskCache } from '@/session/remoteMediaDiskCache';
import {
  createExpoRemoteMediaDiskCacheIO,
  deleteRemoteMediaCacheNamespace,
  downloadRemoteMediaShareTemp,
} from '@/session/remoteMediaDiskCacheExpo';

const NAMESPACE = 'chat-files';
const MAX_BYTES = 1024 * 1024 * 1024;

export interface ChatServerFile {
  url: string;
  mimeType: string;
  size: number;
}

export interface ChatServerFileCopy extends ChatServerFile {
  protectLocalFile(): () => void;
}

let cache: RemoteMediaDiskCache | null = null;

function openCache(): RemoteMediaDiskCache {
  return cache ??= createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO(NAMESPACE), {
    maxBytes: MAX_BYTES,
    availableBytes: () => Paths.availableDiskSpace,
    reserveBytes: PEER_FILE_DISK_RESERVE_BYTES,
    persistAccess: true,
  });
}

export async function readChatServerFile(
  source: string,
  authorized: ChatServerFile,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<ChatServerFileCopy | null> {
  if (authorized.size > MAX_BYTES || !isCurrent()) return null;
  const disk = openCache();
  const active = () => cache === disk && isCurrent() && !signal.aborted;
  const lookup = async (): Promise<ChatServerFileCopy | null> => {
    const hit = await disk.lookup(source);
    if (!hit || hit.size !== authorized.size || !active()) return null;
    return { ...authorized, url: hit.uri, protectLocalFile: () => disk.protect(source) };
  };
  const saved = await lookup();
  if (saved || !active()) return saved;
  const download = await downloadRemoteMediaShareTemp(authorized.url, authorized.mimeType, undefined, signal);
  if (!download) return null;
  try {
    if (!active()) return null;
    const stored = await disk.store(source, download, authorized.mimeType, authorized.size);
    if (!stored) return null;
    if (cache !== disk || !isCurrent()) {
      await disk.remove(source);
      return null;
    }
    return await lookup();
  } finally {
    const file = new File(download);
    if (file.exists) file.delete();
  }
}

export function clearChatServerFiles(): void {
  cache = null;
  deleteRemoteMediaCacheNamespace(NAMESPACE);
}
