import { createDeviceFileOperations, isScopedPeer } from '@cindy/device-link';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { createLogger } from '@/lib/logger';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';

import { gzipTextToBase64, gunzipBase64ToText } from './gzipBase64';

const log = createLogger('fileBrowserTransport');

type LocalFileBrowser = typeof window.electronAPI.fileBrowser;

const REMOTE_OP_CHANNEL = 'file-browser:remote-op';
const FILE_BROWSER_EVENT_CHANNEL = 'maker:file-browser:event';

const WRITE_GZIP_MIN_CHARS = 64 * 1024;

const WRITE_GZIP_MAX_B64_CHARS = 1_800_000;

const deviceGzipCaps = new Map<string, Promise<boolean>>();

function deviceSupportsGzip(deviceId: string, workdir: string): Promise<boolean> {
  const cached = deviceGzipCaps.get(deviceId);
  if (cached) return cached;
  const probe = invokeOp<{ ok: boolean; gzip?: boolean }>(deviceId, 'caps', { workdir })
    .then((r) => r?.ok === true && r.gzip === true)
    .catch(() => {
      deviceGzipCaps.delete(deviceId);
      return false;
    });
  deviceGzipCaps.set(deviceId, probe);
  return probe;
}

let reconnectGeneration = 0;
let reconnectSubscribed = false;

function ensureReconnectSubscription(): void {
  if (reconnectSubscribed) return;
  const api = window.electronAPI?.deviceLink;
  if (!api?.onPresenceChanged || !api.onStatusChanged) return;
  reconnectSubscribed = true;
  const bump = (): void => {
    reconnectGeneration += 1;
  };
  api.onPresenceChanged((snapshot) => {
    if (snapshot.online) bump();
  });
  api.onStatusChanged(({ status }) => {
    if (status === 'online') bump();
  });
}

const deviceRevealCaps = new Map<
  string,
  { generation: number; probe: Promise<boolean | null> }
>();

function evictRevealCapsIfCurrent(deviceId: string, generation: number): void {
  if (deviceRevealCaps.get(deviceId)?.generation === generation) {
    deviceRevealCaps.delete(deviceId);
  }
}

export function deviceSupportsRevealIgnoredDirs(
  deviceId: string,
  workdir: string,
): Promise<boolean | null> {
  ensureReconnectSubscription();
  const cached = deviceRevealCaps.get(deviceId);
  if (cached && cached.generation === reconnectGeneration) return cached.probe;
  const probeGeneration = reconnectGeneration;
  const probe = Promise.resolve()
    .then(() => invokeOp<{ ok: boolean; showIgnoredDirs?: boolean }>(deviceId, 'caps', { workdir }))
    .then((r) => {
      const supported = r?.ok === true && r.showIgnoredDirs === true;
      if (!supported) evictRevealCapsIfCurrent(deviceId, probeGeneration);
      return supported;
    })
    .catch((err: unknown) => {
      evictRevealCapsIfCurrent(deviceId, probeGeneration);
      if (isChannelNotAllowedError(err)) return false;
      return null;
    });
  deviceRevealCaps.set(deviceId, { generation: probeGeneration, probe });
  return probe;
}

export interface FileTreeEventPayload {
  workdir: string;
  type: 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';
  relPath: string;
}

export interface SearchCollectResult {
  matches: Array<{
    searchId: string;
    relPath: string;
    lineNumber: number;
    lineText: string;
    submatches: Array<{ start: number; end: number }>;
  }>;
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
  skippedPaths?: boolean;
}

function invokeOp<T>(deviceId: string, op: string, params: Record<string, unknown>): Promise<T> {
  return window.electronAPI.deviceLink.invoke(deviceId, REMOTE_OP_CHANNEL, [
    { op, ...params },
  ]) as Promise<T>;
}

export function isChannelNotAllowedError(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('DEVICE_LINK_CHANNEL_NOT_ALLOWED') || msg.includes('CHANNEL_NOT_ALLOWED');
}

export function fileBrowserApiFor(
  deviceId: string | null | undefined,
): Pick<
  LocalFileBrowser,
  | 'listDir'
  | 'listAllFiles'
  | 'readFile'
  | 'writeFile'
  | 'createFile'
  | 'createFolder'
  | 'deleteEntry'
  | 'renameEntry'
  | 'stat'
