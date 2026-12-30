import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TFunction } from 'i18next';
import { formatCompactTimeUntilReset } from '../lib/compactQuotaCountdown';
import {
  formatClaudeSubscriptionPlanLabel,
  formatCodexPlanLabel,
} from '../lib/subscriptionPlanLabel';
import {
  buildClaudeUsageCard,
  buildCodexUsageCard,
  buildOpenCodeGoUsageCard,
  buildXaiUsageCard,
  formatQuotaResetDuration,
} from '../components/status/usageCardModel';

const compact = (value: string) => value.replace(/\s+/g, '');
const sourcePath = resolve(__dirname, '..', 'components', 'status', 'TodaySpendChip.tsx');
const source = readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
describe('TodaySpendChip dashboard routing', () => {
  it('reads Model Access quota only for actual gateway sessions', () => {
    expect(compact(source)).toContain(
      compact('const usesGatewayQuota = isClaudeGateway || isCodexGateway || isPiGateway;'),
    );
    expect(compact(source)).toContain(compact('useClaudeAccountUsage(usesGatewayQuota)'));
  });

  it('treats codex/ budget models + explicit XD selection as API usage on an oauth-bearer spawn', () => {
    expect(compact(source)).toContain(compact('isCodexGatewayWireModel(modelId)'));
    expect(compact(source)).toContain(compact("codexAuthInjection === 'oauth-bearer'"));
    expect(compact(source)).toContain(compact("vendorKey === 'codex' && !isCodexXaiProvider"));
    expect(compact(source)).toContain(compact('isRemoteCodexSession ||'));
    expect(compact(source)).toContain(compact("(providerId == null || isOpenAiAccount)"));
    expect(compact(source)).toContain(compact('modelId.startsWith(XAI_MODEL_PREFIX)'));
    expect(compact(source)).toContain(compact("providerId === 'xai'"));
    expect(compact(source)).toContain(
      compact('const isCodexSubscription = isCodexOauth || isCodexXaiProvider;'),
    );
    expect(compact(source)).toContain(
      compact("const isCodexApi = vendorKey === 'codex' && !isCodexSubscription"),
    );
    expect(compact(source)).not.toContain(compact("codexAuthState.authSource === 'oauth'"));
  });

  it('renders device-link remote sessions data-driven without local-account classification', () => {
    expect(compact(source)).toContain(
      compact(
        "usageAccount.kind === 'task' ? (deviceLinkDeviceId ?? null)",
      ),
    );
    expect(compact(source)).toContain(
      compact('const isDeviceLinkRemote = Boolean(accountDeviceId) || accountUnreadable;'),
    );
    expect(compact(source)).toContain(
      compact("enabled: vendorKey === 'codex' && !isDeviceLinkRemote,"),
    );
    expect(compact(source)).toContain(
      compact(
        "vendorKey === 'cc' && !isRemoteClaudeSession && !isDeviceLinkRemote && providerId == null",
      ),
    );
    expect(compact(source)).toContain(
      compact("const isClaudeSubscription = isDeviceLinkRemoteClaudeSubscription || (!isDeviceLinkRemote &&"),
    );
    expect(compact(source)).toContain(compact('const isDeviceLinkRemoteClaudeSubscription ='));
    expect(compact(source)).toContain(compact('const deviceLinkRemoteFormResolved ='));
    expect(compact(source)).toContain(
      compact('if (isDeviceLinkRemote && !deviceLinkRemoteFormResolved) {'),
    );
    expect(compact(source)).toContain(compact('if (!remoteHostId) {'));
    expect(compact(source)).toContain(
      compact('if (usesGatewayQuota || isDeviceLinkRemoteGateway) {'),
    );
    expect(compact(source)).toContain(
      compact('const remoteClaudeRoute = useRemoteClaudeSessionRoute('),
    );
    expect(compact(source)).toContain(compact("((vendorKey === 'pi' || vendorKey === 'codex') && !remoteHostId && isClaudeAccount)"));
    expect(source).toMatch(/usageDashboardUrl: string \| null = isDeviceLinkRemote\s*\?\s*null/);
  });

  it('does not classify remote Codex sessions from the local runtime route', () => {
    expect(compact(source)).toContain(compact('remoteHostId?: string | null'));
    expect(compact(source)).toContain(
      compact("const isRemoteCodexSession = vendorKey === 'codex' && Boolean(remoteHostId);"),
    );
    expect(compact(source)).toContain(compact('deviceLinkDeviceId?: string | null'));
    expect(compact(source)).toContain(
      compact('const isAnyRemoteSession = Boolean(remoteHostId) || isDeviceLinkRemote;'),
    );
    expect(compact(source)).toContain(
      compact("shouldReadLocalCodexAccountUsage ? 'codex' : undefined,"),
    );
    expect(compact(source)).toContain(compact("isChatgptBridge ? 'openai-web' : 'app-server',"));
  });

  it('formats gateway quota amounts with the gateway-native currency', () => {
    expect(compact(source)).toContain(
      compact('formatCompactMoney(gatewayMoney(claudeQuota.spend, claudeQuota.currency))'),
    );
    expect(compact(source)).toContain(
      compact('formatCompactMoney(gatewayMoney(claudeQuota.maxBudget, claudeQuota.currency))'),
    );
    expect(compact(source)).not.toContain(compact('formatCompactUsd(claudeQuota.'));
  });

  it('uses token and explicit empty-state fallbacks for Codex API sessions', () => {
    expect(compact(source)).toContain(
      compact('isCodexApi || isCodexSubscription || isSubscriptionBridge || isDeviceLinkRemote'),
    );
    expect(compact(source)).toContain(
      compact('function hasPositiveSessionTokens(sessionTokens: number | null)'),
    );
    expect(compact(source)).toContain(compact('const codexApiHasTokenFallback = isCodexApi'));
    expect(compact(source)).toContain(compact('const codexApiEmptyState = isCodexApi'));
    expect(source.match(/getCodexApiEmptyState\(latestTurnUsage\)/g)).toHaveLength(1);
    expect(compact(source)).toContain(compact('todaySpend.codex.sessionTokensLine'));
    expect(compact(source)).toContain(compact('todaySpend.codex.noUsageLabel'));
    expect(compact(source)).toContain(compact('todaySpend.codex.unavailableLabel'));
    expect(compact(source)).toContain(compact('todaySpend.codex.noUsageDetail'));
    expect(compact(source)).toContain(compact('todaySpend.codex.unavailableDetail'));
  });

  it('caps the reset countdown at the window length right after a reset', () => {
    const units = ((key: string) =>
      key === 'todaySpend.unit.day'
        ? '天'
        : key === 'todaySpend.unit.hour'
          ? '小时'
          : key === 'todaySpend.unit.minute'
            ? '分钟'
            : key) as TFunction;
    const week = 7 * 24 * 60;
    const resetsAt = week * 60 + 30;
    expect(formatCompactTimeUntilReset(resetsAt, 0, units, week)).toBe('7天');
    expect(formatCompactTimeUntilReset(5 * 3600 + 30, 0, units, 5 * 60)).toBe('5小时');
    expect(formatCompactTimeUntilReset(6 * 86400 + 3600, 0, units, week)).toBe('6天 1小时');
    expect(formatCompactTimeUntilReset(5 * 86400 + 3600, 0, units, week)).toBe('5天 1小时');
    const fourDaysOneHour = 4 * 86400 + 3600;
    expect(formatCompactTimeUntilReset(fourDaysOneHour, 0, units, week)).toBe(
      formatQuotaResetDuration(fourDaysOneHour, 0, units),
    );
    const withMinutes = fourDaysOneHour + 12 * 60;
    expect(formatCompactTimeUntilReset(withMinutes, 0, units, week)).toBe('4天 1小时');
    expect(formatQuotaResetDuration(withMinutes, 0, units)).toBe('4天 1小时');
    expect(formatCompactTimeUntilReset(25 * 86400, 0, units)).toBe('25天');
  });

  it('ticks the reset countdown per second in the last minute and rolls remaining % up after a reset', () => {
    const seconds = ((key: string) => key === 'todaySpend.unit.second' ? '秒' : key) as TFunction;
    expect(formatCompactTimeUntilReset(61, 20_000, seconds)).toBe('41秒');
    expect(formatCompactTimeUntilReset(61, 21_000, seconds)).toBe('40秒');
    expect(formatCompactTimeUntilReset(61, 61_000, seconds)).toBeNull();
    expect(compact(source)).toContain(
      compact('computeCountdownTickDelayMs(chipResetsAtMsList, Date.now())'),
    );
    expect(compact(source)).toContain(compact('window.setTimeout('));
    expect(compact(source)).not.toContain(compact('window.setInterval('));
    expect(compact(source)).toContain(compact('const rollupA = useQuotaResetRollup(windowSlotA);'));
    expect(compact(source)).toContain(compact('const rollupB = useQuotaResetRollup(windowSlotB);'));
    expect(compact(source)).toContain(
      compact("import { QuotaResetConfetti } from './QuotaResetConfetti';"),
    );
    expect(compact(source)).toContain(compact('const key = quotaFullCelebrations.observe('));
    expect(compact(source)).toContain(compact('segmentElsRef.current[window.key] = el;'));
    expect(compact(source)).toContain(compact('?? chipRef.current;'));
    expect(compact(source)).toContain(compact('<QuotaResetConfetti'));
    expect(compact(source)).toContain(compact('onDone={() => setConfettiBurst(null)}'));
    expect(compact(source)).not.toContain(compact('card-status-done'));
    expect(compact(source)).toContain(
      compact('interface ChipWindowSegment extends ChipWindowSlot'),
    );
    expect(compact(source)).toContain(compact('`codex-${slotKey}:${window.windowMinutes ?? '));
    expect(compact(source)).toContain(compact("'claude-5h'"));
    expect(compact(source)).toContain(compact('claude-weekly:'));
    expect(compact(source)).toContain(compact('const resetsAtSignature = ['));
    expect(compact(source)).toContain(compact("...chipWindows.map((window) => window.resetsAtMs ?? 'na'),"));
    expect(compact(source)).toContain(compact('[resetsAtSignature],'));
  });

  it('shows a suspense "resetting…" segment while waiting for the post-reset snapshot', () => {
    expect(compact(source)).toContain(compact('function isResetPending('));
    expect(compact(source)).toContain(compact('resetPending: isResetPending(resetsAtMs, nowMs)'));
    expect(compact(source)).toContain(compact('RESET_PENDING_MAX_MS,'));
    expect(compact(source)).toContain(compact('&& nowMs - resetsAtMs < RESET_PENDING_MAX_MS'));
    expect(compact(source)).toContain(compact("'todaySpend.resetPendingSegment'"));
    expect(compact(source)).toContain(
      compact('<span className="motion-safe:animate-pulse">…</span>'),
    );
    expect(compact(source)).not.toContain(compact('"animate-pulse"'));
    expect(compact(source)).toContain(
      compact('if (isChatgptBridge || (isDeviceLinkRemote && usesCodexQuotaForm)) {'),
    );
    expect(compact(source)).toContain(compact('requestCodexAccountRefresh(providerId ?? undefined);'));
    expect(compact(source)).toContain(compact("requestXaiSubscriptionRefresh(providerId ?? 'xai');"));
    expect(compact(source)).toContain(
      compact(
        'if (isDeviceLinkRemoteClaudeSubscription && accountDeviceId) {\n' +
          "        requestRemoteClaudeSubscriptionRefresh(accountDeviceId, providerId ?? 'anthropic');\n" +
          '      } else if (!isDeviceLinkRemote) {\n' +
          "        requestClaudeSubscriptionRefresh(providerId ?? 'anthropic');\n" +
          '      }',
      ),
    );
    expect(compact(source)).toContain(
      compact('const hasPendingResetWindow = chipWindows.some((window) => window.resetPending);'),
    );
    expect(compact(source)).toContain(compact('const xaiNeedsWeeklyRefresh = usesXaiQuotaForm'));
    expect(compact(source)).not.toContain(compact('Boolean(xaiSubscriptionUsage)'));
  });

  it('no longer exposes the per-key (curApp) tooltip metric', () => {
    expect(compact(source)).not.toContain(compact('useTodaySpend'));
    expect(compact(source)).not.toContain(compact('currentKeyTodaySpend'));
    expect(compact(source)).not.toContain(compact("t('todaySpend.currentKeyLabel'"));
    expect(compact(source)).not.toContain(compact("t('todaySpend.tooltip.currentKeyUnavailable')"));
    expect(compact(source)).not.toContain(compact("'curApp'"));
  });
});

