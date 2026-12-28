import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FILE_PEER_MAX_BYTES, FILE_PEER_RANGE_BYTES, validFileVersion, type DeviceFileResult } from '@cindy/device-link';
import { cachedVideoResponse } from './cachedVideoResponseCore';
import type { VideoRangeCache } from './remoteVideoCacheCore';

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

interface PartialDownloadRun {
  check(): void;
  signal?: AbortSignal;
  onProgress?: (received: number, total: number) => void;
}

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;

export const isResumableDownload = (media: DeviceFileResult) => !media.playbackPreview && validFileVersion(media.version) &&
  media.size <= FILE_PEER_MAX_BYTES && (media.mimeType.startsWith('video/') || media.size > FILE_PEER_RANGE_BYTES);

async function attempt<T>(run: () => Promise<T | null>, { check, signal }: PartialDownloadRun): Promise<T | null> {
  for (let count = 1; ; count++) {
    try {
      return await run();
    } catch (error) {
      check();
      if (count === MAX_ATTEMPTS) throw error;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, RETRY_DELAY_MS * count);
        signal?.addEventListener('abort', done, { once: true });
      });
      check();
    }
  }
}

export async function continuePartialDownload(cache: VideoRangeCache, metadata: DeviceFileResult, run: PartialDownloadRun & {
  open(): Promise<{ serve(range: null, signal?: AbortSignal): Promise<Response> } | null>;
}) {
  if (!(await cache.hasParts())) return null;
  return attempt(async () => {
    const stream = await run.open();
    return stream && stageVideoFile(cache, metadata, await stream.serve(null, run.signal), run.check, run.onProgress);
  }, run).catch(() => { run.check(); return null; });
}

export async function finishCloudDownload(cache: VideoRangeCache, result: DeviceFileResult, run: PartialDownloadRun & {
  open(range: string | null): Promise<Response>;
}) {
  return (await attempt(async () => stageVideoFile(cache, result,
    await cachedVideoResponse(cache, result.size, result.mimeType, null, run.signal, run.open), run.check, run.onProgress), run))!;
}
