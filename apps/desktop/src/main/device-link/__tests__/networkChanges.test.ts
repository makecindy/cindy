import { afterEach, expect, it, vi } from 'vitest';
import { networkInterfaces } from 'node:os';
import {
  NETWORK_POLL_ACTIVE_MS,
  NETWORK_POLL_STABLE_THRESHOLD,
  NETWORK_POLL_STEADY_MS,
  nudgeNetworkWatch,
  watchNetworkChanges,
} from '../networkChanges';
vi.mock('node:os', () => ({ networkInterfaces: vi.fn() }));
const trackedStops: Array<() => void> = [];
function watchTracked(onChange: () => void, options?: Parameters<typeof watchNetworkChanges>[1]): () => void {
  const stop = watchNetworkChanges(onChange, options);
  trackedStops.push(stop);
  return stop;
}
afterEach(() => {
  for (const stop of trackedStops.splice(0)) stop();
  vi.useRealTimers();
  vi.mocked(networkInterfaces).mockReset();
});
it('ignores stable/reordered interfaces and stops on teardown', () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const wifi = {
    internal: false,
    family: 'IPv4' as const,
    address: '192.0.2.1',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: '192.0.2.1/24',
  };
  const vpn = { ...wifi, address: '192.0.2.2', cidr: '192.0.2.2/24' };
  read.mockReturnValue({ en0: [wifi], utun: [vpn] });
  const changed = vi.fn();
  const stop = watchTracked(changed);
  read.mockReturnValue({ utun: [vpn], en0: [wifi] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).not.toHaveBeenCalled();
  read.mockReturnValue({ en0: [wifi] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
  read.mockImplementation(() => {
    throw new Error('OS unavailable');
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
  stop();
  vi.advanceTimersByTime(NETWORK_POLL_STEADY_MS);
  expect(read).toHaveBeenCalledTimes(4);
});

it('detects system proxy changes even when interfaces stay unchanged, deduplicates same-poll changes, and ignores errors after stop', async () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const wifi = {
    internal: false,
    family: 'IPv4' as const,
    address: '192.0.2.1',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: '192.0.2.1/24',
  };
  read.mockReturnValue({ en0: [wifi] });
  let proxyFactory: () => Promise<string | null> = () => Promise.resolve('PROXY 127.0.0.1:7890');
  const readProxy = vi.fn(() => proxyFactory());
  const changed = vi.fn();
  const stop = watchTracked(changed, { readProxy });
  await Promise.resolve();
  expect(changed).not.toHaveBeenCalled();

  proxyFactory = () => Promise.resolve('DIRECT');
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);

  proxyFactory = () => Promise.reject(new Error('resolveProxy failed'));
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  proxyFactory = () => Promise.resolve(null);
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);

  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.9', cidr: '192.0.2.9/24' }] });
  proxyFactory = () => Promise.resolve('PROXY 127.0.0.1:7890');
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(2);

  let resolveLate!: (value: string) => void;
  proxyFactory = () => new Promise<string>((resolve) => { resolveLate = resolve; });
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  stop();
  resolveLate('DIRECT');
  await Promise.resolve();
  expect(changed).toHaveBeenCalledTimes(2);
});

it('ignores link-local addresses and ephemeral macOS P2P interfaces while still detecting routable changes', () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const wifiV4 = {
    internal: false,
    family: 'IPv4' as const,
    address: '192.168.68.59',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: '192.168.68.59/24',
  };
  const linkLocalV6 = {
    internal: false,
    family: 'IPv6' as const,
    address: 'fe80::30d5:c4ff:febc:a718',
    netmask: 'ffff:ffff:ffff:ffff::',
    mac: '00:00:00:00:00:00',
    cidr: 'fe80::30d5:c4ff:febc:a718/64',
    scopeid: 1,
  };
  const linkLocalV4 = {
    ...wifiV4,
    address: '169.254.12.34',
    netmask: '255.255.0.0',
    cidr: '169.254.12.34/16',
  };
  read.mockReturnValue({ en1: [wifiV4, linkLocalV6] });
  const changed = vi.fn();
  const tunnelAddressesChanged = vi.fn();
  const stop = watchTracked(changed, { onTunnelAddressesChanged: tunnelAddressesChanged });

  read.mockReturnValue({
    en1: [wifiV4, { ...linkLocalV6, address: 'fe80::1' }, linkLocalV4],
    awdl0: [linkLocalV6, { ...wifiV4, address: '10.99.0.1', cidr: '10.99.0.1/24' }],
    llw0: [linkLocalV6],
    anpi0: [linkLocalV6],
    anri0: [linkLocalV6],
    utun4: [{ ...linkLocalV6, address: 'fe90::1234' }],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).not.toHaveBeenCalled();

  read.mockReturnValue({ en1: [wifiV4] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).not.toHaveBeenCalled();

  read.mockReturnValue({
    en1: [wifiV4],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(tunnelAddressesChanged).not.toHaveBeenCalled();

  const tunnelAddress = { ...linkLocalV6, address: 'fdbb:680d:fcd4::2', cidr: 'fdbb:680d:fcd4::2/64' };
  read.mockReturnValue({
    en1: [wifiV4],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
    utun9: [linkLocalV6, tunnelAddress],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(tunnelAddressesChanged).toHaveBeenCalledTimes(1);

  read.mockReturnValue({
    en1: [wifiV4],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
    utun10: [tunnelAddress],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(tunnelAddressesChanged).toHaveBeenCalledTimes(1);

  read.mockReturnValue({
    en1: [wifiV4],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(tunnelAddressesChanged).toHaveBeenCalledTimes(2);

  read.mockReturnValue({
    en1: [wifiV4],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
    utun10: [{ ...linkLocalV6, address: '2001:db8::1', cidr: '2001:db8::1/64' }],
  });
  vi.advanceTimersByTime(NETWORK_POLL_STEADY_MS);
  expect(changed).toHaveBeenCalledTimes(2);

  read.mockReturnValue({
    en1: [wifiV4, { ...linkLocalV6, address: 'fdf2:4b99:c795:cb20::1', cidr: 'fdf2:4b99:c795:cb20::1/64' }],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
    utun10: [{ ...linkLocalV6, address: '2001:db8::1', cidr: '2001:db8::1/64' }],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(3);

  stop();
});

it('notifies the general callback once for a tunnel ULA change without a dedicated callback', () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const tunnelAddress = {
    internal: false,
    family: 'IPv6' as const,
    address: 'fd12::1',
    netmask: 'ffff:ffff:ffff:ffff::',
    mac: '00:00:00:00:00:00',
    cidr: 'fd12::1/64',
    scopeid: 0,
  };
  read.mockReturnValue({ utun0: [tunnelAddress] });
  const changed = vi.fn();
  watchTracked(changed);
  expect(changed).not.toHaveBeenCalled();

  read.mockReturnValue({ utun0: [{ ...tunnelAddress, address: 'fd12::2', cidr: 'fd12::2/64' }] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);
});

it('shares a single periodic networkInterfaces poll across concurrent subscribers and stops only when the last unsubscribes', () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const wifi = {
    internal: false,
    family: 'IPv4' as const,
    address: '192.0.2.10',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: '192.0.2.10/24',
  };
  read.mockReturnValue({ en0: [wifi] });
  const deviceLinkChanged = vi.fn();
  const sshChanged = vi.fn();
  const stopDeviceLink = watchTracked(deviceLinkChanged);
  const stopSsh = watchTracked(sshChanged);
  read.mockClear();

  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.11', cidr: '192.0.2.11/24' }] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(1);
  expect(deviceLinkChanged).toHaveBeenCalledTimes(1);
  expect(sshChanged).toHaveBeenCalledTimes(1);

  stopDeviceLink();
  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.12', cidr: '192.0.2.12/24' }] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(2);
  expect(deviceLinkChanged).toHaveBeenCalledTimes(1);
  expect(sshChanged).toHaveBeenCalledTimes(2);

  stopSsh();
  vi.advanceTimersByTime(NETWORK_POLL_STEADY_MS * 3);
  expect(read).toHaveBeenCalledTimes(2);
});

it('backs off to steady cadence when stable and returns to active cadence on change or nudgeNetworkWatch', async () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const wifi = {
    internal: false,
    family: 'IPv4' as const,
    address: '192.0.2.20',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: '192.0.2.20/24',
  };
  read.mockReturnValue({ en0: [wifi] });
  let proxyValue = 'DIRECT';
  const changed = vi.fn();
  const stop = watchTracked(changed, { readProxy: () => Promise.resolve(proxyValue) });
  await Promise.resolve();
  read.mockClear();

  for (let i = 1; i <= NETWORK_POLL_STABLE_THRESHOLD; i++) {
    await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
    expect(read).toHaveBeenCalledTimes(i);
  }

  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(NETWORK_POLL_STABLE_THRESHOLD);
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_STEADY_MS - NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(NETWORK_POLL_STABLE_THRESHOLD + 1);

  const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  try {
    nudgeNetworkWatch();
    await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
    expect(read).toHaveBeenCalledTimes(NETWORK_POLL_STABLE_THRESHOLD + 2);
  } finally {
    dateNowSpy.mockRestore();
  }

  for (let i = 0; i < NETWORK_POLL_STABLE_THRESHOLD - 1; i++) {
    await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  }
  const beforeProxy = read.mock.calls.length;
  proxyValue = 'PROXY 127.0.0.1:7890';
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_STEADY_MS);
  expect(read).toHaveBeenCalledTimes(beforeProxy + 1);
  expect(changed).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(beforeProxy + 2);

  stop();
});

it('isolates subscriber onChange and sync readProxy throws and handles re-entrant stop/subscribe safely', async () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces);
  const wifi = {
    internal: false,
    family: 'IPv4' as const,
    address: '192.0.2.30',
    netmask: '255.255.255.0',
    mac: '00:00:00:00:00:00',
    cidr: '192.0.2.30/24',
  };
  read.mockReturnValue({ en0: [wifi] });

  let failProxySync = true;
  let proxyResult = 'DIRECT';
  const throwingChanged = vi.fn(() => { throw new Error('boom in subscriber A'); });
  const siblingChanged = vi.fn();
  const lateChanged = vi.fn();
  let stopThrowing!: () => void;
  stopThrowing = watchTracked(throwingChanged, {
    readProxy: () => {
      if (failProxySync) throw new Error('sync proxy failure');
      return Promise.resolve(proxyResult);
    },
  });
  watchTracked(() => {
    siblingChanged();
    stopThrowing();
    watchTracked(lateChanged);
  });

  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.31', cidr: '192.0.2.31/24' }] });
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(throwingChanged).toHaveBeenCalledTimes(1);
  expect(siblingChanged).toHaveBeenCalledTimes(1);
  expect(lateChanged).not.toHaveBeenCalled();

  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.32', cidr: '192.0.2.32/24' }] });
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(throwingChanged).toHaveBeenCalledTimes(1);
  expect(siblingChanged).toHaveBeenCalledTimes(2);
  expect(lateChanged).toHaveBeenCalledTimes(1);

  const proxyWatcherChanged = vi.fn();
  failProxySync = true;
  watchTracked(proxyWatcherChanged, {
    readProxy: () => {
      if (failProxySync) throw new Error('sync proxy failure');
      return Promise.resolve(proxyResult);
    },
  });
  failProxySync = false;
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  proxyResult = 'PROXY 127.0.0.1:7890';
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(proxyWatcherChanged).toHaveBeenCalledTimes(1);
});
