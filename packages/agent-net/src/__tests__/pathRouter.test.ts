import { expect, it, vi } from 'vitest';
import { CandidateExchange, normalizeCandidates } from '../candidates.js';
import { PathRouter, type DirectAddress, type LocalNetworkInfo } from '../pathRouter.js';
import { isVpnCandidate } from '../types.js';

const target = (address: string) => ({ address, port: 42000 });
const bridges = Array.from({ length: 15 }, (_, i) => target(`172.${16 + i}.0.1`));

function relayRouter() {
  const probes: DirectAddress[] = [];
  const measures: DirectAddress[] = [];
  const router = new PathRouter<never>({
    closed: () => false, path: () => 'relay', directAddress: () => null,
    activeRttMs: () => null, relayAddress: () => null,
    probe: address => probes.push(address), measure: address => measures.push(address),
    setPreferRelay: () => {}, writeControl: () => {},
  }, 100, Date.now, () => 0.5);
  return { probes, measures, router };
}

it('tries VPN IPv4 and ULA before four virtual bridges', () => {
  const { probes, router } = relayRouter();
  const vpn = [target('100.96.0.1'), target('fd7a:115c:a1e0::1')];
  router.setCandidates([...bridges.slice(0, 4), ...vpn]);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
});

it('retries the advertised candidate while a separate NAT endpoint stays fresh on relay', () => {
  vi.useFakeTimers();
  const { measures, router } = relayRouter();
  const advertised = target('192.168.1.2');
  const retained = target('203.0.113.8');
  try {
    router.setPathPreference('relay');
    router.start();
    router.setCandidates([advertised]);
    expect(measures).toEqual([advertised]);
    router.onProbeRtt(retained, false, 5000);
    vi.advanceTimersByTime(300);
    expect(measures.slice(-2)).toEqual([retained, advertised]);
    measures.length = 0;
    router.onProbeRtt(retained, false, 5000);
    vi.advanceTimersByTime(300);
    expect(measures).toEqual([retained, advertised]);
  } finally { router.stop(); vi.useRealTimers(); }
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

function localRouter(localNetwork?: LocalNetworkInfo | (() => LocalNetworkInfo | undefined)) {
  const probes: DirectAddress[] = [];
  const router = new PathRouter<never>({
    closed: () => false, path: () => 'relay', directAddress: () => null,
    activeRttMs: () => null, relayAddress: () => null,
    probe: address => probes.push(address), measure: () => {},
    setPreferRelay: () => {}, writeControl: () => {},
  }, 100, Date.now, () => 0.5, localNetwork);
  return { probes, router };
}

it('keeps local-subnet and public candidates ahead of unreachable VPN candidates without a local VPN route', () => {
  vi.useFakeTimers();
  const { probes, router } = localRouter({ interfaces: [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }] });
  const vpn = ['100.96.0.1', 'fd7a:115c:a1e0::1', '100.96.0.2', 'fd7a:115c:a1e0::2'].map(target);
  const lan = target('192.168.1.25');
  const pub = target('203.0.113.5');
  try {
    router.start();
    router.setCandidates([...vpn, lan, pub]);
    expect(probes).toHaveLength(4);
    expect(probes.slice(0, 2)).toEqual([lan, pub]);
    vi.advanceTimersByTime(100);
    expect(probes).toEqual(expect.arrayContaining([...vpn, lan, pub]));
  } finally { router.stop(); vi.useRealTimers(); }
});

it('prefers a same-subnet ZeroTier candidate and keeps an unreachable CGNAT candidate out of the first round', () => {
  vi.useFakeTimers();
  const { probes, router } = localRouter({ interfaces: [{ address: '10.147.20.2', interfaceName: 'zt0', netmask: '255.255.255.0' }] });
  const zt = target('10.147.20.5');
  const cgnat = target('100.96.0.1');
  try {
    router.start();
    router.setCandidates([...bridges.slice(0, 4), zt, cgnat]);
    expect(probes).toHaveLength(4);
    expect(probes).toContainEqual(zt);
    expect(probes).not.toContainEqual(cgnat);
    vi.advanceTimersByTime(100);
    expect(probes).toContainEqual(cgnat);
  } finally { router.stop(); vi.useRealTimers(); }
});

it('keeps reachable VPN IPv4 and IPv6 in the first round across fourteen virtual bridges', () => {
  const { probes, router } = localRouter({ interfaces: [
    { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' },
    { address: 'fd7a:115c:a1e0::2', interfaceName: 'tailscale0', netmask: 'ffff:ffff:ffff:ffff::' },
  ] });
  const vpn = [target('100.100.0.1'), target('fd7a:115c:a1e0::7')];
  router.setCandidates([...bridges.slice(0, 14), ...vpn]);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
});

it('treats an injected route check as a reachable local route', () => {
  const { probes, router } = localRouter({ hasRoute: (address: string) => address.startsWith('100.100.') || address.startsWith('fd7a:115c:a1e0:') });
  const vpn = [target('100.100.0.1'), target('fd7a:115c:a1e0::7')];
  router.setCandidates([...bridges.slice(0, 14), ...vpn]);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
});

it('sends Tailscale and NetBird addresses in the first batch ahead of system utun ULAs', () => {
  const local = [
    ...[1, 2, 3, 4].map((i) => ({ address: `fd00::${i}`, port: 41006, interfaceName: 'utun0' })),
    { address: 'fd7a:115c:a1e0::7', port: 41006, interfaceName: 'utun3' },
    { address: 'fd00:100::9', port: 41006, interfaceName: 'wt0' },
  ];
  expect(isVpnCandidate('', 'wt0')).toBe(true);
  const normalized = normalizeCandidates(local, false);
  expect(normalized.slice(0, 2).map((item) => item.address)).toEqual(['fd7a:115c:a1e0::7', 'fd00:100::9']);
  const first = new CandidateExchange().start(normalized);
  expect(first.slice(0, 4).map((item) => item.address)).toEqual(expect.arrayContaining(['fd7a:115c:a1e0::7', 'fd00:100::9']));
});

it('keeps point-to-point VPN addresses reachable with /32 and /128 masks', () => {
  const { probes, router } = localRouter({ interfaces: [
    { address: '100.64.0.2', interfaceName: 'tailscale0', netmask: '255.255.255.255' },
    { address: 'fd7a:115c:a1e0::2', interfaceName: 'tailscale0', netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff' },
  ] });
  const vpn = [target('100.100.0.1'), target('fd7a:115c:a1e0::7')];
  router.setCandidates([...bridges.slice(0, 4), ...vpn]);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
});

it('does not let local docker and bridge interfaces outrank public candidates', () => {
  const { probes, router } = localRouter({ interfaces: [
    { address: '10.0.0.5', interfaceName: 'en0', netmask: '255.255.255.0' },
    { address: '172.17.0.1', interfaceName: 'docker0', netmask: '255.255.0.0' },
    ...[1, 2, 3].map((i) => ({ address: `172.${17 + i}.0.1`, interfaceName: `br-${i}`, netmask: '255.255.0.0' })),
  ] });
  router.setCandidates([
    target('203.0.113.5'),
    target('172.17.0.1'), target('172.18.0.1'), target('172.19.0.1'), target('172.20.0.1'),
  ]);
  expect(probes).toHaveLength(4);
  expect(probes.map((item) => item.address)).toEqual(['203.0.113.5', '172.17.0.1', '172.18.0.1', '172.19.0.1']);
});

it('uses explicit routes for private non-VPN candidates', () => {
  const { probes, router } = localRouter({ routes: ['10.147.20.0/24'] });
  const routed = target('10.147.20.5');
  router.setCandidates([...bridges.slice(0, 4), routed]);
  expect(probes).toHaveLength(4);
  expect(probes).toContainEqual(routed);
});

it('ignores default routes and zero masks when deciding reachability', () => {
  const { probes, router } = localRouter({
    interfaces: [
      { address: '10.0.0.5', interfaceName: 'en0', netmask: '255.255.255.0' },
      { address: '192.0.2.5', interfaceName: 'eth1', netmask: '0.0.0.0' },
    ],
    routes: ['0.0.0.0/0', '::/0'],
  });
  const vpn = [target('100.96.0.1'), target('fd7a:115c:a1e0::1')];
  const lan = target('10.0.0.25');
  const pub = target('203.0.113.5');
  router.setCandidates([...vpn, lan, pub]);
  expect(probes).toHaveLength(4);
  expect(probes.slice(0, 2)).toEqual([lan, pub]);
});

it('treats default-only routes and zero masks as having no reachable VPN route', () => {
  const defaultRoute = localRouter({ routes: ['0.0.0.0/0'] });
  const vpn = target('100.96.0.1');
  const pub = target('203.0.113.5');
  defaultRoute.router.setCandidates([vpn, pub]);
  expect(defaultRoute.probes).toEqual([pub, vpn]);

  const zeroMask = localRouter({ interfaces: [{ address: '10.0.0.5', interfaceName: 'en0', netmask: '0.0.0.0' }] });
  zeroMask.router.setCandidates([vpn, pub]);
  expect(zeroMask.probes).toEqual([pub, vpn]);
});

it('reranks stored candidates when the local network changes', () => {
  vi.useFakeTimers();
  let interfaces = [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
  const { probes, router } = localRouter(() => ({ interfaces }));
  const vpn = target('100.100.0.1');
  try {
    router.start();
    router.setCandidates([...bridges.slice(0, 4), vpn]);
    expect(probes).toHaveLength(4);
    expect(probes).not.toContainEqual(vpn);
    probes.length = 0;
    interfaces = [...interfaces, { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' }];
    router.onLocalNetworkChanged();
    expect(probes).toHaveLength(4);
    expect(probes).toContainEqual(vpn);
  } finally { router.stop(); vi.useRealTimers(); }
});

it('does not treat IPv4-only tailscale0 /32 as reaching IPv6 Tailscale addresses', () => {
  const { probes, router } = localRouter({ interfaces: [
    { address: '100.64.0.2', interfaceName: 'tailscale0', netmask: '255.255.255.255' },
    { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
  ] });
  const v6Vpn = ['fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::2', 'fd7a:115c:a1e0::3', 'fd7a:115c:a1e0::4'].map(target);
  const lan = target('192.168.1.25');
  const pub = target('203.0.113.5');
  router.setCandidates([...v6Vpn, lan, pub]);
  expect(probes).toHaveLength(4);
  expect(probes.slice(0, 2)).toEqual([lan, pub]);
});

it('enforces explicit subnet masks on non-host-mask VPN interfaces', () => {
  const { probes, router } = localRouter({ interfaces: [
    { address: '100.64.10.2', interfaceName: 'wg0', netmask: '255.255.255.0' },
  ] });
  const inside = target('100.64.10.5');
  const outside = target('100.100.0.1');
  router.setCandidates([...bridges.slice(0, 4), outside, inside]);
  expect(probes).toHaveLength(4);
  expect(probes).toContainEqual(inside);
  expect(probes).not.toContainEqual(outside);
});

it('supports zero-arity route predicates without Function.length ambiguity', () => {
  const check = vi.fn((address = '') => address.startsWith('100.100.') || address.startsWith('fd7a:115c:a1e0:'));
  const { probes, router } = localRouter({ hasRoute: check });
  const vpn = [target('100.100.0.1'), target('fd7a:115c:a1e0::7')];
  router.setCandidates([...bridges.slice(0, 14), ...vpn]);
  expect(probes).toHaveLength(4);
  expect(probes).toEqual(expect.arrayContaining(vpn));
  expect(check).toHaveBeenCalledWith('100.100.0.1');
});

it.each(['CloudflareWARP', 'nordlynx', 'office'])('tries a point-to-point CGNAT peer on %s before the first round fills', interfaceName => {
  const { probes, router } = localRouter({ interfaces: [
    { address: '192.168.1.10', interfaceName: 'en0', netmask: '/24' },
    { address: '100.96.0.2', interfaceName, netmask: '255.255.255.255' },
  ] });
  const peer = target('100.96.0.9');
  const candidates = normalizeCandidates([
    { ...peer, interfaceName },
    target('203.0.113.5'), target('2001:db8::1'), target('2001:db8::2'),
    { ...target('192.168.50.5'), interfaceName: 'en0' },
    { ...target('172.17.0.1'), interfaceName: 'docker0' },
  ], false);
  router.setCandidates(new CandidateExchange().start(candidates));
  expect(probes).toHaveLength(4);
  expect(probes[0]).toEqual(peer);
});

it('preserves reprobe progress across repeated rerankCandidates calls with unchanged or flipped order', () => {
  vi.useFakeTimers();
  let interfaces = [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
  const { probes, router } = localRouter(() => ({ interfaces }));
  const vpn = Array.from({ length: 4 }, (_, i) => target(`100.100.0.${i + 1}`));
  const pubs = Array.from({ length: 12 }, (_, i) => target(`203.0.113.${i + 1}`));
  try {
    router.setCandidates([...vpn, ...pubs]);
    expect(probes).toHaveLength(4);

    for (let round = 1; round < 4; round++) {
      interfaces = [
        { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
        { address: `fd00::${round}`, interfaceName: 'utun4', netmask: 'ffff:ffff:ffff:ffff::' },
      ];
      router.rerankCandidates();
      router.probeCandidates();
    }
    expect(probes).toHaveLength(16);
    expect(new Set(probes.map(p => `${p.address}:${p.port}`)).size).toBe(16);

    probes.length = 0;
    router.setCandidates([...vpn, ...pubs]);
    for (let round = 1; round < 4; round++) {
      interfaces = round % 2 === 1
        ? [
          { address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' },
          { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' },
        ]
        : [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
      router.rerankCandidates();
      router.probeCandidates();
    }
    expect(probes).toHaveLength(16);
    expect(new Set(probes.map(p => `${p.address}:${p.port}`)).size).toBe(16);
  } finally { router.stop(); vi.useRealTimers(); }
});

it('prioritizes newly reachable unprobed candidate on rerank without re-probing already probed ones', () => {
  vi.useFakeTimers();
  let interfaces = [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
  const { probes, router } = localRouter(() => ({ interfaces }));
  const pubs = Array.from({ length: 15 }, (_, i) => target(`203.0.113.${i + 1}`));
  const vpn = target('100.100.0.1');
  try {
    router.setCandidates([...pubs, vpn]);
    const firstRound = probes.slice();
    expect(firstRound).toEqual(pubs.slice(0, 4));
    probes.length = 0;

    interfaces = [...interfaces, { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' }];
    router.rerankCandidates();
    expect(probes).toEqual([]);

    router.probeCandidates();
    expect(probes).toHaveLength(4);
    expect(probes[0]).toEqual(vpn);
    for (const prev of firstRound) expect(probes).not.toContainEqual(prev);

    interfaces = [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }];
    router.rerankCandidates();
    interfaces = [...interfaces, { address: '100.64.0.2', interfaceName: 'wg0', netmask: '255.192.0.0' }];
    router.rerankCandidates();
    probes.length = 0;
    router.probeCandidates();
    expect(probes).toHaveLength(4);
    expect(probes).not.toContainEqual(vpn);
    for (const prev of firstRound) expect(probes).not.toContainEqual(prev);
  } finally { router.stop(); vi.useRealTimers(); }
});

it('deduplicates repeated candidates and still probes appended candidates after rerank', () => {
  const { probes, router } = localRouter({
    interfaces: [{ address: '192.168.1.10', interfaceName: 'en0', netmask: '255.255.255.0' }],
  });
  const a = target('203.0.113.1'), b = target('203.0.113.2'), c = target('203.0.113.3'), d = target('203.0.113.4');
  const e = target('203.0.113.5');
  router.setCandidates([a, a, b, b, c, d]);
  expect(probes).toEqual([a, b, c, d]);
  probes.length = 0;
  router.appendCandidates([e]);
  router.rerankCandidates();
  router.probeCandidates();
  expect(probes[0]).toEqual(e);
  expect(new Set(probes.map(p => `${p.address}:${p.port}`)).size).toBe(4);
});
