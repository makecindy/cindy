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

/**
 * 测试价值
 * - 生产入口与可观察结果：`watchNetworkChanges(onChange, { readProxy })` 在物理网卡不变、但系统代理配置切换时
 *   触发一次 `onChange`；读取失败或返回 null 不误报；同轮网卡与代理同时变化去重为一次；`stop()` 后在途读取不再触发。
 * - Bug／规则依据：macOS 代理软件切换时网卡 IP 可能不变，仅系统代理变化时也需通知 Agent-Net 重探。
 * - 现有覆盖缺口：原用例仅覆盖 `networkInterfaces()` 变化。
 * - 最小失败输入：网卡固定不变，`readProxy` 由 `PROXY 127.0.0.1:7890` 变为 `DIRECT`。
 * - tier：unit，假计时器。
 */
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

  // Proxy switched to DIRECT while interface IP stays identical -> triggers onChange once.
  proxyFactory = () => Promise.resolve('DIRECT');
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);

  // Proxy lookup failure / null must not trigger false change.
  proxyFactory = () => Promise.reject(new Error('resolveProxy failed'));
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  proxyFactory = () => Promise.resolve(null);
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);

  // Interface and proxy both change in the same poll cycle -> deduplicated to 1 notification.
  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.9', cidr: '192.0.2.9/24' }] });
  proxyFactory = () => Promise.resolve('PROXY 127.0.0.1:7890');
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(2);

  // In-flight proxy lookup resolving after stop() must not fire onChange.
  let resolveLate!: (value: string) => void;
  proxyFactory = () => new Promise<string>((resolve) => { resolveLate = resolve; });
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  stop();
  resolveLate('DIRECT');
  await Promise.resolve();
  expect(changed).toHaveBeenCalledTimes(2);
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`watchNetworkChanges` 在 macOS 出现/消失 `awdl0`/`llw0`/`anpi0`/`anri0`
 *   以及任意网卡上 `fe80::/10`、`169.254.0.0/16` 链路本地地址抖动时不触发 `onChange`；
 *   真实可路由 IPv4 或 ULA/公网 IPv6 变化时仍立即触发一次 `onChange`。
 * - Bug／规则依据：2026-11-26 本机实测 4 小时内触发 99 次 `network-changed` 误重绑，根因是
 *   `watchNetworkChanges` 把 `awdl0`/`llw0`/`utun*` 的 `fe80::` 抖动当成了换网。
 * - 现有覆盖缺口：原用例仅使用固定可路由 IPv4，未覆盖链路本地地址与 macOS 虚拟 P2P 网卡抖动。
 * - 最小失败输入：`en1` 保持 `192.168.68.59`，交替出现/移除 `awdl0`（`fe80::...`）与 `utun4`（`fe80::...`）。
 * - tier：unit，假计时器。
 */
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
  const stop = watchTracked(changed);

  // Ephemeral macOS interfaces and link-local churn on utun/en1 must not trigger onChange.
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

  // Routable Tailscale/VPN interface appearing still triggers onChange.
  read.mockReturnValue({
    en1: [wifiV4],
    utun12: [linkLocalV6, { ...wifiV4, address: '100.82.251.65', cidr: '100.82.251.65/32' }],
  });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(changed).toHaveBeenCalledTimes(1);

  stop();
});

/**
 * 测试价值
 * - 生产入口与可观察结果：多个订阅者（如 device-link 与 remote-ssh）并发调用 `watchNetworkChanges` 时，
 *   共享同一周期 `os.networkInterfaces()` 采样（每轮只枚举一次 OS 网卡），网卡变化同时通知所有活跃订阅者，
 *   单个订阅者 `stop()` 不中断其余订阅者，最后一个 `stop()` 后彻底停表。
 * - Bug／规则依据：2026-12-02 多份 Windows 线上性能报告中 `device-link` 与 `remote-ssh` 各自启动 2s 轮询，
 *   间隔 10–40ms 背靠背调用同步 `GetAdaptersAddresses` 造成主进程阻塞 117–419ms。
 * - 现有覆盖缺口：原用例仅测试单个订阅者，未验证多订阅者共享采样与引用计数回收。
 * - 最小失败输入：同时注册两个 `watchNetworkChanges` 回调并推进一个周期，旧实现每轮调用 2 次 `networkInterfaces()`。
 * - tier：unit，假计时器。
 */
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

  // First periodic tick runs OS enumeration once for both subscribers.
  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.11', cidr: '192.0.2.11/24' }] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(1);
  expect(deviceLinkChanged).toHaveBeenCalledTimes(1);
  expect(sshChanged).toHaveBeenCalledTimes(1);

  // Stopping one subscriber keeps the shared poller alive for the remaining subscriber.
  stopDeviceLink();
  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.12', cidr: '192.0.2.12/24' }] });
  vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(2);
  expect(deviceLinkChanged).toHaveBeenCalledTimes(1);
  expect(sshChanged).toHaveBeenCalledTimes(2);

  // Stopping the last subscriber cancels the shared timer completely.
  stopSsh();
  vi.advanceTimersByTime(NETWORK_POLL_STEADY_MS * 3);
  expect(read).toHaveBeenCalledTimes(2);
});

