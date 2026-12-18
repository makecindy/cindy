import type { DeviceFileResult } from '@cindy/device-link';

type Sample = { at: number; mbps: number };
const rates = new Map<string, Sample>();

export function resetPlaybackRates() { rates.clear(); }

export function videoPreviewForRoute(device: string, path: 'direct' | 'relay' | null, rttMs?: number | null): DeviceFileResult['playbackPreview'] {
  if (path !== 'relay') return;
  const last = rates.get(device);
  if (last && performance.now() - last.at < 90_000) {
    if (last.mbps >= 6) return;
    return last.mbps < 1.1 ? 'compact' : 'mobile';
  }
  return rttMs && rttMs >= 200 ? 'mobile' : undefined;
}

export function playbackRateSampler(device: string) {
  let bytes = 0, count = 0, start = 0, last = 0;
  return (length: number, began: number, end: number) => {
    if (began > last + 150 || end < last) count = 0;
    if (!count) { start = began; bytes = 0; }
    start = Math.min(start, began);
    last = end;
    bytes += length;
    if (++count < 4 || end <= start) return;
    count = 0;
    if (rates.size >= 32) rates.delete(rates.keys().next().value!);
    rates.set(device, { at: performance.now(), mbps: bytes * 8 / (end - start) / 1000 });
  };
}
