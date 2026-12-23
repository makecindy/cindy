import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DeviceFileResult } from '@cindy/device-link';
import { readFileVersion } from './fileVersion.js';

type Quality = NonNullable<DeviceFileResult['playbackPreview']>;
type Preview = { bytes: Buffer; version: string; quality: Quality };
type Encoder = (input: string, output: string, quality: Quality) => Promise<void>;
const run = promisify(execFile);
const encode: Encoder = async (input, output, quality) => {
  await run('/usr/bin/avconvert', [
    '--source', input, '--output', output, '--preset',
    quality === 'compact' ? 'PresetLowQuality' : 'PresetMediumQuality',
  ], { timeout: 16_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 });
};

async function movieDuration(file: FileHandle, size: number) {
  const header = Buffer.alloc(64);
  let end = size, offset = 0, inMovie = false;
  for (let i = 0; i < 24 && offset + 8 <= end; i++) {
    const { bytesRead } = await file.read(header, 0, Math.min(header.length, end - offset), offset);
    if (bytesRead < 8) return 0;
    const tag = header.toString('latin1', 4, 8);
    if (i === 0 && tag !== 'ftyp') return 0;
    const extended = header.readUInt32BE() === 1;
    const start = extended ? 16 : 8;
    if (bytesRead < start) return 0;
    const length = extended ? Number(header.readBigUInt64BE(8)) : header.readUInt32BE();
    if (length < start || length > end - offset) return 0;
    if (!inMovie && tag === 'moov') {
      inMovie = true;
      end = offset + length;
      offset += start;
    } else if (inMovie && tag === 'mvhd') {
      const version = header[start];
      if (version !== 0 && version !== 1) return 0;
      const scaleAt = start + (version === 1 ? 20 : 12);
      if (Math.min(length, bytesRead) < scaleAt + (version === 1 ? 12 : 8)) return 0;
      const duration = version === 1 ? Number(header.readBigUInt64BE(scaleAt + 4)) : header.readUInt32BE(scaleAt + 4);
      return duration / header.readUInt32BE(scaleAt);
    } else offset += length;
  }
  return 0;
}

async function transcode(file: FileHandle, size: number, quality: Quality, encoder: Encoder) {
  const duration = await movieDuration(file, size);
  if (!(duration >= 3 && duration <= 150) || size * 8 / duration < (quality === 'compact' ? 650_000 : 1_600_000)) return;
  const dir = await mkdtemp(join(tmpdir(), 'cindy-playback-'));
  try {
    const input = join(dir, 'input.mp4'), output = join(dir, 'preview.mp4');
    const copy = await open(input, 'wx', 0o600);
    try {
      const chunk = Buffer.alloc(512 * 1024);
      for (let pos = 0; pos < size;) {
        const read = await file.read(chunk, 0, Math.min(size - pos, chunk.length), pos);
        if (!read.bytesRead) return;
        await copy.writeFile(chunk.subarray(0, read.bytesRead));
        pos += read.bytesRead;
      }
    } finally { await copy.close(); }
    await encoder(input, output, quality);
    const result = await stat(output);
    if (!result.isFile() || result.size < 1024 || result.size > Math.min(16 * 1024 * 1024, size * 0.7)) return;
    const verified = await open(output, 'r');
    try {
      const seconds = await movieDuration(verified, result.size);
      if (!Number.isFinite(seconds) || Math.abs(seconds - duration) > 0.5) return;
    } finally { await verified.close(); }
    return await readFile(output);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function createVideoPreviewCache(encoder: Encoder | undefined) {
  const cache = new Map<string, { preview: Preview; usedAt: number; timer: NodeJS.Timeout }>();
  let inflight: { key: string; value: Promise<Preview | undefined> } | undefined;
  return async (request: { playbackPreview?: unknown; playbackRange?: unknown; mediaStart?: unknown },
    source: { scope: string; file: FileHandle; path: string; size: number; version: string; sourceVersion?: string }) => {
    const quality = request.playbackPreview;
    const { scope, file, path, size, version, sourceVersion } = source;
    if (!encoder || (quality !== 'mobile' && quality !== 'compact') || size < 4 * 1024 * 1024 || size > 128 * 1024 * 1024) return;
    const key = JSON.stringify([scope, version, quality]);
    const cached = cache.get(key);
    if (cached) {
      cached.usedAt = performance.now();
      cached.timer.refresh();
      return cached.preview;
    }
    if (request.playbackRange !== undefined || request.mediaStart !== 'video') return;
    if (inflight) return inflight.key === key ? inflight.value : undefined;
    if (cache.size >= 4) {
      const idle = [...cache].filter(([, entry]) => performance.now() - entry.usedAt > 150_000)
        .sort(([, a], [, b]) => a.usedAt - b.usedAt)[0];
      if (!idle) return;
      clearTimeout(idle[1].timer);
      cache.delete(idle[0]);
    }
    const prepare = async (): Promise<Preview | undefined> => {
      const bytes = await transcode(file, size, quality, encoder).catch(() => undefined);
      if (!bytes) return;
      if ((await readFileVersion(file, path, await file.stat(), sourceVersion)).version !== version)
        throw new Error('FILE_PEER_CHANGED');
      const item: Preview = { bytes, quality, version: createHash('sha256').update(key).update(bytes).digest('hex') };
      const timer = setTimeout(() => cache.delete(key), 10 * 60_000).unref();
      cache.set(key, { preview: item, usedAt: performance.now(), timer });
      return item;
    };
    const value = prepare().finally(() => { inflight = undefined; });
    inflight = { key, value };
    return value;
  };
}

export const mobileVideoPreview = createVideoPreviewCache(process.platform === 'darwin' ? encode : undefined);
