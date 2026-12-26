import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VideoRangeCache } from './remoteVideoCacheCore';
import type { DeviceFileResult } from '@cindy/device-link';
import { getActiveAppSession } from '../appSessionState';
import { getRemoteFileCacheRoot, scheduleVideoCacheTrim } from '../file-browser/remote-file-cache';
import { createVideoRangeCache, videoCacheKey } from './remoteVideoCacheCore';
import { captureFilePeerScope } from './filePeerScope';
import { remoteFileVersionCache } from './remoteFileVersionCache';

export function playbackIdentity(device: string, url: string, media: DeviceFileResult) {
  if (!media.mimeType.startsWith('video/')) return;
  const session = getActiveAppSession();
  if (!session.dataOwnerId) return;
  return videoCacheKey(JSON.stringify([session.mode, session.dataOwnerId]), device, url, media);
}

export function playbackCache(device: string, url: string, media: DeviceFileResult) {
  const key = playbackIdentity(device, url, media);
  if (!key) return;
  const current = captureFilePeerScope(device);
  return createVideoRangeCache(getRemoteFileCacheRoot(), key, media.size, () => {
    if (!current()) throw new Error('FILE_PEER_CANCELLED');
  }, scheduleVideoCacheTrim, remoteFileVersionCache(device, url, media));
}

const STAGE_START_TIMEOUT_MS = 30_000;
const STAGE_STALL_TIMEOUT_MS = 60_000;

function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('VIDEO_STAGE_STALLED'), { code: 'VIDEO_STAGE_STALLED' })), ms);
  });
  return Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
}

export async function stageVideoFile(
  cache: VideoRangeCache, metadata: DeviceFileResult, response: Response,
  check: () => void, progress?: (received: number, total: number) => void,
  timeouts: { startMs: number; stallMs: number } = { startMs: STAGE_START_TIMEOUT_MS, stallMs: STAGE_STALL_TIMEOUT_MS },
) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('FILE_PEER_UNAVAILABLE');
  }
  const reader = response.body.getReader();
  let directory: string | undefined;
  const dispose = async () => { if (directory) await fs.rm(directory, { recursive: true, force: true }); };
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-file-peer-'));
    const file = path.join(directory, 'file');
    const handle = await fs.open(file, 'wx', 0o600);
    let written = 0;
    try {
      for (;;) {
        check();
        const { done, value } = await readWithin(reader, written ? timeouts.stallMs : timeouts.startMs);
        check();
        if (done) break;
        written += value.byteLength;
        if (written > metadata.size) throw new Error('FILE_PEER_SIZE');
        await handle.writeFile(value);
        try { progress?.(written, metadata.size); } catch {}
      }
    } finally { await handle.close(); }
    if (written !== metadata.size) throw new Error('FILE_PEER_SIZE');
    check();
    await cache.publish(file).catch(() => {});
    check();
    return { size: written, version: metadata.version, mimeType: metadata.mimeType, ossKey: '', path: file, dispose };
  } catch (error) {
    await dispose();
    throw error;
  } finally { void reader.cancel().catch(() => {}); }
}
