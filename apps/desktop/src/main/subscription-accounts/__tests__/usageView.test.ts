import { describe, expect, it } from 'vitest';
import {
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
