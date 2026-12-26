import { expect, it, vi } from 'vitest';
import { CandidateExchange, normalizeCandidates } from '../candidates.js';
import { PathRouter, type DirectAddress } from '../pathRouter.js';

const target = (address: string) => ({ address, port: 42000 });
const bridges = Array.from({ length: 15 }, (_, i) => target(`172.${16 + i}.0.1`));

function relayRouter() {
  const probes: DirectAddress[] = [];
  const router = new PathRouter<never>({
    closed: () => false, path: () => 'relay', directAddress: () => null,
    activeRttMs: () => null, relayAddress: () => null,
    probe: address => probes.push(address), measure: () => {},
    setPreferRelay: () => {}, writeControl: () => {},
  }, 100, Date.now, () => 0.5);
  return { probes, router };
}

it('tries VPN IPv4 and ULA before four virtual bridges', () => {
  const { probes, router } = relayRouter();
  const vpn = [target('100.96.0.1'), target('fd7a:115c:a1e0::1')];
  router.setCandidates([...bridges.slice(0, 4), ...vpn]);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
});

it('continues the relay sweep across supplements and retries a recovered route', () => {
  vi.useFakeTimers();
  const { probes, router } = relayRouter();
  const first = [target('192.168.1.2'), ...bridges];
  const extra = [target('10.0.0.17'), ...Array.from({ length: 7 }, (_, i) => target(`fd00::${i + 1}`))];
  try {
    router.start();
    router.setCandidates(first);
    router.appendCandidates(extra);
    expect(probes).toHaveLength(4);
    for (let round = 2; round <= 12; round++) {
      vi.advanceTimersByTime([100, 200, 400][round - 2] ?? 600);
      expect(probes).toHaveLength(round * 4);
    }
    expect(probes).toEqual([...first, ...extra, ...first, ...extra]);
    router.onProbeRtt(extra[7], false, 5000);
    expect(probes).toHaveLength(49);
    expect(probes.at(-1)).toEqual(extra[7]);
  } finally { router.stop(); vi.useRealTimers(); }
});

it('keeps the third and fourth VPN ULAs in the first four probes across publication', () => {
  const { probes, router } = relayRouter();
  const vpn = ['fd00::1', 'fd00::2', 'fd7a:115c:a1e0::7', 'fd00::4'].map(target);
  const local = [...vpn, ...bridges.slice(0, 2)].map((item, i) => ({
    ...item, interfaceName: ['wg0', 'wg1', 'tailscale0', 'wg2', 'br-1', 'br-2'][i],
  }));
  const first = new CandidateExchange().start(normalizeCandidates(local, false));
  router.setCandidates(first);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
});
