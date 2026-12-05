import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';

import type { PluginMarketSnapshot } from '../../../shared/pluginMarket';
import {
  defaultMarketPluginSyncOutcome,
  refreshForegroundMarketPlugins,
  syncDefaultMarketPlugins,
} from '../registerIpc';

const foreground = vi.hoisted(() => ({
  pending: false,
  refresh: vi.fn<() => Promise<'completed' | 'failed'>>(),
  snapshot: vi.fn(),
  background: vi.fn<() => Promise<null>>(),
  notify: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: foreground.debug, info: vi.fn(), warn: foreground.warn, error: vi.fn() }),
}));
vi.mock('../service.js', () => ({ getPluginMarketService: () => ({
  refreshCatalogForForeground: foreground.refresh,
  hasPendingRemovalNotice: () => foreground.pending,
  snapshot: foreground.snapshot,
  refreshCustomGitSourcesForBackground: foreground.background,
}) }));
vi.mock('../../cindy-brain/index.js', () => ({
  sendToTrustedAppWindows: foreground.notify,
  createWindowGhostInstallConsentPrompt: vi.fn(),
  getGhostManager: vi.fn(),
  setGhostUninstallLedgerPreparer: vi.fn(),
}));

beforeEach(() => {
  foreground.pending = false;
  foreground.refresh.mockReset().mockResolvedValue('completed');
  foreground.snapshot.mockReset().mockResolvedValue(snapshot(null));
  foreground.background.mockReset().mockResolvedValue(null);
  foreground.notify.mockReset();
  foreground.warn.mockReset();
  foreground.debug.mockReset();
});

function snapshot(unavailableReason: string | null): PluginMarketSnapshot {
  return {
    items: [],
    unavailableReason,
    customSourceNames: [],
    unavailableCustomSourceNames: [],
  };
}

describe('defaultMarketPluginSyncOutcome', () => {
  it('completes when the official market is available or intentionally not configured', () => {
    expect(defaultMarketPluginSyncOutcome(snapshot(null))).toBe('completed');
    expect(defaultMarketPluginSyncOutcome(snapshot('not-configured'))).toBe('completed');
  });

  it('defers while owner authentication is not stable', () => {
    expect(defaultMarketPluginSyncOutcome(snapshot('session-switching'))).toBe('deferred');
    expect(defaultMarketPluginSyncOutcome(snapshot('authentication-required'))).toBe('deferred');
  });

  it('fails retryably when the configured market request is unavailable', () => {
    expect(defaultMarketPluginSyncOutcome(snapshot('network unavailable'))).toBe('failed');
  });

  it('fails retryably when an individual default install or upgrade failed', () => {
    expect(defaultMarketPluginSyncOutcome(snapshot(null), 'failed')).toBe('failed');
  });

  it.each([
    'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
    'PLUGIN_NAMESPACE_CONFIG_REQUIRED',
    'PLUGIN_FUTURE_REASON',
  ])('keeps retrying while the organization catalog is unavailable with %s', (code) => {
    expect(defaultMarketPluginSyncOutcome({ ...snapshot(null), organizationAccessError: code })).toBe('failed');
  });

  it('does not retry an organization catalog that needs a newer client', () => {
    expect(defaultMarketPluginSyncOutcome({
      ...snapshot(null),
      organizationAccessError: 'PLUGIN_NAMESPACE_CLIENT_REQUIRED',
    })).toBe('completed');
  });
});

