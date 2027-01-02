import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMacVideoPreviewEncoder, createVideoPreviewCache } from '../mobileVideoPreview.js';
import { readFileVersion } from '../fileVersion.js';

function movie(size = 5 * 1024 * 1024, seconds = 15, v1 = false) {
  const data = Buffer.alloc(size);
  data.writeUInt32BE(16, 0);
  data.write('ftyp', 4);
  data.writeUInt32BE(64, 16);
  data.write('moov', 20);
  data.writeUInt32BE(56, 24);
  data.write('mvhd', 28);
  data[32] = v1 ? 1 : 0;
  data.writeUInt32BE(1000, v1 ? 52 : 44);
  if (v1) data.writeBigUInt64BE(BigInt(seconds * 1000), 56);
  else data.writeUInt32BE(seconds * 1000, 48);
  return data;
}

const diagnostics = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => diagnostics }));

let dir: string, file: FileHandle, path: string;
const start = { mediaStart: 'video', playbackPreview: 'mobile' };
async function source(scope = 'a') {
  const st = await file.stat();
  const { version } = await readFileVersion(file, path, st);
  return { path, file, size: st.size, version, scope };
}

beforeEach(async () => {
  diagnostics.info.mockClear();
  diagnostics.warn.mockClear();
  dir = await mkdtemp(join(tmpdir(), 'preview-test-'));
  path = join(dir, 'source.mp4');
  await writeFile(path, movie());
  file = await open(path, 'r');
});

afterEach(async () => {
  vi.useRealTimers();
  await file.close();
  await rm(dir, { recursive: true, force: true });
});

it('shares an in-progress conversion only for the same owner, rendition and source', async () => {
  const data = movie(200_000, 15, true);
  const encoder = vi.fn(async (input: string, output: string) => {
    expect((await readFile(input)).equals(movie())).toBe(true);
    await writeFile(output, data);
  });
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  const first = preview(start, src);
  const second = preview(start, src);
  expect(await preview(start, { ...src, scope: 'b' })).toBeUndefined();
  const result = await first;
  expect(result?.bytes.equals(data)).toBe(true);
  expect(result?.version).toMatch(/^[0-9a-f]{64}$/);
  expect(result?.version).not.toBe(src.version);
  expect(await second).toBe(result);
  const range = { playbackRange: {}, playbackPreview: 'mobile' };
  expect(await preview(range, src)).toBe(result);
  expect(await preview(range, { ...src, scope: 'b' })).toBeUndefined();
  expect(await preview({ ...range, playbackPreview: 'compact' }, src)).toBeUndefined();
  expect(encoder).toHaveBeenCalledOnce();
  await expect(readFile(encoder.mock.calls[0]![0])).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await readFile(path)).equals(movie())).toBe(true);
});

it('does not re-encode on a range miss or after expiry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const encoder = vi.fn(async (_input: string, output: string) => writeFile(output, movie(200_000)));
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  expect(await preview(start, src)).toBeDefined();
  vi.advanceTimersByTime(600_001);
  expect(await preview({ playbackRange: {}, playbackPreview: 'mobile' }, src)).toBeUndefined();
  expect(encoder).toHaveBeenCalledOnce();
});

it('skips unsupported, malformed, long, low-rate and small inputs', async () => {
  const encoder = vi.fn();
  const preview = createVideoPreviewCache(encoder);
  expect(await createVideoPreviewCache(undefined)(start, await source())).toBeUndefined();
  expect(await preview({ ...start, playbackPreview: 'other' }, await source())).toBeUndefined();
  for (const bytes of [Buffer.alloc(5 << 20), movie(5 << 20, 0), movie(5 << 20, 151), movie(5 << 20, 90), movie(2048)]) {
    await writeFile(path, bytes);
    expect(await preview(start, await source())).toBeUndefined();
  }
  expect(encoder).not.toHaveBeenCalled();
});

it('falls back on encoder failure or bad output and rejects source changes', async () => {
  const src = await source();
  const failed = createVideoPreviewCache(async () => { throw new Error('unavailable'); });
  expect(await failed(start, src)).toBeUndefined();
  for (const bytes of [movie(180_000, 12), movie(4 << 20), Buffer.alloc(4096)]) {
    const preview = createVideoPreviewCache(async (_, out) => writeFile(out, bytes));
    expect(await preview(start, src)).toBeUndefined();
  }
  const changed = createVideoPreviewCache(async (_, out) => {
    await writeFile(out, movie(200_000));
    await writeFile(path, movie(6 << 20));
  });
  await expect(changed(start, src)).rejects.toThrow('FILE_PEER_CHANGED');
});

