import { recordGunzip } from '@/debug/jankMetrics';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { base64ToUint8Array, decodeGzipBase64TextBounded } from './gzipBase64';
import { gunzipBase64Worklet, type GunzipWorkletResult } from './gunzipBase64Worklet';

export const OFF_THREAD_GUNZIP_MIN_BASE64_CHARS = 16 * 1024;
export const OFF_THREAD_GUNZIP_MIN_OUTPUT_BYTES = 64 * 1024;
export const NATIVE_GUNZIP_MIN_BASE64_CHARS = 512;
export const NATIVE_GUNZIP_MIN_OUTPUT_BYTES = 1024;
export const OFF_THREAD_GUNZIP_TIMEOUT_MS = 10_000;

export type OffThreadGunzipFallbackReason =
  | 'native-failed'
  | 'worklet-unavailable'
  | 'worklet-timeout'
  | 'worklet-throw'
  | 'worklet-failed';

type Schedule = (base64: string, maxChars: number, done: (result: GunzipWorkletResult) => void) => void;
type NativeGunzip = (base64: string, maxChars: number) => Promise<string>;

const NATIVE_LIMIT_EXCEEDED_CODE = 'DECOMPRESSED_LIMIT_EXCEEDED';

function loadNativeGunzip(): NativeGunzip | null {
  try {
    const { requireOptionalNativeModule } =
      require('expo-modules-core') as typeof import('expo-modules-core');
    const native = requireOptionalNativeModule<{
      gunzipBase64(base64: string, maxChars: number): Promise<string>;
    }>('CindyCompression');
    if (typeof native?.gunzipBase64 !== 'function') return null;
    return (base64, maxChars) => native.gunzipBase64(base64, maxChars);
  } catch {
    return null;
  }
}

function isNativeLimitExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code === NATIVE_LIMIT_EXCEEDED_CODE) return true;
  const message = 'message' in error ? (error as { message?: unknown }).message : undefined;
  return typeof message === 'string' && message.includes(NATIVE_LIMIT_EXCEEDED_CODE);
}

function createWorkletSchedule(): Schedule | null {
  try {
    const { createWorkletRuntime, scheduleOnRN, scheduleOnRuntime } =
      require('react-native-worklets') as typeof import('react-native-worklets');
    const runtime = createWorkletRuntime({
      name: 'cindy-gunzip',
      enableEventLoop: false,
      enableNetworking: false,
    });
    return (base64, maxChars, done) => {
      scheduleOnRuntime(runtime, (input: string, limit: number) => {
        'worklet';
        scheduleOnRN(done, gunzipBase64Worklet(input, limit));
      }, base64, maxChars);
    };
  } catch {
    return null;
  }
}

export function gzipUncompressedSizeHint(base64: string): number | null {
  const rem = base64.length % 4;
  if (base64.length < 12 || rem === 1) return null;
  try {
    const padded = rem === 0 ? base64 : `${base64}${'='.repeat(4 - rem)}`;
    const tail = base64ToUint8Array(padded.slice(-12));
    const n = tail.length;
    if (n < 4) return null;
    return (tail[n - 4] | (tail[n - 3] << 8) | (tail[n - 2] << 16) | (tail[n - 1] << 24)) >>> 0;
  } catch {
    return null;
  }
}

function clock(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

export function createOffThreadGunzip(options: {
  createSchedule: () => Schedule | null;
  loadNative?: () => NativeGunzip | null;
  decodeOnThread?: (base64: string, maxChars: number) => string;
  onFallback?: (reason: OffThreadGunzipFallbackReason) => void;
  minBase64Chars?: number;
  minOutputBytes?: number;
  timeoutMs?: number;
}): (base64: string, maxChars: number) => Promise<string> {
  const decodeOnThread = options.decodeOnThread ?? decodeGzipBase64TextBounded;
  const minChars = options.minBase64Chars ?? OFF_THREAD_GUNZIP_MIN_BASE64_CHARS;
  const minOutput = options.minOutputBytes ?? OFF_THREAD_GUNZIP_MIN_OUTPUT_BYTES;
  const nativeMinChars = options.minBase64Chars ?? NATIVE_GUNZIP_MIN_BASE64_CHARS;
  const nativeMinOutput = options.minOutputBytes ?? NATIVE_GUNZIP_MIN_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? OFF_THREAD_GUNZIP_TIMEOUT_MS;
  let nativeDecoder: NativeGunzip | null | undefined;
  let schedule: Schedule | null | undefined;
  const reportedReasons = new Set<OffThreadGunzipFallbackReason>();

  const noteFallback = (reason: OffThreadGunzipFallbackReason) => {
    if (reportedReasons.has(reason)) return;
    reportedReasons.add(reason);
    if (options.onFallback) {
      options.onFallback(reason);
    } else {
      mobileDebugLog('warn', 'performance', 'off-thread gunzip fallback', { reason });
    }
  };

  const onThread = (base64: string, maxChars: number, fallback: boolean) => {
    const startedAt = clock();
    try {
      return decodeOnThread(base64, maxChars);
    } finally {
      recordGunzip({ offThread: false, onThreadMs: clock() - startedAt, fallback });
    }
  };

  return async (base64, maxChars) => {
    const outputHint = gzipUncompressedSizeHint(base64) ?? 0;
    const aboveWorkletThreshold = base64.length >= minChars || outputHint >= minOutput;
    const aboveNativeThreshold = base64.length >= nativeMinChars || outputHint >= nativeMinOutput;
    if (!aboveWorkletThreshold && !aboveNativeThreshold) {
      return onThread(base64, maxChars, false);
    }
    let nativeFailed = false;
    if (options.loadNative && aboveNativeThreshold) {
      if (nativeDecoder === undefined) nativeDecoder = options.loadNative();
      const nativeRun = nativeDecoder;
      if (nativeRun) {
        try {
          const text = await nativeRun(base64, maxChars);
          recordGunzip({ offThread: true });
          return text;
        } catch (error) {
          if (isNativeLimitExceededError(error)) {
            throw new RangeError('decompressed text exceeds limit');
          }
          nativeFailed = true;
          noteFallback('native-failed');
        }
      }
    }
    if (!aboveWorkletThreshold) {
      return onThread(base64, maxChars, nativeFailed);
    }
    if (schedule === undefined) schedule = options.createSchedule();
    const run = schedule;
    if (!run) {
      noteFallback('worklet-unavailable');
      return onThread(base64, maxChars, true);
    }
    let failureReason: OffThreadGunzipFallbackReason = 'worklet-failed';
    const result = await new Promise<GunzipWorkletResult | null>((resolve) => {
      const timer = setTimeout(() => {
        if (schedule === run) schedule = null;
        failureReason = 'worklet-timeout';
        resolve(null);
      }, timeoutMs);
      try {
        run(base64, maxChars, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      } catch {
        clearTimeout(timer);
        failureReason = 'worklet-throw';
        resolve(null);
      }
    });
    if (result?.ok) {
      recordGunzip({ offThread: true });
      return result.text;
    }
    if (result?.limitExceeded) throw new RangeError(result.message);
    noteFallback(failureReason);
    return onThread(base64, maxChars, true);
  };
}

export const gunzipBase64OffThread = createOffThreadGunzip({
  loadNative: loadNativeGunzip,
  createSchedule: createWorkletSchedule,
});
