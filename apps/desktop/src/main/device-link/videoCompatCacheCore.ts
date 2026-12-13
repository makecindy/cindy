import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, lstat, mkdir, open, readdir, rename, rm, utimes } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileVersion } from './fileVersion.js';

export const MAX_VIDEO_COMPAT_SOURCE_BYTES = 256 * 1024 * 1024;
export const MAX_WEBCODECS_FALLBACK_SOURCE_BYTES = 64 * 1024 * 1024;
export const VIDEO_COMPAT_CACHE_MAX_BYTES = 512 * 1024 * 1024;
export const VIDEO_COMPAT_CACHE_MAX_ENTRIES = 32;
export const VIDEO_COMPAT_TRANSCODE_TIMEOUT_MS = 90_000;

export interface CompatMp4Result {
  absPath: string;
  size: number;
  version: string;
  sourceVersion: string;
  mimeType: 'video/mp4';
}

export type WebmToMp4Transcoder = (
  inputPath: string,
  outputPath: string,
  signal: AbortSignal,
) => Promise<void>;

export interface EnsureCompatMp4Options {
  absPath: string;
  sourceVersion: string;
  size: number;
  mimeType: string;
  signal?: AbortSignal;
  cacheDir?: string;
}

const CACHE_UID_TAG = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), `cindy-video-compat-${CACHE_UID_TAG}-v1`);
const COMMON_FFMPEG_CANDIDATES =
  process.platform === 'win32'
    ? ['ffmpeg.exe', 'ffmpeg']
    : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', 'ffmpeg'];

let cachedFfmpegBinary: string | null | undefined;
let fallbackTranscoder: WebmToMp4Transcoder | null = null;
let ffmpegRunnerOverride: WebmToMp4Transcoder | null = null;
const inFlight = new Map<string, Promise<CompatMp4Result | null>>();

export function setDesktopWebmTranscoder(transcoder: WebmToMp4Transcoder | null): void {
  fallbackTranscoder = transcoder;
}

export function isWebmVideoSource(mimeType: string | undefined, absPath: string): boolean {
  const normalizedMime = mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  if (normalizedMime === 'video/webm') return true;
  if (normalizedMime && normalizedMime !== 'application/octet-stream') return false;
  return /\.webm$/i.test(absPath);
}

function compatCacheKey(sourceVersion: string): string {
  return createHash('sha256').update(JSON.stringify(['mp4-v1', sourceVersion])).digest('hex');
}

function compatSourceVersion(sourceVersion: string): string {
  return `mp4-v1-out:${sourceVersion}`;
}

function compatOutputVersion(compatSrcVersion: string, outputSize: number): string {
  return createHash('sha256')
    .update(JSON.stringify([compatSrcVersion, outputSize]))
    .digest('hex');
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

async function ensurePrivateCacheDir(cacheDir: string): Promise<void> {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  let dirStat = await lstat(cacheDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !isOwnedByCurrentUser(dirStat.uid)) {
    throw new Error('VIDEO_COMPAT_CACHE_UNSAFE');
  }
  if (process.platform !== 'win32' && (dirStat.mode & 0o077) !== 0) {
    await chmod(cacheDir, 0o700);
    dirStat = await lstat(cacheDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o077) !== 0) {
      throw new Error('VIDEO_COMPAT_CACHE_UNSAFE');
    }
  }
}

