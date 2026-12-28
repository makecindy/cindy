import { afterEach, expect, it, vi } from 'vitest';
import { playbackRateSampler, resetPlaybackRates, videoPreviewForRoute, videoPreviewForStalledStart } from '@/device-link/peerVideoQuality';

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

it('requires sustained slow direct reads, isolates relay samples and recovers after a fast window', () => {
  const sample = playbackRateSampler('mac', 'direct');
  const batch = (start: number, ms: number) => {
    for (let i = 0; i < 4; i++) sample(262144, start, start + ms);
  };
  batch(0, 3200);
  expect(videoPreviewForRoute('mac', 'direct', 800)).toBeUndefined();
  batch(3200, 3500);
  expect(videoPreviewForRoute('mac', 'direct', 200)).toBe('mobile');
  expect(videoPreviewForRoute('mac', 'relay', 20)).toBeUndefined();
  expect(videoPreviewForRoute('other', 'direct', 800)).toBeUndefined();
  batch(6700, 500);
  expect(videoPreviewForRoute('mac', 'direct', 800)).toBeUndefined();
  batch(7200, 9000);
  batch(16200, 9500);
  expect(videoPreviewForRoute('mac', 'direct', 20)).toBe('compact');
  resetPlaybackRates();
  expect(videoPreviewForRoute('mac', 'direct', 900)).toBeUndefined();
});

it('picks the smallest video for a stalled start only on a line measured as very slow', () => {
  expect(videoPreviewForStalledStart('mac', null)).toBe('mobile');
  const sample = playbackRateSampler('mac', 'direct');
  for (let i = 0; i < 4; i++) sample(262144, 0, 3600);
  expect(videoPreviewForStalledStart('mac', 'direct')).toBe('mobile');
  for (let i = 0; i < 4; i++) sample(262144, 3600, 14000);
  expect(videoPreviewForStalledStart('mac', 'direct')).toBe('compact');
  expect(videoPreviewForStalledStart('mac', 'relay')).toBe('mobile');
});

it('does not join partial samples across a network reset', () => {
  const sample = playbackRateSampler('mac', 'direct');
  for (let i = 0; i < 7; i++) sample(262144, 0, 2500);
  resetPlaybackRates();
  sample(262144, 0, 2500);
  expect(videoPreviewForRoute('mac', 'direct', 999)).toBeUndefined();
});