describe('startup does not await custom Git network work', () => {
  it.each([false, true])('settles initialization before background work finishes (reject=%s)', async reject => {
    let finish!: () => void;
    const background = new Promise<null>((resolve, fail) => {
      finish = () => reject ? fail(new Error('offline fixture')) : resolve(null);
    });
    foreground.background.mockImplementationOnce(() => background);
    let result: string | undefined;
    const startup = syncDefaultMarketPlugins().then(outcome => { result = outcome; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(foreground.background).toHaveBeenCalledOnce();
      expect(result).toBe('completed');
    } finally {
      finish();
      await startup;
      await new Promise(resolve => setImmediate(resolve));
    }
  });
});

describe('background Git refresh respects shared-passive ownership', () => {
  it.each([
    { name: 'shared passive preview', packaged: false, sharedPassive: '1', schedulerPassive: '1', refreshes: 0 },
    { name: 'primary dev instance', packaged: false, sharedPassive: undefined, schedulerPassive: undefined, refreshes: 2 },
    { name: 'isolated scheduler-passive instance', packaged: false, sharedPassive: undefined, schedulerPassive: '1', refreshes: 2 },
    { name: 'packaged app with ambient passive flags', packaged: true, sharedPassive: '1', schedulerPassive: '1', refreshes: 2 },
  ])('$name preserves reconciliation and permits $refreshes background calls', async scenario => {
    const packagedDescriptor = Object.getOwnPropertyDescriptor(app, 'isPackaged');
    Object.defineProperty(app, 'isPackaged', { configurable: true, value: scenario.packaged });
    vi.stubEnv('XDT_PASSIVE_SHARED_USER_DATA', scenario.sharedPassive);
    vi.stubEnv('XDT_SCHEDULER_PASSIVE', scenario.schedulerPassive);
    try {
      // Focus and the periodic task share this entry without the auth startup gate.
      expect(await syncDefaultMarketPlugins()).toBe('completed');
      expect(await syncDefaultMarketPlugins()).toBe('completed');
      expect(foreground.snapshot).toHaveBeenCalledTimes(2);
      expect(foreground.background).toHaveBeenCalledTimes(scenario.refreshes);
    } finally {
      await new Promise(resolve => setImmediate(resolve));
      vi.unstubAllEnvs();
      if (packagedDescriptor) Object.defineProperty(app, 'isPackaged', packagedDescriptor);
      else Reflect.deleteProperty(app, 'isPackaged');
    }
  });
});

// PR #6667: foreground removals used to bypass the trusted notification path.
// Exercise the production entry with no additional snapshot or scan to signal a notice.
describe('foreground removal notification', () => {
  it.each(['completed', 'failed', 'rejected'] as const)('signals an existing removal notice after %s maintenance', async (outcome) => {
    const error = new Error('maintenance failed after removal');
    foreground.refresh.mockImplementationOnce(async () => {
      foreground.pending = true;
      if (outcome === 'rejected') throw error;
      return outcome;
    });
    const refresh = refreshForegroundMarketPlugins();
    if (outcome === 'rejected') await expect(refresh).rejects.toBe(error);
    else await expect(refresh).resolves.toBe(outcome);
    expect(foreground.notify).toHaveBeenCalledExactlyOnceWith('plugin-market:removal-notice-available', undefined);
    expect(foreground.snapshot).not.toHaveBeenCalled();
    expect(foreground.pending).toBe(true);
  });

  it('does not broadcast or start an extra snapshot when the catalog is unchanged', async () => {
    await expect(refreshForegroundMarketPlugins()).resolves.toBe('completed');
    expect(foreground.notify).not.toHaveBeenCalled();
    expect(foreground.snapshot).not.toHaveBeenCalled();
    expect(foreground.refresh).toHaveBeenCalledOnce();
  });
});

describe('syncDefaultMarketPlugins rate-limit forwarding', () => {
  it('forwards onRateLimited and logs cooldown-suppressed retries at debug instead of warn', async () => {
    foreground.snapshot.mockImplementationOnce(async (options) => {
      options?.onRateLimited?.({ retryAt: Date.now() + 30_000, suppressedByCooldown: true });
      return snapshot('请求失败 (429)');
    });
    const onRateLimited = vi.fn();
    await expect(syncDefaultMarketPlugins('resume', { onRateLimited })).resolves.toBe('failed');
    expect(onRateLimited).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      suppressedByCooldown: true,
    }));
    expect(foreground.warn).not.toHaveBeenCalled();
    expect(foreground.debug).toHaveBeenCalledWith(
      'default plugin startup sync skipped during rate-limit cooldown',
      expect.objectContaining({ trigger: 'resume' }),
    );
  });
});
