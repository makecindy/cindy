import { afterEach, expect, it, vi } from 'vitest';
import { dragFeedback } from '../dragFeedback';

afterEach(() => {
  vi.useRealTimers();
});

it('reduces the drag ceiling on queued bursts and requires four healthy samples to recover', async () => {
  vi.useFakeTimers();
  const tune = vi.fn();
  const monitor = dragFeedback(8_000_000, tune);
  let packetsSent = 0;
  let totalPacketSendDelay = 0;
  let retransmittedPacketsSent = 0;
  const sample = async (delay: number, retries = 0) => {
    packetsSent += 100;
    totalPacketSendDelay += delay / 10;
    retransmittedPacketsSent += retries;
    const row = {
      id: 'v', kind: 'video', type: 'outbound-rtp',
      packetsSent, totalPacketSendDelay, retransmittedPacketsSent,
    };
    await monitor.sample({ getStats: async () => new Map([['v', row]]) } as unknown as RTCRtpSender);
    vi.advanceTimersByTime(151);
  };
  await sample(0);
  await sample(0, 15);
  expect(tune).not.toHaveBeenCalled();
  await sample(26.8, 17);
  expect(monitor.ceiling()).toBe(6_000_000);
  for (let i = 0; i < 3; i++) await sample(1);
  expect(tune).toHaveBeenCalledOnce();
  await sample(1);
  expect(monitor.ceiling()).toBe(8_000_000);
  await sample(5, 12);
  expect(monitor.ceiling()).toBe(6_000_000);
  for (let i = 0; i < 4; i++) await sample(3.5, 18);
  expect(monitor.ceiling()).toBe(6_000_000);
  for (const retries of [18, 12, 22, 15]) await sample(0, retries);
  expect(monitor.ceiling()).toBe(8_000_000);
  await sample(19.14, 22);
  expect(monitor.ceiling()).toBe(6_000_000);
  monitor.reset();
  expect(monitor.ceiling()).toBe(8_000_000);
  expect(tune).toHaveBeenCalledTimes(5);
});

it('keeps the weak-link cap through zero packets and ignores lossless probe jitter', async () => {
  vi.useFakeTimers();
  const tune = vi.fn();
  const monitor = dragFeedback(8_000_000, tune, () => false);
  const row = {
    id: 'v', kind: 'video', type: 'outbound-rtp', transportId: 't',
    packetsSent: 0, totalPacketSendDelay: 0, qualityLimitationReason: 'bandwidth',
  };
  const sample = async (availableOutgoingBitrate: number | undefined, delay: number, packets = 100) => {
    row.packetsSent += packets;
    row.totalPacketSendDelay += delay * packets / 1000;
    const stats = new Map<string, object>([
      ['v', { ...row }],
      ['t', { selectedCandidatePairId: 'p' }],
      ['p', { availableOutgoingBitrate }],
    ]);
    await monitor.sample({ getStats: async () => stats } as unknown as RTCPeerConnection);
    vi.advanceTimersByTime(250);
  };
  await sample(1_000_000, 0);
  await sample(1_000_000, 200);
  for (let i = 0; i < 20; i++) await sample(1_000_000, 0, 0);
  expect(monitor.ceiling(false)).toBe(800_000);
  expect(tune).toHaveBeenCalledOnce();
  for (let i = 0; i < 4; i++) await sample(1_000_000, 0);
  expect(monitor.ceiling(false)).toBe(1_000_000);
  for (const delay of [5.76, 6.15, 7.16]) await sample(1_000_000, delay);
  expect(tune).toHaveBeenCalledTimes(2);
  await sample(1_000_000, 35);
  expect(monitor.ceiling(false)).toBe(800_000);
  for (let i = 0; i < 12; i++) await sample(undefined, 0, 0);
  expect(monitor.ceiling(false)).toBe(Infinity);
  expect(monitor.ceiling()).toBe(8_000_000);
});

it('probes above the estimate without mistaking individual large frames for network loss', async () => {
  vi.useFakeTimers();
  const tune = vi.fn();
  const monitor = dragFeedback(8_000_000, tune, () => false);
  const row = {
    id: 'v', kind: 'video', type: 'outbound-rtp', transportId: 't',
    packetsSent: 0, totalPacketSendDelay: 0, retransmittedPacketsSent: 0,
    qualityLimitationReason: 'bandwidth',
  };
  const sample = async (availableOutgoingBitrate: number, delay: number, retries = 0) => {
    row.packetsSent += 100;
    row.totalPacketSendDelay += delay / 10;
    row.retransmittedPacketsSent += retries;
    const stats = new Map<string, object>([
      ['v', { ...row }],
      ['t', { selectedCandidatePairId: 'p' }],
      ['p', { availableOutgoingBitrate }],
    ]);
    await monitor.sample({ getStats: async () => stats } as unknown as RTCPeerConnection);
    vi.advanceTimersByTime(250);
  };
  await sample(1_500_000, 0);
  await sample(1_500_000, 35, 12);
  expect(monitor.ceiling(false)).toBe(1_200_000);
  for (let i = 0; i < 4; i++) await sample(1_500_000, 0);
  expect(monitor.ceiling(false)).toBe(1_500_000);
  for (const delay of [10.81, 0, 62.5, 0, 120.99, 0, 0]) await sample(1_600_000, delay);
  expect(monitor.ceiling(false)).toBe(2_000_000);
  expect(tune).toHaveBeenCalledTimes(3);
  await sample(1_600_000, 21);
  expect(monitor.ceiling(false)).toBe(2_000_000);
  await sample(1_600_000, 26);
  expect(monitor.ceiling(false)).toBe(1_250_000);
  await sample(1_000_000, 15);
  expect(monitor.ceiling(false)).toBe(800_000);
  await sample(900_000, 6, 15);
  expect(monitor.ceiling(false)).toBe(700_000);
});
