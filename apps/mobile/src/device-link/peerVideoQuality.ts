import type { DeviceFileResult } from '@cindy/device-link';

type Path = 'direct' | 'relay' | null;
type Sample = { at: number; mbps: number; slowWindows: number };
const rates = new Map<string, Sample>();
const SAMPLE_TTL_MS = 90_000;
const ORIGINAL_MBPS = 6;
let generation = 0;

export function resetPlaybackRates() { generation++; rates.clear(); }

function recentRate(key: string): Sample | undefined {
  const last = rates.get(key);
  return last && performance.now() - last.at < SAMPLE_TTL_MS ? last : undefined;
}

export function videoPreviewForRoute(device: string, path: Path, rttMs?: number | null): DeviceFileResult['playbackPreview'] {
  if (!path) return;
  const last = recentRate(`${path}:${device}`);
  if (last) {
    if (last.mbps >= ORIGINAL_MBPS || (path === 'direct' && last.slowWindows < 2)) return;
    return last.mbps < 1.1 ? 'compact' : 'mobile';
  }
  return path === 'relay' && rttMs && rttMs >= 200 ? 'mobile' : undefined;
}

export function videoPreviewForStalledStart(device: string, path: Path): NonNullable<DeviceFileResult['playbackPreview']> {
  const last = path ? recentRate(`${path}:${device}`) : undefined;
  return last && last.mbps < 1.1 ? 'compact' : 'mobile';
}

export function playbackRateSampler(device: string, path: Path = 'relay') {
  const key = `${path}:${device}`;
  let bytes = 0, count = 0, start = 0, last = 0, epoch = generation;
  return (length: number, began: number, end: number) => {
    if (!path) return;
    if (epoch !== generation || began > last + 150 || end < last) count = 0;
    epoch = generation;
    if (!count) { start = began; bytes = 0; }
    start = Math.min(start, began);
    last = end;
    bytes += length;
    if (++count < 4 || end <= start) return;
    count = 0;
    const mbps = bytes * 8 / (end - start) / 1000;
    const slowWindows = mbps < ORIGINAL_MBPS ? (recentRate(key)?.slowWindows ?? 0) + 1 : 0;
    if (rates.size >= 32 && !rates.has(key)) rates.delete(rates.keys().next().value!);
    rates.set(key, { at: performance.now(), mbps, slowWindows });
  };
}
