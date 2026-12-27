import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../shared/claudeSubscriptionUsage';
import type { ProviderGroupMember } from '../../../shared/providerGroup';
import { pickRouteMember } from '../scheduler';
import {
  createProviderGroupUsageReader, providerGroupUsageSnapshot, providerGroupUsageState,
  providerGroupCodexUsageSnapshot, providerGroupMemberUsageState,
  providerGroupCodexUsageFromReads, providerGroupRebalanceTarget,
  PROVIDER_GROUP_USAGE_MAX_AGE_MS, PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS,
  providerGroupShareQuotaFromInsights, providerGroupShareQuotaSnapshot,
  providerGroupClaudeQuotaSnapshotFresh,
  quotaWindowsScheduleState,
} from '../usage';

const NOW = 1_000_000;
const DAY = 86_400_000;
const snapshot = (fiveHour = 20, sevenDay = 40): ClaudeSubscriptionUsageSnapshot => ({
  updatedAt: NOW,
  fiveHour: { utilization: fiveHour, resetsAt: (NOW + 3_600_000) / 1000 },
  sevenDay: { utilization: sevenDay, resetsAt: (NOW + DAY) / 1000 },
});
const urgencyOneDayLeft = (used: number) => expect.closeTo((100 - used) * 0.07);

describe('OpenAI group quota snapshots', () => {
  const bucket = (usedPercent: number, minutes = 300, resetsAt = 3_000) => ({
    updatedAt: NOW, primary: { usedPercent, windowMinutes: minutes, resetsAt },
    secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: (NOW + DAY) / 1000 },
  });
  const state = (raw: unknown, model = 'gpt-5.3-codex', agentKind = 'codex') =>
    providerGroupMemberUsageState({ codexUsage: providerGroupCodexUsageSnapshot(raw) }, model, NOW, agentKind);

  it('uses only the selected model bucket, and only WHAM for bridge/Pi', () => {
    const raw = { appServerBuckets: {
      codex: bucket(20), spark: { ...bucket(100), limitName: 'GPT-5.3-Codex-Spark' },
    }, webSnapshot: bucket(100) };
    expect(state(raw)).toMatchObject({ limited: false, urgency: urgencyOneDayLeft(20) });
    expect(state(raw, 'gpt-5.3-codex-spark')).toMatchObject({ limited: true, resetAtMs: 3_000_000 });
    expect(state(raw, 'gpt-5.3-codex', 'pi').limited).toBe(true);
    expect(state(raw, 'chatgpt/gpt-5.3-codex', 'claude-code').limited).toBe(true);
    expect(state({ appServerBuckets: raw.appServerBuckets }, 'gpt-5.3-codex', 'pi'))
      .toMatchObject({ limited: false, urgency: null });
    expect(state({ appServerBuckets: { spark: raw.appServerBuckets.spark } }))
      .toMatchObject({ limited: false, urgency: null });
  });

  it.each([NOW - PROVIDER_GROUP_USAGE_MAX_AGE_MS - 1, NOW + 60_001, null])(
    'does not refresh a stale/undated model bucket from another bucket (%s)', (updatedAt) => {
      const raw = { appServerBuckets: { codex: bucket(5), spark: { ...bucket(100), updatedAt, limitName: 'GPT-5.3-Codex-Spark' } } };
      expect(state(raw, 'gpt-5.3-codex-spark')).toMatchObject({ limited: false, urgency: null });
    },
  );

  it('ranks by the weekly window, does not invent quota for expired/malformed ones, and supports single-window plans', () => {
    const weekly = (secondary: unknown) => state({ ...bucket(20), secondary });
    expect(weekly({ usedPercent: 100, windowMinutes: 10_080, resetsAt: NOW / 1000 }))
      .toMatchObject({ limited: false, urgency: null });
    expect(weekly({ usedPercent: '0', windowMinutes: 10_080, resetsAt: (NOW + DAY) / 1000 }))
      .toMatchObject({ limited: false, urgency: null });
    expect(state({ ...bucket(100), primary: { usedPercent: 100 } }))
      .toMatchObject({ limited: true, resetAtMs: null });
    expect(state(bucket(90))).toMatchObject({ limited: false, fiveHourTight: false, urgency: urgencyOneDayLeft(20) });
    expect(state(bucket(90, 300, (NOW + 3 * 3_600_000) / 1000)).fiveHourTight).toBe(true);
    expect(state({ ...bucket(100), primary: null })).toMatchObject({ limited: false, urgency: urgencyOneDayLeft(20) });
    expect(weekly(null)).toMatchObject({ limited: false, urgency: expect.closeTo(7.2) });
  });

  it('preserves legacy single-bucket/web snapshots while dropping identity and credit offers', () => {
    const raw = { ...bucket(35), accountId: 'private', resetOffer: { idempotencyKey: 'private' } };
    const parsed = providerGroupCodexUsageSnapshot(raw);
    expect(state(parsed)).toMatchObject({ limited: false, urgency: urgencyOneDayLeft(20) });
    expect(JSON.stringify(parsed)).not.toContain('private');
    const web = { ...bucket(65), secondary: { usedPercent: 50, windowMinutes: 10_080, resetsAt: (NOW + DAY) / 1000 } };
    expect(state({ ...web, source: 'openai-web' }, 'gpt-5', 'pi').urgency).toEqual(urgencyOneDayLeft(50));
  });

  it('uses freshly read native quotas without depending on an open task or refreshing stale WHAM data', () => {
    const stale = { ...bucket(100), updatedAt: NOW - PROVIDER_GROUP_USAGE_MAX_AGE_MS - 1 };
    const fresh = providerGroupCodexUsageFromReads({ appServerBuckets: { codex: stale }, webSnapshot: stale }, {
      rateLimits: { primary: { usedPercent: 25, windowMinutes: 300, resetsAt: 3_000 } },
      rateLimitsByLimitId: { codex: { primary: { usedPercent: 25, windowMinutes: 300, resetsAt: 3_000 } } },
    }, NOW);
    expect(state(fresh)).toMatchObject({ limited: false, urgency: expect.closeTo(6.75) });
    expect(state(fresh, 'gpt-5.3-codex', 'pi')).toMatchObject({ limited: false, urgency: null });
    expect(state(providerGroupCodexUsageFromReads(bucket(40), null, NOW)).urgency).toEqual(urgencyOneDayLeft(20));
  });

  it('selects the unused native account over a busy account with normalized weekly usage', () => {
    const weekly = (usedPercent: number, duration: object) => ({
      limitId: 'codex', primary: { usedPercent, resetsAt: (NOW + 6 * DAY) / 1000, ...duration },
    });
    const busy = providerGroupCodexUsageSnapshot({
      ...weekly(29, { windowMinutes: 10_080 }), updatedAt: NOW,
    });
    const idle = providerGroupCodexUsageFromReads(null, {
      rateLimits: weekly(0, { windowDurationMins: 10_080 }),
      rateLimitsByLimitId: { codex: weekly(0, { windowDurationMins: 10_080 }) },
    }, NOW);
    const members = [busy, idle].map((usage, index) => ({
      key: String(index), usable: true, paused: false, running: index === 0 ? 13 : 0,
      limit: 16, weight: 1, ...state(usage),
    }));
    expect(pickRouteMember(members, 'expiring').key).toBe('1');
    expect(idle?.appServerBuckets?.codex.primary?.windowMinutes).toBe(10_080);
  });

  it('recognizes native five-hour pressure and preserves explicit normalized durations', () => {
    const usage = providerGroupCodexUsageFromReads(null, {
      rateLimits: {
        primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: (NOW + 3 * 3_600_000) / 1000 },
        secondary: { usedPercent: 20, windowMinutes: 10_080, windowDurationMins: 60, resetsAt: (NOW + DAY) / 1000 },
      },
    }, NOW);
    expect(state(usage)).toMatchObject({ fiveHourTight: true, urgency: urgencyOneDayLeft(20) });
  });
});
const member = (kind: ProviderGroupMember['kind'], agentDeviceId: string | null, providerId = 'anthropic'): ProviderGroupMember => ({
  key: `${kind}:${agentDeviceId}:${providerId}`, kind, agentDeviceId, providerId, paused: false, limit: 4, weight: 1,
});
const REMOTE = member('device', 'mini');