it('preserves four active streams, refreshes the lease and makes room after the playback window', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const preview = createVideoPreviewCache(async (_, out) => writeFile(out, movie(200_000)));
  for (const scope of ['a', 'b', 'c', 'd']) expect(await preview(start, await source(scope))).toBeDefined();
  expect(await preview(start, await source('e'))).toBeUndefined();
  vi.advanceTimersByTime(500_000);
  const range = { playbackRange: {}, playbackPreview: 'mobile' };
  const first = await preview(range, await source('a'));
  expect(first).toBeDefined();
  expect(await preview(start, await source('e'))).toBeDefined();
  expect(await preview(range, await source('b'))).toBeUndefined();
  vi.advanceTimersByTime(100_001);
  expect(await preview(range, await source('a'))).toBe(first);
});

it('falls back from mobile to compact when mobile fails or oversizes and caches under compact quality', async () => {
  const compactBytes = movie(200_000, 15);
  const encoder = vi.fn(async (_input: string, output: string, quality: 'mobile' | 'compact') => {
    if (quality === 'mobile') await writeFile(output, movie(4 << 20, 15));
    else await writeFile(output, compactBytes);
  });
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  const result = await preview(start, src);
  expect(result?.quality).toBe('compact');
  expect(result?.bytes.equals(compactBytes)).toBe(true);
  expect(encoder.mock.calls.map(call => call[2])).toEqual(['mobile', 'compact']);
  expect(diagnostics.warn).toHaveBeenCalledExactlyOnceWith('video preview', expect.objectContaining({ outcome: 'too_large', quality: 'mobile' }));
  expect(diagnostics.info).toHaveBeenCalledExactlyOnceWith('video preview', expect.objectContaining({ outcome: 'ready', quality: 'compact', durationSeconds: 15 }));
  expect(await preview({ playbackRange: {}, playbackPreview: 'compact' }, src)).toBe(result);
  expect(await preview({ playbackRange: {}, playbackPreview: 'mobile' }, src)).toBeUndefined();
});

it('uses ffmpeg VideoToolbox with duration-clamped bitrate and falls back to avconvert', async () => {
  const out = join(dir, 'out.mp4');
  const ffmpegExec = vi.fn(async (_file: string, _args: readonly string[]) => {});
  const ffmpegEncoder = createMacVideoPreviewEncoder({
    findFfmpeg: async () => '/opt/homebrew/bin/ffmpeg',
    runExec: ffmpegExec,
  });
  await ffmpegEncoder(path, out, 'mobile', { duration: 150, size: 120 * 1024 * 1024, timeoutMs: 18_000 });
  expect(ffmpegExec).toHaveBeenCalledOnce();
  const [bin, args] = ffmpegExec.mock.calls[0]!;
  expect(bin).toBe('/opt/homebrew/bin/ffmpeg');
  expect(args).toContain('h264_videotoolbox');
  expect(args).toContain('+faststart');
  const bitrateIdx = args.indexOf('-b:v');
  expect(Number.parseInt(args[bitrateIdx + 1]!, 10)).toBeLessThan(700);

  const avExec = vi.fn(async (file: string, execArgs: readonly string[]) => {
    if (file === '/opt/homebrew/bin/ffmpeg') throw new Error('vt unavailable');
    const outIdx = execArgs.indexOf('--output');
    await writeFile(execArgs[outIdx + 1]!, movie(120_000, 15));
  });
  const fallbackEncoder = createMacVideoPreviewEncoder({
    findFfmpeg: async () => '/opt/homebrew/bin/ffmpeg',
    runExec: avExec,
  });
  await fallbackEncoder(path, out, 'mobile', { duration: 97, size: 92 * 1024 * 1024, timeoutMs: 18_000 });
  expect(avExec).toHaveBeenCalledTimes(2);
  expect(avExec.mock.calls[1]![1]).toContain('PresetMediumQuality');
  expect((await readFile(out)).length).toBe(120_000);

  const compactExec = vi.fn(async (_file: string, execArgs: readonly string[]) => {
    const outIdx = execArgs.indexOf('--output');
    await writeFile(execArgs[outIdx + 1]!, movie(80_000, 15));
  });
  const avOnlyEncoder = createMacVideoPreviewEncoder({
    findFfmpeg: async () => null,
    runExec: compactExec,
  });
  await avOnlyEncoder(path, out, 'compact', { duration: 97, size: 92 * 1024 * 1024, timeoutMs: 18_000 });
  expect(compactExec).toHaveBeenCalledOnce();
  expect(compactExec.mock.calls[0]![1]).toContain('PresetAppleM4VCellular');
  expect((await readFile(out)).length).toBe(80_000);
});