async function isExecutable(candidate: string): Promise<boolean> {
  if (!path.isAbsolute(candidate)) {
    return new Promise((resolve) => {
      execFile(candidate, ['-version'], { timeout: 3_000, windowsHide: true }, (error) => {
        resolve(!error);
      });
    });
  }
  try {
    await access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findFfmpegBinary(): Promise<string | null> {
  if (cachedFfmpegBinary !== undefined) return cachedFfmpegBinary;
  for (const candidate of COMMON_FFMPEG_CANDIDATES) {
    if (await isExecutable(candidate)) {
      cachedFfmpegBinary = candidate;
      return candidate;
    }
  }
  cachedFfmpegBinary = null;
  return null;
}

function runFfmpegFile(
  binary: string,
  inputPath: string,
  outputPath: string,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('VIDEO_COMPAT_ABORTED'));
      return;
    }
    const args = [
      '-y',
      '-nostdin',
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      'matroska,webm',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      outputPath,
    ];
    const child = execFile(
      binary,
      args,
      { timeout: VIDEO_COMPAT_TRANSCODE_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      },
    );
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function pruneCompatCache(cacheDir: string, keepFile: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cacheDir);
  } catch {
    return;
  }
  const entries: Array<{ fullPath: string; size: number; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.mp4') || name.includes('.tmp')) continue;
    const fullPath = path.join(cacheDir, name);
    try {
      const st = await lstat(fullPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        entries.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {
    }
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  let count = entries.length;
  for (const entry of entries) {
    if (count <= VIDEO_COMPAT_CACHE_MAX_ENTRIES && totalBytes <= VIDEO_COMPAT_CACHE_MAX_BYTES) break;
    if (entry.fullPath === keepFile) continue;
    try {
      await rm(entry.fullPath, { force: true });
      totalBytes -= entry.size;
      count -= 1;
    } catch {
    }
  }
}

function awaitWithSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error('VIDEO_COMPAT_ABORTED'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('VIDEO_COMPAT_ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function runTranscodeToCache(
  inputPath: string,
  sourceVersion: string,
  sourceSize: number,
  cacheDir: string,
  cachePath: string,
): Promise<CompatMp4Result | null> {
  await ensurePrivateCacheDir(cacheDir);
  const tempPath = path.join(cacheDir, `${path.basename(cachePath, '.mp4')}.${randomUUID()}.tmp`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VIDEO_COMPAT_TRANSCODE_TIMEOUT_MS);
  timer.unref();
  try {
    let produced = false;
    if (ffmpegRunnerOverride) {
      try {
        await ffmpegRunnerOverride(inputPath, tempPath, controller.signal);
        produced = true;
      } catch {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
    } else {
      const ffmpeg = await findFfmpegBinary();
      if (ffmpeg) {
        try {
          await runFfmpegFile(ffmpeg, inputPath, tempPath, controller.signal);
          produced = true;
        } catch {
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }
    }
    if (
      !produced &&
      fallbackTranscoder &&
      sourceSize <= MAX_WEBCODECS_FALLBACK_SOURCE_BYTES &&
      !controller.signal.aborted
    ) {
      try {
        await fallbackTranscoder(inputPath, tempPath, controller.signal);
        produced = true;
      } catch {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
    if (!produced) return null;
    const outStat = await lstat(tempPath).catch(() => null);
    if (!outStat || !outStat.isFile() || outStat.isSymbolicLink() || outStat.size <= 0) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      return null;
    }
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600).catch(() => undefined);
    }
    await rename(tempPath, cachePath);
    await pruneCompatCache(cacheDir, cachePath).catch(() => undefined);
    const compatSrcVer = compatSourceVersion(sourceVersion);
    return {
      absPath: cachePath,
      size: outStat.size,
      version: compatOutputVersion(compatSrcVer, outStat.size),
      sourceVersion: compatSrcVer,
      mimeType: 'video/mp4',
    };
  } catch {
    await rm(tempPath, { force: true }).catch(() => undefined);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function ensureCompatMp4(options: EnsureCompatMp4Options): Promise<CompatMp4Result | null> {
  const { absPath, sourceVersion, size, mimeType, signal } = options;
  if (!isWebmVideoSource(mimeType, absPath)) return null;
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_VIDEO_COMPAT_SOURCE_BYTES) return null;
  if (signal?.aborted) return null;

  const cacheDir = options.cacheDir ?? DEFAULT_CACHE_DIR;
  try {
    await ensurePrivateCacheDir(cacheDir);
  } catch {
    return null;
  }
  const key = compatCacheKey(sourceVersion);
  const cachePath = path.join(cacheDir, `${key}.mp4`);

  const existing = await lstat(cachePath).catch(() => null);
  if (
    existing &&
    existing.isFile() &&
    !existing.isSymbolicLink() &&
    existing.size > 0 &&
    isOwnedByCurrentUser(existing.uid)
  ) {
    const now = new Date();
    void utimes(cachePath, now, now).catch(() => undefined);
    const compatSrcVer = compatSourceVersion(sourceVersion);
    return {
      absPath: cachePath,
      size: existing.size,
      version: compatOutputVersion(compatSrcVer, existing.size),
      sourceVersion: compatSrcVer,
      mimeType: 'video/mp4',
    };
  }

  const inflightKey = `${cacheDir}\0${key}`;
  let pending = inFlight.get(inflightKey);
  if (!pending) {
    pending = runTranscodeToCache(absPath, sourceVersion, size, cacheDir, cachePath).finally(() => {
      if (inFlight.get(inflightKey) === pending) inFlight.delete(inflightKey);
    });
    inFlight.set(inflightKey, pending);
  }

  try {
    return await awaitWithSignal(pending, signal);
  } catch {
    return null;
  }
}

export async function resolveCompatMp4ForFile(
  absPath: string,
  mimeType: string | undefined,
  sourceVersion?: string,
  signal?: AbortSignal,
): Promise<CompatMp4Result | null> {
  if (!isWebmVideoSource(mimeType, absPath)) return null;
  const handle = await open(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let size: number;
  let version: string;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size <= 0 || st.size > MAX_VIDEO_COMPAT_SOURCE_BYTES) return null;
    size = st.size;
    version = (await readFileVersion(handle, absPath, st, sourceVersion)).version;
  } finally {
    await handle.close();
  }
  return ensureCompatMp4({
    absPath,
    sourceVersion: version,
    size,
    mimeType: mimeType ?? 'video/webm',
    signal,
  });
}

export const __videoCompatTesting = {
  reset(): void {
    cachedFfmpegBinary = undefined;
    ffmpegRunnerOverride = null;
    inFlight.clear();
  },
  setFfmpegBinary(binary: string | null | undefined): void {
    cachedFfmpegBinary = binary;
  },
  setFfmpegRunner(runner: WebmToMp4Transcoder | null): void {
    ffmpegRunnerOverride = runner;
  },
  inFlightCount(): number {
    return inFlight.size;
  },
};
