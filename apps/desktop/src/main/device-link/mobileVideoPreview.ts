import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DeviceFileResult } from '@cindy/device-link';
import { createLogger } from '../logger.js';
import { readFileVersion } from './fileVersion.js';
import { findFfmpegBinary } from './videoCompatCacheCore.js';

type Quality = NonNullable<DeviceFileResult['playbackPreview']>;
type Preview = { bytes: Buffer; version: string; quality: Quality };
export type VideoPreviewEncodeMeta = { duration: number; size: number; timeoutMs: number };
type Encoder = (input: string, output: string, quality: Quality, meta?: VideoPreviewEncodeMeta) => Promise<void>;
const MAX_PREVIEW_BYTES = 16 * 1024 * 1024;
const TOTAL_TRANSCODE_BUDGET_MS = 22_000;
const PRIMARY_ENCODE_TIMEOUT_MS = 18_000;
const FALLBACK_MIN_BUDGET_MS = 6_000;
const AVCONVERT_MIN_BUDGET_MS = 4_000;
const CLEAR_ENCODE_TIMEOUT_MS = 8_000;
const CLEAR_PRESET = 'PresetMediumQuality';
const COPY_CHUNK_BYTES = 2 * 1024 * 1024;
const AVCONVERT_BIN = '/usr/bin/avconvert';
const log = createLogger('device-link:videoPreview');
const run = promisify(execFile);