afterEach(() => vi.useRealTimers());

describe('provider group quota eligibility', () => {
  it.each([[100, 10], [10, 100]])('excludes exhausted windows before comparing usage (%s, %s)', (fiveHour, sevenDay) => {
    expect(providerGroupUsageState(snapshot(fiveHour, sevenDay), 'opus', NOW).limited).toBe(true);
  });

  it('ranks by the total and the selected model’s weekly window, whichever is less urgent', () => {
    const value = { ...snapshot(), scoped: [{ modelDisplayName: 'Opus', utilization: 100, resetsAt: 3_000 }] };
    expect(providerGroupUsageState(value, 'claude-opus-5-5', NOW).limited).toBe(true);
    expect(providerGroupUsageState(value, 'claude-sonnet-5', NOW)).toMatchObject({ limited: false, urgency: urgencyOneDayLeft(40) });
    expect(providerGroupUsageState(value, null, NOW).limited).toBe(false);
    const fastOpus = { ...snapshot(), scoped: [{ modelDisplayName: 'Opus', utilization: 90, resetsAt: (NOW + DAY) / 1000 }] };
    expect(providerGroupUsageState(fastOpus, 'claude-opus-5-5', NOW).urgency).toEqual(urgencyOneDayLeft(90));
    expect(providerGroupUsageState(snapshot(85, 20), 'opus', NOW).urgency).toEqual(urgencyOneDayLeft(20));
    expect(providerGroupUsageState({ ...snapshot(), fiveHour: null }, 'opus', NOW).urgency).toEqual(urgencyOneDayLeft(40));
  });

  it.each([
    ['half the week left, 60% used', 60, 3.5 * DAY, 0.8],
    ['one day left, 60% used', 60, DAY, 2.8],
    ['half the week left, 20% used', 20, 3.5 * DAY, 1.6],
    ['three hours left, 97% used', 97, 3 * 3_600_000, 1.68],
    ['not started yet', 0, null, 1],
    ['used without a reset time', 10, null, null],
  ] as const)('rates urgency as quota left ÷ time left: %s', (_name, used, resetInMs, urgency) => {
    const value = { updatedAt: NOW, fiveHour: null,
      sevenDay: { utilization: used, resetsAt: resetInMs === null ? null : (NOW + resetInMs) / 1000 } };
    expect(providerGroupUsageState(value, 'opus', NOW).urgency).toEqual(urgency === null ? null : expect.closeTo(urgency));
  });

  it.each([
    ['nearly full, resets in 3 hours', 90, 3 * 3_600_000, true],
    ['nearly full, resets in 30 minutes', 90, 30 * 60_000, false],
    ['nearly full, reset unknown', 90, null, true],
    ['already reset, awaiting a new snapshot', 90, 0, false],
    ['below the line', 80, 3 * 3_600_000, false],
  ] as const)('marks a tight 5-hour window: %s', (_name, used, resetInMs, tight) => {
    const value = { ...snapshot(), fiveHour: { utilization: used, resetsAt: resetInMs === null ? null : (NOW + resetInMs) / 1000 } };
    expect(providerGroupUsageState(value, 'opus', NOW).fiveHourTight).toBe(tight);
  });

  const week = (usedPercent: number, resetInMs: number | null) =>
    ({ usedPercent, resetAtMs: resetInMs === null ? null : NOW + resetInMs, windowMs: 7 * DAY });
  it.each([
    ['same reset, 70% vs 50% used', week(70, DAY), week(50, DAY), 'other'],
    ['same reset, 60% vs 50% used: too small to be worth it', week(60, DAY), week(50, DAY), null],
    ['the other expires sooner with as much left', week(40, 3.5 * DAY), week(40, DAY), 'other'],
    ['this one expires sooner', week(20, DAY), week(0, 3.5 * DAY), null],
    ['this one has no reset time to compare', week(10, null), week(0, DAY), null],
  ])('offers switching a running task only when clearly worth it: %s', (_name, current, other, expected) => {
    expect(providerGroupRebalanceTarget(current, [{ key: 'other', quota: other }], NOW)).toBe(expected);
  });

  it('waits for the last exhausted window and never borrows another window’s reset', () => {
    expect(providerGroupUsageState(snapshot(100, 100), 'opus', NOW).resetAtMs).toBe(NOW + 86_400_000);
    const unknownReset = { ...snapshot(100, 100), fiveHour: { utilization: 100 } };
    expect(providerGroupUsageState(unknownReset, 'opus', NOW)).toMatchObject({ limited: true, resetAtMs: null });
  });

  it('does not keep blocking a reset window or rank it as unused before fresh data arrives', () => {
    const value = { ...snapshot(20, 100), sevenDay: { utilization: 100, resetsAt: NOW / 1000 } };
    expect(providerGroupUsageState(value, 'opus', NOW))
      .toEqual({ limited: false, resetAtMs: null, fiveHourTight: false, fiveHourLeft: null, minWindowLeft: 80, urgency: null, headroom: null, quota: null });
  });

  it('keeps unknown and stale data distinct from low usage', () => {
    for (const raw of [null, {}, { ...snapshot(), updatedAt: null }, { ...snapshot(), updatedAt: NOW + 120_000 },
      { ...snapshot(), sevenDay: null }, { ...snapshot(), sevenDay: { utilization: '0' } }]) {
      expect(providerGroupUsageState(raw, 'opus', NOW)).toMatchObject({ limited: false, urgency: null });
    }
    expect(providerGroupUsageState(snapshot(100, 100), 'opus', NOW + PROVIDER_GROUP_USAGE_MAX_AGE_MS + 1))
      .toMatchObject({ limited: false, urgency: null });
    expect(providerGroupUsageState({ ...snapshot(), sevenDay: null, fiveHour: { utilization: 100 } }, 'opus', NOW).limited).toBe(true);
  });

  it('reuses the rejected-window check, preserves usingOverage, and sanitizes remote data without exposing account identity', () => {
    const value = { ...snapshot(), rateLimitStatus: 'rejected', representativeClaim: 'five_hour',
      accountFingerprint: 'private-account', scoped: [null, { modelDisplayName: 8, utilization: 100 }] };
    expect(providerGroupUsageState(value, 'opus', NOW).limited).toBe(true);
    expect(providerGroupUsageSnapshot(value, NOW)).not.toHaveProperty('accountFingerprint');
    expect(providerGroupUsageSnapshot(value, NOW)?.scoped).toEqual([]);
    const overage = { ...snapshot(40, 50), usingOverage: true, accountFingerprint: 'private-account' };
    expect(providerGroupUsageSnapshot(overage, NOW)).toMatchObject({ usingOverage: true });
    expect(providerGroupUsageState(overage, 'claude-sonnet', NOW).limited).toBe(true);
  });
});

