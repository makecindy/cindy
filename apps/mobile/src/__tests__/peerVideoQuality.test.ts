import { afterEach, expect, it, vi } from 'vitest';
import { playbackRateSampler, resetPlaybackRates, videoPreviewForRoute } from '@/device-link/peerVideoQuality';

afterEach(() => { resetPlaybackRates(); vi.restoreAllMocks(); });

it('uses a conservative starting rendition only on a known high latency relay', () => {
  for (const path of [null, 'direct'] as const) expect(videoPreviewForRoute('mac', path, 500)).toBeUndefined();
  for (const rtt of [null, undefined, 0, 199]) expect(videoPreviewForRoute('mac', 'relay', rtt)).toBeUndefined();
  expect(videoPreviewForRoute('mac', 'relay', 200)).toBe('mobile');
});

it('measures concurrent reads over wall time and forgets old routes, devices and samples', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const sample = playbackRateSampler('mac');
  for (let i = 0; i < 4; i++) sample(262144, 0, 800 + i * 100);
  expect(videoPreviewForRoute('mac', 'relay', 400)).toBeUndefined();
  expect(videoPreviewForRoute('other', 'relay', 400)).toBe('mobile');
  now.mockReturnValue(91_000);
  expect(videoPreviewForRoute('mac', 'relay', 400)).toBe('mobile');
  for (let i = 0; i < 4; i++) sample(262144, 2000 + i * 2100, 4100 + i * 2100);
  expect(videoPreviewForRoute('mac', 'relay', 100)).toBe('compact');
  expect(videoPreviewForRoute('mac', 'direct', 400)).toBeUndefined();
  resetPlaybackRates();
  expect(videoPreviewForRoute('mac', 'relay', 100)).toBeUndefined();
});

it('ignores application pauses instead of treating them as a bandwidth collapse', () => {
  const sample = playbackRateSampler('mac');
  for (let i = 0; i < 8; i++) sample(262144, i * 5000, 500 + i * 5000);
  expect(videoPreviewForRoute('mac', 'relay', 100)).toBeUndefined();
});
