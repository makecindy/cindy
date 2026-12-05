/**
 * Test value:
 * - Production entry & observable result: `@cindy/device-link` WOL helpers (`collectWolInterfacesFromNetworkMap`,
 *   `buildWolMagicPacket`, `matchWolInterfacesBySubnet`, `parseWolRequest`, `WolRateLimiter`, `extractWolErrorCode`,
 *   `REMOTE_INVOKE_ALLOWLIST`, `SHARED_TASK_INVOKE_ALLOWLIST`, `INVOKE_TIMEOUT_OVERRIDES_MS`).
 * - Rule basis: docs/dev-rules/protocol-compatibility/device-link-wol.md (NIC filtering, 102-byte magic packet,
 *   private LAN subnet matching, anti-abuse rate limit, same-account allowlist isolation, legacy downgrade).
 * - Existing coverage gap: new protocol module with no prior test coverage.
 * - Minimal failing inputs: virtual/tunnel/public NICs, multicast/zero MACs, arbitrary MAC override in wake payload,
 *   mismatched subnet broadcast, repeated wake within cooldown, legacy CHANNEL_NOT_ALLOWED.
 * - Tier: unit (pure in-process, deterministic injected clock, <100ms).
 */
import { describe, expect, it } from 'vitest';
import {
  buildWolMagicPacket,
  collectWolInterfacesFromNetworkMap,
  extractWolErrorCode,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  isWolPeerVerdictCurrent,
  matchWolInterfacesBySubnet,
  normalizeWolMac,
  parseWolRequest,
  readWolPeerLinkIdentity,
  REMOTE_INVOKE_ALLOWLIST,
  resolveRemoteInvokeTimeoutMs,
  WOL_MAGIC_PACKET_BYTES,
  WOL_WAKE_CHANNEL,
  WOL_WAKE_TIMEOUT_MS,
  WolRateLimiter,
} from '../index.js';