describe('received share quota for group ranking', () => {
  const account = (week: number, patch: Record<string, unknown> = {}) => ({ state: 'ready', updatedAt: NOW, balance: null, windows: [
    { kind: 'session', label: null, remainingPercent: 50, resetsAt: NOW + 3_600_000, windowMinutes: 300 },
    { kind: 'week', label: null, remainingPercent: week, resetsAt: NOW + DAY, windowMinutes: null },
    { kind: 'scoped', label: 'Opus', remainingPercent: 0, resetsAt: NOW + DAY, windowMinutes: 10_080 },
  ], ...patch });
  const insights = (accounts: unknown[], patch: Record<string, unknown> = {}) => ({ version: 1,
    capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' },
    quota: { group: accounts.length > 1, partial: false, accounts }, usage: null, ...patch });

  it.each([
    ['quota not opened', insights([account(60)], { capabilities: { quota: false, usage: false }, status: { quota: 'disabled', usage: 'disabled' }, quota: null })],
    ['only a balance account', insights([account(60, { balance: { remaining: 1, total: 2, currency: 'USD', resetsAt: null, pools: [] } })])],
    ['a stale snapshot', insights([account(60, { updatedAt: NOW - PROVIDER_GROUP_USAGE_MAX_AGE_MS - 1 })])],
    ['malformed data', { version: 1 }],
  ])('treats %s as unknown', (_name, raw) => {
    expect(providerGroupShareQuotaFromInsights(raw, NOW)).toBeNull();
  });

  it('ranks by the best non-exhausted account, blocks exhausted Claude shares (5h/7d/scoped), and keeps ChatGPT credits fallback', () => {
    const shareQuota = providerGroupShareQuotaFromInsights(insights([account(10), account(60), { ...account(90), state: 'offline' }]), NOW);
    expect(shareQuota?.windows).toEqual([
      { usedPercent: 50, resetAtMs: NOW + 3_600_000, windowMs: 300 * 60_000 },
      { usedPercent: 40, resetAtMs: NOW + DAY, windowMs: 7 * DAY },
    ]);
    expect(providerGroupMemberUsageState({ shareQuota }, 'claude-opus-5-5', NOW, 'claude-code')).toMatchObject({
      limited: true, resetAtMs: NOW + DAY, urgency: urgencyOneDayLeft(40), fiveHourTight: false,
    });
    expect(providerGroupMemberUsageState({ shareQuota }, 'claude-sonnet-5', NOW, 'claude-code')).toMatchObject({
      limited: false, urgency: urgencyOneDayLeft(40), fiveHourTight: false,
    });
    const claudeUsed = providerGroupShareQuotaFromInsights(insights([account(0)]), NOW, { providerKind: 'claude' });
    expect(providerGroupMemberUsageState({ shareQuota: claudeUsed }, null, NOW)).toMatchObject({
      limited: true, resetAtMs: NOW + DAY, urgency: 0,
    });
    const openaiUsed = providerGroupShareQuotaFromInsights(insights([account(0)]), NOW, { providerKind: 'openai' });
    expect(providerGroupMemberUsageState({ shareQuota: openaiUsed }, 'gpt-5.3-codex', NOW, 'codex')).toMatchObject({
      limited: false, resetAtMs: null, urgency: 0,
    });
    const exhausted5h = account(80, {
      windows: [
        { kind: 'session', label: null, remainingPercent: 0, resetsAt: NOW + 3_600_000, windowMinutes: 300 },
        { kind: 'week', label: null, remainingPercent: 80, resetsAt: NOW + DAY, windowMinutes: null },
      ],
    });
    const healthy = account(30, {
      windows: [
        { kind: 'session', label: null, remainingPercent: 70, resetsAt: NOW + 3_600_000, windowMinutes: 300 },
        { kind: 'week', label: null, remainingPercent: 30, resetsAt: NOW + DAY, windowMinutes: null },
      ],
    });
    const picked = providerGroupShareQuotaFromInsights(insights([exhausted5h, healthy]), NOW, { providerKind: 'claude' });
    expect(providerGroupMemberUsageState({ shareQuota: picked }, 'claude-sonnet-5', NOW, 'claude-code').limited).toBe(false);
    expect(providerGroupMemberUsageState({ shareQuota }, null, NOW + PROVIDER_GROUP_USAGE_MAX_AGE_MS + 1).urgency).toBeNull();
  });

  it('routes each Claude model using the best account that can serve that model', () => {
    const shareQuota = providerGroupShareQuotaFromInsights(insights([account(80), account(30, {
      windows: [
        { kind: 'week', label: null, remainingPercent: 30, resetsAt: NOW + DAY, windowMinutes: null },
        { kind: 'scoped', label: 'Opus', remainingPercent: 50, resetsAt: NOW + DAY, windowMinutes: 10_080 },
      ],
    })]), NOW, { providerKind: 'claude' });
    expect(providerGroupMemberUsageState({ shareQuota }, 'claude-opus-5-5', NOW)).toMatchObject({
      limited: false, urgency: urgencyOneDayLeft(70),
    });
    expect(providerGroupMemberUsageState({ shareQuota }, 'claude-sonnet-5', NOW)).toMatchObject({
      limited: false, urgency: urgencyOneDayLeft(20),
    });
  });

  it('tracks tightest remaining live window in minWindowLeft across 5h, 7d, and scoped buckets without reset-soon exemption', () => {
    const low5hHigh7d = {
      updatedAt: NOW - 1_000,
      fiveHour: { utilization: 95, resetsAt: (NOW + 20 * 60_000) / 1000 },
      sevenDay: { utilization: 30, resetsAt: (NOW + DAY) / 1000 },
      scoped: [{ modelDisplayName: 'Opus', modelId: null, utilization: 40, resetsAt: (NOW + DAY) / 1000 }],
    };
    const state = providerGroupUsageState(low5hHigh7d, 'claude-opus-4-6', NOW);
    expect(state.headroom).toBe(60);
    expect(state.fiveHourLeft).toBeNull();
    expect(state.minWindowLeft).toBe(5);
  });

  it('treats unknown-span period windows as long cycle windows without suppressing timed weekly urgency', () => {
    const unknownPeriod = { usedPercent: 95, resetAtMs: NOW + 16 * 3_600_000, windowMs: 0 };
    const weekly = { usedPercent: 20, resetAtMs: NOW + DAY, windowMs: 7 * DAY };
    const fiveHour = { usedPercent: 10, resetAtMs: NOW + 2 * 3_600_000, windowMs: 5 * 3_600_000 };
    const state = quotaWindowsScheduleState([fiveHour, weekly, unknownPeriod], NOW);
    expect(state.fiveHourTight).toBe(false);
    expect(state.fiveHourLeft).toBe(90);
    expect(state.headroom).toBe(5);
    expect(state.urgency).toEqual(urgencyOneDayLeft(20));
    expect(state.quota).toEqual(weekly);

    const nullResetMonth = { usedPercent: 30, resetAtMs: null, windowMs: 0 };
    const withNullResetMonth = quotaWindowsScheduleState([fiveHour, weekly, nullResetMonth], NOW);
    expect(withNullResetMonth.headroom).toBe(70);
    expect(withNullResetMonth.urgency).toEqual(urgencyOneDayLeft(20));
    expect(withNullResetMonth.quota).toEqual(weekly);
  });

  it('includes exhausted monthly windows in quotaWindowsScheduleState limited and headroom', () => {
    const rolling = { usedPercent: 1, resetAtMs: NOW + 9 * 60_000, windowMs: 5 * 3_600_000 };
    const weekly = { usedPercent: 78, resetAtMs: NOW + 70 * 3_600_000, windowMs: 7 * DAY };
    const monthly = { usedPercent: 100, resetAtMs: NOW + 16 * 3_600_000, windowMs: 0 };
    const state = quotaWindowsScheduleState([rolling, weekly, monthly], NOW);
    expect(state.limited).toBe(true);
    expect(state.resetAtMs).toBe(monthly.resetAtMs);
    expect(state.headroom).toBe(0);
    expect(state.fiveHourTight).toBe(false);
  });
});

