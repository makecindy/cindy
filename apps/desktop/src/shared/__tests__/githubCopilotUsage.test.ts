import { describe, expect, it } from 'vitest';
import { providerPresetOAuth, type Provider } from '@cindy/model-providers';

import {
  GITHUB_COPILOT_USAGE_ENDPOINT,
  formatGithubCopilotPlanLabel,
  githubCopilotUsageEndpoint,
  isGithubCopilotProvider,
  parseGithubCopilotUsage,
} from '../githubCopilotUsage';

const copilotOAuth = providerPresetOAuth('github-copilot')!;

function mkCopilotProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'copilot-work',
    name: 'GitHub Copilot',
    source: 'user',
    agents: ['claude-code', 'codex', 'pi'],
    auth: { method: 'oauth', oauth: copilotOAuth },
    routing: {
      'claude-code': { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
      codex: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
      pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
    },
    models: {},
    ...overrides,
  } as Provider;
}

describe('githubCopilotUsage', () => {
  it('claims all four official Copilot account roots and rejects proxies or custom paths', () => {
    for (const host of [
      'https://api.githubcopilot.com',
      'https://api.individual.githubcopilot.com',
      'https://api.business.githubcopilot.com/',
      'https://api.enterprise.githubcopilot.com',
    ]) {
      expect(githubCopilotUsageEndpoint(host)).toBe(GITHUB_COPILOT_USAGE_ENDPOINT);
    }

    for (const rejected of [
      'https://proxy.example.com',
      'https://api.business.githubcopilot.com/v1',
      'https://api.individual.githubcopilot.com/custom',
      'http://api.business.githubcopilot.com',
      'https://api.business.githubcopilot.com:8443',
      'https://api.business.githubcopilot.com?token=1',
      'https://user:pass@api.business.githubcopilot.com',
    ]) {
      expect(githubCopilotUsageEndpoint(rejected)).toBeNull();
    }

    expect(isGithubCopilotProvider(mkCopilotProvider())).toBe(true);
    expect(isGithubCopilotProvider(mkCopilotProvider({ auth: { method: 'apiKey' } }))).toBe(false);
    expect(
      isGithubCopilotProvider(
        mkCopilotProvider({
          auth: { method: 'oauth', oauth: providerPresetOAuth('openrouter')! },
        }),
      ),
    ).toBe(false);
  });

  it('parses legacy Business quota_snapshots with finite Premium Requests and unlimited Included buckets', () => {
    const resetIso = '2026-12-01T00:00:00.000Z';
    const snapshot = parseGithubCopilotUsage(
      {
        login: 'octocat',
        copilot_plan: 'business',
        quota_reset_date: '2026-12-01',
        quota_reset_date_utc: resetIso,
        quota_snapshots: {
          chat: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true },
          completions: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true },
          premium_interactions: {
            entitlement: 300,
            remaining: 246,
            percent_remaining: 82,
            unlimited: false,
            overage_permitted: true,
            overage_count: 4,
          },
        },
      },
      1_700_000_000_000,
    );

    expect(snapshot).toEqual({
      kind: 'github-copilot-quota',
      planLabel: 'Business',
      planScope: 'organization',
      tokenBasedBilling: false,
      resetsAt: Date.parse(resetIso),
      windows: [
        {
          id: 'premium_interactions',
          unit: 'requests',
          usedPercent: 18,
          remaining: 246,
          entitlement: 300,
          overagePermitted: true,
          overageCount: 4,
          resetsAt: Date.parse(resetIso),
        },
      ],
      pooledQuota: null,
      included: ['chat', 'completions'],
      fetchedAt: 1_700_000_000_000,
    });
  });

  it('distinguishes token_based_billing AI Credits, per-bucket resets, omitted remaining counts, and Free TBB zero-entitlement buckets', () => {
    const accountResetIso = '2026-12-01T00:00:00.000Z';
    const bucketResetSec = 1_796_256_000;
    const businessCredits = parseGithubCopilotUsage(
      {
        copilot_plan: 'business',
        token_based_billing: true,
        quota_reset_date_utc: accountResetIso,
        quota_snapshots: {
          chat: { entitlement: '0', percent_remaining: 100, unlimited: true, has_quota: false },
          completions: { entitlement: '0', percent_remaining: 100, unlimited: true, has_quota: false },
          premium_interactions: {
            entitlement: '1900',
            quota_remaining: 1500,
            percent_remaining: 78.9,
            unlimited: false,
            overage_permitted: true,
            overage_count: 12,
            quota_reset_at: bucketResetSec,
          },
        },
      },
      100,
    );

    expect(businessCredits).toEqual({
      kind: 'github-copilot-quota',
      planLabel: 'Business',
      planScope: 'organization',
      tokenBasedBilling: true,
      resetsAt: Date.parse(accountResetIso),
      windows: [
        {
          id: 'premium_interactions',
          unit: 'ai-credits',
          usedPercent: 21.1,
          remaining: 1500,
          entitlement: 1900,
          overagePermitted: true,
          overageCount: 12,
          resetsAt: bucketResetSec * 1000,
        },
      ],
      pooledQuota: null,
      included: ['chat', 'completions'],
      fetchedAt: 100,
    });

    // When upstream omits remaining/quota_remaining, never extrapolate counts from entitlement * percent_remaining.
    const percentOnly = parseGithubCopilotUsage(
      {
        copilot_plan: 'individual',
        quota_snapshots: {
          premium_interactions: {
            token_based_billing: true,
            entitlement: '1000',
            percent_remaining: 82,
            unlimited: false,
          },
        },
      },
      101,
    );
    expect(percentOnly).toMatchObject({
      planLabel: 'Pro',
      planScope: 'individual',
      tokenBasedBilling: true,
      windows: [
        {
          id: 'premium_interactions',
          unit: 'ai-credits',
          usedPercent: 18,
          remaining: null,
          entitlement: 1000,
        },
      ],
    });

    // Free TBB: even when upstream sets token_based_billing:true on every bucket and quota_reset_at:0,
    // chat is AI Credits, completions stay request/completion-based, quota_reset_at:0 falls back to
    // quota_reset_date_utc, and entitlement=0 premium_interactions is skipped (never 0% remaining).
    const freeTbb = parseGithubCopilotUsage(
      {
        access_type_sku: 'free_limited_copilot',
        copilot_plan: 'individual',
        token_based_billing: true,
        quota_reset_date_utc: accountResetIso,
        quota_snapshots: {
          chat: { entitlement: 200, remaining: 200, quota_remaining: 200, percent_remaining: 100, unlimited: false, has_quota: true, quota_reset_at: 0, token_based_billing: true },
          completions: { entitlement: 2000, remaining: 2000, quota_remaining: 2000, percent_remaining: 100, unlimited: false, has_quota: true, quota_reset_at: 0, token_based_billing: true },
          premium_interactions: { entitlement: 0, remaining: 0, quota_remaining: 0, percent_remaining: 0, unlimited: false, has_quota: false, quota_reset_at: 0, token_based_billing: true },
        },
      },
      102,
    );
    expect(freeTbb).toEqual({
      kind: 'github-copilot-quota',
      planLabel: 'Free',
      planScope: 'individual',
      tokenBasedBilling: true,
      resetsAt: Date.parse(accountResetIso),
      windows: [
        {
          id: 'chat',
          unit: 'ai-credits',
          usedPercent: 0,
          remaining: 200,
          entitlement: 200,
          overagePermitted: false,
          overageCount: 0,
          resetsAt: Date.parse(accountResetIso),
        },
        {
          id: 'completions',
          unit: 'requests',
          usedPercent: 0,
          remaining: 2000,
          entitlement: 2000,
          overagePermitted: false,
          overageCount: 0,
          resetsAt: Date.parse(accountResetIso),
        },
      ],
      pooledQuota: null,
      included: [],
      fetchedAt: 102,
    });

    // Business seat quota with quota_reset_at:0 falls back to quota_reset_date_utc.
    const businessSeatQuota = parseGithubCopilotUsage(
      {
        access_type_sku: 'copilot_for_business_seat_quota',
        copilot_plan: 'business',
        token_based_billing: true,
        quota_reset_date_utc: accountResetIso,
        quota_snapshots: {
          chat: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true, quota_reset_at: 0, token_based_billing: true },
          completions: { entitlement: 0, remaining: 0, percent_remaining: 100, unlimited: true, quota_reset_at: 0, token_based_billing: true },
          premium_interactions: {
            entitlement: 197500,
            remaining: 182428,
            quota_remaining: 182428,
            credits_used: 15072,
            percent_remaining: 92.3,
            unlimited: false,
            has_quota: true,
            overage_permitted: true,
            overage_count: 0,
            quota_reset_at: 0,
            token_based_billing: true,
          },
        },
      },
      103,
    );
    expect(businessSeatQuota).toMatchObject({
      planLabel: 'Business',
      planScope: 'organization',
      tokenBasedBilling: true,
      resetsAt: Date.parse(accountResetIso),
      pooledQuota: null,
      included: ['chat', 'completions'],
      windows: [
        {
          id: 'premium_interactions',
          unit: 'ai-credits',
          usedPercent: 7.7,
          remaining: 182428,
          entitlement: 197500,
          resetsAt: Date.parse(accountResetIso),
        },
      ],
    });
  });

  it('models Business/Enterprise organization shared pools and skips zero-entitlement buckets without fabricating 0%', () => {
    const resetIso = '2026-12-01T00:00:00.000Z';

    // Org shared pool without personal budget (TBB sets has_quota:false alongside percent_remaining:100).
    const pooledNormal = parseGithubCopilotUsage(
      {
        access_type_sku: 'copilot_enterprise_seat_multi_quota',
        copilot_plan: 'enterprise',
        token_based_billing: true,
        quota_reset_date_utc: resetIso,
        quota_snapshots: {
          chat: { entitlement: '0', percent_remaining: 100, unlimited: true, has_quota: false },
          completions: { entitlement: '0', percent_remaining: 100, unlimited: true, has_quota: false },
          premium_interactions: {
            entitlement: '0',
            percent_remaining: 100,
            unlimited: true,
            has_quota: false,
            overage_permitted: false,
            overage_count: 0,
          },
        },
      },
      10,
    );
    expect(pooledNormal).toEqual({
      kind: 'github-copilot-quota',
      planLabel: 'Enterprise',
      planScope: 'organization',
      tokenBasedBilling: true,
      resetsAt: Date.parse(resetIso),
      windows: [],
      pooledQuota: {
        unit: 'ai-credits',
        creditsUsed: null,
        depleted: false,
        resetsAt: Date.parse(resetIso),
      },
      included: ['chat', 'completions'],
      fetchedAt: 10,
    });

    // Org shared pool reporting aggregate credits_used with no denominator.
    const pooledWithCreditsUsed = parseGithubCopilotUsage(
      {
        copilot_plan: 'business',
        token_based_billing: true,
        quota_reset_date_utc: resetIso,
        quota_snapshots: {
          premium_interactions: {
            entitlement: '0',
            percent_remaining: 100,
            unlimited: true,
            has_quota: true,
            credits_used: 206141,
          },
        },
      },
      11,
    );
    expect(pooledWithCreditsUsed.windows).toEqual([]);
    expect(pooledWithCreditsUsed.pooledQuota).toEqual({
      unit: 'ai-credits',
      creditsUsed: 206141,
      depleted: false,
      resetsAt: Date.parse(resetIso),
    });

    // Org shared pool exhausted: depleted=true only when has_quota=false, percent_remaining<=0, and overage not permitted.
    const pooledDepleted = parseGithubCopilotUsage(
      {
        copilot_plan: 'enterprise',
        token_based_billing: true,
        quota_reset_date_utc: resetIso,
        quota_snapshots: {
          premium_interactions: {
            entitlement: '0',
            percent_remaining: 0,
            unlimited: true,
            has_quota: false,
            overage_permitted: false,
          },
        },
      },
      12,
    );
    expect(pooledDepleted.windows).toEqual([]);
    expect(pooledDepleted.pooledQuota?.depleted).toBe(true);

    const pooledOverageAllowed = parseGithubCopilotUsage(
      {
        copilot_plan: 'enterprise',
        token_based_billing: true,
        quota_snapshots: {
          premium_interactions: {
            entitlement: '0',
            percent_remaining: 0,
            unlimited: true,
            has_quota: false,
            overage_permitted: true,
          },
        },
      },
      13,
    );
    expect(pooledOverageAllowed.pooledQuota?.depleted).toBe(false);

    // Zero-entitlement non-unlimited bucket is skipped instead of claiming 0% remaining.
    const zeroEntitlementOrg = parseGithubCopilotUsage(
      {
        copilot_plan: 'enterprise',
        quota_reset_date: '2026-12-01',
        quota_snapshots: {
          premium_interactions: {
            entitlement: 0,
            remaining: 0,
            percent_remaining: 100,
            unlimited: false,
          },
        },
      },
      14,
    );
    expect(zeroEntitlementOrg).toMatchObject({
      planLabel: 'Enterprise',
      planScope: 'organization',
      windows: [],
      pooledQuota: null,
      resetsAt: Date.parse('2026-12-01'),
    });
  });

  it('retains Free limited_user_quotas fallback and plan label formatting', () => {
    const freeTier = parseGithubCopilotUsage(
      {
        copilot_plan: 'individual',
        access_type_sku: 'free_limited_copilot',
        limited_user_quotas: { chat: 35, completions: 1500 },
        monthly_quotas: { chat: 50, completions: 2000 },
        limited_user_reset_date: '2026-12-15T00:00:00Z',
      },
      20,
    );
    expect(freeTier).toEqual({
      kind: 'github-copilot-quota',
      planLabel: 'Free',
      planScope: 'individual',
      tokenBasedBilling: false,
      resetsAt: Date.parse('2026-12-15T00:00:00Z'),
      windows: [
        {
          id: 'chat',
          unit: 'requests',
          usedPercent: 30,
          remaining: 35,
          entitlement: 50,
          overagePermitted: false,
          overageCount: 0,
          resetsAt: Date.parse('2026-12-15T00:00:00Z'),
        },
        {
          id: 'completions',
          unit: 'requests',
          usedPercent: 25,
          remaining: 1500,
          entitlement: 2000,
          overagePermitted: false,
          overageCount: 0,
          resetsAt: Date.parse('2026-12-15T00:00:00Z'),
        },
      ],
      pooledQuota: null,
      included: [],
      fetchedAt: 20,
    });

    expect(formatGithubCopilotPlanLabel('individual')).toBe('Pro');
    expect(formatGithubCopilotPlanLabel('individual_pro')).toBe('Pro+');
    expect(formatGithubCopilotPlanLabel('individual_edu')).toBe('Education');

    const emptySnapshotsFree = parseGithubCopilotUsage(
      {
        copilot_plan: 'individual',
        quota_snapshots: {},
        limited_user_quotas: { chat: 25 },
        monthly_quotas: { chat: 50 },
      },
      30,
    );
    expect(emptySnapshotsFree).toMatchObject({
      planLabel: 'Free',
      windows: [{ id: 'chat', unit: 'requests', usedPercent: 50, remaining: 25, entitlement: 50 }],
    });
  });

  it.each([
    null,
    [],
    {},
    { message: 'Bad credentials' },
    { copilot_plan: 'business', quota_snapshots: [] },
    { copilot_plan: 'individual', quota_snapshots: { premium_interactions: { unlimited: false } } },
    { limited_user_quotas: { chat: 10 }, monthly_quotas: { chat: 0 } },
  ])('rejects malformed payloads (%j)', (payload) => {
    expect(() => parseGithubCopilotUsage(payload, 1)).toThrow(/invalid GitHub Copilot/);
  });
});
