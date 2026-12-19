import { describe, expect, it } from 'vitest';
import {
  mergeClaudeSubscriptionUsageDuringRead,
  mergeClaudeSubscriptionUsageSnapshot,
  parseClaudeOAuthUsageResponse,
  parseClaudeSdkRateLimitInfo,
  type ClaudeSubscriptionUsageSnapshot,
} from '../../../shared/claudeSubscriptionUsage.js';
import { SUBSCRIPTION_USAGE_TTL_MS, subscriptionUsageView } from '../usageView.js';

const T1 = 1_800_000_000_000;
const RESET_5H = T1 / 1000 + 3600;
const RESET_7D = T1 / 1000 + 86_400;

function projectClaude(claude: ClaudeSubscriptionUsageSnapshot, now: number) {
  return subscriptionUsageView({
    providerId: 'anthropic',
    provider: 'anthropic',
    accountId: 'managed-1',
    authenticated: true,
    usage: { claude },
  }, now);
}

describe('subscriptionUsageView per-window Claude observation timestamps', () => {
  it('stays available with original T1 timestamps after partial unified-headers within TTL and turns stale once TTL expires', () => {
    const endpoint = parseClaudeOAuthUsageResponse({
      limits: [
        { kind: 'session', percent: 25, resets_at: RESET_5H },
        { kind: 'weekly_all', percent: 40, resets_at: RESET_7D },
        { kind: 'weekly_scoped', percent: 60, resets_at: RESET_7D, scope: { model: { display_name: 'Sonnet' } } },
      ],
    }, T1)!;
    const afterFirstHeader = mergeClaudeSubscriptionUsageSnapshot(endpoint, parseClaudeSdkRateLimitInfo({
      status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: RESET_5H,
    }, T1 + 30_000)!);

    const withinTtl = projectClaude(afterFirstHeader, T1 + 60_000);
    expect(withinTtl).toMatchObject({
      usageStatus: 'available',
      updatedAt: T1,
      windows: [
        { id: 'five_hour', usedPercent: 25, updatedAt: T1 },
        { id: 'seven_day', usedPercent: 40, updatedAt: T1 },
        { id: 'weekly:Sonnet', usedPercent: 60, updatedAt: T1 },
      ],
    });

    const afterLateHeader = mergeClaudeSubscriptionUsageSnapshot(afterFirstHeader, parseClaudeSdkRateLimitInfo({
      status: 'allowed', rateLimitType: 'five_hour', utilization: 0.35, resetsAt: RESET_5H,
    }, T1 + SUBSCRIPTION_USAGE_TTL_MS - 1_000)!);

    const expired = projectClaude(afterLateHeader, T1 + SUBSCRIPTION_USAGE_TTL_MS);
    expect(expired).toMatchObject({
      usageStatus: 'stale',
      updatedAt: T1,
      windows: [
        { id: 'five_hour', usedPercent: 25, updatedAt: T1 },
        { id: 'seven_day', usedPercent: 40, updatedAt: T1 },
        { id: 'weekly:Sonnet', usedPercent: 60, updatedAt: T1 },
      ],
    });
  });

  it('keeps pure unified-headers snapshots stale with null timestamps', () => {
    const headersOnly = parseClaudeSdkRateLimitInfo({
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAt: RESET_5H,
      unifiedWindows: {
        five_hour: { utilization: 0.2, resetsAt: RESET_5H },
        seven_day: { utilization: 0.5, resetsAt: RESET_7D },
      },
    }, T1)!;

    const view = projectClaude(headersOnly, T1 + 1_000);
    expect(view).toMatchObject({
      usageStatus: 'stale',
      updatedAt: null,
      windows: [
        { id: 'five_hour', usedPercent: 20, updatedAt: null },
        { id: 'seven_day', usedPercent: 50, updatedAt: null },
      ],
    });
  });

  it('marks mixed oauth-endpoint and header-only windows stale without fabricating header timestamps', () => {
    const endpoint = parseClaudeOAuthUsageResponse({
      five_hour: { utilization: 25, resets_at: RESET_5H },
    }, T1)!;
    const withHeaderSevenDay = mergeClaudeSubscriptionUsageSnapshot(endpoint, parseClaudeSdkRateLimitInfo({
      status: 'allowed', rateLimitType: 'seven_day', utilization: 0.5, resetsAt: RESET_7D,
    }, T1 + 20_000)!);

    const mixedView = projectClaude(withHeaderSevenDay, T1 + 30_000);
    expect(mixedView).toMatchObject({
      usageStatus: 'stale',
      updatedAt: T1,
      windows: [
        { id: 'five_hour', usedPercent: 25, updatedAt: T1 },
        { id: 'seven_day', usedPercent: 50, updatedAt: null },
      ],
    });

    const fullEndpoint = parseClaudeOAuthUsageResponse({
      five_hour: { utilization: 25, resets_at: RESET_5H },
      seven_day: { utilization: 40, resets_at: RESET_7D },
    }, T1)!;
    const exhausted = mergeClaudeSubscriptionUsageSnapshot(fullEndpoint, parseClaudeSdkRateLimitInfo({
      status: 'allowed', rateLimitType: 'five_hour', utilization: 1, resetsAt: RESET_5H,
    }, T1 + 20_000)!);
    expect(projectClaude(exhausted, T1 + 30_000)).toMatchObject({
      usageStatus: 'stale',
      updatedAt: T1,
      windows: [
        { id: 'five_hour', usedPercent: 100, updatedAt: null },
        { id: 'seven_day', usedPercent: 40, updatedAt: T1 },
      ],
    });
  });

  it('fails closed on event-owned windows, legacy header-merged windows, and untrusted header timestamps', () => {
    const eventOwned: ClaudeSubscriptionUsageSnapshot = {
      source: 'unified-headers',
      updatedAt: T1 + 10_000,
      fiveHour: { utilization: 25, resetsAt: RESET_5H, utilizationSource: 'unified-headers', updatedAt: T1 },
      sevenDay: { utilization: 40, resetsAt: RESET_7D, utilizationSource: 'unified-headers', updatedAt: T1 },
    };
    expect(projectClaude(eventOwned, T1 + 15_000)).toMatchObject({
      usageStatus: 'stale',
      updatedAt: null,
      windows: [
        { id: 'five_hour', updatedAt: null },
        { id: 'seven_day', updatedAt: null },
      ],
    });

    const legacyMerged: ClaudeSubscriptionUsageSnapshot = {
      source: 'unified-headers',
      updatedAt: T1 + 10_000,
      fiveHour: { utilization: 25, resetsAt: RESET_5H, utilizationSource: 'oauth-endpoint' },
    };
    expect(projectClaude(legacyMerged, T1 + 15_000)).toMatchObject({
      usageStatus: 'stale',
      updatedAt: null,
      windows: [{ id: 'five_hour', updatedAt: null }],
    });

    const unattributedHeaderTimestamp: ClaudeSubscriptionUsageSnapshot = {
      source: 'unified-headers',
      updatedAt: T1 + 10_000,
      fiveHour: { utilization: 25, resetsAt: RESET_5H, updatedAt: T1 + 10_000 },
    };
    expect(projectClaude(unattributedHeaderTimestamp, T1 + 15_000)).toMatchObject({
      usageStatus: 'stale',
      updatedAt: null,
      windows: [{ id: 'five_hour', updatedAt: null }],
    });

    const legacyEndpoint: ClaudeSubscriptionUsageSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: T1,
      fiveHour: { utilization: 25, resetsAt: RESET_5H },
    };
    expect(projectClaude(legacyEndpoint, T1 + 30_000)).toMatchObject({
      usageStatus: 'available',
      updatedAt: T1,
      windows: [{ id: 'five_hour', updatedAt: T1 }],
    });
  });
});