it.each([[{ killed: true }, 'timeout'], [{ killed: false }, 'encoder_failed']] as const)(
  'records why no smaller video could be made without naming the file (%o)', async (failure, outcome) => {
    const preview = createVideoPreviewCache(vi.fn(async () => { throw Object.assign(new Error(path), failure); }));
    expect(await preview({ mediaStart: 'video', playbackPreview: 'compact' }, await source())).toBeUndefined();
    expect(diagnostics.warn).toHaveBeenCalledExactlyOnceWith('video preview', expect.objectContaining({ outcome, quality: 'compact' }));
    expect(JSON.stringify(diagnostics.warn.mock.calls)).not.toContain(dir);
  },
);

it.each(['clear', 'slow', 'large'])('prefers the clearer built-in rendition and drops to the fast one only when needed (%s)', async mode => {
  const presets: string[] = [];
  const encoder = createMacVideoPreviewEncoder({
    findFfmpeg: async () => null,
    runExec: async (_file, args) => {
      const preset = args[args.indexOf('--preset') + 1]!;
      presets.push(preset);
      if (mode === 'slow' && preset === 'PresetMediumQuality') throw Object.assign(new Error('killed'), { killed: true });
      await writeFile(args[args.indexOf('--output') + 1]!, movie(mode === 'large' && preset === 'PresetMediumQuality' ? 9_000_000 : 120_000));
    },
  });
  const out = join(dir, 'out.mp4');
  const encode = (duration: number) => encoder(path, out, 'mobile', { duration, size: 10_000_000, timeoutMs: 18_000 });
  await encode(97);
  expect((await readFile(out)).length).toBe(120_000);
  await encode(120);
  await encode(40);
  const clear = 'PresetMediumQuality', fast = 'PresetAppleM4VWiFi';
  expect(presets).toEqual(mode === 'clear' ? [clear, clear, clear]
    : mode === 'large' ? [clear, fast, clear, fast, clear, fast] : [clear, fast, fast, clear, fast]);
});

it('preserves an existing cached compact rendition and version when a later mobile transcode fails', async () => {
  let encodeCount = 0;
  const encoder = vi.fn(async (_input: string, output: string, quality: 'mobile' | 'compact', meta?: { duration: number }) => {
    encodeCount += 1;
    if (quality === 'mobile') {
      throw new Error('mobile encode failed');
    }
    const bytes = movie(200_000 + encodeCount * 1024, meta?.duration ?? 15);
    await writeFile(output, bytes);
  });
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  const compactStart = await preview({ mediaStart: 'video', playbackPreview: 'compact' }, src);
  expect(compactStart?.quality).toBe('compact');

  const mobileFallback = await preview({ mediaStart: 'video', playbackPreview: 'mobile' }, src);
  expect(mobileFallback).toBe(compactStart);
  expect(await preview({ playbackRange: {}, playbackPreview: 'compact' }, src)).toBe(compactStart);
  expect(encoder.mock.calls.map(call => call[2])).toEqual(['compact', 'mobile']);

  const mediumPath = join(dir, 'medium.mp4');
  await writeFile(mediumPath, movie(5 * 1024 * 1024, 40));
  const mediumFile = await open(mediumPath, 'r');
  try {
    const st = await mediumFile.stat();
    const { version } = await readFileVersion(mediumFile, mediumPath, st);
    const mediumSrc = { path: mediumPath, file: mediumFile, size: st.size, version, scope: 'medium' };
    const mediumCompact = await preview({ mediaStart: 'video', playbackPreview: 'compact' }, mediumSrc);
    expect(mediumCompact?.quality).toBe('compact');
    const mediumMobile = await preview({ mediaStart: 'video', playbackPreview: 'mobile' }, mediumSrc);
    expect(mediumMobile).toBeUndefined();
  } finally {
    await mediumFile.close();
  }
});

it('returns undefined when cached compact rendition expires during fallback source version verification', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const encoder = vi.fn(async (_input: string, output: string, quality: 'mobile' | 'compact') => {
    if (quality === 'mobile') throw new Error('mobile encode failed');
    await writeFile(output, movie(200_000, 15));
  });
  const preview = createVideoPreviewCache(encoder);
  const src = await source();
  const compactStart = await preview({ mediaStart: 'video', playbackPreview: 'compact' }, src);
  expect(compactStart?.quality).toBe('compact');

  let onStatStarted!: () => void;
  let releaseStat!: () => void;
  const statStarted = new Promise<void>((resolve) => { onStatStarted = resolve; });
  const statGate = new Promise<void>((resolve) => { releaseStat = resolve; });
  const origStat = file.stat.bind(file);
  vi.spyOn(file, 'stat').mockImplementationOnce(async (...args) => {
    onStatStarted();
    await statGate;
    return origStat(...args);
  });

  const fallbackPromise = preview({ mediaStart: 'video', playbackPreview: 'mobile' }, src);
  await statStarted;
  vi.advanceTimersByTime(600_001);
  releaseStat();

  expect(await fallbackPromise).toBeUndefined();
  expect(await preview({ playbackRange: {}, playbackPreview: 'compact' }, src)).toBeUndefined();
});