const t = ((key: string, values?: Record<string, unknown>) =>
  `${key}${values ? ':' + JSON.stringify(values) : ''}`) as TFunction;
const now = Date.UTC(2026, 8, 5);
describe('shared usage-card provider projections', () => {
  it('shows OpenCode Go rolling, weekly, and monthly meters without calling them weekly', () => {
    const card = buildOpenCodeGoUsageCard({ kind: 'opencode-go-quota', fetchedAt: now, windows: [
      { id: 'rolling', usedPercent: 20, limited: false, resetsAt: now + 3_600_000 },
      { id: 'weekly', usedPercent: 30, limited: false, resetsAt: now + 86_400_000 },
      { id: 'monthly', usedPercent: 100, limited: true, resetsAt: now + 1_800_000_000 },
    ] }, t);
    expect(card.title).toBe('OpenCode Go');
    expect(card.windows.map(window => window.title)).toEqual([
      'providerAccountUsage.kimi.limit_5h',
      'providerAccountUsage.kimi.limit_7d',
      'providerAccountUsage.kimi.limit_month_total',
    ]);
    expect(card.notices?.[0]?.text).toBe('quotaCard.limitRejected');
  });

  it.each([
    [' ProLite ', 'ProLite', 'Pro Lite'],
    ['custom_plan', 'Custom_plan', 'Custom Plan'],
    ['', null, null],
  ])('keeps settings and usage cards consistent for plan %s', (plan, claudeLabel, codexLabel) => {
    const claude = buildClaudeUsageCard({ subscriptionType: plan, updatedAt: now }, t);
    const codex = buildCodexUsageCard({ planType: plan }, null, t, now);
    expect(claude.planLabel).toBe(claudeLabel);
    expect(codex.planLabel).toBe(codexLabel);
    expect(claude.planLabel).toBe(formatClaudeSubscriptionPlanLabel(plan));
    expect(codex.planLabel).toBe(formatCodexPlanLabel(plan));
  });

  it('treats malformed plan metadata as absent without dropping quota windows', () => {
    const card = buildCodexUsageCard(
      { planType: 123 as unknown as string, primary: { usedPercent: 25 } },
      null,
      t,
      now,
    );
    expect(card.planLabel).toBeNull();
    expect(card.windows[0].window.utilization).toBe(25);
  });

  it('shows the official Claude plan name without changing quota windows', () => {
    const card = buildClaudeUsageCard({
      subscriptionType: 'pro', planTier: 'pro', planDisplayName: 'Ultra', updatedAt: now,
      fiveHour: { utilization: 25 },
    }, t);
    expect(card.planLabel).toBe('Ultra');
    expect(card.windows[0].window.utilization).toBe(25);
  });

  it.each(['free', 'plus', 'business', 'enterprise', 'custom_plan'])(
    'preserves ChatGPT plan %s without requiring quota windows',
    (planType) => {
      const card = buildCodexUsageCard({ planType }, null, t, now, 'en');
      expect(card.title).toBe('ChatGPT');
      expect(card.planLabel).toBe(
        planType
          .split('_')
          .map((part) => part[0].toUpperCase() + part.slice(1))
          .join(' '),
      );
      expect(card.windows).toEqual([]);
    },
  );

  it('preserves explicit zero reset credits and localizes their expiry', () => {
    const card = buildCodexUsageCard(
      null,
      {
        rows: [],
        hasResetCreditCount: true,
        availableCount: 0,
        earliestExpiryAt: now / 1000 + 3600,
        canReset: false,
        shouldPrompt: false,
      },
      t,
      now,
      'en',
    );
    expect(card.details).toContain('todaySpend.codex.resetCreditsAvailableLine:{"count":0}');
    expect(
      card.details?.some((line) =>
        line.startsWith('todaySpend.codex.resetCreditEarliestExpiryLine'),
      ),
    ).toBe(true);
  });

  it('does not label a thirty-day window as weekly', () => {
    const card = buildCodexUsageCard(
      { primary: { usedPercent: 1, windowMinutes: 43200 } },
      null,
      t,
      now,
    );
    expect(card.windows[0].title).toBe('todaySpend.codex.daysWindow:{"days":30}');
  });

  it('shows zero extra credits once without marking the subscription as depleted', () => {
    const card = buildCodexUsageCard(
      {
        secondary: { usedPercent: 35, windowMinutes: 10_080 },
        credits: { balance: '0.00', hasCredits: false, unlimited: false },
      },
      null,
      t,
      now,
      'en',
    );
    expect(card.details).toEqual(['todaySpend.codex.creditsLine:{"credits":"0.00"}']);
    expect(card.windows[0]).toMatchObject({
      title: 'quotaCard.weeklyLabel',
      window: { utilization: 35 },
    });
    expect(card.notices).toEqual([]);
  });

  it('keeps the extra credit status when there is no numeric amount', () => {
    const card = buildCodexUsageCard(
      { credits: { balance: '', hasCredits: false, unlimited: false } },
      null,
      t,
      now,
    );
    expect(card.details).toEqual(['todaySpend.codex.balanceDepleted']);
  });

  it('keeps native credits and balance status separate from quota exhaustion', () => {
    const card = buildCodexUsageCard(
      {
        credits: { balance: '1,234.50', hasCredits: false, unlimited: false },
        primary: { usedPercent: 20, windowMinutes: 90 },
        rateLimitReachedType: 'workspace_owner_credits_depleted',
      },
      null,
      t,
      now,
      'en',
    );
    expect(card.details).toContain('todaySpend.codex.creditsLine:{"credits":"1,234.50"}');
    expect(card.details).toContain('todaySpend.codex.balanceDepleted');
    expect(card.notices).toEqual([]);
    expect(card.windows[0].title).toBe('90m');
  });

  it('shows rate-limit reasons only when an observed window is exhausted', () => {
    const snapshot = { primary: { usedPercent: 50 }, rateLimitReachedType: 'rate_limit_reached' };
    expect(buildCodexUsageCard(snapshot, null, t, now).notices).toEqual([]);
    snapshot.primary.usedPercent = 100;
    expect(buildCodexUsageCard(snapshot, null, t, now).notices?.[0].tone).toBe('crit');
  });

  it('handles missing or malformed percentages without inventing zero quota', () => {
    const card = buildCodexUsageCard(
      { primary: { usedPercent: NaN }, secondary: { usedPercent: 12, windowMinutes: 300 } },
      null,
      t,
      now,
    );
    expect(card.windows).toHaveLength(1);
    expect(card.windows[0].window.utilization).toBe(12);
    expect(buildCodexUsageCard(null, null, t, now).emptyText).toBe('quotaCard.waiting');
  });

  it('keeps Grok shared remaining quota, prepaid USD and rate-limit details without presenting product contributions as balances', () => {
    const card = buildXaiUsageCard(
      {
        planLabel: 'SuperGrok',
        creditUsagePercent: 9,
        updatedAt: now,
        resetsAt: now / 1000 + 3600,
        productUsage: [
          { product: 'GrokBuild', usagePercent: 2 },
          { product: 'OtherProduct', usagePercent: 7 },
          { product: 'InvalidProduct', usagePercent: NaN },
        ],
        prepaidBalance: 12.3,
      },
      {
        remainingRequests: 3,
        limitRequests: 10,
        remainingTokens: 1000,
        limitTokens: 5000,
        updatedAt: now,
      },
      t,
      now,
    );
    expect(card.windows.map((window) => window.window.utilization)).toEqual([9]);
    expect(card.windows[0].breakdown).toBeUndefined();
    expect(card.windows[0].detail).toBe('todaySpend.xai.accountWeeklyHint');
    expect(card.details).toEqual(
      expect.arrayContaining([
        'todaySpend.xai.extraCreditsLine:{"amount":"US$12.30"}',
        'todaySpend.xai.requestsLine:{"remaining":"3","limit":"10"}',
      ]),
    );
    expect(card.details?.some((line) => line.startsWith('todaySpend.xai.tokensLine'))).toBe(true);
  });

  it('filters expired Grok data without borrowing Claude quota', () => {
    const card = buildXaiUsageCard(
      { planLabel: 'SuperGrok', creditUsagePercent: 9, updatedAt: now - 31 * 60_000 },
      null,
      t,
      now,
    );
    expect(card.planLabel).toBe('SuperGrok');
    expect(card.windows).toEqual([]);
    expect(card.emptyText).toBe('todaySpend.xai.noQuotaDetail');
    expect(buildClaudeUsageCard(null, t).windows).toEqual([]);
  });
});
