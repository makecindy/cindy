import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { gunzipBase64Worklet } from './gunzipBase64Worklet';
import { createOffThreadGunzip, gzipUncompressedSizeHint } from './gunzipOffThread';

const base64 = (text: string) => gzipSync(Buffer.from(text, 'utf8')).toString('base64');
const LARGE = base64('{"手机":"回到前台"}'.repeat(100));

describe('createOffThreadGunzip', () => {
  it('decodes small results in place without creating a runtime', async () => {
    const createSchedule = vi.fn(() => null);
    const gunzip = createOffThreadGunzip({ createSchedule, minBase64Chars: 1_000_000 });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it('routes by inflated size, so a small repetitive payload still leaves the JS thread', async () => {
    const small = base64('{"row":"same"}'.repeat(40_000));
    expect(small.length).toBeLessThan(64 * 1024);
    expect(gzipUncompressedSizeHint(small)).toBe('{"row":"same"}'.length * 40_000);
    const decodeOnThread = vi.fn(() => 'wrong');
    const gunzip = createOffThreadGunzip({
      decodeOnThread,
      createSchedule: () => (input, limit, done) => done(gunzipBase64Worklet(input, limit)),
    });
    await expect(gunzip(small, 4 * 1024 * 1024)).resolves.toHaveLength('{"row":"same"}'.length * 40_000);
    expect(decodeOnThread).not.toHaveBeenCalled();
  });

  it('has no size hint for input that is not a gzip trailer', () => {
    expect(gzipUncompressedSizeHint('abc')).toBeNull();
    expect(gzipUncompressedSizeHint('@@@@@@@@@@@@')).toBeNull();
  });

  it('runs large results on the runtime and never touches the on-thread decoder', async () => {
    const decodeOnThread = vi.fn(() => 'wrong');
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      decodeOnThread,
      createSchedule: () => (input, limit, done) => done(gunzipBase64Worklet(input, limit)),
    });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
    expect(decodeOnThread).not.toHaveBeenCalled();
  });

  it('creates one runtime across results', async () => {
    const createSchedule = vi.fn(() => (input: string, limit: number, done: (r: ReturnType<typeof gunzipBase64Worklet>) => void) =>
      done(gunzipBase64Worklet(input, limit)));
    const gunzip = createOffThreadGunzip({ minBase64Chars: 1, createSchedule });
    await gunzip(LARGE, 10_000);
    await gunzip(LARGE, 10_000);
    expect(createSchedule).toHaveBeenCalledTimes(1);
  });

  it('falls back when the runtime is unavailable', async () => {
    const gunzip = createOffThreadGunzip({ minBase64Chars: 1, createSchedule: () => null });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
  });

  it('falls back when scheduling throws', async () => {
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      createSchedule: () => () => { throw new Error('runtime gone'); },
    });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
  });

  it('falls back when the worklet decoder fails unexpectedly', async () => {
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      createSchedule: () => (_input, _limit, done) => done({ ok: false, limitExceeded: false, message: 'bug' }),
    });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
  });

  it('stops using a runtime that went silent', async () => {
    const run = vi.fn();
    const gunzip = createOffThreadGunzip({ minBase64Chars: 1, timeoutMs: 1, createSchedule: () => run });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps the size limit as a failure rather than retrying on the JS thread', async () => {
    const decodeOnThread = vi.fn(() => 'expanded');
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      decodeOnThread,
      createSchedule: () => (input, limit, done) => done(gunzipBase64Worklet(input, limit)),
    });
    await expect(gunzip(base64('a'.repeat(100_000)), 10)).rejects.toThrow(RangeError);
    expect(decodeOnThread).not.toHaveBeenCalled();
  });

  it('prefers the optional native zlib decoder over worklets and on-thread pako', async () => {
    const createSchedule = vi.fn(() => null);
    const decodeOnThread = vi.fn(() => 'wrong');
    const decodeNative = vi.fn(async () => 'native-decoded');
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      loadNative: () => decodeNative,
      createSchedule,
      decodeOnThread,
    });
    await expect(gunzip(LARGE, 10_000)).resolves.toBe('native-decoded');
    expect(decodeNative).toHaveBeenCalledTimes(1);
    expect(createSchedule).not.toHaveBeenCalled();
    expect(decodeOnThread).not.toHaveBeenCalled();
  });

  it('propagates native DECOMPRESSED_LIMIT_EXCEEDED as RangeError without falling back', async () => {
    const createSchedule = vi.fn(() => null);
    const decodeOnThread = vi.fn(() => 'expanded');
    const onFallback = vi.fn();
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      loadNative: () => async () => {
        const error = new Error('decompressed text exceeds limit') as Error & { code: string };
        error.code = 'DECOMPRESSED_LIMIT_EXCEEDED';
        throw error;
      },
      createSchedule,
      decodeOnThread,
      onFallback,
    });
    await expect(gunzip(LARGE, 10)).rejects.toThrow(RangeError);
    expect(createSchedule).not.toHaveBeenCalled();
    expect(decodeOnThread).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('falls back from native failure to worklet and logs each fallback reason once', async () => {
    const onFallback = vi.fn();
    const gunzip = createOffThreadGunzip({
      minBase64Chars: 1,
      loadNative: () => async () => { throw new Error('native boom'); },
      createSchedule: () => (input, limit, done) => done(gunzipBase64Worklet(input, limit)),
      onFallback,
    });
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
    await expect(gunzip(LARGE, 10_000)).resolves.toContain('回到前台');
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledWith('native-failed');
  });

  it('routes medium payloads to native zlib while keeping tiny payloads on-thread', async () => {
    const medium = base64('{"id":"sess-1","title":"Medium payload row"}'.repeat(500));
    const tiny = base64('{"ok":true}');
    expect(gzipUncompressedSizeHint(medium)).toBeGreaterThanOrEqual(16 * 1024);
    expect(gzipUncompressedSizeHint(medium)).toBeLessThan(64 * 1024);

    const decodeNative = vi.fn(async () => 'native-ok');
    const decodeOnThread = vi.fn(() => 'on-thread-ok');
    const createSchedule = vi.fn(() => null);
    const withNative = createOffThreadGunzip({
      loadNative: () => decodeNative,
      createSchedule,
      decodeOnThread,
    });

    await expect(withNative(tiny, 100_000)).resolves.toBe('on-thread-ok');
    expect(decodeNative).not.toHaveBeenCalled();

    await expect(withNative(medium, 100_000)).resolves.toBe('native-ok');
    expect(decodeNative).toHaveBeenCalledTimes(1);
    expect(createSchedule).not.toHaveBeenCalled();

    const withoutNative = createOffThreadGunzip({
      loadNative: () => null,
      createSchedule,
      decodeOnThread,
    });
    await expect(withoutNative(medium, 100_000)).resolves.toBe('on-thread-ok');
    expect(createSchedule).not.toHaveBeenCalled();
  });

  it('routes 1–4 KB host responses to native zlib and computes size hints for unpadded base64', async () => {
    const smallJson = base64(JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ id: `row-${i}`, status: 'idle' }))));
    expect(smallJson.length).toBeLessThan(4 * 1024);
    expect(gzipUncompressedSizeHint(smallJson)).toBeGreaterThanOrEqual(1024);
    expect(gzipUncompressedSizeHint(smallJson.replace(/=+$/, ''))).toBe(gzipUncompressedSizeHint(smallJson));
    const decodeNative = vi.fn(async () => 'native-small');
    const decodeOnThread = vi.fn(() => 'on-thread-small');
    const gunzip = createOffThreadGunzip({
      loadNative: () => decodeNative,
      createSchedule: () => null,
      decodeOnThread,
    });
    await expect(gunzip(smallJson, 100_000)).resolves.toBe('native-small');
    expect(decodeNative).toHaveBeenCalledTimes(1);
    expect(decodeOnThread).not.toHaveBeenCalled();
  });
});
