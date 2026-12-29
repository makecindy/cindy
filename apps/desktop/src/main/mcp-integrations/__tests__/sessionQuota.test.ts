import { expect, it, vi } from 'vitest';
import {
  mergeClaudeSubscriptionUsageSnapshot,
  parseClaudeOAuthUsageResponse,
  parseClaudeSdkRateLimitInfo,
} from '../../../shared/claudeSubscriptionUsage.js';
import { readSessionQuota, type SessionQuotaPorts } from '../sessionQuota.js';

const route = { providerId: 'anthropic', deviceId: null, nativeSessionId: 'sdk', remoteHostId: null };
const account = {
  providerId: 'anthropic', state: 'bound', routeProviderId: 'anthropic',
  account: { isDefault: false, number: 2, status: 'ready', identity: 'private@example.invalid',
    usage: { claude: { source: 'oauth-endpoint', updatedAt: Date.now(),
      fiveHour: { utilization: 25, resetsAt: null } } } },
};

function ports(overrides: Partial<SessionQuotaPorts> = {}): SessionQuotaPorts {
  return {
    readRoute: vi.fn(async () => route),
    readLocal: vi.fn(async () => account),
    readRemote: vi.fn(async () => account),
    readShare: vi.fn(),
    shareAccessEpoch: () => 0,
    ...overrides,
  };
}

it.each(['local', 'device'] as const)('projects the bound account on %s', async source => {
  const deviceId = source === 'device' ? 'other-computer' : null;
  const deps = ports({ readRoute: async () => ({ ...route, deviceId }) });
  const result = await readSessionQuota('task', deps, () => undefined);
  expect(result).toMatchObject({ source, status: 'available', windows: [{ usedPercent: 25 }] });
  expect(JSON.stringify(result)).not.toMatch(/private@example|other-computer|anthropic|sdk/);
  expect(deps[source === 'local' ? 'readRemote' : 'readLocal']).not.toHaveBeenCalled();
});

it('collapses missing tasks and withholds a result when the execution route changes in flight', async () => {
  const missing = ports({ readRoute: async () => null });
  expect(await readSessionQuota('missing', missing, () => undefined)).toEqual({ status: 'unavailable' });
  expect(missing.readLocal).not.toHaveBeenCalled();
  expect(missing.readRemote).not.toHaveBeenCalled();
  const readRoute = vi.fn().mockResolvedValueOnce(route).mockResolvedValueOnce({ ...route, deviceId: 'other' });
  expect(await readSessionQuota('task', ports({ readRoute }), () => undefined)).toEqual({ status: 'unavailable' });
});

it('reads only authorized, unambiguous shared quota', async () => {
  const readRoute = async () => ({ ...route, deviceId: 'share:grant', providerId: 'xd' });
  const resetsAt = Date.now() + 60_000;
  const quota = { group: false, partial: false, accounts: [{
    state: 'ready' as const, updatedAt: Date.now(),
    balance: { remaining: 70, total: 100, currency: 'USD', resetsAt, pools: [] },
    windows: [],
  }] };
  const oldQuota = { ...quota, accounts: [{ ...quota.accounts[0], updatedAt: Date.now() - 181_000 }] };
  const readShare = vi.fn()
    .mockResolvedValueOnce({ capabilities: { quota: true }, status: { quota: 'ready' }, quota })
    .mockResolvedValueOnce({ capabilities: { quota: false }, status: { quota: 'disabled' }, quota })
    .mockResolvedValueOnce({ capabilities: { quota: true }, status: { quota: 'ready' }, quota: { ...quota, group: true } })
    .mockResolvedValueOnce({ capabilities: { quota: true }, status: { quota: 'ready' }, quota })
    .mockResolvedValueOnce({ capabilities: { quota: true }, status: { quota: 'ready' }, quota: oldQuota });
  const shareAccessEpoch = vi.fn().mockReturnValue(0);
  const deps = ports({ readRoute, readShare, shareAccessEpoch });
  expect(await readSessionQuota('task', deps, () => undefined))
    .toMatchObject({ source: 'shared', status: 'available', balance: { remaining: 70, resetsAt } });
  expect(await readSessionQuota('task', deps, () => undefined)).toEqual({ status: 'unavailable' });
  expect(await readSessionQuota('task', deps, () => undefined)).toEqual({ status: 'unavailable' });
  shareAccessEpoch.mockReturnValueOnce(0).mockReturnValueOnce(1);
  expect(await readSessionQuota('task', deps, () => undefined)).toEqual({ status: 'unavailable' });
  expect(await readSessionQuota('task', deps, () => undefined))
    .toMatchObject({ source: 'shared', status: 'stale', balance: { remaining: 70 } });
  expect(readShare).toHaveBeenCalledWith('grant');
  expect(deps.readLocal).not.toHaveBeenCalled();
  expect(deps.readRemote).not.toHaveBeenCalled();
});

it('does not read anonymous share windows for an account- or model-bound task', async () => {
  const readRoute = async () => ({ ...route, providerId: 'openai', deviceId: 'share:grant', modelId: 'codex-spark' });
  const readShare = vi.fn(async () => ({
    capabilities: { quota: true, usage: false }, status: { quota: 'ready' as const, usage: 'not-requested' as const },
    version: 1 as const, usage: null, quota: { group: false, partial: false, accounts: [{
      state: 'ready' as const, updatedAt: Date.now(), balance: null,
      windows: [{ kind: 'week' as const, label: null, remainingPercent: 90, resetsAt: null, windowMinutes: 10080 }],
    }] },
  }));
  expect(await readSessionQuota('task', ports({ readRoute, readShare }), () => undefined))
    .toEqual({ status: 'unavailable' });
  expect(readShare).not.toHaveBeenCalled();
});

it('preserves Claude endpoint freshness across partial header events while keeping header-only accounts stale', async () => {
  const observedAt = Date.now() - 30_000;
  const reset5h = Math.floor((observedAt + 3_600_000) / 1000);
  const reset7d = Math.floor((observedAt + 86_400_000) / 1000);
  const endpoint = parseClaudeOAuthUsageResponse({
    five_hour: { utilization: 25, resets_at: reset5h },
    seven_day: { utilization: 40, resets_at: reset7d },
  }, observedAt)!;
  const merged = mergeClaudeSubscriptionUsageSnapshot(endpoint, parseClaudeSdkRateLimitInfo({
    status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: reset5h,
  }, observedAt + 15_000)!);

  const mergedResult = await readSessionQuota('task', ports({
    readLocal: async () => ({
      ...account,
      account: { ...account.account, usage: { claude: merged } },
    }),
  }), () => undefined);
  expect(mergedResult).toMatchObject({
    source: 'local',
    status: 'available',
    updatedAt: observedAt,
    windows: [
      { kind: 'five_hour', usedPercent: 25, updatedAt: observedAt },
      { kind: 'seven_day', usedPercent: 40, updatedAt: observedAt },
    ],
  });

  const headersOnly = parseClaudeSdkRateLimitInfo({
    status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: reset5h,
  }, observedAt + 15_000)!;
  const headerOnlyResult = await readSessionQuota('task', ports({
    readLocal: async () => ({
      ...account,
      account: { ...account.account, usage: { claude: headersOnly } },
    }),
  }), () => undefined);
  expect(headerOnlyResult).toMatchObject({
    source: 'local',
    status: 'stale',
    updatedAt: null,
    windows: [{ kind: 'five_hour', usedPercent: 30, updatedAt: null }],
  });
});
