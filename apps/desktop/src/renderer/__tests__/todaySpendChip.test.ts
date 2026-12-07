/**
 * TodaySpendChip source-level contract tests.
 *
 * The component itself depends on Electron globals and renderer hooks, so this
 * pins the small routing contract in the Node vitest environment.
 */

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
// Windows CRLF 检出下 \n 字面量断言会失配,统一归一化成 LF 再断言。
const source = readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
describe('TodaySpendChip dashboard routing', () => {
  it('reads Model Access quota only for actual gateway sessions', () => {
    // Dashboard destinations are exercised through real component clicks in
    // TodaySpendChip.popover.test.tsx rather than pinning the ternary's source shape.
    // 只有实际 Gateway 会话读取 Model Access quota；自定义供应商只保留本会话统计。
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
    // device-link 远程会话 / 远程 Agent:计费形态事实在账号所在电脑,本机 route 观察 / 账号
    // 状态一律不用。账号所在电脑缺省是任务所在电脑(被控端),远程 Agent 时是 Agent 那台。
    expect(compact(source)).toContain(
      compact(
        "usageAccount.kind === 'task' ? (deviceLinkDeviceId ?? null)",
      ),
    );
    expect(compact(source)).toContain(
      compact('const isDeviceLinkRemote = Boolean(accountDeviceId) || accountUnreadable;'),
    );
    // 本机 Codex runtime route 观察对 device-link 关闭(否则按控制端账号形态张冠李戴)
    expect(compact(source)).toContain(
      compact("enabled: vendorKey === 'codex' && !isDeviceLinkRemote,"),
    );
    // Claude 默认路由观察(proxy 观察值 / OAuth / 网关 key 启发式)对 device-link 关闭
    expect(compact(source)).toContain(
      compact(
        "vendorKey === 'cc' && !isRemoteClaudeSession && !isDeviceLinkRemote && providerId == null",
      ),
    );
    // 订阅形态分类的本机启发式整体排除 device-link;显式 anthropic / 被控端路由观察为
    // 订阅的远程会话走被控端镜像快照(useRemoteClaudeSubscriptionUsage),不读本机账号状态。
    expect(compact(source)).toContain(
      compact("const isClaudeSubscription = isDeviceLinkRemoteClaudeSubscription || (!isDeviceLinkRemote &&"),
    );
    expect(compact(source)).toContain(compact('const isDeviceLinkRemoteClaudeSubscription ='));
    // Snapshot ownership is covered through the real component in
    // status/__tests__/TodaySpendChip.deviceLink.test.tsx: remote Claude reads
    // must disable the local reader, including the new pinned-account path.
    // 形态未解析(默认路由无观察值 / 老被控端)的远程会话走占位分支:估算价值 / 累计 cost
    // 有哪个显哪个,不显示本机限额窗口;形态已解析的走对应形态分支,用被控端镜像渲染同一套卡片。
    expect(compact(source)).toContain(compact('const deviceLinkRemoteFormResolved ='));
    expect(compact(source)).toContain(
      compact('if (isDeviceLinkRemote && !deviceLinkRemoteFormResolved) {'),
    );
    // 只有 SSH 远程(无镜像)不构建账号卡片;device-link 用镜像快照构建
    expect(compact(source)).toContain(compact('if (!remoteHostId) {'));
    expect(compact(source)).toContain(
      compact('if (usesGatewayQuota || isDeviceLinkRemoteGateway) {'),
    );
    // cc 默认路由的远程形态判定只认被控端路由观察镜像,不做本机启发式。
    expect(compact(source)).toContain(
      compact('const remoteClaudeRoute = useRemoteClaudeSessionRoute('),
    );
    // #4197 多账号:本机 Claude 账号判定经 isClaudeAccount(providerId / auth.native),pi 与 codex 同口径
    expect(compact(source)).toContain(compact("((vendorKey === 'pi' || vendorKey === 'codex') && !remoteHostId && isClaudeAccount)"));
    // 看板链接对 device-link 落 null(额度属于被控端账号,本机浏览器打开的是控制端账号)
    expect(source).toMatch(/usageDashboardUrl: string \| null = isDeviceLinkRemote\s*\?\s*null/);
  });

  it('does not classify remote Codex sessions from the local runtime route', () => {
    expect(compact(source)).toContain(compact('remoteHostId?: string | null'));
    expect(compact(source)).toContain(
      compact("const isRemoteCodexSession = vendorKey === 'codex' && Boolean(remoteHostId);"),
    );
    // SSH(remoteHostId)与 device-link / 远程 Agent(账号不在本机)都抑制本机账户快照读取
    expect(compact(source)).toContain(compact('deviceLinkDeviceId?: string | null'));
    expect(compact(source)).toContain(
      compact('const isAnyRemoteSession = Boolean(remoteHostId) || isDeviceLinkRemote;'),
    );
    // The real remote Codex render in TodaySpendChip.deviceLink.test.tsx checks
    // both local quota-reader gates; do not pin their expression's source shape.
    // 按会话形态选配额槽: bridge → WHAM(openai-web)槽, CLI → app-server 槽,
    // 不跨槽回退(账号多限额桶互相污染, 2026-07-24 实报 bug)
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
    // 单一调用点契约：订阅分支与 codex-api 分支共用 codexEmptyState（#12149），
    // 任一处内联第二份 getCodexApiEmptyState 调用都会在此打红（失效后果：空态判定分叉）。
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
    // resetsAt 比 now + 7 天晚 30 秒 (服务端取整 / 时钟偏差): 不得多出一小时
    const resetsAt = week * 60 + 30;
    expect(formatCompactTimeUntilReset(resetsAt, 0, units, week)).toBe('7天');
    expect(formatCompactTimeUntilReset(5 * 3600 + 30, 0, units, 5 * 60)).toBe('5小时');
    // 天级带小时段, 与悬浮窗同串: 剩 4天1小时 不得显示成「5天」
    expect(formatCompactTimeUntilReset(6 * 86400 + 3600, 0, units, week)).toBe('6天 1小时');
    expect(formatCompactTimeUntilReset(5 * 86400 + 3600, 0, units, week)).toBe('5天 1小时');
    const fourDaysOneHour = 4 * 86400 + 3600;
    expect(formatCompactTimeUntilReset(fourDaysOneHour, 0, units, week)).toBe(
      formatQuotaResetDuration(fourDaysOneHour, 0, units),
    );
    // 残余分钟两处都不显示: 同一时刻两个界面同串, 不会出现「点开反而变少」
    const withMinutes = fourDaysOneHour + 12 * 60;
    expect(formatCompactTimeUntilReset(withMinutes, 0, units, week)).toBe('4天 1小时');
    expect(formatQuotaResetDuration(withMinutes, 0, units)).toBe('4天 1小时');
    // 窗口长度未知时不封顶
    expect(formatCompactTimeUntilReset(25 * 86400, 0, units)).toBe('25天');
  });

  it('ticks the reset countdown per second in the last minute and rolls remaining % up after a reset', () => {
    // 最后一分钟秒级倒计时: formatCompactTimeUntilReset 落到秒单位, tick 节奏由
    // computeCountdownTickDelayMs 决定 (setTimeout 链, 非固定 interval)
    const seconds = ((key: string) => key === 'todaySpend.unit.second' ? '秒' : key) as TFunction;
    expect(formatCompactTimeUntilReset(61, 20_000, seconds)).toBe('41秒');
    expect(formatCompactTimeUntilReset(61, 21_000, seconds)).toBe('40秒');
    expect(formatCompactTimeUntilReset(61, 61_000, seconds)).toBeNull();
    expect(compact(source)).toContain(
      compact('computeCountdownTickDelayMs(chipResetsAtMsList, Date.now())'),
    );
    expect(compact(source)).toContain(compact('window.setTimeout('));
    expect(compact(source)).not.toContain(compact('window.setInterval('));
    // 重置滚动动画: chip 最多两个窗口段, 固定两个 slot 无条件调 hook (Rules of Hooks);
    // 剩余百分比经 useQuotaResetRollup 后再格式化 (重置时 0% → 100% 快速跳动)
    expect(compact(source)).toContain(compact('const rollupA = useQuotaResetRollup(windowSlotA);'));
    expect(compact(source)).toContain(compact('const rollupB = useQuotaResetRollup(windowSlotB);'));
    // 揭晓仪式: 重置滚动启动的上升沿放一次撒花 (QuotaResetConfetti, DESIGN §14.4
    // 第三类 sanctioned motion); 不再用绿色文字 (2026-07-23 用户反馈效果差已移除)。
    // 锚点 = 正在揭晓的窗口段元素 (粒子沿整段文字宽度散布), 兜底 chip 容器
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
    // 动画身份 key: 上游窗口策略变化 / 周限口径切换只重置基线, 不误触滚动
    expect(compact(source)).toContain(compact('`codex-${slotKey}:${window.windowMinutes ?? '));
    expect(compact(source)).toContain(compact("'claude-5h'"));
    expect(compact(source)).toContain(compact('claude-weekly:'));
    // tick effect 依赖以值签名 memo 的 reset 时点列表, 动画帧不得重建定时器
    expect(compact(source)).toContain(compact('const resetsAtSignature = ['));
    expect(compact(source)).toContain(compact("...chipWindows.map((window) => window.resetsAtMs ?? 'na'),"));
    expect(compact(source)).toContain(compact('[resetsAtSignature],'));
  });

  it('shows a suspense "resetting…" segment while waiting for the post-reset snapshot', () => {
    // 悬念期: 倒计时归零、新快照未落地 → 段换成「重置中…」(呼吸省略号), 不再
    // 显示已失真的旧百分比; 新快照落地由重置滚动动画揭晓
    expect(compact(source)).toContain(compact('function isResetPending('));
    expect(compact(source)).toContain(compact('resetPending: isResetPending(resetsAtMs, nowMs)'));
    // 悬念期必须有界 (催刷是 best-effort, 离线/登出/退避时拿不到新快照); 超时
    // 回落旧值 + 窗口名。常量在 quotaResetRollup (tick 节奏踩着超时边界调度,
    // 悬念不会因慢 tick 多挂一分钟, Greptile P1 两轮, PR #546)
    expect(compact(source)).toContain(compact('RESET_PENDING_MAX_MS,'));
    // 超时侧严格小于: 排在超时边界上的 tick 必须当场退出悬念, 含等号会再等一轮
    // 慢 tick (Greptile P1 第三轮)
    expect(compact(source)).toContain(compact('&& nowMs - resetsAtMs < RESET_PENDING_MAX_MS'));
    expect(compact(source)).toContain(compact("'todaySpend.resetPendingSegment'"));
    // 省略号动画: HTML span + opacity (animate-pulse), 仅悬念期挂载 (动效红线);
    // motion-safe = 尊重 prefers-reduced-motion (review P1, PR #546)
    expect(compact(source)).toContain(
      compact('<span className="motion-safe:animate-pulse">…</span>'),
    );
    expect(compact(source)).not.toContain(compact('"animate-pulse"'));
    // 悬念期催刷通道必须与 chip 显示的配额槽一致: bridge 形态催 WHAM; Codex CLI
    // 形态显示 app-server 槽, WHAM 刷新帮不上它(靠 turn 事件 / 悬念超时兜底),
    // 不得催 —— WHAM 桶与 CLI 配额可能不同(账号多限额桶, 2026-07-24 实报 bug)
    expect(compact(source)).toContain(
      compact('if (isChatgptBridge || (isDeviceLinkRemote && usesCodexQuotaForm)) {'),
    );
    expect(compact(source)).toContain(compact('requestCodexAccountRefresh(providerId ?? undefined);'));
    expect(compact(source)).toContain(compact("requestXaiSubscriptionRefresh(providerId ?? 'xai');"));
    // 悬念期催刷按账号所在分路:远程订阅会话 / 远程 Agent 催账号所在电脑(隧道,那台节流兜底),
    // 本机订阅会话催本机;不得拿本机通道替远程会话催刷(账号不同)。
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
    // curApp / currentKeyTodaySpend 指标已于 2026-06-21 移除 (口径冗余 + key 取错桶)。
    // regression guard: 防止它被重新引入。
    expect(compact(source)).not.toContain(compact('currentKeyTodaySpend'));
    expect(compact(source)).not.toContain(compact("t('todaySpend.currentKeyLabel'"));
    expect(compact(source)).not.toContain(compact("t('todaySpend.tooltip.currentKeyUnavailable')"));
    expect(compact(source)).not.toContain(compact("'curApp'"));
  });
});

// Presentation contracts use real provider inputs instead of pinning helper names or JSX branches.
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

  // Unit: the rendered card previously ignored the native display name when its machine code was pro.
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