describe('Claude quota reads with partially overlapping SDK events', () => {
  const readAt = RESET_5H * 1000 + 60_000;
  const weekly = (at: number) => parseClaudeSdkRateLimitInfo({
    status: 'allowed', rateLimitType: 'seven_day', utilization: 0.41, resetsAt: RESET_7D,
  }, at)!;
  const read = parseClaudeOAuthUsageResponse({
    five_hour: { utilization: 0, resets_at: null },
    seven_day: { utilization: 41, resets_at: RESET_7D },
  }, readAt)!;

  it.each([
    ['no concurrent event', RESET_5H, false],
    ['expired window', RESET_5H, true],
    ['unexpired window', RESET_5H + 3600, true],
    ['window without a reset', null, true],
  ] as const)('keeps a fresh five-hour read on weekly-only events after restart (%s)', (_, resetsAt, concurrent) => {
    const cached = parseClaudeOAuthUsageResponse({
      five_hour: { utilization: 80, resets_at: resetsAt },
      seven_day: { utilization: 40, resets_at: RESET_7D },
    }, T1)!;
    const before = mergeClaudeSubscriptionUsageSnapshot(cached, weekly(readAt - 5_000));
    const latest = concurrent ? mergeClaudeSubscriptionUsageSnapshot(before, weekly(readAt - 2_000)) : before;
    const merged = mergeClaudeSubscriptionUsageDuringRead(before, read, latest);
    expect(merged.fiveHour).toMatchObject({ utilization: 0, resetsAt: null });
    for (const snapshot of [merged, JSON.parse(JSON.stringify(merged))]) {
      expect(projectClaude(snapshot, readAt + 60_000)).toMatchObject({
        usageStatus: 'available', updatedAt: readAt,
        windows: [
          { id: 'five_hour', usedPercent: 0, resetsAt: null, updatedAt: readAt },
          { id: 'seven_day', usedPercent: 41, resetsAt: RESET_7D, updatedAt: readAt },
        ],
      });
    }
  });

  it.each(['oauth-endpoint', 'unified-headers'] as const)(
    'does not count normalization of a legacy %s window as a concurrent observation',
    source => {
      const before: ClaudeSubscriptionUsageSnapshot = {
        source, updatedAt: T1,
        fiveHour: { utilization: 30, resetsAt: null },
        sevenDay: { utilization: 40, resetsAt: RESET_7D },
      };
      const first = mergeClaudeSubscriptionUsageSnapshot(before, weekly(readAt - 3_000));
      const second = mergeClaudeSubscriptionUsageSnapshot(first, weekly(readAt - 2_000));
      for (const latest of [first, second]) {
        const merged = mergeClaudeSubscriptionUsageDuringRead(before, read, latest);
        expect(merged.fiveHour).toMatchObject({
          utilization: 0, utilizationSource: 'oauth-endpoint', resetsAt: null, updatedAt: readAt,
        });
        expect(projectClaude(merged, readAt + 10_000).usageStatus).toBe('available');
      }
    },
  );

  it.each(['five_hour', 'seven_day'] as const)('keeps the endpoint sample when %s headers retain the earlier endpoint value', (claim) => {
    const key = claim === 'five_hour' ? 'fiveHour' : 'sevenDay';
    const reset = RESET_7D;
    const before = parseClaudeOAuthUsageResponse({
      five_hour: { utilization: 80, resets_at: reset },
      seven_day: { utilization: 80, resets_at: reset },
    }, T1)!;
    const fresh = parseClaudeOAuthUsageResponse({
      five_hour: { utilization: 7, resets_at: null },
      seven_day: { utilization: 7, resets_at: null },
    }, readAt)!;
    const report = (at: number) => parseClaudeSdkRateLimitInfo({
      status: 'allowed', rateLimitType: claim, utilization: 0.31, resetsAt: reset,
    }, at)!;
    const first = mergeClaudeSubscriptionUsageSnapshot(before, report(readAt - 3_000));
    const second = mergeClaudeSubscriptionUsageSnapshot(first, report(readAt - 2_000));
    for (const latest of [first, second]) {
      expect(latest[key]).toMatchObject({ utilization: 80, utilizationSource: 'oauth-endpoint', updatedAt: T1 });
      const merged = mergeClaudeSubscriptionUsageDuringRead(before, fresh, latest);
      expect(merged[key]).toMatchObject({
        utilization: 7, utilizationSource: 'oauth-endpoint', resetsAt: null, updatedAt: readAt,
      });
      expect(projectClaude(merged, readAt + 10_000).usageStatus).toBe('available');
    }
  });

  it('retains a repeated live SDK limit even when its counters are unchanged', () => {
    const limit = (at: number) => parseClaudeSdkRateLimitInfo({
      status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt: RESET_5H + 3600,
    }, at)!;
    const before = mergeClaudeSubscriptionUsageSnapshot(weekly(readAt - 6_000), limit(readAt - 5_000));
    const latest = mergeClaudeSubscriptionUsageSnapshot(before, limit(readAt - 2_000));
    const merged = mergeClaudeSubscriptionUsageDuringRead(before, read, latest);
    expect(merged.fiveHour).toMatchObject({ utilization: 100, resetsAt: RESET_5H + 3600 });
    expect(merged.rateLimitStatus).toBe('rejected');
  });
});