describe('providerGroupClaudeQuotaSnapshotFresh', () => {
  const member = (kind: ProviderGroupMember['kind']): ProviderGroupMember => ({
    key: 'm', kind, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false,
  });
  const fresh = (resolved: { member: ProviderGroupMember; claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
    shareQuota?: Parameters<typeof providerGroupClaudeQuotaSnapshotFresh>[0]['shareQuota'];
    view?: { auth?: { native?: string }; subscriptionPool?: unknown; subscriptionAccountPool?: unknown } },
    now: number, model: string | null = 'claude-opus-5-5', agentKind = 'claude-code') =>
    providerGroupClaudeQuotaSnapshotFresh(resolved, model, now, agentKind);

  it('uses the existing 10 minute snapshot age boundary for direct Claude snapshots', () => {
    const resolved = { member: member('local'), claudeUsage: snapshot() };
    expect(fresh(resolved, NOW)).toBe(true);
    expect(fresh(resolved, NOW + PROVIDER_GROUP_USAGE_MAX_AGE_MS)).toBe(true);
    expect(fresh(resolved, NOW + PROVIDER_GROUP_USAGE_MAX_AGE_MS + 1)).toBe(false);
    expect(fresh({ member: member('local'), claudeUsage: null }, NOW)).toBe(false);
    expect(fresh({ member: member('local') }, NOW)).toBeNull();
  });

  it('allows snapshots up to 60 seconds in the future and rejects beyond that', () => {
    const at = (offset: number) => ({ member: member('local'), claudeUsage: { ...snapshot(), updatedAt: NOW + offset } });
    expect(fresh(at(60_000), NOW)).toBe(true);
    expect(fresh(at(60_001), NOW)).toBe(false);
  });

  it('treats native Claude members without a snapshot reader as not applicable', () => {
    const subMember: ProviderGroupMember = { ...member('local'), providerId: 'anthropic-sub-x' };
    const view = { auth: { native: 'claude' } };
    expect(fresh({ member: subMember, claudeUsage: null, view }, NOW)).toBeNull();
    expect(fresh({ member: subMember, claudeUsage: null, view: { ...view, subscriptionPool: true } }, NOW)).toBe(false);
    expect(fresh({ member: subMember, claudeUsage: null, view: { ...view, subscriptionAccountPool: true } }, NOW)).toBe(false);
    expect(fresh({ member: subMember, claudeUsage: snapshot(), view }, NOW)).toBe(true);
    expect(fresh({ member: member('local'), claudeUsage: null, view }, NOW)).toBe(false);
    expect(fresh({ member: subMember, claudeUsage: null }, NOW)).toBe(false);
  });

  it('applies the same age boundary to Claude share snapshots and ignores other snapshot kinds', () => {
    const share = { updatedAt: NOW, providerKind: 'claude' as const,
      windows: [{ usedPercent: 10, resetAtMs: NOW + DAY, windowMs: DAY }] };
    const resolved = { member: member('share'), shareQuota: share };
    expect(fresh(resolved, NOW)).toBe(true);
    expect(fresh(resolved, NOW + PROVIDER_GROUP_USAGE_MAX_AGE_MS)).toBe(true);
    expect(fresh(resolved, NOW + PROVIDER_GROUP_USAGE_MAX_AGE_MS + 1)).toBe(false);
    expect(fresh({ member: member('share'), shareQuota: { ...share, providerKind: 'openai' as const } }, NOW)).toBeNull();
    expect(fresh({ member: member('share') }, NOW)).toBe(false);
  });
});

