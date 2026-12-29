import { describe, expect, it } from 'vitest';
import { projectProviderInfo, type ProviderInfoReading } from '../providerInfoSlot.js';
import type { MenubarSubscriptionInput, MenubarWindowInput } from '../../menubar/snapshot.js';

const now = 1_800_000_000_000;
const at = new Date(now).toISOString();
const window = (kind: MenubarWindowInput['kind'], windowMinutes: number, usedPercent: number, label?: string): MenubarWindowInput =>
  ({ kind, windowMinutes, usedPercent, label, resetsAtMs: now / 1000 + 3600 });
const source = (overrides: Partial<MenubarSubscriptionInput>): MenubarSubscriptionInput => ({
  kind: 'subscription', id: 'internal-fingerprint', providerId: 'openai', family: 'codex', logoSvg: 'private-svg',
  brand: 'Private brand', account: 'person@example.net', label: 'Private account name', plan: 'Pro',
  windows: [], credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: now / 1000 - 30,
  ...overrides,
});
const reading = (overrides: Partial<ProviderInfoReading>): ProviderInfoReading => ({
  connected: true, topology: 'local', accessKind: 'subscription', billingMode: 'subscription', ...overrides,
});

describe('provider-info cache projection', () => {
  it('selects the Codex model bucket and projects only the matching capacity', () => {
    const quota = source({
      windows: [window('week', 10080, 20)],
      codexBuckets: { codex: {}, spark: { limitName: 'Spark', updatedAtMs: now / 1000 - 15, windows: [window('session', 300, 42)] } },
      capacity: [{ poolKey: '5h', windowMinutes: 300, status: 'ready', fullUsd: 50, fullTokens: null,
        remainingUsd: 29, remainingTokens: null, currentWindowUsd: 21, currentWindowTokens: 1,
        remainingPercent: 58, cacheReadRatio: null, sampleCount: 3, observedDeltaPercent: 42,
        requiredDeltaPercent: 10, updatedAtMs: now }],
    });
    const out = projectProviderInfo({ providerId: 'openai', modelId: 'codex-spark' }, reading({ source: quota }), at);
    expect(out).toMatchObject({ providerId: 'openai', plan: { label: 'Pro', type: 'pro', tier: null },
      quota: { status: 'available', updatedAt: now - 15000, windows: [{ windowMinutes: 300, usedPercent: 42,
        remainingPercent: 58, resetsAt: now + 3600000, updatedAt: now - 15000, capacity: { status: 'ready', fullUsd: 50, remainingUsd: 29 } }] } });
    expect(out.quota?.windows).toHaveLength(1);
    expect(projectProviderInfo({ providerId: 'openai', modelId: 'ordinary' }, reading({ source: quota }), at).quota)
      .toMatchObject({ status: 'available', updatedAt: now - 30000, windows: [{ updatedAt: now - 30000 }] });
  });

  it.each([now - 180_000, undefined])('does not relabel a Codex bucket with observation %s as fresh', updatedAtMs => {
    const quota = source({
      windows: [window('session', 300, 2)],
      codexBuckets: { codex: {}, spark: { limitName: 'Spark', updatedAtMs, windows: [window('session', 300, 42)] } },
    });
    expect(projectProviderInfo({ providerId: 'openai', modelId: 'codex-spark' }, reading({ source: quota }), at).quota)
      .toMatchObject({ status: 'stale', updatedAt: updatedAtMs ?? null, windows: [{ usedPercent: 42, updatedAt: updatedAtMs ?? null }] });
  });

  it('filters Claude scoped windows by model and drops identity-bearing strings', () => {
    const quota = source({ family: 'claude', plan: 'Jane Doe', capacityPlan: null,
      windows: [window('scoped', 10080, 20, 'Sonnet'), window('week', 10080, 40),
        window('scoped', 10080, 30, 'Opus'), window('session', 300, -10, 'https://private.example/path')] });
    const out = projectProviderInfo({ providerId: 'anthropic', modelId: 'claude-opus-5-5' }, reading({ source: quota }), at);
    expect(out.plan).toBeNull();
    expect(out.quota?.windows.map(w => [w.windowMinutes, w.usedPercent, w.scoped ?? false]))
      .toEqual([[300, 0, false], [10080, 40, false], [10080, 30, true]]);
    expect(JSON.stringify(out)).not.toMatch(/internal-fingerprint|person@example|Private|Jane Doe|https:|Sonnet/);
  });

  it.each(['zhipu', 'kimi', 'bailian-coding'] as const)('projects existing %s plan windows', family => {
    const out = projectProviderInfo({ providerId: family }, reading({ source: source({ family,
      windows: [window('week', 10080, 55)] }) }), at);
    expect(out.quota?.windows[0]).toMatchObject({ remainingPercent: 45 });
  });

  it('keeps cache misses, metered routes, and shared balances distinct', () => {
    expect(projectProviderInfo({ providerId: 'kimi' }, reading({}), at).quota)
      .toEqual({ status: 'unavailable', updatedAt: null, windows: [] });
    expect(projectProviderInfo({ providerId: 'byok' }, reading({ accessKind: 'api', billingMode: 'metered' }), at).quota)
      .toBeNull();
    expect(projectProviderInfo({ providerId: 'share:route' }, reading({ topology: 'shared', billingMode: 'quota',
      updatedAt: now, balances: [{ currency: 'CNY', remaining: 5, total: 20, resetsAt: now / 1000 + 60 }] }), at))
      .toMatchObject({ topology: 'shared', quota: { status: 'available',
        balances: [{ currency: 'CNY', remaining: 5, total: 20, resetsAt: now + 60000 }] } });
  });

  it('preserves balances, exact known cycle durations and unlimited state', () => {
    const balance = { currency: 'credits', remaining: 80, total: 100, resetsAt: now / 1000 + 90 };
    const step = source({ family: 'stepfun-plan', windows: [window('custom', 0, 20)],
      quotaFacts: { balances: [balance] } });
    expect(projectProviderInfo({ providerId: 'stepfun' }, reading({ source: step }), at).quota)
      .toMatchObject({ status: 'available', windows: [], balances: [{ ...balance, resetsAt: now + 90000 }] });
    const mimo = source({ family: 'mimo-token-plan', windows: [window('period', 0, 20)],
      quotaFacts: { windowMinutes: 43220, balances: [balance] } });
    expect(projectProviderInfo({ providerId: 'mimo' }, reading({ source: mimo }), at).quota)
      .toMatchObject({ status: 'available', windows: [{ windowMinutes: 43220 }], balances: [{ remaining: 80 }] });
    const copilot = source({ family: 'copilot', windows: [], quotaFacts: { unlimited: true } });
    expect(projectProviderInfo({ providerId: 'copilot' }, reading({ source: copilot }), at).quota?.status)
      .toBe('unlimited');
  });

  it('expires cached unlimited and balance-only quota at their deadlines', () => {
    const quota = (quotaFacts: MenubarSubscriptionInput['quotaFacts'], nowMs: number) => projectProviderInfo(
      { providerId: 'copilot' }, reading({ source: source({ family: 'copilot', quotaFacts }) }), new Date(nowMs).toISOString(),
    ).quota;
    const unlimited = { unlimited: true, unlimitedResetsAtMs: now };
    expect(quota(unlimited, now - 1)?.status).toBe('unlimited');
    expect(quota(unlimited, now)?.status).toBe('stale');
    const balance = { currency: 'credits', remaining: 0, total: 5, resetsAt: now / 1000 + 60, expiresAt: now };
    const later = { currency: 'premiumRequests', remaining: 2, total: null, resetsAt: now / 1000 + 30 };
    const facts = { balances: [balance, later] };
    expect(quota(facts, now - 1)?.balances).toMatchObject([{ resetsAt: now + 60_000 }, { resetsAt: now + 30_000 }]);
    expect(quota({ balances: [{ ...balance, resetsAt: null }] }, now - 1)?.balances).toMatchObject([{ resetsAt: null }]);
    expect(quota(facts, now)).toMatchObject({ status: 'available', windows: [],
      balances: [{ currency: later.currency, remaining: 2, total: null, resetsAt: now + 30_000 }] });
    expect(quota(facts, now + 30_000)).toEqual({ status: 'stale', updatedAt: now - 30_000, windows: [] });
  });

  it('uses ACP model matching without publishing raw plugin labels', () => {
    const out = projectProviderInfo({ providerId: 'acp-plugin:engine', modelId: 'target' }, reading({
      source: source({ family: 'plugin', windows: [
        { ...window('scoped', 300, 75, 'Private One'), models: ['other'] },
        { ...window('scoped', 300, 25, 'Private Two'), models: ['target'] },
      ] }),
    }), at);
    expect(out.quota?.windows.map(w => [w.usedPercent, w.label])).toEqual([[25, null]]);
  });

  it('filters shared ACP plugin windows by group label when all window model lists are empty', () => {
    const out = projectProviderInfo({ providerId: 'acp-plugin:antigravity:agy', modelId: 'gemini-4-neon' }, reading({
      topology: 'shared',
      source: source({ family: 'shared', windows: [
        { ...window('session', 300, 12, 'Gemini models · 5h'), models: [] },
        { ...window('week', 10080, 95, 'Claude and GPT models · weekly'), models: [] },
        { ...window('session', 300, 100, 'Unused'), models: [] },
      ] }),
    }), at);
    expect(out.quota?.windows.map(w => [w.windowMinutes, w.usedPercent, w.label])).toEqual([[300, 12, null]]);
  });
});
