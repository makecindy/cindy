import { expect, it, vi } from 'vitest';
import { macVideoPressure } from '../macVideoPressure';

function harness() {
  const retune = vi.fn();
  const onIdleRequest = vi.fn();
  const monitor = macVideoPressure(20_000_000, retune, onIdleRequest);
  let packetsSent = 0;
  let framesEncoded = 0;
  let totalPacketSendDelay = 0;
  function report(wait: number, sent = 100, frames = 12, available = 20_000_000, id = 'v') {
    packetsSent += sent;
    framesEncoded += frames;
    totalPacketSendDelay += (wait * sent) / 1000;
    return new Map<string, unknown>([
      ['audio', { type: 'outbound-rtp', kind: 'audio' }],
      [id, { id, type: 'outbound-rtp', kind: 'video', transportId: 't', packetsSent,
        totalPacketSendDelay, framesEncoded }],
      ['t', { selectedCandidatePairId: 'pair' }],
      ['pair', { availableOutgoingBitrate: available }],
    ]) as RTCStatsReport;
  }
  const getStats = vi.fn(async () => report(0));
  const peer = { getStats } as unknown as RTCPeerConnection;
  const sample = async (...args: Parameters<typeof report>) => {
    getStats.mockResolvedValueOnce(report(...args));
    await monitor.sample(peer);
    return monitor.ceiling();
  };
  return { monitor, retune, onIdleRequest, peer, getStats, report, sample };
}

it('limits fast feedback to new requests on a stalled established stream', async () => {
  const { monitor, peer, getStats, report, onIdleRequest } = harness();
  const observe = async (pliCount: number, frames: number, id = 'v') => {
    const stats = report(0, 0, frames, 20_000_000, id);
    Object.assign(stats.get(id), { pliCount });
    getStats.mockResolvedValueOnce(stats);
    await monitor.sample(peer);
  };
  await observe(0, 1);
  await observe(1, 0);
  await observe(3, 12);
  await observe(3, 0);
  await observe(5, 0, 'replacement');
  monitor.reset();
  await observe(7, 0, 'replacement');
  expect(onIdleRequest).not.toHaveBeenCalled();
  await observe(8, 0, 'replacement');
  await observe(8, 0, 'replacement');
  expect(onIdleRequest).toHaveBeenCalledExactlyOnceWith(8);
});

it('requires two busy windows, steps down once more for severe backlog and probes upward only after draining', async () => {
  const { sample, retune } = harness();
  await sample(0);
  expect(await sample(40)).toBe(20_000_000);
  expect(await sample(40)).toBe(14_000_000);
  expect(await sample(120)).toBe(10_000_000);
  for (const delay of [150, 42, 1, 1, 1, 9, 0, 0, 0])
    expect(await sample(delay)).toBe(10_000_000);
  expect(retune).toHaveBeenCalledTimes(2);
  expect(await sample(1)).toBe(13_500_000);
  for (let i = 0; i < 4; i++) await sample(1);
  expect(await sample(10)).toBe(18_225_000);
  for (let i = 0; i < 6; i++) await sample(1);
  expect(await sample(1)).toBe(20_000_000);
  expect(retune).toHaveBeenCalledTimes(5);
});

it('ignores an isolated keyframe, sparse packets, normal bursts and low or missing bandwidth estimates', async () => {
  const { sample, retune } = harness();
  await sample(0);
  await sample(120, 300, 1);
  await sample(150, 4);
  await sample(36);
  await sample(24);
  await sample(32);
  await sample(0, 0, 0);
  await sample(204, 300, 10, 4_000_000);
  await sample(200, 300, 10, NaN);
  await sample(200);
  expect(retune).not.toHaveBeenCalled();
});

it('drops a stale limit after lost statistics or a source replacement', async () => {
  const { monitor, sample, getStats, peer } = harness();
  await sample(0);
  expect(await sample(130)).toBe(10_000_000);
  for (let k = 0; k < 3; k++) {
    getStats.mockRejectedValueOnce(new Error('unavailable'));
    await monitor.sample(peer);
  }
  expect(monitor.ceiling()).toBe(10_000_000);
  expect(await sample(0, 12, 1, NaN)).toBe(20_000_000);
  await sample(0);
  expect(await sample(130)).toBe(10_000_000);
  expect(await sample(130, 300, 10, 20_000_000, 'fresh')).toBe(20_000_000);
});

it('does not reuse a late read after reset or allow overlapping reads', async () => {
  const { monitor, sample, getStats, peer, report, retune } = harness();
  await sample(0);
  let complete!: (value: RTCStatsReport) => void;
  getStats.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  const past = monitor.sample(peer);
  await monitor.sample(peer);
  expect(getStats).toHaveBeenCalledTimes(2);
  expect(monitor.reset()).toBe(false);
  const late = report(200);
  await sample(0);
  complete(late);
  await past;
  expect(retune).not.toHaveBeenCalled();
  expect(await sample(130)).toBe(10_000_000);
  expect(monitor.reset()).toBe(true);
  expect(monitor.ceiling()).toBe(20_000_000);
});