/**
 * 测试价值
 * - 生产入口与可观察结果：连续 `NETWORK_POLL_STABLE_THRESHOLD` 轮无变化后自动退避到 `NETWORK_POLL_STEADY_MS`（10s）；
 *   一旦发生网卡变化、代理变化或调用 `nudgeNetworkWatch()`（如系统唤醒），立即切回 `NETWORK_POLL_ACTIVE_MS`（5s）。
 * - Bug／规则依据：稳定桌面状态下无需每 2s 同步枚举网卡；唤醒或网络切换瞬间需在 5s 内捕捉后续 DHCP/VPN 变更。
 * - 现有覆盖缺口：原实现固定 2s 间隔，无稳态退避与唤醒加速契约。
 * - 最小失败输入：稳态连续 3 轮无变化后推进 5s 仍提前枚举，或调用 `nudgeNetworkWatch()` 后 5s 未触发轮询。
 * - tier：unit，假计时器。
 */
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

  // Stable polls stay on active cadence until threshold is reached.
  for (let i = 1; i <= NETWORK_POLL_STABLE_THRESHOLD; i++) {
    await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
    expect(read).toHaveBeenCalledTimes(i);
  }

  // Now in steady cadence (10s): 5s is not enough to trigger a poll; 10s triggers one.
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(NETWORK_POLL_STABLE_THRESHOLD);
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_STEADY_MS - NETWORK_POLL_ACTIVE_MS);
  expect(read).toHaveBeenCalledTimes(NETWORK_POLL_STABLE_THRESHOLD + 1);

  // System resume hint (`nudgeNetworkWatch`) pulls next poll back to active cadence (5s)
  // even if wall-clock Date.now() jumped +60s during macOS sleep while monotonic timer froze.
  const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  try {
    nudgeNetworkWatch();
    await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
    expect(read).toHaveBeenCalledTimes(NETWORK_POLL_STABLE_THRESHOLD + 2);
  } finally {
    dateNowSpy.mockRestore();
  }

  // Reach steady cadence again, then detect a proxy change -> returns to active cadence (5s).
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

/**
 * 测试价值
 * - 生产入口与可观察结果：共享轮询中任一订阅者的 `onChange()` 或 `readProxy()` 同步抛错时，
 *   不得阻断同轮其它订阅者、不得永久卡住 `readingProxy`、不得杀死全局定时器；且 `onChange()` 内重入
 *   `stop()` 与新增 `watchNetworkChanges()` 后轮询继续正常运转。
 * - Bug／规则依据：独立 review P1-2，共享轮询器若未隔离单订阅者异常，单次抛错会让 device-link 与 remote-ssh 永久失联。
 * - 现有覆盖缺口：原测试未覆盖回调抛错、同步 `readProxy()` 抛错与回调重入退订/订阅。
 * - 最小失败输入：两个并发订阅者，前者 `onChange` 抛出 Error 且 `readProxy` 同步抛错，断言后者仍收到通知且下轮定时器继续触发。
 * - tier：unit，假计时器。
 */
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

  // Trigger change: subscriber A throws, sibling B still fires, stops A, registers C, and shared timer keeps ticking.
  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.31', cidr: '192.0.2.31/24' }] });
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(throwingChanged).toHaveBeenCalledTimes(1);
  expect(siblingChanged).toHaveBeenCalledTimes(1);
  expect(lateChanged).not.toHaveBeenCalled();

  // Next tick still runs (shared timer survived the throw) and notifies both B and C, while stopped A does not fire.
  read.mockReturnValue({ en0: [{ ...wifi, address: '192.0.2.32', cidr: '192.0.2.32/24' }] });
  await vi.advanceTimersByTimeAsync(NETWORK_POLL_ACTIVE_MS);
  expect(throwingChanged).toHaveBeenCalledTimes(1);
  expect(siblingChanged).toHaveBeenCalledTimes(2);
  expect(lateChanged).toHaveBeenCalledTimes(1);

  // Sync proxy throw on a live watcher must not wedge readingProxy permanently.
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