describe('provider group usage reads', () => {
  function harness() {
    let now = NOW;
    let current = true;
    const readLocal = vi.fn(async (_providerId: string) => snapshot());
    const readRemote = vi.fn(async (_device: string, _providerId: string) => snapshot());
    const reader = createProviderGroupUsageReader({ readLocal, readRemote, parseSnapshot: providerGroupUsageSnapshot, now: () => now, isCurrent: () => current });
    return { reader, readLocal, readRemote, advance: (ms: number) => { now += ms; }, leave: () => { current = false; } };
  }

  it('reads the correct device and provider, coalesces remote reads, and refreshes local snapshots', async () => {
    const h = harness();
    await Promise.all([h.reader.read(REMOTE), h.reader.read(REMOTE)]);
    expect(h.readRemote).toHaveBeenCalledExactlyOnceWith('mini', 'anthropic');
    await h.reader.read(REMOTE);
    expect(h.readRemote).toHaveBeenCalledTimes(1);
    await h.reader.read(member('device', 'mini', 'anthropic-second'));
    expect(h.readRemote).toHaveBeenLastCalledWith('mini', 'anthropic-second');
    await h.reader.read(member('local', null));
    await h.reader.read(member('local', null));
    expect(h.readLocal).toHaveBeenCalledTimes(2);
    h.advance(15_001);
    await h.reader.read(REMOTE);
    expect(h.readRemote).toHaveBeenCalledTimes(3);
    h.reader.invalidate();
    await h.reader.read(REMOTE);
    expect(h.readRemote).toHaveBeenCalledTimes(4);
  });

  it('refresh bypasses the cache and forces a fresh source read', async () => {
    const h = harness();
    await h.reader.read(REMOTE);
    expect(h.readRemote).toHaveBeenCalledExactlyOnceWith('mini', 'anthropic');
    await h.reader.refresh(REMOTE);
    expect(h.readRemote).toHaveBeenLastCalledWith('mini', 'anthropic', { fresh: true });
    expect(h.readRemote).toHaveBeenCalledTimes(2);
    await h.reader.read(REMOTE);
    expect(h.readRemote).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent refreshes into one forced read', async () => {
    const h = harness();
    await Promise.all([h.reader.refresh(member('local', null)), h.reader.refresh(member('local', null))]);
    expect(h.readLocal).toHaveBeenCalledExactlyOnceWith('anthropic', { fresh: true });
  });

  it('refresh returns null for unreadable members without hitting the source', async () => {
    const h = harness();
    expect(await h.reader.refresh(member('share', 'share:s1'))).toBeNull();
    expect(h.readLocal).not.toHaveBeenCalled();
    expect(h.readRemote).not.toHaveBeenCalled();
  });

  it('discards a late quota reply after account settings invalidate it', async () => {
    const h = harness();
    let finish!: (value: ReturnType<typeof snapshot>) => void;
    h.readRemote.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = h.reader.read(REMOTE);
    await Promise.resolve();
    h.reader.invalidate();
    finish(snapshot());
    expect(await pending).toBeNull();
    expect(h.reader.peek(REMOTE)).toBeNull();
    await h.reader.read(REMOTE);
    expect(h.readRemote).toHaveBeenCalledTimes(2);
  });

  it('never requests another person’s subscription quota, and the share-quota reader reads only share members', async () => {
    const h = harness();
    expect(await h.reader.read(member('share', 'share:s1'))).toBeNull();
    expect(await h.reader.read(member('device', 'share:s1'))).toBeNull();
    expect(h.readLocal).not.toHaveBeenCalled();
    expect(h.readRemote).not.toHaveBeenCalled();
    const readRemote = vi.fn(async () => ({ updatedAt: NOW, windows: [{ usedPercent: 30, resetAtMs: NOW + DAY, windowMs: 7 * DAY }] }));
    const shares = createProviderGroupUsageReader({ readShares: true, readLocal: vi.fn(), readRemote,
      parseSnapshot: providerGroupShareQuotaSnapshot, now: () => NOW, isCurrent: () => true });
    expect(await shares.read(member('local', null))).toBeNull();
    expect(await shares.read(REMOTE)).toBeNull();
    expect(await shares.read(member('device', 'share:s1'))).toBeNull();
    expect(readRemote).not.toHaveBeenCalled();
    expect(await shares.read(member('share', 'share:s1'))).toMatchObject({ windows: [{ usedPercent: 30 }] });
    expect(readRemote).toHaveBeenCalledExactlyOnceWith('share:s1', 'anthropic');
  });

  it('falls back on unsupported peers or failed reads without caching an invented zero', async () => {
    const h = harness();
    h.readRemote.mockRejectedValue(new Error('CHANNEL_NOT_ALLOWED'));
    expect(await h.reader.read(REMOTE)).toBeNull();
    expect(await h.reader.read(REMOTE)).toBeNull();
    expect(h.readRemote).toHaveBeenCalledTimes(1);
  });

  it('bounds a slow read, keeps one request in flight and uses its eventual result', async () => {
    vi.useFakeTimers();
    const h = harness();
    let complete!: (value: ClaudeSubscriptionUsageSnapshot) => void;
    h.readRemote.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    const first = h.reader.read(REMOTE);
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS);
    expect(await first).toBeNull();
    const second = h.reader.read(REMOTE);
    await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS);
    expect(await second).toBeNull();
    expect(h.readRemote).toHaveBeenCalledTimes(1);
    complete(snapshot(35, 45));
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.reader.read(REMOTE)).toMatchObject({ fiveHour: { utilization: 35 } });
  });

  it('drops an in-flight snapshot when the Cindy account changes', async () => {
    const h = harness();
    h.readRemote.mockImplementation(async () => { h.leave(); return snapshot(); });
    expect(await h.reader.read(REMOTE)).toBeNull();
    expect(await h.reader.read(member('local', null))).toBeNull();
    expect(h.readLocal).not.toHaveBeenCalled();
  });
});
