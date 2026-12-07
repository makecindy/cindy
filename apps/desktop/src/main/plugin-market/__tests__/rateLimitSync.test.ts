import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginMarketApi } from '../api';
import { createDesktopPluginMarketApi } from '../api.desktop';
import {
  PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS,
  PLUGIN_MARKET_PERIODIC_SYNC_MS,
  PluginMarketBackgroundSyncScheduler,
} from '../backgroundSyncScheduler';
import {
  DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS,
  MAX_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS,
  PluginMarketRateLimitCooldownError,
  PluginMarketRateLimitTracker,
  runWithPluginMarketRateLimitHooks,
} from '../rateLimit';

const serverApi = vi.hoisted(() => ({ serverApiFetch: vi.fn() }));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: serverApi.serverApiFetch }));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://plugins.example.com',
}));

afterEach(() => {
  vi.useRealTimers();
  serverApi.serverApiFetch.mockReset();
});

// Protects against NAT-fleet lockstep bursts on /api/plugins and unbounded retry storms on HTTP 429.
describe('PluginMarketBackgroundSyncScheduler', () => {
  it('adds independent per-tick random jitter to periodic sync and avoids lockstep hour multiples', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const randomValues = [0.1, 0.75, 0.4];
    const onPeriodicSync = vi.fn();
    const scheduler = new PluginMarketBackgroundSyncScheduler({
      periodicBaseMs: PLUGIN_MARKET_PERIODIC_SYNC_MS,
      periodicJitterMs: PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS,
      random: () => randomValues.shift() ?? 0.5,
      isScopeCurrent: () => true,
      onPeriodicSync,
      onRetrySync: vi.fn(),
    });

    scheduler.startPeriodic();
    const firstJitter = Math.floor(0.1 * (PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS + 1));
    vi.advanceTimersByTime(PLUGIN_MARKET_PERIODIC_SYNC_MS + firstJitter - 1);
    expect(onPeriodicSync).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onPeriodicSync).toHaveBeenCalledTimes(1);
    expect(onPeriodicSync).toHaveBeenLastCalledWith(PLUGIN_MARKET_PERIODIC_SYNC_MS - 5_000);

    const secondJitter = Math.floor(0.75 * (PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS + 1));
    expect(secondJitter).not.toBe(firstJitter);
    vi.advanceTimersByTime(PLUGIN_MARKET_PERIODIC_SYNC_MS + secondJitter - 1);
    expect(onPeriodicSync).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(onPeriodicSync).toHaveBeenCalledTimes(2);
    scheduler.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('schedules one bounded compensation retry after Retry-After + jitter and stops looping on sustained 429', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const onRetrySync = vi.fn();
    const scheduler = new PluginMarketBackgroundSyncScheduler({
      retryJitterMinMs: 2_000,
      retryJitterMaxMs: 12_000,
      maxRateLimitRetries: 1,
      random: () => 0.5, // jitter = 2_000 + floor(0.5 * 10_001) = 7_000ms
      isScopeCurrent: () => true,
      onPeriodicSync: vi.fn(),
      onRetrySync,
    });

    // Initial 429 with 60s Retry-After schedules one timer at +67s.
    expect(scheduler.scheduleRateLimitRetry('cloud:u1:1', 70_000, 'owner-ready')).toBe(true);
    // Duplicate cooldown hit during the wait does not stack or extend the timer.
    expect(scheduler.scheduleRateLimitRetry('cloud:u1:1', 70_000, 'resume')).toBe(false);

    vi.advanceTimersByTime(66_999);
    expect(onRetrySync).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onRetrySync).toHaveBeenCalledExactlyOnceWith('cloud:u1:1', 'owner-ready');

    // Sustained 429 after the one-shot compensation retry must not schedule another automatic retry.
    expect(scheduler.scheduleRateLimitRetry('cloud:u1:1', 140_000, 'owner-ready')).toBe(false);
    vi.advanceTimersByTime(120_000);
    expect(onRetrySync).toHaveBeenCalledTimes(1);

    // Once a later sync completes, the episode budget resets cleanly.
    scheduler.recordSyncCompleted('cloud:u1:1');
    expect(scheduler.scheduleRateLimitRetry('cloud:u1:1', Date.now() + 30_000, 'resume')).toBe(true);
    vi.advanceTimersByTime(37_000);
    expect(onRetrySync).toHaveBeenCalledTimes(2);
    expect(onRetrySync).toHaveBeenLastCalledWith('cloud:u1:1', 'resume');
    scheduler.dispose();
  });

  it('defers an unspent compensation retry when interactive traffic extends Retry-After during the wait', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const onRetrySync = vi.fn();
    const scheduler = new PluginMarketBackgroundSyncScheduler({
      retryJitterMinMs: 2_000,
      retryJitterMaxMs: 2_000,
      maxRateLimitRetries: 1,
      isScopeCurrent: () => true,
      onPeriodicSync: vi.fn(),
      onRetrySync,
    });

    // Startup 429 schedules compensation at t=62s.
    expect(scheduler.scheduleRateLimitRetry('cloud:u1:1', 60_000, 'owner-ready')).toBe(true);
    vi.advanceTimersByTime(62_000);
    expect(onRetrySync).toHaveBeenCalledTimes(1);

    // At t=62s the attempt was suppressed locally because interactive browsing extended Retry-After to t=110s.
    expect(
      scheduler.scheduleRateLimitRetry('cloud:u1:1', 110_000, 'owner-ready', {
        suppressedByCooldown: true,
      }),
    ).toBe(true);

    // Fires once more after the extended deadline (110s + 2s jitter = 112s).
    vi.advanceTimersByTime(49_999);
    expect(onRetrySync).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(onRetrySync).toHaveBeenCalledTimes(2);

    // If that real network attempt still receives a 429, no further retry is scheduled,
    // and later locally suppressed resume triggers do not refund the spent retry.
    expect(
      scheduler.scheduleRateLimitRetry('cloud:u1:1', 170_000, 'owner-ready', {
        suppressedByCooldown: false,
      }),
    ).toBe(false);
    expect(
      scheduler.scheduleRateLimitRetry('cloud:u1:1', 170_000, 'resume', {
        suppressedByCooldown: true,
      }),
    ).toBe(false);
    scheduler.dispose();
  });

  it('cancels pending 429 compensation retries on owner switch, sign-out, or dispose', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let currentScope: string | null = 'cloud:u1:1';
    const onRetrySync = vi.fn();
    const scheduler = new PluginMarketBackgroundSyncScheduler({
      retryJitterMinMs: 2_000,
      retryJitterMaxMs: 2_000,
      isScopeCurrent: (scope) => scope === currentScope,
      onPeriodicSync: vi.fn(),
      onRetrySync,
    });

    expect(scheduler.scheduleRateLimitRetry('cloud:u1:1', 30_000, 'periodic')).toBe(true);
    currentScope = 'cloud:u2:2';
    scheduler.onOwnerScopeChange(currentScope);
    vi.advanceTimersByTime(60_000);
    expect(onRetrySync).not.toHaveBeenCalled();

    // New owner gets a clean timer; dispose cancels it before firing.
    expect(scheduler.scheduleRateLimitRetry('cloud:u2:2', Date.now() + 30_000, 'owner-ready')).toBe(true);
    scheduler.dispose();
    vi.advanceTimersByTime(60_000);
    expect(onRetrySync).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Protects per-(owner, servedBaseUrl) 429 bucketing, header-time onRetryAfter capture,
// per-hop beforeHop gating after region switch, and /api/plugins log redaction.
describe('PluginMarketRateLimitTracker & PluginMarketApi hooks', () => {
  it('isolates cooldowns by owner and servedBaseUrl, falls back when Retry-After is absent, and clamps extreme headers', () => {
    let now = 1_000;
    const tracker = new PluginMarketRateLimitTracker({ now: () => now });

    expect(tracker.record('cloud:u1', 'https://region-a.example/', now + 90_000)).toBe(now + 90_000);
    expect(tracker.getActiveCooldown('cloud:u1', 'https://region-a.example')).toBe(now + 90_000);
    expect(tracker.getActiveCooldown('cloud:u2', 'https://region-a.example')).toBeNull();
    expect(tracker.getActiveCooldown('cloud:u1', 'https://region-b.example')).toBeNull();

    // Missing Retry-After falls back to default cooldown; extreme future values are clamped.
    expect(tracker.record('cloud:u1', 'https://region-b.example', undefined)).toBe(
      now + DEFAULT_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS,
    );
    expect(tracker.record('cloud:u2', 'https://region-a.example', now + 24 * 60 * 60_000)).toBe(
      now + MAX_PLUGIN_MARKET_RATE_LIMIT_COOLDOWN_MS,
    );

    now += 90_000;
    expect(tracker.getActiveCooldown('cloud:u1', 'https://region-a.example')).toBeNull();
  });

  it('observes header-time onRetryAfter and enforces beforeHop per servedBaseUrl while preserving /api/plugins redaction', async () => {
    let now = 5_000;
    const tracker = new PluginMarketRateLimitTracker({ now: () => now });
    const hooks = {
      beforeHop: (resolvedBaseUrl: string) => {
        const until = tracker.getActiveCooldown('cloud:u1', resolvedBaseUrl);
        if (until !== null) throw new PluginMarketRateLimitCooldownError(until, resolvedBaseUrl);
      },
      onRateLimited: ({ retryAt, servedBaseUrl }: { retryAt?: number; servedBaseUrl: string }) => {
        tracker.record('cloud:u1', servedBaseUrl, retryAt);
      },
    };

    serverApi.serverApiFetch.mockImplementationOnce(async (_path, options) => {
      expect(options.redactErrorDetails).toBe(true);
      expect(options.logLabel).toBe('/api/plugins');
      options.beforeHop?.('https://region-a.example');
      // Simulate header-time 429 Retry-After before body read stalls.
      options.onRetryAfter?.(now + 120_000, 'https://region-a.example');
      throw Object.assign(new Error('请求失败 (429)'), {
        statusCode: 429,
        code: 'RATE_LIMITED',
        retryAt: now + 120_000,
        servedBaseUrl: 'https://region-a.example',
      });
    });

    const api = createDesktopPluginMarketApi();
    await expect(runWithPluginMarketRateLimitHooks(hooks, () => api.defaults())).rejects.toMatchObject({
      statusCode: 429,
    });
    expect(tracker.getActiveCooldown('cloud:u1', 'https://region-a.example')).toBe(now + 120_000);

    // A subsequent hop targeting the cooled-down region aborts inside beforeHop without completing the request.
    serverApi.serverApiFetch.mockImplementationOnce(async (_path, options) => {
      options.beforeHop?.('https://region-a.example');
      return { schemaVersion: 2, plugins: [], nextCursor: null, currentOrganization: null };
    });
    await expect(runWithPluginMarketRateLimitHooks(hooks, () => api.defaults())).rejects.toBeInstanceOf(
      PluginMarketRateLimitCooldownError,
    );

    // Once cooldown expires, the hop passes through normally.
    now += 120_000;
    serverApi.serverApiFetch.mockImplementationOnce(async (_path, options) => {
      options.beforeHop?.('https://region-a.example');
      return { schemaVersion: 2, plugins: [], nextCursor: null, currentOrganization: null };
    });
    await expect(runWithPluginMarketRateLimitHooks(hooks, () => api.defaults())).resolves.toMatchObject({
      plugins: [],
    });
  });
});
