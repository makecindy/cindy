import { describe, expect, it, vi } from 'vitest';
import type { DesktopIceNodeCatalog } from '@cindy/device-link';
import {
  buildStunBindingPacket,
  buildUdpEchoPacket,
  DesktopIceProbeService,
  isFakeIpAddress,
  matchesStunTransaction,
  matchesUdpEchoPacket,
} from '../iceProbeService.js';

const sampleCatalog: DesktopIceNodeCatalog = {
  version: 1,
  ttlSec: 300,
  nodes: [
    {
      id: 'hk-1',
      probe: {
        stun: 'hk-1.turn.cindy.app:3478',
        udpEcho: 'hk-1.turn.cindy.app:3479',
        https: 'https://hk-1.turn.cindy.app/probe',
      },
      transports: ['udp', 'tcp', 'tls'],
      status: 'healthy',
      loadPenaltyMs: 0,
    },
    {
      id: 'sg-1',
      probe: {
        stun: 'sg-1.turn.cindy.app:3478',
        https: 'https://sg-1.turn.cindy.app/probe',
      },
      transports: ['udp', 'tcp', 'tls'],
      status: 'healthy',
      loadPenaltyMs: 0,
    },
  ],
};

describe('ICE probe packets and Fake-IP detection', () => {
  it('builds and validates RFC 5389 20B and 1200B padded STUN packets', () => {
    const txn = Buffer.from('0123456789ab', 'ascii');
    const small = buildStunBindingPacket(txn);
    expect(small.length).toBe(20);
    expect(matchesStunTransaction(small, txn)).toBe(true);
    expect(matchesStunTransaction(small, Buffer.from('ffffffffffff', 'ascii'))).toBe(false);

    const big = buildStunBindingPacket(txn, 1200);
    expect(big.length).toBe(1200);
    expect(big.readUInt16BE(2)).toBe(1180);
    expect(matchesStunTransaction(big, txn)).toBe(true);
  });

  it('builds and validates 1200B UDP echo packets and detects 198.18.0.0/15 Fake-IPs', () => {
    const nonce = Buffer.from('12345678', 'ascii');
    const packet = buildUdpEchoPacket(nonce);
    expect(packet.length).toBe(1200);
    expect(matchesUdpEchoPacket(packet, nonce)).toBe(true);
    expect(matchesUdpEchoPacket(packet.subarray(0, 100), nonce)).toBe(false);

    expect(isFakeIpAddress('198.18.0.1')).toBe(true);
    expect(isFakeIpAddress('198.19.255.254')).toBe(true);
    expect(isFakeIpAddress('198.20.0.1')).toBe(false);
    expect(isFakeIpAddress('10.0.0.1')).toBe(false);
  });
});

describe('DesktopIceProbeService', () => {
  it('caches probes, honors refresh throttle, returns partial results within maxWaitMs, and resets on network change', async () => {
    vi.useFakeTimers();
    try {
      let now = 100_000;
      const fetchCatalog = vi.fn(async () => sampleCatalog);
      let resolveSlow!: () => void;
      const measureNode = vi.fn(async (node: DesktopIceNodeCatalog['nodes'][number]) => {
        if (node.id === 'sg-1') {
          await new Promise<void>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return {
          probe: {
            id: node.id,
            udpMs: node.id === 'hk-1' ? 28 : 65,
            udpLoss: 0,
            udpJitterMs: 2,
            bigUdpOk: true,
            tlsMs: node.id === 'hk-1' ? 35 : 75,
          },
          proxiedHint: node.id === 'hk-1',
        };
      });

      const service = new DesktopIceProbeService({
        fetchCatalog,
        measureNode,
        now: () => now,
      });

      const pendingPartial = service.getViewerProbeSnapshot({ maxWaitMs: 30 });
      await vi.advanceTimersByTimeAsync(30);
      const partial = await pendingPartial;
      expect(partial?.catalog.nodes).toHaveLength(2);
      expect(partial?.report.nodes.map((n) => n.id)).toEqual(['hk-1']);
      expect(partial?.proxiedHint).toBe(true);
      expect(partial?.networkGeneration).toBe(1);

      resolveSlow();
      await vi.advanceTimersByTimeAsync(0);
      const cached = service.getCachedReport(false);
      expect(cached?.nodes.map((n) => n.id).sort()).toEqual(['hk-1', 'sg-1']);

      now += 5_000;
      const throttled = await service.probeReport({ refresh: true, throttleMs: 15_000 });
      expect(throttled.nodes).toHaveLength(2);
      expect(measureNode).toHaveBeenCalledTimes(2);

      service.invalidateNetwork();
      expect(service.currentNetworkGeneration).toBe(2);
      expect(service.getCachedReport(false)).toBeUndefined();
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns null viewer snapshot when server does not expose ice-nodes', async () => {
    const service = new DesktopIceProbeService({
      fetchCatalog: async () => null,
    });
    expect(await service.getViewerProbeSnapshot({ maxWaitMs: 20 })).toBeNull();
    service.dispose();
  });
});