export function createMacVideoPreviewEncoder(deps: {
  findFfmpeg?: () => Promise<string | null>;
  runExec?: (file: string, args: readonly string[], options: { timeout: number; killSignal: NodeJS.Signals; maxBuffer: number }) => Promise<unknown>;
} = {}): Encoder {
  const resolveFfmpeg = deps.findFfmpeg ?? findFfmpegBinary;
  const exec = deps.runExec ?? ((file, args, options) => run(file, args, options));
  let clearTooSlowFrom = Infinity;
  return async (input, output, quality, meta) => {
    const deadline = performance.now() + (meta?.timeoutMs ?? TOTAL_TRANSCODE_BUDGET_MS);
    const remaining = () => Math.floor(deadline - performance.now());
    const maxBytes = meta ? Math.min(MAX_PREVIEW_BYTES, Math.floor(meta.size * 0.7)) : MAX_PREVIEW_BYTES;
    const ffmpeg = await resolveFfmpeg().catch(() => null);
    if (ffmpeg) {
      const audioKbps = quality === 'compact' ? 64 : 96;
      const budgetKbps = meta && meta.duration > 0
        ? Math.floor((maxBytes * 0.84 * 8) / meta.duration / 1000) - audioKbps
        : (quality === 'compact' ? 350 : 900);
      const videoKbps = quality === 'compact'
        ? Math.max(180, Math.min(350, budgetKbps))
        : Math.max(250, Math.min(900, budgetKbps));
      const maxEdge = quality === 'compact' ? 480 : 720;
      const timeout = Math.min(PRIMARY_ENCODE_TIMEOUT_MS, Math.max(1_000, remaining()));
      try {
        await exec(ffmpeg, [
          '-y', '-nostdin', '-v', 'error', '-protocol_whitelist', 'file',
          '-i', input,
          '-map', '0:v:0', '-map', '0:a:0?',
          '-vf', `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`,
          '-c:v', 'h264_videotoolbox',
          '-b:v', `${videoKbps}k`,
          '-maxrate', `${Math.round(videoKbps * 1.4)}k`,
          '-bufsize', `${Math.round(videoKbps * 2.8)}k`,
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', `${audioKbps}k`,
          '-movflags', '+faststart',
          '-f', 'mp4',
          output,
        ], { timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
        return;
      } catch (error) {
        await rm(output, { force: true }).catch(() => undefined);
        if (remaining() < AVCONVERT_MIN_BUDGET_MS) throw error;
      }
    }
    const convert = async (preset: string, extension: 'm4v' | 'mp4', timeout: number) => {
      const converted = `${output}.${extension}`;
      try {
        await exec(AVCONVERT_BIN, [
          '--source', input, '--output', converted, '--preset', preset, '--replace',
        ], { timeout, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 });
        if (preset === CLEAR_PRESET && (await stat(converted)).size > maxBytes) throw new Error('PREVIEW_TOO_LARGE');
        await rename(converted, output);
      } catch (error) {
        await rm(converted, { force: true }).catch(() => undefined);
        throw error;
      }
    };
    const duration = meta?.duration ?? 0;
    if (quality === 'mobile' && duration < clearTooSlowFrom && remaining() >= CLEAR_ENCODE_TIMEOUT_MS + FALLBACK_MIN_BUDGET_MS) {
      try {
        await convert(CLEAR_PRESET, 'mp4', CLEAR_ENCODE_TIMEOUT_MS);
        return;
      } catch (error) {
        if ((error as { killed?: unknown } | null)?.killed === true) clearTooSlowFrom = duration;
      }
    }
    await convert(quality === 'compact' ? 'PresetAppleM4VCellular' : 'PresetAppleM4VWiFi', 'm4v', Math.max(1_000, remaining()));
  };
}

const encode: Encoder = createMacVideoPreviewEncoder();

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

type TranscodeResult =
  | { status: 'encoded'; bytes: Buffer; quality: Quality }
  | { status: 'ineligible' }
  | { status: 'failed' };

async function transcode(
  file: FileHandle,
  size: number,
  quality: Quality,
  encoder: Encoder,
  allowCompactFallback = true,
): Promise<TranscodeResult> {
  const duration = await movieDuration(file, size);
  if (!(duration >= 3 && duration <= 150) || size * 8 / duration < (quality === 'compact' ? 650_000 : 1_600_000)) {
    return { status: 'ineligible' };
  }
  const startedAt = performance.now();
  const dir = await mkdtemp(join(tmpdir(), 'cindy-playback-'));
  try {
    const input = join(dir, 'input.mp4'), output = join(dir, 'preview.mp4');
    const copy = await open(input, 'wx', 0o600);
    try {
      const chunk = Buffer.alloc(COPY_CHUNK_BYTES);
      for (let pos = 0; pos < size;) {
        const read = await file.read(chunk, 0, Math.min(size - pos, chunk.length), pos);
        if (!read.bytesRead) return { status: 'failed' };
        await copy.writeFile(chunk.subarray(0, read.bytesRead));
        pos += read.bytesRead;
      }
    } finally { await copy.close(); }
    const attempt = async (targetQuality: Quality, timeoutMs: number): Promise<Buffer | undefined> => {
      const began = performance.now();
      const report = (outcome: string, outputBytes?: number) => log[outcome === 'ready' ? 'info' : 'warn']('video preview', {
        outcome, quality: targetQuality, sourceBytes: size, durationSeconds: Math.round(duration),
        outputBytes, ms: Math.round(performance.now() - began),
      });
      await rm(output, { force: true }).catch(() => undefined);
      try {
        await encoder(input, output, targetQuality, { duration, size, timeoutMs });
      } catch (error) {
        report((error as { killed?: unknown } | null)?.killed === true ? 'timeout' : 'encoder_failed');
        return;
      }
      const result = await stat(output).catch(() => undefined);
      if (!result?.isFile() || result.size < 1024) { report('no_output'); return; }
      if (result.size > Math.min(MAX_PREVIEW_BYTES, size * 0.7)) { report('too_large', result.size); return; }
      const verified = await open(output, 'r');
      try {
        const seconds = await movieDuration(verified, result.size);
        if (!Number.isFinite(seconds) || Math.abs(seconds - duration) > 0.5) { report('wrong_length', result.size); return; }
      } finally { await verified.close(); }
      report('ready', result.size);
      return await readFile(output);
    };
    const primary = await attempt(quality, PRIMARY_ENCODE_TIMEOUT_MS);
    if (primary) return { status: 'encoded', bytes: primary, quality };
    if (quality === 'mobile' && allowCompactFallback) {
      const remaining = TOTAL_TRANSCODE_BUDGET_MS - (performance.now() - startedAt);
      if (remaining >= FALLBACK_MIN_BUDGET_MS) {
        const fallback = await attempt('compact', Math.floor(remaining));
        if (fallback) return { status: 'encoded', bytes: fallback, quality: 'compact' };
      }
    }
    return { status: 'failed' };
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
      const compactKey = JSON.stringify([scope, version, 'compact']);
      const result = await transcode(file, size, quality, encoder, !cache.has(compactKey))
        .catch((): TranscodeResult => ({ status: 'failed' }));
      if (result.status === 'ineligible') return;
      if (result.status === 'failed') {
        if (quality === 'mobile' && cache.has(compactKey)) {
          if ((await readFileVersion(file, path, await file.stat(), sourceVersion)).version !== version)
            throw new Error('FILE_PEER_CHANGED');
          const cachedCompact = cache.get(compactKey);
          if (cachedCompact) {
            cachedCompact.usedAt = performance.now();
            cachedCompact.timer.refresh();
            return cachedCompact.preview;
          }
        }
        return;
      }
      const encoded = result;
      if ((await readFileVersion(file, path, await file.stat(), sourceVersion)).version !== version)
        throw new Error('FILE_PEER_CHANGED');
      const actualKey = JSON.stringify([scope, version, encoded.quality]);
      const existing = cache.get(actualKey);
      if (existing && encoded.quality !== quality) {
        existing.usedAt = performance.now();
        existing.timer.refresh();
        return existing.preview;
      }
      const item: Preview = {
        bytes: encoded.bytes,
        quality: encoded.quality,
        version: createHash('sha256').update(actualKey).update(encoded.bytes).digest('hex'),
      };
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => cache.delete(actualKey), 10 * 60_000).unref();
      cache.set(actualKey, { preview: item, usedAt: performance.now(), timer });
      return item;
    };
    const value = prepare().finally(() => { inflight = undefined; });
    inflight = { key, value };
    return value;
  };
}

export const mobileVideoPreview = createVideoPreviewCache(process.platform === 'darwin' ? encode : undefined);
