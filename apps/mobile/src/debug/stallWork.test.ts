import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { startSevereJsStallMonitor } from './jsStallWatchdog';
import { timedStallWork } from './stallWork';
import { mobileRelayAuthCrypto } from '@/device-link/relayAuthCrypto';

vi.mock('@/platform/appForegroundState', () => ({ getEffectiveAppState: () => 'active', subscribeAppForegroundState: vi.fn() }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (size: number) => new Uint8Array(size) }));

type Entry = { startTime: number; duration: number };
const observers: LongTaskObserver[] = [];

class LongTaskObserver {
  static supportedEntryTypes = ['longtask'];
  pending: Entry[] = [];
  observing = false;
  constructor(private readonly callback: (list: { getEntries(): Entry[] }) => void) { observers.push(this); }
  observe() { this.observing = true; }
  disconnect() { this.observing = false; }
  takeRecords() { return this.pending.splice(0); }
  deliver() { const entries = this.takeRecords(); this.callback({ getEntries: () => entries }); }
}

vi.stubGlobal('PerformanceObserver', LongTaskObserver);
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => { for (const observer of observers) observer.pending = []; });

function setup(step = 0) {
  let now = 0;
  let tick!: () => void;
  let change!: (state: 'active' | 'background') => void;
  const reportHealth = vi.fn();
  const stop = startSevereJsStallMonitor(vi.fn(), {
    now: () => (now += step),
    wallNow: () => now,
    getAppState: () => 'active',
    subscribeAppState(listener) { change = listener; return { remove: vi.fn() }; },
    setInterval(callback) { tick = callback; return 1; },
    clearInterval: vi.fn(),
  }, { reportHealth });
  return {
    reportHealth, stop,
    change: (state: 'active' | 'background') => change(state),
    advance: (ms: number) => { now += ms; },
    tickAfter: (ms: number) => { now += ms; tick(); },
  };
}

it('counts only long tasks that cover the overdue part of the longest stalled tick', () => {
  const env = setup();
  const observer = observers[0]!;
  observer.pending = [{ startTime: -800, duration: 1700 }, { startTime: 900, duration: 700 }];
  observer.deliver();
  observer.pending = [{ startTime: 2000, duration: 1300 }];
  env.tickAfter(3300);
  env.tickAfter(2100);
  env.tickAfter(2200);
  expect(env.reportHealth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durationMs: 2300, longTaskMs: 1900 }));
  env.stop();
});

it('reports no long task time when the heartbeat alone was late', () => {
  const env = setup();
  observers[0]!.pending = [{ startTime: 0, duration: 900 }];
  for (const ms of [3300, 2100, 2200]) env.tickAfter(ms);
  expect(env.reportHealth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durationMs: 2300, longTaskMs: 0 }));
  env.stop();
});

it('reuses one observer across foreground visits and restarts without carrying old tasks over', () => {
  const env = setup();
  const observer = observers[0]!;
  for (let visit = 0; visit < 5; visit += 1) {
    env.change('background');
    expect(observer.observing).toBe(false);
    env.change('active');
    expect(observer.observing).toBe(true);
  }
  env.advance(5000);
  env.change('background');
  observer.pending = [{ startTime: 0, duration: 5000 }];
  env.change('active');
  observer.deliver();
  for (const ms of [3300, 2100, 2200]) env.tickAfter(ms);
  expect(env.reportHealth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ longTaskMs: 0 }));
  env.stop();
  setup().stop();
  expect(observers).toHaveLength(1);
});

it('keeps nested message work out of the enclosing frame time', () => {
  const env = setup();
  const build = timedStallWork('messageBuildMs', () => env.advance(350));
  timedStallWork('frameHandleMs', () => { env.advance(1700); build(); })();
  env.tickAfter(1000);
  env.tickAfter(2100);
  env.tickAfter(2200);
  expect(env.reportHealth).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    durationMs: 2050, frameHandleMs: 1700, messageBuildMs: 350, cryptoMs: 0,
  }));
  env.stop();
});

it('counts real link signatures', () => {
  const env = setup(1);
  const seed = new Uint8Array(32).fill(7);
  const message = new Uint8Array([1, 2, 3]);
  const signature = mobileRelayAuthCrypto.ed25519Sign(seed, message);
  expect(mobileRelayAuthCrypto.ed25519Verify(mobileRelayAuthCrypto.ed25519PublicKey(seed), message, signature)).toBe(true);
  for (const ms of [3300, 2100, 2200]) env.tickAfter(ms);
  const [signal] = env.reportHealth.mock.calls[0]!;
  expect(signal.cryptoMs).toBeGreaterThan(0);
  expect(signal.frameHandleMs).toBe(0);
  env.stop();
});
