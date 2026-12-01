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

  it('parses Business quota_snapshots with finite Premium Requests and unlimited Included buckets', () => {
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
      windows: [
        {
          id: 'premium_interactions',
          usedPercent: 18,
          remaining: 246,
          entitlement: 300,
          overagePermitted: true,
          overageCount: 4,
          resetsAt: Date.parse(resetIso),
        },
      ],
      included: ['chat', 'completions'],
      fetchedAt: 1_700_000_000_000,
    });
  });

  it('treats zero-entitlement non-unlimited buckets as 100% used and supports Free limited_user_quotas', () => {
    const disabledPremium = parseGithubCopilotUsage(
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
      10,
    );
    expect(disabledPremium.planLabel).toBe('Enterprise');
    expect(disabledPremium.windows[0]).toMatchObject({
      id: 'premium_interactions',
      usedPercent: 100,
      remaining: 0,
      entitlement: 0,
    });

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
      windows: [
        {
          id: 'chat',
          usedPercent: 30,
          remaining: 35,
          entitlement: 50,
          overagePermitted: false,
          overageCount: 0,
          resetsAt: Date.parse('2026-12-15T00:00:00Z'),
        },
        {
          id: 'completions',
          usedPercent: 25,
          remaining: 1500,
          entitlement: 2000,
          overagePermitted: false,
          overageCount: 0,
          resetsAt: Date.parse('2026-12-15T00:00:00Z'),
        },
      ],
      included: [],
      fetchedAt: 20,
    });

    expect(formatGithubCopilotPlanLabel('individual')).toBe('Pro');
    expect(formatGithubCopilotPlanLabel('individual_pro')).toBe('Pro+');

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
      windows: [{ id: 'chat', usedPercent: 50, remaining: 25, entitlement: 50 }],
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