describe('LAN proxy WOL protocol helpers', () => {
  it('filters loopback, virtual/tunnel, public, link-local, invalid-mask and invalid-MAC NICs', () => {
    const interfaces = collectWolInterfacesFromNetworkMap({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true }],
      utun3: [{ address: '100.64.0.2', netmask: '255.192.0.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:01', internal: false }],
      docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:11:00:01', internal: false }],
      'vEthernet (WSL)': [{ address: '172.24.0.1', netmask: '255.255.240.0', family: 'IPv4', mac: '00:15:5d:01:02:03', internal: false }],
      awdl0: [{ address: '192.168.1.99', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:02', internal: false }],
      en1: [
        { address: '169.254.10.20', netmask: '255.255.0.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:03', internal: false },
        { address: '8.8.8.8', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:04', internal: false },
        { address: '192.168.1.50', netmask: '255.255.255.255', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:05', internal: false },
        { address: '192.168.1.51', netmask: '255.255.255.0', family: 'IPv4', mac: '01:00:5e:00:00:01', internal: false },
      ],
      en0: [
        { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: 'aa:bb:cc:dd:ee:ff', internal: false },
        { address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4', mac: 'a4:83:e7:12:34:56', internal: false },
        { address: '192.168.1.43', netmask: '255.255.255.0', family: 'IPv4', mac: 'A4-83-E7-12-34-56', internal: false },
      ],
      Ethernet: [
        { address: '10.0.10.25', netmask: '255.255.254.0', family: 4, mac: 'dc:a6:32:01:02:03', internal: false },
      ],
    });

    expect(interfaces).toEqual([
      { mac: 'DC:A6:32:01:02:03', broadcastAddress: '10.0.11.255', subnetCidr: '10.0.10.0/23' },
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
  });

  it('constructs a standard 102-byte UDP magic packet and rejects invalid/multicast MACs', () => {
    const packet = buildWolMagicPacket('a4-83-e7-12-34-56');
    expect(packet).toBeInstanceOf(Uint8Array);
    expect(packet.byteLength).toBe(WOL_MAGIC_PACKET_BYTES);
    expect(Array.from(packet.slice(0, 6))).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const expectedMac = [0xa4, 0x83, 0xe7, 0x12, 0x34, 0x56];
    for (let i = 0; i < 16; i += 1) {
      expect(Array.from(packet.slice(6 + i * 6, 12 + i * 6))).toEqual(expectedMac);
    }

    for (const invalid of [
      '00:00:00:00:00:00',
      'FF:FF:FF:FF:FF:FF',
      '01:00:5E:00:00:01', // multicast I/G bit set
      'A4:83:E7:12:34',
      'A4:83-E7:12:34:56',
      'not-a-mac',
    ]) {
      expect(normalizeWolMac(invalid)).toBeNull();
      expect(() => buildWolMagicPacket(invalid)).toThrow(/\[WOL_INVALID_MAC\]/);
    }
  });

  it('matches only interfaces sharing an active private IPv4 subnet with valid directed broadcast', () => {
    const proxy = [
      { mac: 'DC:A6:32:AA:BB:CC', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ];
    const target = [
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
      { mac: 'A4:83:E7:12:34:57', broadcastAddress: '192.168.2.255', subnetCidr: '192.168.2.0/24' },
      // Forged broadcast address not matching CIDR must be dropped
      { mac: 'A4:83:E7:12:34:58', broadcastAddress: '192.168.1.254', subnetCidr: '192.168.1.0/24' },
    ];
    expect(matchWolInterfacesBySubnet(proxy, target)).toEqual([
      { mac: 'A4:83:E7:12:34:56', broadcastAddress: '192.168.1.255', subnetCidr: '192.168.1.0/24' },
    ]);
  });

  it('rejects arbitrary MAC or broadcast override fields in wake requests', () => {
    expect(parseWolRequest({ op: 'wake', targetDeviceId: 'dev-1' })).toEqual({
      op: 'wake',
      targetDeviceId: 'dev-1',
    });
    expect(parseWolRequest({ op: 'wake', targetDeviceId: 'dev-1', port: 7 })).toEqual({
      op: 'wake',
      targetDeviceId: 'dev-1',
      port: 7,
    });
    expect(parseWolRequest({ op: 'wake', targetDeviceId: 'dev-1', mac: 'A4:83:E7:12:34:56' })).toBeNull();
    expect(parseWolRequest({ op: 'wake', targetDeviceId: 'dev-1', broadcastAddress: '255.255.255.255' })).toBeNull();
    expect(parseWolRequest({ op: 'wake', targetDeviceId: 'dev-1', port: 80 })).toBeNull();
    expect(parseWolRequest({ op: 'power', action: 'shutdown' })).toBeNull();
    expect(parseWolRequest({ op: 'power', action: 'sleep' })).toEqual({ op: 'power', action: 'sleep' });
  });

  it('enforces per-target cooldown, per-target window, and per-controller rate limits deterministically', () => {
    let clock = 1_000_000;
    const limiter = new WolRateLimiter({
      now: () => clock,
      targetCooldownMs: 10_000,
      targetWindowMs: 300_000,
      targetMaxInWindow: 3,
      controllerWindowMs: 300_000,
      controllerMaxInWindow: 4,
      powerCooldownMs: 30_000,
    });

    expect(limiter.checkWake('ctrl-1', 'target-a').allowed).toBe(true);
    limiter.recordWake('ctrl-1', 'target-a');
    // Immediate retry within 10s cooldown blocked
    expect(limiter.checkWake('ctrl-1', 'target-a')).toMatchObject({ allowed: false });

    clock += 10_000;
    expect(limiter.checkWake('ctrl-1', 'target-a').allowed).toBe(true);
    limiter.recordWake('ctrl-1', 'target-a');

    clock += 10_000;
    limiter.recordWake('ctrl-1', 'target-a');
    clock += 10_000;
    // 3rd hit reached targetMaxInWindow=3 within 300s
    expect(limiter.checkWake('ctrl-1', 'target-a').allowed).toBe(false);

    // Different target still allowed until controller cap (4)
    expect(limiter.checkWake('ctrl-1', 'target-b').allowed).toBe(true);
    limiter.recordWake('ctrl-1', 'target-b');
    expect(limiter.checkWake('ctrl-1', 'target-c').allowed).toBe(false);

    // Power cooldown
    expect(limiter.checkPower().allowed).toBe(true);
    limiter.recordPower();
    expect(limiter.checkPower().allowed).toBe(false);
    clock += 30_000;
    expect(limiter.checkPower().allowed).toBe(true);
  });

  it('registers WOL_WAKE_CHANNEL on allowlist with 15s timeout and distinguishes legacy rejections from policy denials', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(WOL_WAKE_CHANNEL)).toBe(true);
    expect(INVOKE_TIMEOUT_OVERRIDES_MS[WOL_WAKE_CHANNEL]).toBe(WOL_WAKE_TIMEOUT_MS);
    expect(resolveRemoteInvokeTimeoutMs(WOL_WAKE_CHANNEL, [], 'desktop')).toBe(WOL_WAKE_TIMEOUT_MS);
    expect(
      extractWolErrorCode({
        code: 'CHANNEL_NOT_ALLOWED',
        message: `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`,
      }),
    ).toBe('WOL_PROXY_UPDATE_REQUIRED');
    expect(
      extractWolErrorCode({
        code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
        message: `channel '${WOL_WAKE_CHANNEL}' not allowed remotely`,
      }),
    ).toBe('WOL_PROXY_UPDATE_REQUIRED');
    expect(
      extractWolErrorCode(
        new Error(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${WOL_WAKE_CHANNEL}' not allowed remotely`),
      ),
    ).toBe('WOL_PROXY_UPDATE_REQUIRED');
    expect(extractWolErrorCode(new Error('[UNSUPPORTED_CAPABILITY] legacy host'))).toBe(
      'WOL_PROXY_UPDATE_REQUIRED',
    );
    // Transport-policy and scope denials must NOT be misclassified as an outdated proxy.
    for (const policyMessage of [
      'Encrypted transport required',
      'Untrusted transport mode',
      'Transport disabled by current host policy',
      `channel '${WOL_WAKE_CHANNEL}' not allowed`,
      `channel '${WOL_WAKE_CHANNEL}' not allowed for shared providers`,
      'An account-owned link is required',
    ]) {
      expect(
        extractWolErrorCode({ code: 'CHANNEL_NOT_ALLOWED', message: policyMessage }),
      ).toBe('WOL_UNAVAILABLE');
      expect(
        extractWolErrorCode({ code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', message: policyMessage }),
      ).toBe('WOL_UNAVAILABLE');
    }
  });

  // Regression (fingerprints 274c40d37fb1bb0f / c18882f9c428b471, #15747): the "peer lacks the WOL channel" verdict
  // must end with the link it was observed on — another connection object (e.g. a share connection), another
  // connection epoch (re-login) or another peer link generation (re-accept in either direction) — or a new version.
  it('keeps a WOL unsupported-peer verdict only for the same link identity and app version', () => {
    const state = { epoch: 3, generation: 5 };
    const primary = { getConnectionEpoch: () => state.epoch, getPeerLinkGeneration: () => state.generation };
    const share = { getConnectionEpoch: () => state.epoch, getPeerLinkGeneration: () => state.generation };
    let carrier: typeof primary = primary;
    const source = { connectionFor: () => carrier };
    const verdict = { link: readWolPeerLinkIdentity(source, 'mac-mini')!, appVersion: '0.1.157' };

    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), '0.1.157')).toBe(true);
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), null)).toBe(true);
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), '0.1.161')).toBe(false);
    expect(isWolPeerVerdictCurrent({ link: verdict.link }, readWolPeerLinkIdentity(source, 'mac-mini'), '0.1.157')).toBe(false);
    expect(isWolPeerVerdictCurrent(verdict, null, '0.1.157')).toBe(false);
    expect(readWolPeerLinkIdentity(null, 'mac-mini')).toBeNull();

    state.generation += 1;
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), '0.1.157')).toBe(false);
    state.generation -= 1;
    state.epoch += 1;
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), '0.1.157')).toBe(false);
    state.epoch -= 1;
    carrier = share;
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), '0.1.157')).toBe(false);
  });

  it('treats the same generation number from another counter on one routing layer as another link', () => {
    // A session routing layer numbers session links and Device Link links separately behind one carrier.
    const deviceLinkCounter = {};
    const sessionCounter = {};
    let counter: object = deviceLinkCounter;
    const router = {
      getConnectionEpoch: () => 3,
      getPeerLinkGeneration: () => 1,
      getPeerLinkGenerationSource: () => ({ counter, connectionEpoch: 3 }),
    };
    const source = { connectionFor: () => router };
    const verdict = { link: readWolPeerLinkIdentity(source, 'mac-mini')! };
    expect(verdict.link.counter).toBe(deviceLinkCounter);
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), null)).toBe(true);

    counter = sessionCounter;
    expect(isWolPeerVerdictCurrent(verdict, readWolPeerLinkIdentity(source, 'mac-mini'), null)).toBe(false);
  });
});
