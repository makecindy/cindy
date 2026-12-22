import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_VIDEO_COMPAT_SOURCE_BYTES,
  VIDEO_COMPAT_CACHE_MAX_ENTRIES,
  __videoCompatTesting,
  ensureCompatMp4,
  isWebmVideoSource,
  setDesktopWebmTranscoder,
} from '../videoCompatCacheCore.js';

describe('videoCompatCacheCore', () => {
  let tmpDir: string;
  let inputFile: string;
  let cacheDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-video-compat-test-'));
    inputFile = path.join(tmpDir, 'drizzle-cross.webm');
    cacheDir = path.join(tmpDir, 'cache');
    await writeFile(inputFile, Buffer.from('fake-webm-bytes'));
    __videoCompatTesting.reset();
    setDesktopWebmTranscoder(null);
  });

  afterEach(async () => {
    __videoCompatTesting.reset();
    setDesktopWebmTranscoder(null);
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('detects WebM video sources by MIME or .webm extension only', () => {
    expect(isWebmVideoSource('video/webm', '/tmp/a.bin')).toBe(true);
    expect(isWebmVideoSource('video/webm; codecs=vp8', '/tmp/a.bin')).toBe(true);
    expect(isWebmVideoSource('application/octet-stream', '/tmp/clip.webm')).toBe(true);
    expect(isWebmVideoSource(undefined, '/tmp/CLIP.WEBM')).toBe(true);
    expect(isWebmVideoSource('video/mp4', '/tmp/clip.webm')).toBe(false);
    expect(isWebmVideoSource('image/png', '/tmp/shot.png')).toBe(false);
  });

  it('uses ffmpeg when available and caches output keyed by sourceVersion', async () => {
    __videoCompatTesting.setFfmpegBinary('/usr/bin/ffmpeg');
    const ffmpegRunner = vi.fn(async (_input: string, output: string) => {
      await writeFile(output, Buffer.from('mp4-from-ffmpeg'));
    });
    __videoCompatTesting.setFfmpegRunner(ffmpegRunner);
    const fallback = vi.fn();
    setDesktopWebmTranscoder(fallback);

    const first = await ensureCompatMp4({
      absPath: inputFile,
      sourceVersion: 'a'.repeat(64),
      size: 15,
      mimeType: 'video/webm',
      cacheDir,
    });
    expect(first).not.toBeNull();
    expect(first!.mimeType).toBe('video/mp4');
    expect(first!.size).toBe(Buffer.byteLength('mp4-from-ffmpeg'));
    expect(first!.version).toMatch(/^[a-f0-9]{64}$/);
    expect((await readFile(first!.absPath)).toString()).toBe('mp4-from-ffmpeg');
    expect(ffmpegRunner).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();

    const second = await ensureCompatMp4({
      absPath: inputFile,
      sourceVersion: 'a'.repeat(64),
      size: 15,
      mimeType: 'video/webm',
      cacheDir,
    });
    expect(second).toEqual(first);
    expect(ffmpegRunner).toHaveBeenCalledTimes(1);

    const changed = await ensureCompatMp4({
      absPath: inputFile,
      sourceVersion: 'b'.repeat(64),
      size: 15,
      mimeType: 'video/webm',
      cacheDir,
    });
    expect(changed!.version).not.toBe(first!.version);
    expect(ffmpegRunner).toHaveBeenCalledTimes(2);
  });

  it('falls back to desktop WebCodecs transcoder when ffmpeg is absent and deduplicates concurrent requests', async () => {
    __videoCompatTesting.setFfmpegBinary(null);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fallback = vi.fn(async (_input: string, output: string) => {
      await gate;
      await writeFile(output, Buffer.from('mp4-from-webcodecs'));
    });
    setDesktopWebmTranscoder(fallback);

    const p1 = ensureCompatMp4({
      absPath: inputFile,
      sourceVersion: 'c'.repeat(64),
      size: 15,
      mimeType: 'video/webm',
      cacheDir,
    });
    const p2 = ensureCompatMp4({
      absPath: inputFile,
      sourceVersion: 'c'.repeat(64),
      size: 15,
      mimeType: 'video/webm',
      cacheDir,
    });
    await vi.waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    expect(__videoCompatTesting.inFlightCount()).toBe(1);
    release();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1?.mimeType).toBe('video/mp4');
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(__videoCompatTesting.inFlightCount()).toBe(0);
  });

  it('gracefully returns null for oversize sources, non-WebM files, or transcoder failures', async () => {
    __videoCompatTesting.setFfmpegBinary(null);
    setDesktopWebmTranscoder(async () => {
      throw new Error('decode failed');
    });

    expect(
      await ensureCompatMp4({
        absPath: path.join(tmpDir, 'movie.mp4'),
        sourceVersion: 'd'.repeat(64),
        size: 100,
        mimeType: 'video/mp4',
        cacheDir,
      }),
    ).toBeNull();
    expect(
      await ensureCompatMp4({
        absPath: inputFile,
        sourceVersion: 'e'.repeat(64),
        size: MAX_VIDEO_COMPAT_SOURCE_BYTES + 1,
        mimeType: 'video/webm',
        cacheDir,
      }),
    ).toBeNull();
    expect(
      await ensureCompatMp4({
        absPath: inputFile,
        sourceVersion: 'f'.repeat(64),
        size: 15,
        mimeType: 'video/webm',
        cacheDir,
      }),
    ).toBeNull();
  });

  it('prunes cached MP4 entries beyond the entry budget', async () => {
    __videoCompatTesting.setFfmpegBinary(null);
    setDesktopWebmTranscoder(async (_input: string, output: string) => {
      await writeFile(output, Buffer.from('mp4-entry'));
    });

    for (let i = 0; i < VIDEO_COMPAT_CACHE_MAX_ENTRIES + 4; i += 1) {
      const res = await ensureCompatMp4({
        absPath: inputFile,
        sourceVersion: i.toString(16).padStart(64, '0'),
        size: 15,
        mimeType: 'video/webm',
        cacheDir,
      });
      expect(res).not.toBeNull();
    }

    const remaining = (await readdir(cacheDir)).filter((name) => name.endsWith('.mp4'));
    expect(remaining.length).toBeLessThanOrEqual(VIDEO_COMPAT_CACHE_MAX_ENTRIES);
  });
});