> {
  if (!deviceId) return window.electronAPI.fileBrowser;
  const files = createDeviceFileOperations(
    <T>(args: Record<string, unknown>) =>
      window.electronAPI.deviceLink.invoke(deviceId, REMOTE_OP_CHANNEL, [args]) as Promise<T>,
  );
  return {
    listDir: (p) => files.listDir(p),
    listAllFiles: (p) => invokeOp(deviceId, 'listAllFiles', p),
    readFile: async (p) => {
      const res = await files.readFile<Awaited<ReturnType<LocalFileBrowser['readFile']>>>({
        ...p,
        acceptGzip: true,
      });
      if (res && res.ok) {
        const data = res.data as typeof res.data & { contentEncoding?: 'gzip' };
        if (data.contentEncoding === 'gzip') {
          const rest = { ...data };
          delete rest.contentEncoding;
          return { ok: true, data: { ...rest, content: await gunzipBase64ToText(data.content) } };
        }
      }
      return res;
    },
    writeFile: async (p) => {
      if (
        p.content.length > WRITE_GZIP_MIN_CHARS &&
        (await deviceSupportsGzip(deviceId, p.workdir))
      ) {
        try {
          const contentGz = await gzipTextToBase64(p.content);
          if (contentGz.length > WRITE_GZIP_MAX_B64_CHARS) {
            return await invokeOp(deviceId, 'writeFile', p);
          }
          const rest: Record<string, unknown> = { ...p, contentGz };
          delete rest.content;
          const res = await invokeOp<Awaited<ReturnType<LocalFileBrowser['writeFile']>>>(
            deviceId,
            'writeFile',
            rest,
          );
          if (res && res.ok === true && res.size === 0) {
            log.warn(
              'gzip write landed as empty file (stale caps, target downgraded?), resending plaintext',
              {
                deviceId,
                relPath: p.relPath,
              },
            );
            deviceGzipCaps.set(deviceId, Promise.resolve(false));
            return invokeOp(deviceId, 'writeFile', p);
          }
          return res;
        } catch (err) {
          log.warn('gzip compress failed, falling back to plaintext write', {
            deviceId,
            relPath: p.relPath,
            error: String(err),
          });
        }
      }
      return invokeOp(deviceId, 'writeFile', p);
    },
    createFile: (p) => invokeOp(deviceId, 'createFile', p),
    createFolder: (p) => invokeOp(deviceId, 'createFolder', p),
    deleteEntry: (p) => invokeOp(deviceId, 'deleteEntry', p),
    renameEntry: (p) => invokeOp(deviceId, 'renameEntry', p),
    stat: (p) => invokeOp(deviceId, 'stat', p),
  };
}

export function deviceSearchCollect(
  deviceId: string,
  q: { workdir: string; query: string; caseSensitive: boolean; maxMatches: number },
): Promise<SearchCollectResult> {
  return invokeOp(deviceId, 'searchCollect', q);
}

export async function startWatchFor(
  deviceId: string | null | undefined,
  params: {
    workdir: string;
    remoteHostId?: string | null;
    hideMetaFiles?: boolean;
    showIgnoredDirs?: boolean;
  },
): Promise<void> {
  if (!deviceId) {
    await window.electronAPI.fileBrowser.startWatch(params);
    return;
  }
  if (!isScopedPeer(deviceId) && revokedDevicesStore.has(deviceId)) {
    throw new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked by target device');
  }
  await window.electronAPI.deviceLink.subscribe(deviceId, [`fs-watch:${params.workdir}`]);
}

export async function stopWatchFor(
  deviceId: string | null | undefined,
  params: { workdir: string; remoteHostId?: string | null },
): Promise<void> {
  if (!deviceId) {
    await window.electronAPI.fileBrowser.stopWatch(params);
    return;
  }
  await window.electronAPI.deviceLink.unsubscribe(deviceId, [`fs-watch:${params.workdir}`]);
}

export function onFileTreeEventFor(
  deviceId: string | null | undefined,
  cb: (event: FileTreeEventPayload) => void,
): () => void {
  if (!deviceId) return window.electronAPI.fileBrowser.onEvent(cb);
  return window.electronAPI.deviceLink.onRemotePush((push, localOwnerStamp) => {
    if (push.deviceId !== deviceId) return;
    if (push.channel !== FILE_BROWSER_EVENT_CHANNEL) return;
    if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
    cb(push.payload as FileTreeEventPayload);
  });
}
