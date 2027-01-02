import { File, Paths } from 'expo-file-system';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { PEER_FILE_DISK_RESERVE_BYTES } from '@/device-link/peerFileRegistry';
import { createRemoteMediaDiskCache, type RemoteMediaDiskCache } from './remoteMediaDiskCache';
import { createExpoRemoteMediaDiskCacheIO } from './remoteMediaDiskCacheExpo';
import { MCP_APP_FILE_DISK_CACHE_MAX_BYTES } from './mcpAppFileDiskCache';

export interface ExpoMcpAppDiskHandle {
  disk: RemoteMediaDiskCache;
  readBase64(uri: string): Promise<string | null>;
}

export async function openExpoMcpAppDiskCache(accountKey: string): Promise<ExpoMcpAppDiskHandle> {
  const namespace = `mcp-app-files-${await digestStringAsync(CryptoDigestAlgorithm.SHA256, accountKey)}`;
  const disk = createRemoteMediaDiskCache(createExpoRemoteMediaDiskCacheIO(namespace), {
    maxBytes: MCP_APP_FILE_DISK_CACHE_MAX_BYTES,
    availableBytes: () => Paths.availableDiskSpace,
    reserveBytes: PEER_FILE_DISK_RESERVE_BYTES,
    persistAccess: true,
  });
  return {
    disk,
    async readBase64(uri: string): Promise<string | null> {
      try {
        const file = new File(uri);
        if (!file.exists) return null;
        return await file.base64();
      } catch {
        return null;
      }
    },
  };
}
