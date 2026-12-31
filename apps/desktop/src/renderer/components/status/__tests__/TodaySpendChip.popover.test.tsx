// @vitest-environment jsdom

import { act, cleanup, fireEvent, render as renderUI, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReactElement } from 'react';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

function render(ui: ReactElement) {
  return renderUI(ui, { wrapper: ConfirmDialogProvider });
}

import { mergeClaudeSubscriptionUsageSnapshot, parseClaudeSdkRateLimitInfo, type ClaudeSubscriptionUsageSnapshot } from '../../../../shared/claudeSubscriptionUsage';
import type { RateLimitSnapshot } from '@/hooks/useAccountUsage';
import type { XaiSubscriptionUsageSnapshot } from '../../../../shared/xaiSubscriptionUsage';
import type { ClaudeAccountUsageSnapshot } from '@/hooks/useClaudeAccountUsage';
import { DEFAULT_USAGE_CURRENCY, type RegionalMoney } from '../../../../shared/regionalMoney';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelAccessCreditUsage } from '../../../../shared/modelAccess';
import type { RouteBalance } from '@/features/model-groups/relationGraph';

const mocks = vi.hoisted(() => ({
  claudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  codexSnapshot: null as RateLimitSnapshot | null,
  xaiSnapshot: null as XaiSubscriptionUsageSnapshot | null,
  gatewaySnapshot: null as ClaudeAccountUsageSnapshot | null,
  creditSnapshot: null as ModelAccessCreditUsage | null,
  generation: 0,
  getCreditUsage: vi.fn(),
  getBalance: vi.fn(),
  sessionTokens: null as number | null,
  codexAuthInjection: null as string | null,
  providers: [] as ProviderView[],
  accountSnapshots: {} as Record<string, RateLimitSnapshot>,
  displaySnapshot: {
    historyLoaded: false,
    messages: [] as Array<Record<string, unknown>>,
  },
  sessionUsage: {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: null,
  } as SessionUsageMoney,
  openExternal: vi.fn(() => Promise.resolve()),
  refreshCodexRateLimits: vi.fn(),
  resetSnapshot: null as MobileCodexRateLimitsResult | null,
  consumeReset: vi.fn(),
  fetchProviderAccountUsage: vi.fn(),
  codexQuotaReadFailed: false,
  codexQuotaRefreshing: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, options: Record<string, string | number> = {}) => {
      const templates: Record<string, string> = {
        'quotaCard.usageTitle': '用量明细',
        'settings.providers.xd.title': 'Cindy AI',
        'quotaCard.staleData': '数据更新于 {{minutes}} 分钟前',
        'todaySpend.openXaiUsage': '打开 Grok 用量页面',
        'todaySpend.codex.sessionTokensLine': '本任务 Token {{tokens}}',
        'quotaCard.speedLabel': '速度',
        'quotaCard.rateValue': '{{rate}} tokens/秒',
        'todaySpend.openClaudeUsage': '打开 Claude 用量页面',
        'todaySpend.openCodexUsage': '打开 Codex 用量页面',
        'todaySpend.claude.weeklyLabel': '周限',
        'todaySpend.claude.totalWeeklyLabel': '总周',
        'todaySpend.claude.temporarilyLimited': '暂时受限',
        'quotaCard.limitRejected': '已触发套餐限额',
        'todaySpend.claude.modelWeeklyLabel': '{{model}} 周限',
        'todaySpend.claude.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.codex.weekWindow': '周限',
        'todaySpend.codex.limitWindow': '限额',
        'todaySpend.codex.daysWindow': '{{days}}天',
        'todaySpend.codex.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.sessionCostLabel': '本任务 {{cost}}',
        'todaySpend.sessionValueEstimateLabel': '本任务估值 {{cost}}',
        'billing.balance.title': '可用余额',
        'todaySpend.quotaReadFailed': '配额读取失败',
        'todaySpend.quotaNotProvided': '未提供配额',
        'todaySpend.quotaStale': '数据已过期',
        'todaySpend.tooltip.creditUsed': '账号已用 {{used}} · 总额 {{total}}',
        'settings.providers.anthropic.title': 'Anthropic',
        'todaySpend.tooltip.sessionUsed': '本任务已用 {{cost}}',
        'todaySpend.codex.sessionValueLabel': '本任务价值 {{cost}}',
        'todaySpend.sessionEstimateLabel': '本任务估算费用 {{cost}}',
        'providerAccountUsage.deepSeek.chipBalance': '余额 {{balance}}',
        'providerAccountUsage.deepSeek.balanceLine': '总额 {{total}}（赠送 {{granted}} · 充值 {{toppedUp}}）',
        'todaySpend.unit.day': '天',
        'todaySpend.unit.hour': '小时',
        'todaySpend.unit.minute': '分钟',
        'todaySpend.unit.second': '秒',
        'providerAccountUsage.stepFunPlan.expiresIn': '{{time}}后到期',
        'quotaCard.fiveHourLabel': '5 小时',
        'quotaCard.weeklyLabel': '周限',
        'quotaCard.includedLabel': '其中 {{name}}',
        'quotaCard.modelWeeklyLabel': '{{model}} 周限',
        'quotaCard.usedPercent': '已用 {{percent}}%',
        'quotaCard.remainingPercent': '剩余 {{percent}}%',
        'quotaCard.resetAt': '{{at}} 重置',
        'quotaCard.resetIn': '{{duration}}后重置',
        'quotaCard.turnCostUnavailable': '本轮费用暂无法估算',
        'quotaCard.tokenLabel': 'Token',
        'quotaCard.tokenBreakdown': '（输入 {{input}} · 输出 {{output}}）',
        'usageHistory.byModel.col.hitRate': '缓存命中率',
        'quotaCard.cacheLabel': '缓存',
        'quotaCard.timeLabel': '耗时',
        'quotaCard.timeAndRateValue': '{{duration}} 速度：{{rate}} token/秒',
        'quotaCard.modelLabel': '模型',
        'providerAccountUsage.commandCode.creditsLine': '剩余 {{remaining}} / {{total}} credits',
        'providerAccountUsage.vercel.balance': '团队 API 余额 {{amount}}',
        'providerAccountUsage.vercel.passRemaining': 'Token Pass 剩余 {{amount}}',
        'providerAccountUsage.vercel.passUnreadable': 'Token Pass 余额暂时无法读取',
        'providerAccountUsage.vercel.passResetsAt': 'Token Pass 恢复时间 {{at}}',
        'providerAccountUsage.vercel.windowUsed': '5 小时窗口已用 {{used}} / {{limit}}',
        'providerAccountUsage.vercel.windowResetsAt': '5 小时窗口恢复时间 {{at}}',
        'quotaCard.waiting': '等待额度数据',
        'quotaCard.latestMessageTitle': '最近一轮',
        'chat.messageActionBar.userTurnCostDetailsTitle': '本轮明细',
        'quotaCard.costLine': '本轮消耗：{{cost}}',
        'quotaCard.valueLine': '本轮 token 价值：{{cost}}',
        'quotaCard.estimateLine': '本轮估算费用：{{cost}}',
        'quotaCard.noBilledCost': '本轮费用暂不可用，仅显示用量',
        'usageDetails.costBreakdownHeader': '按模型拆分：',
        'usageDetails.durationSeconds': '{{value}}秒',
        'usageDetails.durationMinutesSeconds': '{{minutes}}分 {{seconds}}秒',
        'usageDetails.modelCostLine': '· {{model}} {{cost}}',
        'usageDetails.cacheLine': '缓存拆分：读取 {{read}} · 写入 {{create}} · 命中率 {{rate}}',
        'usageDetails.cacheLineNoRate': '缓存拆分：读取 {{read}} · 写入 {{create}}',
        'usageDetails.multipleModels': '{{count}} 个模型',
        'usageDetails.suggestion.lowCache': '缓存命中率偏低，本轮较多上下文重新计费',
      };
      return (templates[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) =>
        String(options[name] ?? ''),
      );
    },
  }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ hasSavedKey: false, isReconciling: false }),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: mocks.providers }),
}));
vi.mock('@/hooks/useClaudeOAuthConnected', () => ({
  useClaudeOAuthConnected: () => true,
}));
vi.mock('@/hooks/useClaudeSessionRoute', () => ({
  useClaudeSessionRoute: () => null,
}));
vi.mock('@/hooks/useSessionUsageMoney', () => ({
  useSessionUsageMoney: () => mocks.sessionUsage,
}));
vi.mock('@/hooks/useSessionTokens', () => ({ useSessionTokens: () => mocks.sessionTokens }));
vi.mock('@/hooks/useAccountUsage', () => ({
  requestCodexAccountRefresh: vi.fn(),
  useAccountUsage: (
    _: unknown,
    kind: unknown,
    _source: unknown,
    _model: unknown,
    providerId: string,
  ) => (kind ? (mocks.accountSnapshots[providerId] ?? mocks.codexSnapshot) : null),
}));
vi.mock('@/hooks/useClaudeAccountUsage', () => ({
  useClaudeAccountUsage: (enabled: boolean) => (enabled ? mocks.gatewaySnapshot : null),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalDataOwnerGeneration: () => mocks.generation,
  useAuth: () => ({
    dataOwnerId: 'test', dataOwnerGeneration: mocks.generation, mode: 'cloud',
    user: { membershipKind: mocks.creditSnapshot ? 'personal' : 'org' },
  }),
}));
vi.mock('@/hooks/useClaudeSubscriptionUsage', () => ({
  requestClaudeSubscriptionRefresh: vi.fn(),
  useClaudeSubscriptionUsage: () => mocks.claudeSnapshot,
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: mocks.codexAuthInjection }),
}));
vi.mock('@/hooks/useCodexRateLimits', () => ({
  useCodexRateLimits: () => ({
    snapshot: mocks.resetSnapshot,
    refresh: mocks.refreshCodexRateLimits,
    failed: mocks.codexQuotaReadFailed,
    refreshing: mocks.codexQuotaRefreshing,
  }),
}));
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: () => null,
  useRemoteCodexRefreshState: () => ({ failed: false, refreshing: false }),
  requestRemoteCodexLiveRefresh: () => undefined,
  requestRemoteCodexAccountRefresh: () => undefined,
  useRemoteClaudeAccountUsage: () => null,
  useRemoteXaiSubscriptionUsage: () => null,
  requestRemoteXaiSubscriptionRefresh: () => undefined,
  useRemoteXaiRateLimit: () => null,
  selectRemoteCodexAccountUsage: () => null,
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  useRemoteClaudeSubscriptionUsage: () => null,
  requestRemoteClaudeSubscriptionRefresh: () => undefined,
}));
vi.mock('@/hooks/useRemoteClaudeSessionRoute', () => ({
  useRemoteClaudeSessionRoute: () => null,
}));
vi.mock('@/hooks/useXaiSubscriptionUsage', () => ({
  useXaiSubscriptionUsage: (enabled: boolean) => (enabled ? mocks.xaiSnapshot : null),
  requestXaiSubscriptionRefresh: vi.fn(),
}));
vi.mock('@/hooks/useXaiRateLimit', () => ({ useXaiRateLimit: () => null }));
vi.mock('../QuotaResetConfetti', () => ({
  QuotaResetConfetti: () => <span data-testid="quota-reset-confetti" />,
}));
vi.mock('@/components/chat/ChatDisplaySnapshotContext', () => ({
  useChatDisplaySnapshot: () => mocks.displaySnapshot,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => mocks.displaySnapshot,
    hasClearedHistory: () => false,
    subscribe: () => () => undefined,
  },
}));

import { TodaySpendChip } from '../TodaySpendChip';
import { QuotaFullCelebrations, quotaFullCelebrations } from '../quotaFullCelebrations';

const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';
const TURN_USAGE_DETAILS = {
  inputTokens: 2,
  outputTokens: 16,
  cacheReadTokens: 0,
  cacheCreateTokens: 74_000,
  totalTokens: 74_018,
  cacheHitRate: 0,
  durationMs: 400,
  turnDurationMs: 12_345,
  model: 'claude-opus-5[1m]',
};

function usdMoney(
  amount: number,
  kind: 'actual-cost' | 'value-estimate' = 'actual-cost',
): RegionalMoney {
  return {
    amount,
    currency: 'USD',
    approximate: kind === 'value-estimate',
    kind,
    ...(kind === 'value-estimate' ? { estimateReasons: ['subscription-value'] } : {}),
  };
}

function setLatestUsageMessage(overrides: Record<string, unknown> = {}) {
  mocks.displaySnapshot.messages = [
    {
      clientId: 'assistant-1',
      role: 'assistant',
      turnMoney: usdMoney(0.46),
      turnUsageDetails: TURN_USAGE_DETAILS,
      ...overrides,
    },
  ];
}

function renderClaudeSubscriptionChip() {
  return render(
    <TodaySpendChip
      vendorKey="cc"
      providerId="anthropic"
      modelId="claude-opus-5[1m]"
      sessionId="session-1"
    />,
  );
}

function openCardFromHover() {
  const trigger = screen.getByTestId('task-usage-trigger');
  fireEvent.mouseEnter(trigger);
  act(() => vi.advanceTimersByTime(300));
  return { trigger, card: screen.getByTestId('quota-hover-card') };
}

beforeEach(() => {
  const history = new QuotaFullCelebrations();
  vi.spyOn(quotaFullCelebrations, 'observe').mockImplementation(history.observe.bind(history));
  vi.useFakeTimers();
  setLatestUsageMessage();
  mocks.displaySnapshot.historyLoaded = false;
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: null,
  };
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    subscriptionType: 'max',
    sevenDay: { utilization: 34, resetsAt: Date.now() / 1000 + 86_400 },
  };
  mocks.codexSnapshot = null;
  mocks.resetSnapshot = null;
  mocks.consumeReset.mockReset();
  mocks.codexQuotaReadFailed = false;
  mocks.codexQuotaRefreshing = false;
  mocks.xaiSnapshot = null;
  mocks.gatewaySnapshot = null;
  mocks.creditSnapshot = null;
  mocks.generation++;
  mocks.getCreditUsage.mockReset().mockImplementation(async () => mocks.creditSnapshot);
  mocks.getBalance.mockReset();
  mocks.sessionTokens = null;
  mocks.codexAuthInjection = null;
  mocks.providers = [];
  mocks.accountSnapshots = {};
  mocks.fetchProviderAccountUsage.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openExternal: mocks.openExternal,
      billing: { getCreditUsage: mocks.getCreditUsage, getBalance: mocks.getBalance },
      maker: { fetchProviderAccountUsage: mocks.fetchProviderAccountUsage, usage: { consumeCodexRateLimitReset: mocks.consumeReset } },
    },
  });
});

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([
  { loaded: true, outputOnly: false, expected: '60%' },
  { loaded: true, outputOnly: true, expected: null },
  { loaded: false, outputOnly: false, expected: null },
])('shows the weighted session cache rate only for complete input ($loaded, $outputOnly)', ({
  loaded, outputOnly, expected,
}) => {
  mocks.codexAuthInjection = 'env-key';
  mocks.displaySnapshot.historyLoaded = loaded;
  mocks.sessionTokens = 420;
  mocks.displaySnapshot.messages = ['openai', 'deepseek'].map((providerId, index) => {
    const totalTokens = index ? 310 : 110;
    const counts = {
      inputTokens: outputOnly ? 0 : index ? 40 : 100,
      cacheReadTokens: !outputOnly && index ? 240 : 0,
      cacheCreateTokens: !outputOnly && index ? 20 : 0,
      outputTokens: outputOnly ? totalTokens : 10,
    };
    return {
      clientId: providerId, role: 'assistant',
      turnUsageDetails: {
        providerId, ...counts, totalTokens, cacheHitRate: outputOnly ? null : index ? 0.8 : 0,
        perModelTokens: index ? [{ model: 'deepseek-reasoner', ...counts }] : undefined,
      },
    };
  });

  render(<TodaySpendChip vendorKey="codex" modelId="gpt-6-astra" sessionId="session-1" />);
  const usage = within(openCardFromHover().card).getByTestId('quota-session-usage');
  if (expected) {
    expect(within(usage).getByTestId('quota-provider-breakdown')).toBeTruthy();
    expect(usage.textContent).toContain(`缓存命中率 ${expected}`);
  } else {
    expect(usage.textContent).not.toContain('缓存命中率');
  }
});

it.each([
  ['codex', 'codex/gpt-6-astra'],
  ['codex', 'gpt-6-astra'],
  ['pi', 'deepseek-reasoner'],
] as const)('shows the gateway as current on the default %s route (%s) before its next receipt', (vendorKey, modelId) => {
  mocks.codexAuthInjection = 'env-key';
  mocks.displaySnapshot.historyLoaded = true;
  mocks.displaySnapshot.messages = ['openai', 'deepseek'].map((providerId) => ({
    clientId: providerId,
    role: 'assistant',
    turnUsageDetails: { ...TURN_USAGE_DETAILS, providerId },
  }));

  render(<TodaySpendChip vendorKey={vendorKey} modelId={modelId} sessionId="session-1" />);
  const { card } = openCardFromHover();
  const breakdown = within(card).getByTestId('quota-provider-breakdown');
  expect(breakdown.querySelector('[data-segment-role="current"]')?.textContent).toContain('Cindy AI');
  expect(breakdown.querySelector('[data-segment-role="previous"]')?.textContent).toContain('DeepSeek');
});

it.each([
  { providerId: 'custom-magpie', modelId: 'magpie-mix', metadata: { opaqueModelId: true } },
  { providerId: 'custom-magpie', modelId: 'magpie-mix', metadata: { discoveredSource: { kind: 'magpie', providerId: 'gateway-catalog' } } },
  { providerId: 'anthropic', modelId: 'opus', metadata: null },
  { providerId: 'anthropic', modelId: 'sonnet[1m]', metadata: null },
] as const)('keeps the task total when a selection delegates the serving model ($modelId)', ({ providerId, modelId, metadata }) => {
  mocks.providers = metadata ? [{
    id: providerId,
    name: 'Magpie',
    models: { 'claude-code': [{ id: modelId, name: 'Magpie Mix', ...metadata }] },
  } as unknown as ProviderView] : [];
  mocks.displaySnapshot.historyLoaded = true;
  mocks.displaySnapshot.messages = [
    { model: 'claude-sonnet-4-6', tokens: 1_000, cost: 1 },
    { model: 'claude-opus-4-6', tokens: 9_000, cost: 2 },
  ].map(({ model, tokens, cost }) => ({
    clientId: model,
    role: 'assistant',
    turnMoney: usdMoney(cost),
    turnUsageDetails: {
      providerId, model, inputTokens: tokens, totalTokens: tokens,
      outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, cacheHitRate: null,
    },
  }));
  mocks.sessionUsage = { actualMoney: usdMoney(3), totalMoney: usdMoney(3), estimatedValueMoney: null };

  render(<TodaySpendChip vendorKey="cc" providerId={providerId} modelId={modelId} sessionId="session-1" />);
  const { card } = openCardFromHover();
  expect(within(card).queryByTestId('quota-provider-breakdown')).toBeNull();
  const total = within(card).getByTestId('quota-session-usage');
  expect(total.textContent).toContain('10.0k');
  expect(total.textContent).toContain('$3.00');
});

it.each<{
  vendorKey: 'cc' | 'codex' | 'pi';
  providerId: string;
  upstream?: string;
  label: string;
  url: string | null;
}>([
  { vendorKey: 'cc', providerId: 'anthropic', label: '打开 Claude 用量页面', url: 'https://claude.ai/settings/usage' },
  { vendorKey: 'codex', providerId: 'openai', label: '打开 Codex 用量页面', url: 'https://chatgpt.com/settings/usage' },
  { vendorKey: 'pi', providerId: 'xai', label: '打开 Grok 用量页面', url: 'https://grok.com' },
  { vendorKey: 'pi', providerId: 'deepseek', upstream: 'https://api.deepseek.com', label: 'providerAccountUsage.openDashboard', url: 'https://platform.deepseek.com/usage' },
  { vendorKey: 'pi', providerId: 'glm', upstream: 'https://open.bigmodel.cn/api/coding/paas/v4', label: 'providerAccountUsage.zhipuCodingPlan.usage', url: 'https://www.bigmodel.cn/coding-plan/personal/usage' },
  { vendorKey: 'pi', providerId: 'zai', upstream: 'https://api.z.ai/api/coding/paas/v4', label: 'providerAccountUsage.zhipuCodingPlan.usage', url: 'https://z.ai/manage-apikey/coding-plan/personal/my-plan' },
  { vendorKey: 'cc', providerId: 'xd', label: '用量明细', url: null },
])('opens details and keeps the selected $providerId dashboard inside the panel', async ({ vendorKey, providerId, upstream, label, url }) => {
  if (upstream) {
    mocks.providers = [{
      id: providerId, auth: { method: 'apiKey' },
      routing: { pi: { upstream, authStrategy: 'api-key-header' } },
    } as ProviderView];
    mocks.fetchProviderAccountUsage.mockResolvedValue({ status: 'unavailable', error: 'auth', dashboardUrl: url });
  }
  render(<TodaySpendChip vendorKey={vendorKey} providerId={providerId} sessionId="session-1" />);
  await act(async () => {});
  fireEvent.click(screen.getByTestId('task-usage-trigger'));
  expect(mocks.openExternal).not.toHaveBeenCalled();
  const card = screen.getByTestId('quota-hover-card');
  if (url) {
    fireEvent.click(within(card).getByRole('button', { name: label }));
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  }
});

it.each(['auth', 'network'])('shows API account %s errors instead of waiting forever', async (error) => {
  mocks.providers = [{
    id: 'deepseek', auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
  } as ProviderView];
  mocks.fetchProviderAccountUsage.mockResolvedValue({ status: 'unavailable', error });
  render(<TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="session-1" />);
  await act(async () => {});
  act(() => screen.getByTestId('task-usage-trigger').focus());
  const card = screen.getByTestId('quota-hover-card');
  expect(within(card).getByText(`providerAccountUsage.error.${error}`)).toBeTruthy();
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('配额读取失败');
  expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('未提供');
  expect(within(card).queryByText('等待额度数据')).toBeNull();
});

it('ticks the Step Plan expiry on the closed chip and labels it separately from a real reset', async () => {
  mocks.providers = [{
    id: 'stepfun-plan',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    routing: { pi: { upstream: 'https://api.stepfun.com/step_plan', authStrategy: 'api-key-header' } },
  } as ProviderView];
  const now = Date.now();
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    stale: false,
    snapshot: {
      kind: 'stepfun-plan-quota',
      fetchedAt: now,
      buckets: [
        { total: '100', remaining: '61', usedPercent: 39, resetsAt: null, expiresAt: now + 30_000 },
        { total: '100', remaining: '80', usedPercent: 20, resetsAt: now + 40_000, expiresAt: now + 50_000 },
      ],
    },
  });
  const view = render(<TodaySpendChip vendorKey="pi" providerId="ordinary-api" sessionId="session-1" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  view.rerender(<TodaySpendChip vendorKey="pi" providerId="stepfun-plan" sessionId="session-1" />);
  await act(async () => {});
  const chip = screen.getByTestId('task-usage-trigger');
  expect(chip.textContent).toContain('20秒后到期');
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(chip.textContent).toContain('19秒后到期');
  const { card } = openCardFromHover();
  expect(within(card).getByText('providerAccountUsage.stepFunPlan.expiresAt')).toBeTruthy();
  expect(within(card).getByText('providerAccountUsage.stepFunPlan.resetsAt')).toBeTruthy();
});

it('switches the closed Coding Plan chip to its weekly window when the exhausted short window resets', async () => {
  mocks.providers = [{
    id: 'coding-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: 'https://coding.dashscope.aliyuncs.com/v1',
      catalogPresetId: 'aliyun-bailian-coding', authStrategy: 'api-key-header',
    } },
  } as ProviderView];
  const now = Date.now();
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready', stale: false,
    snapshot: { kind: 'bailian-coding-quota', level: 'pro', fetchedAt: now, windows: [
      { id: 'per5Hour', remaining: 0, total: 100, resetsAt: now + 2_000 },
      { id: 'perWeek', remaining: 800, total: 1000, resetsAt: null },
    ] },
  });
  render(<TodaySpendChip vendorKey="codex" providerId="coding-bailian" sessionId="session-1" />);
  await act(async () => {});
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toMatch(/(?:^|[^0-9])0%/);
  const initialReadCount = mocks.fetchProviderAccountUsage.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(trigger.textContent).toMatch(/(?:^|[^0-9])0%/);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(trigger.textContent).toContain('80%');
  expect(mocks.fetchProviderAccountUsage).toHaveBeenCalledTimes(initialReadCount);
});

it.each(['personal', 'coding'] as const)('shows retained Bailian %s quota only in the stale task usage card', async (plan) => {
  const coding = plan === 'coding';
  const preset = coding ? 'aliyun-bailian-coding' : 'aliyun-bailian-token-plan-cn';
  mocks.providers = [{
    id: 'stale-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: coding ? 'https://coding.dashscope.aliyuncs.com/v1' : 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: preset, usagePresetId: preset,
      authStrategy: 'api-key-header',
    } },
  } as ProviderView];
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    stale: true,
    snapshot: coding
      ? { kind: 'bailian-coding-quota', level: 'pro', fetchedAt: Date.now(),
          windows: [{ id: 'perWeek', remaining: 63, total: 100, resetsAt: null }] }
      : { kind: 'bailian-personal-quota', usedPercent: 37, resetsAt: null, fetchedAt: Date.now() },
  });

  render(<TodaySpendChip vendorKey="codex" providerId="stale-bailian" sessionId="session-1" />);
  await act(async () => {});
  const { card } = openCardFromHover();

  expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('63%');
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('数据已过期');
  expect(within(card).getByTestId('quota-status').textContent).toContain('providerAccountUsage.kimi.stale');
  expect(within(card).getByTestId('quota-window').textContent).toContain('63%');
});

it('explains that Bailian must be connected before showing account quota', async () => {
  mocks.providers = [{
    id: 'personal-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn', usagePresetId: 'aliyun-bailian-token-plan-cn',
      authStrategy: 'api-key-header',
    } },
  } as ProviderView];
  mocks.fetchProviderAccountUsage.mockResolvedValue({ status: 'unavailable', error: 'no-credentials' });

  render(<TodaySpendChip vendorKey="codex" providerId="personal-bailian" sessionId="session-1" />);
  await act(async () => {});
  const { card } = openCardFromHover();
  expect(within(card).getByText('providerAccountUsage.bailian.error.no-credentials')).toBeTruthy();
});

it('renders MiMo Token Plan chip and popover with expiry and hides expired non-renewing cycles', async () => {
  mocks.providers = [{
    id: 'xiaomi-mimo-token-plan-cn',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' } },
  } as ProviderView];
  const now = Date.now();
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    stale: false,
    agent: 'codex',
    snapshot: {
      kind: 'mimo-token-plan-quota',
      planCode: 'max',
      periodStartAt: now - 10 * 86_400_000,
      resetsAt: now + 5 * 86_400_000,
      totalCredits: 50_000_000,
      usedCredits: 10_000_000,
      remainingCredits: 40_000_000,
      usedPercent: 20,
      autoRenew: false,
      fetchedAt: now,
    },
  });

  const view = render(<TodaySpendChip vendorKey="codex" providerId="xiaomi-mimo-token-plan-cn" sessionId="session-1" />);
  await act(async () => {});
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('80%');
  const { card } = openCardFromHover();
  expect(within(card).getByText('MAX')).toBeTruthy();
  expect(within(card).getByText('providerAccountUsage.mimo.creditsLine')).toBeTruthy();
  expect(within(card).getByText('providerAccountUsage.mimo.expiresAt')).toBeTruthy();
  fireEvent.click(within(card).getByRole('button', { name: 'providerAccountUsage.mimo.usage' }));
  expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith('https://platform.xiaomimimo.com/#/console/plan-manage');

  view.unmount();
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    stale: false,
    agent: 'codex',
    snapshot: {
      kind: 'mimo-token-plan-quota',
      planCode: 'max',
      periodStartAt: now - 40 * 86_400_000,
      resetsAt: now - 1_000,
      totalCredits: 50_000_000,
      usedCredits: 10_000_000,
      remainingCredits: 40_000_000,
      usedPercent: 20,
      autoRenew: false,
      fetchedAt: now,
    },
  });
  const expiredView = render(<TodaySpendChip vendorKey="codex" providerId="xiaomi-mimo-token-plan-cn" sessionId="session-1" />);
  await act(async () => {});
  expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('80%');
  const expiredCard = openCardFromHover().card;
  expect(within(expiredCard).getByText('quotaCard.noWindows')).toBeTruthy();

  expiredView.unmount();
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    stale: true,
    error: 'network',
    agent: 'codex',
    snapshot: {
      kind: 'mimo-token-plan-quota',
      planCode: 'pro',
      periodStartAt: now - 40 * 86_400_000,
      resetsAt: now - 1_000,
      totalCredits: 10_000_000,
      usedCredits: 1_500_000,
      remainingCredits: 8_500_000,
      usedPercent: 15,
      autoRenew: true,
      fetchedAt: now - 60_000,
    },
  });
  render(<TodaySpendChip vendorKey="codex" providerId="xiaomi-mimo-token-plan-cn" sessionId="session-1" />);
  await act(async () => {});
  expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('85%');
  const staleExpiredCard = openCardFromHover().card;
  expect(within(staleExpiredCard).getByText('quotaCard.noWindows')).toBeTruthy();
  expect(within(staleExpiredCard).queryByRole('progressbar')).toBeNull();
  expect(within(staleExpiredCard).queryByText('providerAccountUsage.mimo.creditsLine')).toBeNull();
  expect(within(staleExpiredCard).getByTestId('quota-status').textContent).toContain('providerAccountUsage.kimi.stale');
});

it('renders Command Code windows, live countdown, and monthly credits in the task popover', async () => {
  mocks.providers = [{
    id: 'command-code',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    routing: {
      codex: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
      'claude-code': { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' },
    },
  } as ProviderView];
  const now = Date.now();
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready', stale: false, agent: 'codex',
    snapshot: {
      kind: 'command-code-quota', planId: 'goat', fetchedAt: now,
      monthlyCredits: 68.5, monthlyCreditsGranted: 100,
      windows: [
        { id: 'fiveHour', usedPercent: 25, resetsAt: now + 50_000 },
        { id: 'weekly', usedPercent: 40, resetsAt: null },
        { id: 'monthly', usedPercent: 31.5, resetsAt: now + 2_000 },
      ],
    },
  });

  render(<TodaySpendChip vendorKey="codex" providerId="command-code" sessionId="session-1" />);
  await act(async () => {});
  expect(mocks.fetchProviderAccountUsage).toHaveBeenCalledWith({ providerId: 'command-code', agent: 'codex', forceRefresh: false });
  const chip = screen.getByTestId('task-usage-trigger');
  expect(chip.textContent).toContain('50秒');
  expect(chip.textContent).toContain('75%');
  expect(chip.textContent).toContain('60%');
  const { card } = openCardFromHover();
  expect(within(card).getByText('GOAT')).toBeTruthy();
  expect(within(card).getByText('剩余 68.5 / 100 credits')).toBeTruthy();
  expect(within(card).getAllByRole('progressbar')).toHaveLength(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(chip.textContent).toContain('48秒');
  expect(within(card).queryByText('剩余 68.5 / 100 credits')).toBeNull();
  expect(within(card).getAllByRole('progressbar')).toHaveLength(2);
});

describe('TodaySpendChip credit snapshot time', () => {
  function creditSnapshot(observedAt: string): ModelAccessCreditUsage {
    return {
      available: '60',
      plan: { remaining: '60', used: '40', total: '100' },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '0', used: '0', total: '0' },
      promotionalGrants: [],
      promotionalGrantsComplete: true,
      promotionalGrantConsistency: 'OBSERVED',
      ledgerUpdatedAt: null,
      scale: 9,
      observedAt,
    };
  }

  function gatewayChip() {
    return <TodaySpendChip vendorKey="cc" providerId="xd" sessionId="session-1" />;
  }

  function openUsageCard() {
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    return screen.getByTestId('quota-hover-card');
  }

  it.each([
    { dailyLimitEnabled: true, todaySpend: 3, daily: true, warning: false },
    { dailyLimitEnabled: true, todaySpend: null, daily: false, warning: true },
    { dailyLimitEnabled: false, todaySpend: null, daily: false, warning: false },
    { dailyLimitEnabled: false, todaySpend: 3, daily: false, warning: false },
    { dailyLimitEnabled: undefined, todaySpend: 3, daily: true, warning: false },
    { dailyLimitEnabled: undefined, todaySpend: null, daily: false, warning: true },
  ])('respects the daily limit state %j', ({ dailyLimitEnabled, todaySpend, daily, warning }) => {
    mocks.gatewaySnapshot = {
      spend: 40, maxBudget: 100, currency: 'CNY', fetchedAt: Date.now(),
      todaySpend, ...(dailyLimitEnabled === undefined ? {} : { dailyLimitEnabled }),
    };
    render(gatewayChip());
    expect(screen.getByRole('button', { name: '用量明细' }).textContent?.includes('todaySpend.dailyLimitLabel')).toBe(daily);
    const card = openUsageCard();
    expect(Boolean(within(card).queryByText('quotaCard.dailyLabel'))).toBe(daily);
    expect(Boolean(within(card).queryByText('todaySpend.tooltip.dailyUnavailable'))).toBe(warning);
    expect(within(card).getByText('quotaCard.monthlyLabel')).toBeTruthy();
  });

  const symbol = DEFAULT_USAGE_CURRENCY === 'CNY' ? '¥' : '$';

  it('switches one task from Cindy AI to a subscription to a custom API without carrying over quota', async () => {
    mocks.creditSnapshot = {
      ...creditSnapshot(new Date().toISOString()), available: '7.123456789',
      plan: { remaining: '7.123456789', used: '2.876543211', total: '10' },
    };
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 28, resetsAt: Date.now() / 1000 + 7200 },
    };
    mocks.providers = [{
      id: 'ordinary-api', name: 'My API', source: 'user', connected: true, agents: ['pi'],
      auth: { method: 'apiKey' }, models: {},
      routing: { pi: { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header' } },
    }];
    mocks.sessionUsage.totalMoney = usdMoney(0.11);
    const task = (providerId: string) => <TodaySpendChip vendorKey="pi" providerId={providerId} sessionId="session-1" />;
    const view = render(task('xd'));
    await act(async () => {});
    const { trigger, card } = openCardFromHover();
    for (const element of [trigger, card]) {
      expect(element.textContent).toContain('Cindy AI');
      expect(element.textContent).toContain(`可用余额 ${symbol}7.12`);
    }
    expect(trigger.textContent).toContain('本任务 $0.11');
    expect(mocks.getBalance).not.toHaveBeenCalled();

    view.rerender(task('anthropic'));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(trigger.textContent).not.toContain('7.12');
    expect(trigger.textContent).toContain('Anthropic');
    expect(trigger.textContent).toContain('72%');
    expect(trigger.textContent).toContain('2小时');
    expect(trigger.textContent).toContain('本任务 $0.11');
    const subscription = openCardFromHover().card;
    expect(subscription.textContent).toContain('Claude');
    expect(subscription.textContent).not.toContain('7.12');

    view.rerender(task('ordinary-api'));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(trigger.textContent).toContain('本任务 $0.11');
    for (const element of [trigger, openCardFromHover().card]) {
      expect(element.textContent).toContain('My API');
      expect(element.textContent).toContain('未提供配额');
      expect(element.textContent).not.toMatch(/72%|7\.12|Cindy AI/);
    }
    expect(mocks.getCreditUsage).toHaveBeenCalledTimes(1);
    expect(mocks.fetchProviderAccountUsage).not.toHaveBeenCalled();
  });

  it.each([
    ['0', undefined, `${symbol}0.00`],
    ['0.000000000', '5', `-${symbol}5.00`],
    ['0', '0.000000001', `-(<${symbol}0.01)`],
    ['20', '5', `${symbol}20.00`],
  ])('applies billing debt rules (available %s, debt %s)', async (available, debtCredits, expected) => {
    mocks.creditSnapshot = {
      ...creditSnapshot(new Date().toISOString()), available, debtCredits,
      plan: { remaining: available, used: '0', total: available },
    };
    render(gatewayChip());
    await act(async () => {});
    const { trigger, card } = openCardFromHover();
    for (const element of [trigger, card]) {
      expect(element.textContent).toContain(`可用余额 ${expected}`);
      expect(element.textContent).not.toContain('未提供');
    }
    if (available === '20') expect(within(card).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
    else expect(within(card).queryByRole('progressbar')).toBeNull();
  });

  it('falls back to basic balance and discards a late fallback from a previous selection', async () => {
    mocks.creditSnapshot = creditSnapshot(new Date().toISOString());
    mocks.getCreditUsage.mockRejectedValue(new Error('offline'));
    const previous = Promise.withResolvers<{ available: string }>();
    mocks.getBalance.mockReturnValueOnce(previous.promise).mockResolvedValueOnce({
      available: '0', debtCredits: '5', observedAt: new Date().toISOString(),
    });
    const view = render(gatewayChip());
    await act(async () => {});
    expect(mocks.getBalance).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('未提供');
    view.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-1" />);
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('66%');
    view.rerender(gatewayChip());
    await act(async () => {});
    const { trigger, card } = openCardFromHover();
    expect(trigger.textContent).toContain(`可用余额 -${symbol}5.00`);
    await act(async () => { previous.resolve({ available: '999' }); });
    for (const element of [trigger, card]) {
      expect(element.textContent).toContain(`可用余额 -${symbol}5.00`);
      expect(element.textContent).not.toMatch(/999|66%/);
    }
  });

  it('matches the billing page ledger fixture and ignores a slower credit read from the same source', async () => {
    mocks.creditSnapshot = creditSnapshot(new Date().toISOString());
    const earlier = Promise.withResolvers<ModelAccessCreditUsage>();
    mocks.getCreditUsage.mockReturnValueOnce(earlier.promise).mockRejectedValueOnce(new Error('offline'));
    mocks.getBalance.mockResolvedValueOnce({
      planCredits: '7.000000001', purchasedCredits: '5.000000002', promotionalCredits: '0.345678898',
      available: '12.345678901', scale: 9, observedAt: new Date(Date.now() + 60_000).toISOString(),
    });
    render(gatewayChip());
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    const { trigger, card } = openCardFromHover();
    expect(trigger.textContent).toContain(`可用余额 ${symbol}12.35`);
    await act(async () => { earlier.resolve(creditSnapshot(new Date().toISOString())); });
    expect(trigger.textContent).toContain(`可用余额 ${symbol}12.35`);
    expect(card.textContent).toContain(`可用余额 ${symbol}12.35`);
    expect(within(card).queryByRole('progressbar')).toBeNull();
  });

  it('distinguishes failed reads from unsupported balances after a successful poll', async () => {
    mocks.creditSnapshot = creditSnapshot(new Date().toISOString());
    render(gatewayChip());
    await act(async () => {});
    const { trigger, card } = openCardFromHover();
    expect(trigger.textContent).toContain(`${symbol}60.00`);
    mocks.getCreditUsage.mockRejectedValue(new Error('offline'));
    mocks.getBalance.mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] no balance'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(trigger.textContent).toContain('配额读取失败');
    expect(trigger.textContent).not.toMatch(/60\.00|未提供/);
    expect(card.textContent).toContain('billing.balance.unavailable');
    expect(within(card).queryByRole('progressbar')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(trigger.textContent).toContain('未提供配额');
    expect(card.textContent).toContain('未提供配额');
  });

  it('shows available credit on the chip and the exact sub-unit spend in the card', async () => {
    mocks.creditSnapshot = {
      ...creditSnapshot(new Date().toISOString()),
      available: '2.48',
      plan: { remaining: '2.48', used: '0.52', total: '3' },
    };
    render(gatewayChip());
    await act(async () => {});
    const trigger = screen.getByRole('button', { name: '用量明细' });
    expect(trigger.textContent).toContain(`可用余额 ${symbol}2.48`);
    const card = openUsageCard();
    expect(within(card).getByText(`可用余额 ${symbol}2.48`)).toBeTruthy();
    expect(within(card).getByText(`账号已用 ${symbol}0.52 · 总额 ${symbol}3`)).toBeTruthy();
  });

  it('rounds half-cent ledger amounts the same way as the billing page', async () => {
    mocks.creditSnapshot = {
      ...creditSnapshot(new Date().toISOString()),
      available: '0.325',
      plan: { remaining: '0.325', used: '2.675', total: '3' },
    };
    render(gatewayChip());
    await act(async () => {});
    expect(screen.getByRole('button', { name: '用量明细' }).textContent).toContain(
      `可用余额 ${symbol}0.33`,
    );
    expect(within(openUsageCard()).getByText(`账号已用 ${symbol}2.68 · 总额 ${symbol}3`)).toBeTruthy();
  });

  it('shows the retained balance observation time and clears it after a fresh snapshot', async () => {
    mocks.creditSnapshot = creditSnapshot(new Date(Date.now() - 10 * 60_000).toISOString());
    render(gatewayChip());
    await act(async () => {});
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('数据已过期');
    const card = openUsageCard();
    await act(async () => {});
    expect(within(card).getByText('数据更新于 10 分钟前')).toBeTruthy();
    const balance = within(card).getByRole('progressbar');
    expect(balance.getAttribute('aria-valuenow')).toBe('60');
    const balanceText = card.textContent;

    mocks.creditSnapshot = { ...mocks.creditSnapshot, observedAt: new Date(Date.now() + 60_000).toISOString() };
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain(`可用余额 ${symbol}60.00`);
    expect(within(card).queryByText(/数据更新于/)).toBeNull();
    expect(card.textContent).toBe(balanceText?.replace('数据更新于 10 分钟前', ''));
  });

  it.each([null, '', 'invalid-time'])(
    'does not invent a snapshot time for missing or invalid observations (%s)',
    async (observedAt) => {
      mocks.creditSnapshot = observedAt === null ? null : creditSnapshot(observedAt);
      render(gatewayChip());
      await act(async () => {});
      expect(within(openUsageCard()).queryByText(/数据更新于/)).toBeNull();
    },
  );

  it('keeps the enterprise quota fetchedAt when a credit snapshot is also present', async () => {
    mocks.creditSnapshot = creditSnapshot(new Date(Date.now() - 10 * 60_000).toISOString());
    mocks.gatewaySnapshot = {
      spend: 40, maxBudget: 100, currency: 'CNY', todaySpend: 3,
      fetchedAt: Date.now() - 20 * 60_000,
    };
    render(gatewayChip());
    await act(async () => {});
    expect(within(openUsageCard()).getByText('数据更新于 20 分钟前')).toBeTruthy();
  });

  it.each([
    { providerId: 'custom-api' },
    { providerId: 'xd', remoteHostId: 'ssh-host' },
    { providerId: 'xd', deviceLinkDeviceId: 'remote-device' },
  ])('does not borrow local balance or observation time for %j', (route) => {
    mocks.creditSnapshot = creditSnapshot(new Date(Date.now() - 10 * 60_000).toISOString());
    render(<TodaySpendChip vendorKey="cc" sessionId="session-1" {...route} />);
    const card = openUsageCard();
    expect(within(card).queryByRole('progressbar')).toBeNull();
    expect(within(card).queryByText(/数据更新于/)).toBeNull();
  });
});

describe('TodaySpendChip Claude subscription popover', () => {
  it.each(['Claude', 'Codex', 'Codex scoped'] as const)('waits for the raw short limit before forecasting recovery (%s)', (provider) => {
    const now = Date.now() / 1000;
    const claude = provider === 'Claude';
    if (claude) {
      mocks.claudeSnapshot = {
        fiveHour: { utilization: 100, resetsAt: now + 7200 },
        sevenDay: { utilization: 80, resetsAt: now + 3600 },
      };
    } else {
      mocks.codexAuthInjection = 'oauth-bearer';
      mocks.codexSnapshot = {
        limitId: provider === 'Codex scoped' ? 'codex-spark' : 'codex',
        primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now + 7200 },
        secondary: { usedPercent: 80, windowMinutes: 10_080, resetsAt: now + 3600 },
      };
    }
    if (claude) renderClaudeSubscriptionChip();
    else render(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="short-window" />);
    const { card } = openCardFromHover();
    const recovery = within(card).getByTestId('quota-recovery');
    expect(recovery.textContent).toContain('modelGroups.balance.recoveryKindUnlock');
    expect(recovery.textContent).toContain('+100%');
    expect(recovery.textContent).not.toContain('+80%');
  });

  it('keeps an applicable Claude model cap after the account weekly window resets', () => {
    const now = Date.now() / 1000;
    mocks.claudeSnapshot = {
      sevenDay: { utilization: 80, resetsAt: now + 3600 },
      scoped: [
        { modelDisplayName: 'Opus', utilization: 90, resetsAt: now + 7200 },
        { modelDisplayName: 'Sonnet', utilization: 100, resetsAt: now + 10_800 },
      ],
    };
    renderClaudeSubscriptionChip();
    const { card } = openCardFromHover();
    const recovery = within(card).getByTestId('quota-recovery');
    expect(recovery.textContent).toContain('+90%');
    expect(recovery.textContent).not.toContain('+80%');
  });

  it('keeps task quota visible and connects its failed-read retry action', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexQuotaReadFailed = true;
    mocks.codexSnapshot = {
      source: 'codex-app-server',
      primary: { usedPercent: 25, windowMinutes: 300 },
    };
    const props = { vendorKey: 'codex' as const, providerId: 'openai', sessionId: 'f13-codex' };
    const view = render(<TodaySpendChip {...props} />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: '用量明细' }));
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByRole('status').textContent).toContain('quotaCard.codexRefreshFailed');
    expect(within(card).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('75');
    mocks.refreshCodexRateLimits.mockClear();
    const retryButton = within(card).getByRole('button', { name: 'quotaCard.retryQuota' });
    fireEvent.focus(retryButton);
    expect(mocks.refreshCodexRateLimits).not.toHaveBeenCalled();
    fireEvent.click(retryButton);
    expect(mocks.refreshCodexRateLimits).toHaveBeenCalledTimes(1);
    mocks.codexQuotaReadFailed = false;
    view.rerender(<TodaySpendChip {...props} />);
    expect(within(card).queryByRole('status')).toBeNull();
  });

  it.each(['accountId', 'source', 'limitId'] as const)(
    'does not celebrate a Codex %s switch as a reset',
    (field) => {
      mocks.codexAuthInjection = 'oauth-bearer';
      mocks.codexSnapshot = {
        accountId: 'account-a',
        source: 'codex-app-server',
        limitId: 'codex',
        primary: { usedPercent: 40, windowMinutes: 300, resetsAt: Date.now() / 1000 - 1 },
      };
      const chip = <TodaySpendChip vendorKey="codex" providerId="openai" sessionId="codex" />;
      const view = render(chip);
      mocks.codexSnapshot = {
        ...mocks.codexSnapshot,
        [field]: 'another-quota',
        primary: { usedPercent: 2, windowMinutes: 300, resetsAt: Date.now() / 1000 + 18_000 },
      };
      view.rerender(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="codex" />);
      expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
        '98%',
      );
      expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    },
  );

  it.each([false, true])(
    'does not throw confetti for a partial Claude recovery (account changed: %s)',
    (changed) => {
      mocks.claudeSnapshot = {
        accountFingerprint: 'account-a',
        source: 'unified-headers',
        fiveHour: { utilization: 40, resetsAt: Date.now() / 1000 - 1 },
      };
      const view = renderClaudeSubscriptionChip();
      mocks.claudeSnapshot = {
        accountFingerprint: changed ? 'account-b' : 'account-a',
        source: 'oauth-endpoint',
        fiveHour: { utilization: 2, resetsAt: Date.now() / 1000 + 18_000 },
      };
      view.rerender(
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />,
      );
      expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
      if (changed) {
        expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
          '98%',
        );
      }
    },
  );

  it('celebrates first 100% once across task switches and remounts', () => {
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 0 } };
    const view = renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
    view.unmount();
    const next = render(
      <TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />,
    );
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 30 } };
    next.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 0 } };
    next.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
  });

  it('celebrates an official extra reset without changing the deadline and ignores old task snapshots', () => {
    const resetsAt = Date.now() / 1000 + 18_000;
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 1000,
      fiveHour: { utilization: 0, resetsAt },
    };
    const first = renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
    first.unmount();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 2000,
      fiveHour: { utilization: 40, resetsAt },
    };
    const next = renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 3000,
      fiveHour: { utilization: 0, resetsAt },
    };
    next.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    expect(screen.queryByTestId('quota-reset-confetti')).not.toBeNull();
    next.unmount();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 2000,
      fiveHour: { utilization: 40, resetsAt },
    };
    const stale = renderClaudeSubscriptionChip();
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      updatedAt: 3000,
      fiveHour: { utilization: 0, resetsAt },
    };
    stale.rerender(<TodaySpendChip vendorKey="cc" providerId="anthropic" sessionId="session-2" />);
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
  });

  it('skips full-quota confetti under reduced motion', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 0 } };
    renderClaudeSubscriptionChip();
    expect(screen.queryByTestId('quota-reset-confetti')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('完整渲染 Claude 的 5h 与当前模型周窗口', () => {
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12 },
      sevenDay: { utilization: 25 },
      scoped: [{ modelDisplayName: 'Opus', utilization: 34 }],
    };

    renderClaudeSubscriptionChip();

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('5h 剩余 88%');
    expect(trigger.textContent).toContain('Opus 周限 剩余 66%');
  });

  it('只给达到条件的窗口的剩余百分比上色（剩 ≤30% 黄、≤10% 红），其余段与任务价值保持常色', () => {
    const estimatedValueMoney = usdMoney(7.82, 'value-estimate');
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney,
      totalMoney: estimatedValueMoney,
    };
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 88, severity: 'warning' },
      sevenDay: { utilization: 20 },
    };

    renderClaudeSubscriptionChip();

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.className).not.toContain('error-fg');
    const yellow = Array.from(trigger.querySelectorAll('[class*="quota-bar-warn"]'));
    expect(yellow.map((el) => el.textContent)).toEqual(['12%']);
    expect(trigger.querySelector('[class*="quota-bar-crit"]')).toBeNull();
    expect(trigger.textContent).toContain('5h 剩余 12%');
    expect(trigger.textContent).toContain('周限 剩余 80%');
    expect(trigger.textContent).toContain('本任务估值 $7.82');
  });

  it('服务端拒绝单独标红，额度按自身水位上色且任务价值保持常色', () => {
    mocks.claudeSnapshot = {
      source: 'unified-headers',
      rateLimitStatus: 'rejected',
      fiveHour: { utilization: 75 },
      sevenDay: { utilization: 20 },
    };

    renderClaudeSubscriptionChip();

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.className).not.toContain('error-fg');
    expect(trigger.querySelector('[class*="error-fg"]')?.textContent).toBe('暂时受限');
    expect(trigger.querySelector('[class*="quota-bar-warn"]')?.textContent).toBe('25%');
    const { card } = openCardFromHover();
    expect(within(card).getByText('已触发套餐限额')).toBeTruthy();
  });

  it.each(['five_hour', 'seven_day'])('旧 %s 事件后分模型拒绝仍跟随当前模型', (oldClaim) => {
    const now = Date.now();
    const endpoint: ClaudeSubscriptionUsageSnapshot = {
      source: 'oauth-endpoint', updatedAt: now,
      fiveHour: { utilization: 52 }, sevenDay: { utilization: 61 },
      scoped: [{ modelDisplayName: 'Fable', utilization: 100 }],
    };
    const previous = mergeClaudeSubscriptionUsageSnapshot(endpoint, parseClaudeSdkRateLimitInfo({
      status: 'allowed', rateLimitType: oldClaim, utilization: oldClaim === 'five_hour' ? 0.52 : 0.61,
    }, now + 1)!);
    mocks.claudeSnapshot = mergeClaudeSubscriptionUsageSnapshot(previous, parseClaudeSdkRateLimitInfo({
      status: 'rejected', rateLimitType: 'seven_day_overage_included',
    }, now + 2)!);
    const props = { vendorKey: 'cc' as const, providerId: 'anthropic', sessionId: 'session-1' };
    const { rerender } = render(<TodaySpendChip {...props} modelId="claude-opus-5-5" />);
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).not.toContain('暂时受限');
    expect(trigger.textContent).toContain('5h 剩余 48%');
    expect(trigger.textContent).toContain('周限 剩余 39%');
    rerender(<TodaySpendChip {...props} modelId="claude-fable-5[1m]" />);
    expect(trigger.textContent).toContain('暂时受限');
    rerender(<TodaySpendChip {...props} modelId="claude-opus-5-5" />);
    expect(trigger.textContent).not.toContain('暂时受限');
  });

  it.each([
    { fiveHour: { utilization: 100 } },
    { sevenDay: { utilization: 100 } },
    { representativeClaim: 'five_hour' },
    { representativeClaim: 'seven_day' },
  ])('其它模型用满时仍显示公共窗口的拒绝：%j', (sharedLimit) => {
    mocks.claudeSnapshot = {
      source: 'unified-headers', rateLimitStatus: 'rejected',
      fiveHour: { utilization: 52 }, sevenDay: { utilization: 61 },
      scoped: [{ modelDisplayName: 'Fable', utilization: 100 }],
      ...sharedLimit,
    };
    renderClaudeSubscriptionChip();
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('暂时受限');
  });

  it('显示吃紧的总周额度，恢复后收起，分模型额度和价值不继承颜色', () => {
    const money = usdMoney(8.15, 'value-estimate');
    mocks.sessionUsage = { actualMoney: null, estimatedValueMoney: money, totalMoney: money };
    mocks.claudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 25 },
      sevenDay: { utilization: 76, severity: 'warning' },
      scoped: [{ modelDisplayName: 'Fable', utilization: 10, severity: 'normal' }],
    };
    const props = { vendorKey: 'cc' as const, providerId: 'anthropic', modelId: 'claude-fable-5-2', sessionId: 'session-1' };
    const { rerender } = render(<TodaySpendChip {...props} />);
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('Fable 周限 剩余 90%');
    expect(trigger.textContent).toContain('总周 剩余 24%');
    expect(trigger.textContent).toContain('本任务估值 $8.15');
    expect(trigger.className).not.toContain('error-fg');
    expect(Array.from(trigger.querySelectorAll('[class*="quota-bar-warn"]')).map(el => el.textContent)).toEqual(['24%']);
    expect(trigger.querySelector('[class*="error-fg"]')).toBeNull();
    mocks.claudeSnapshot = { ...mocks.claudeSnapshot, sevenDay: { utilization: 20, severity: 'normal' } };
    rerender(<TodaySpendChip {...props} />);
    expect(trigger.textContent).not.toContain('总周');
    expect(trigger.textContent).toContain('Fable 周限');
  });

  it('没有分模型窗口时不重复总周额度；其它模型的预警不影响当前任务', () => {
    mocks.claudeSnapshot = {
      source: 'unified-headers', rateLimitStatus: 'allowed_warning',
      fiveHour: { utilization: 25 }, sevenDay: { utilization: 76 },
      scoped: [{ modelDisplayName: 'Fable', utilization: 100, severity: 'critical' }],
    };
    renderClaudeSubscriptionChip();
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).not.toContain('总周');
    expect(trigger.textContent).not.toContain('暂时受限');
    expect(trigger.className).not.toContain('error-fg');
    expect(trigger.querySelector('[class*="quota-bar-warn"]')?.textContent).toBe('24%');
  });

  it.each([true, false])('returns focus after reset confirmation accepted=%s', async accepted => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = { primary: { usedPercent: 100, windowMinutes: 300 } };
    mocks.resetSnapshot = {
      account: { email: 'te***@example.test', accountId: '…123456', planType: 'plus' },
      rateLimits: { primary: { usedPercent: 100 } }, rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: 2, credits: null },
      resetOffer: { idempotencyKey: '00000000-0000-4000-8000-000000000001', expiresAt: null, validUntil: Date.now() + 60_000 },
    };
    mocks.consumeReset.mockResolvedValue({ outcome: 'reset', rateLimits: null });
    render(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="reset" />);
    fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole('button', { name: 'codexResets.useReset' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'codexResets.title' }));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'codexResets.useReset' }));
    expect(mocks.consumeReset).not.toHaveBeenCalled();
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: accepted ? 'codexResets.consumeOnce' : 'commonUi.confirmDialog.cancel' })));
    act(() => vi.advanceTimersByTime(250));
    expect(document.activeElement).toBe(screen.getByTestId('task-usage-trigger'));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    if (accepted) {
      expect(mocks.consumeReset).toHaveBeenCalledExactlyOnceWith(mocks.resetSnapshot.resetOffer!.idempotencyKey, 'openai');
      expect(mocks.refreshCodexRateLimits).toHaveBeenCalled();
    } else {
      expect(mocks.consumeReset).not.toHaveBeenCalled();
    }
  });

  it('closes the reset list with X and restores focus without reopening the quota card', async () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = { primary: { usedPercent: 100, windowMinutes: 300 } };
    mocks.resetSnapshot = {
      account: { email: 'te***@example.test', accountId: '…123456', planType: 'plus' },
      rateLimits: { primary: { usedPercent: 100 } }, rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: 2, credits: null },
      resetOffer: { idempotencyKey: '00000000-0000-4000-8000-000000000001', expiresAt: null, validUntil: Date.now() + 60_000 },
    };
    mocks.consumeReset.mockResolvedValue({ outcome: 'reset', rateLimits: null });
    render(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="reset" />);
    const trigger = screen.getByTestId('task-usage-trigger');
    act(() => trigger.focus());
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole('button', { name: 'codexResets.useReset' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'codexResets.title' }));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
    act(() => vi.advanceTimersByTime(0));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(mocks.consumeReset).not.toHaveBeenCalled();
  });

  it('uses the clicked reset row and closes the list before confirming', async () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = { primary: { usedPercent: 100, windowMinutes: 300 } };
    mocks.resetSnapshot = {
      account: { email: 'te***@example.test', accountId: '…123456', planType: 'plus' },
      rateLimits: { primary: { usedPercent: 100 } }, rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: 2, credits: [
        { status: 'available', resetType: 'codexRateLimits', grantedAt: 1, expiresAt: Date.now() / 1000 + 100_000,
          title: 'Later', description: null, resetOffer: { idempotencyKey: '00000000-0000-4000-8000-000000000002', expiresAt: null, validUntil: Date.now() + 60_000 } },
        { status: 'available', resetType: 'codexRateLimits', grantedAt: 1, expiresAt: Date.now() / 1000 + 50_000,
          title: 'Earlier', description: null, resetOffer: { idempotencyKey: '00000000-0000-4000-8000-000000000001', expiresAt: null, validUntil: Date.now() + 60_000 } },
      ] },
      resetOffer: { idempotencyKey: '00000000-0000-4000-8000-000000000001', expiresAt: null, validUntil: Date.now() + 60_000 },
    };
    mocks.consumeReset.mockResolvedValue({ outcome: 'reset', rateLimits: null });
    render(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="reset" />);
    fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByRole('button', { name: 'codexResets.useReset' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'codexResets.title' }));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'common.dismiss' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'codexResets.useReset' })[1]);
    expect(mocks.consumeReset).not.toHaveBeenCalled();
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'codexResets.consumeOnce' })));
    expect(mocks.consumeReset).toHaveBeenCalledExactlyOnceWith(mocks.resetSnapshot.rateLimitResetCredits!.credits![0].resetOffer!.idempotencyKey, 'openai');
    expect(mocks.refreshCodexRateLimits).toHaveBeenCalled();
  });

  it('完整渲染 Codex app-server 的两个权威窗口', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = {
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 12, windowMinutes: 300 },
      secondary: { usedPercent: 34, windowMinutes: 10_080 },
    };

    render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        modelId="gpt-5.6-sol"
        sessionId="session-codex"
      />,
    );

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('5h 剩余 88%');
    expect(trigger.textContent).toContain('7天 剩余 66%');
  });

  it('Codex 窗口也按共用规则上色：剩 ≤10% 红、≤30% 黄', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = {
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 95, windowMinutes: 300 },
      secondary: { usedPercent: 75, windowMinutes: 10_080 },
    };

    render(<TodaySpendChip vendorKey="codex" providerId="openai" modelId="gpt-5.6-sol" sessionId="session-codex" />);

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(Array.from(trigger.querySelectorAll('[class*="quota-bar-crit"]')).map((el) => el.textContent)).toEqual(['5%']);
    expect(Array.from(trigger.querySelectorAll('[class*="quota-bar-warn"]')).map((el) => el.textContent)).toEqual(['25%']);
  });

  it('悬停约 300ms 后显示额度卡片', () => {
    renderClaudeSubscriptionChip();
    const trigger = screen.getByTestId('task-usage-trigger');

    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(299));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
    expect(screen.getByRole('progressbar')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.46')).toBeTruthy();
    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
    expect(screen.getByText('（输入 2 · 输出 16）')).toBeTruthy();
    expect(screen.getByText('读 0 · 写 74.0k · 命中 0%')).toBeTruthy();
    const performance = screen.getByTestId('quota-performance');
    expect(within(performance).getByText('耗时')).toBeTruthy();
    expect(within(performance).getByText('12.3秒')).toBeTruthy();
    expect(within(performance).getByText('速度')).toBeTruthy();
    expect(within(performance).getByText('40 tokens/秒')).toBeTruthy();
    expect(screen.getByText('claude-opus-5[1m]')).toBeTruthy();
    expect(screen.getByText('缓存命中率偏低，本轮较多上下文重新计费')).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it('把输入与输出 Token 分别压缩后再传入卡片', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        inputTokens: 74_000,
        outputTokens: 16,
        cacheCreateTokens: 0,
        totalTokens: 74_016,
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
    expect(screen.getByText('（输入 74.0k · 输出 16）')).toBeTruthy();
    expect(screen.queryByText('（输入 74000 · 输出 16）')).toBeNull();
  });

  it('没有可靠耗时时不显示 TPS，现有用量明细保持不变', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        durationMs: undefined,
        turnDurationMs: undefined,
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.queryByText('速度')).toBeNull();
    expect(screen.getByText('（输入 2 · 输出 16）')).toBeTruthy();
  });

  it('只有整轮耗时时直接显示耗时，不显示缺失速度占位', () => {
    setLatestUsageMessage({
      turnUsageDetails: { ...TURN_USAGE_DETAILS, durationMs: undefined },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    const performance = screen.getByTestId('quota-performance');
    expect(within(performance).getByText('耗时')).toBeTruthy();
    expect(within(performance).getByText('12.3秒')).toBeTruthy();
  });

  it('键盘聚焦打开时把焦点移入卡片，关闭后归还 trigger', () => {
    renderClaudeSubscriptionChip();
    const trigger = screen.getByTestId('task-usage-trigger');

    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    const dashboardButton = within(card).getByRole('button', { name: '打开 Claude 用量页面' });
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('悬停打开后鼠标点击卡片按钮，Escape 关闭时归还 trigger', () => {
    renderClaudeSubscriptionChip();
    const { trigger, card } = openCardFromHover();
    const dashboardButton = within(card).getByRole('button', { name: '打开 Claude 用量页面' });

    fireEvent.mouseDown(dashboardButton);
    act(() => dashboardButton.focus());
    fireEvent.mouseUp(dashboardButton);
    fireEvent.click(dashboardButton);
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('卡片内保持键盘焦点时，鼠标移入再移出不会关闭', () => {
    renderClaudeSubscriptionChip();
    const trigger = screen.getByTestId('task-usage-trigger');

    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    const dashboardButton = within(card).getByRole('button', { name: '打开 Claude 用量页面' });
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(200));

    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
    expect(document.activeElement).toBe(dashboardButton);
  });

  it('切出 Claude 订阅形态时关闭卡片、清理定时器并归还焦点', () => {
    const { rerender } = renderClaudeSubscriptionChip();
    const trigger = screen.getByTestId('task-usage-trigger');

    act(() => trigger.focus());
    const dashboardButton = within(screen.getByTestId('quota-hover-card')).getByRole('button', {
      name: '打开 Claude 用量页面',
    });
    expect(document.activeElement).toBe(dashboardButton);

    fireEvent.mouseEnter(trigger);
    rerender(
      <TodaySpendChip
        vendorKey="cc"
        providerId="xd"
        modelId="claude-opus-5[1m]"
        sessionId="session-1"
      />,
    );

    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    const gatewayChip = screen.getByRole('button', { name: '用量明细' });
    expect(gatewayChip).toBeTruthy();
    expect(document.activeElement).toBe(gatewayChip);

    act(() => vi.advanceTimersByTime(300));
    rerender(
      <TodaySpendChip
        vendorKey="cc"
        providerId="anthropic"
        modelId="claude-opus-5[1m]"
        sessionId="session-1"
      />,
    );
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  });

  it('Tab 离开卡片后自然保留下一控件的焦点', () => {
    render(
      <div className="wallpaper-composer-zone">
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
        <button type="button">下一控件</button>
      </div>,
    );
    const trigger = screen.getByTestId('task-usage-trigger');

    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    const wrapper = card.closest('[data-radix-popper-content-wrapper]');
    expect(wrapper?.parentElement).toBe(document.body);
    expect(trigger.closest('.wallpaper-composer-zone')?.contains(wrapper)).toBe(false);

    const dashboardButton = within(card).getByRole('button', {
      name: '打开 Claude 用量页面',
    });
    const nextButton = screen.getByRole('button', { name: '下一控件' });
    expect(document.activeElement).toBe(dashboardButton);

    const cardRegion = within(card).getByRole('region');
    act(() => cardRegion.focus());
    fireEvent.keyDown(cardRegion, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'Tab' });
    expect(document.activeElement).toBe(cardRegion);

    const focusableInCard = Array.from(
      card.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]'),
    );
    const lastFocusable = focusableInCard[focusableInCard.length - 1]!;
    act(() => lastFocusable.focus());
    fireEvent.keyDown(lastFocusable, { key: 'Tab' });
    expect(document.activeElement).toBe(nextButton);

    act(() => vi.advanceTimersByTime(200));

    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(nextButton);
  });

  it('宿主视图隐藏时立即关闭 body 浮层，切回可见时不自动复弹', () => {
    const view = render(
      <>
        <TodaySpendChip
          visible
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
        <button type="button">其他标签焦点</button>
      </>,
    );
    const trigger = screen.getByTestId('task-usage-trigger');
    const otherTabButton = screen.getByRole('button', { name: '其他标签焦点' });

    act(() => trigger.focus());
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();

    act(() => otherTabButton.focus());
    view.rerender(
      <>
        <TodaySpendChip
          visible={false}
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
        <button type="button">其他标签焦点</button>
      </>,
    );
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(otherTabButton);

    view.rerender(
      <>
        <TodaySpendChip
          visible
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
        <button type="button">其他标签焦点</button>
      </>,
    );
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  });

  it('位于右侧边栏宿主内时为 body 浮层透传 data-rsb-territory，主聊天区不标记', () => {
    const mainView = render(
      <main data-panel-drag-root="chat-main">
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
      </main>,
    );
    act(() => screen.getByTestId('task-usage-trigger').focus());
    expect(screen.getByTestId('quota-hover-card').closest('[data-rsb-territory]')).toBeNull();
    mainView.unmount();

    render(
      <aside data-panel-drag-root="right-tabs">
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
      </aside>,
    );
    act(() => screen.getByTestId('task-usage-trigger').focus());
    expect(screen.getByTestId('quota-hover-card').closest('[data-rsb-territory]')).not.toBeNull();
  });

  it('指针可在宽限期内移入卡片并点击看板动作', () => {
    renderClaudeSubscriptionChip();
    const { trigger, card } = openCardFromHover();

    fireEvent.mouseLeave(trigger);
    act(() => vi.advanceTimersByTime(100));
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(150));

    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '打开 Claude 用量页面' }));
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).toHaveBeenCalledWith(CLAUDE_USAGE_URL);
  });

  it('离开 trigger 和卡片后在宽限期结束时卸载内容', () => {
    renderClaudeSubscriptionChip();
    const { trigger, card } = openCardFromHover();

    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(199));
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  });

  it('打开延迟触发前卸载会清理定时器且不更新已卸载组件', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const { unmount } = renderClaudeSubscriptionChip();
      const trigger = screen.getByTestId('task-usage-trigger');

      fireEvent.mouseEnter(trigger);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      act(() => vi.advanceTimersByTime(300));

      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('点击 chip 固定明细，只有面板内的看板按钮才打开外部页面', () => {
    renderClaudeSubscriptionChip();

    fireEvent.click(screen.getByTestId('task-usage-trigger'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId('quota-hover-card')).getByRole('button', { name: '打开 Claude 用量页面' }));
    expect(mocks.openExternal).toHaveBeenCalledTimes(1);
    expect(mocks.openExternal).toHaveBeenCalledWith(CLAUDE_USAGE_URL);
  });

  it('把精确费用与估算 token 价值映射成不同文案', () => {
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46),
      turnCostIsEstimate: false,
    });
    const exact = renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('本轮消耗：$0.46')).toBeTruthy();
    expect(screen.queryByText('本轮 token 价值：$0.46')).toBeNull();

    exact.unmount();
    vi.clearAllTimers();
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46, 'value-estimate'),
      turnCostIsEstimate: true,
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('本轮 token 价值：$0.46')).toBeTruthy();
    expect(screen.queryByText('本轮消耗：$0.46')).toBeNull();
  });

  it('把混合会话合计及实际费用和价值估算拆分传入卡片', () => {
    mocks.sessionUsage = {
      actualMoney: usdMoney(0.25),
      estimatedValueMoney: usdMoney(0.5, 'value-estimate'),
      totalMoney: {
        ...usdMoney(0.75),
        approximate: true,
        estimateReasons: ['subscription-value'],
      },
    };

    renderClaudeSubscriptionChip();
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务 $0.75')).toBeTruthy();
    expect(within(sessionSection).getByText('本任务已用 $0.25')).toBeTruthy();
    expect(within(sessionSection).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.46')).toBeTruthy();
  });

  it('异币种费用与订阅估值在状态栏和卡片分别显示，无 token 时也保留金额', () => {
    mocks.sessionUsage = {
      actualMoney: { ...usdMoney(1), currency: 'CNY' },
      estimatedValueMoney: usdMoney(0.5, 'value-estimate'),
      totalMoney: null,
    };
    mocks.sessionTokens = null;
    renderClaudeSubscriptionChip();
    const chip = screen.getByTestId('task-usage-trigger');
    expect(chip.textContent).toContain('本任务已用 ¥1.00');
    expect(chip.textContent).toContain('本任务估值 $0.50');
    const { card } = openCardFromHover();
    const section = within(card).getByTestId('quota-session-usage');
    expect(within(section).getByText('本任务已用 ¥1.00')).toBeTruthy();
    expect(within(section).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(section.textContent).not.toContain('1.50');
  });

  it('第三方参考价的近似实际费用仍标为本任务已用', () => {
    const approximateActualMoney: RegionalMoney = {
      ...usdMoney(0.25),
      approximate: true,
      estimateReasons: ['reference-price'],
    };
    mocks.sessionUsage = {
      actualMoney: approximateActualMoney,
      estimatedValueMoney: null,
      totalMoney: approximateActualMoney,
    };

    renderClaudeSubscriptionChip();
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务已用 $0.25')).toBeTruthy();
    expect(within(sessionSection).queryByText('本任务价值 $0.25')).toBeNull();
  });

  it('labels a recorded API reference estimate as estimated cost', () => {
    const estimate: RegionalMoney = { ...usdMoney(0.46, 'value-estimate'), estimateReasons: ['reference-price'] };
    const sessionUsage = {
      actualMoney: null,
      estimatedValueMoney: estimate,
      totalMoney: estimate,
    };
    mocks.sessionUsage = sessionUsage;
    setLatestUsageMessage({ turnMoney: estimate, turnCostIsEstimate: true });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('本任务估算费用 $0.46');
    expect(within(screen.getByTestId('quota-session-usage')).getByText('本任务估算费用 $0.46')).toBeTruthy();
    expect(screen.getByText('本轮估算费用：$0.46')).toBeTruthy();
  });

  it('纯订阅价值估算在状态栏标为本任务估值并在卡片保留本任务价值', () => {
    const estimatedValueMoney = usdMoney(0.5, 'value-estimate');
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney,
      totalMoney: estimatedValueMoney,
    };

    renderClaudeSubscriptionChip();
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
      '本任务估值 $0.50',
    );
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(within(sessionSection).queryByText('本任务已用 $0.50')).toBeNull();
  });

  it('人民币账户余额与美元纯估值并排展示时标明本任务估值且保留各自币种和明细', async () => {
    mocks.providers = [{
      id: 'deepseek',
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
    } as ProviderView];
    mocks.fetchProviderAccountUsage.mockResolvedValue({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'deepseek-balance',
        fetchedAt: Date.now(),
        isAvailable: true,
        balances: [
          { currency: 'CNY', totalBalance: '100.36', grantedBalance: '0.00', toppedUpBalance: '100.36' },
        ],
      },
    });
    const estimatedValueMoney = usdMoney(0.68, 'value-estimate');
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney,
      totalMoney: estimatedValueMoney,
    };
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46, 'value-estimate'),
      userTurnMoney: usdMoney(0.46, 'value-estimate'),
      turnCostIsEstimate: true,
      userTurnCostIsEstimate: true,
    });

    render(<TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="session-1" />);
    await act(async () => {});

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('余额 ¥100.36');
    expect(trigger.textContent).toContain('本任务估值 $0.68');
    expect(trigger.textContent).not.toContain('本任务价值');
    expect(trigger.textContent).not.toContain('本任务 $0.68');

    const { card } = openCardFromHover();
    expect(within(card).getByText('DeepSeek')).toBeTruthy();
    expect(card.textContent).toContain('总额 ¥100.36（赠送 ¥0.00 · 充值 ¥100.36）');
    const sessionSection = within(card).getByTestId('quota-session-usage');
    expect(within(sessionSection).getByText('本任务价值 $0.68')).toBeTruthy();
    expect(within(card).getByText('本轮 token 价值：$0.46')).toBeTruthy();
  });

  it('人民币账户余额旁展示实际费用和同币种混合合计时仍保持本任务文案', async () => {
    mocks.providers = [{
      id: 'deepseek',
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
    } as ProviderView];
    mocks.fetchProviderAccountUsage.mockResolvedValue({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'deepseek-balance',
        fetchedAt: Date.now(),
        isAvailable: true,
        balances: [
          { currency: 'CNY', totalBalance: '100.36', grantedBalance: '0.00', toppedUpBalance: '100.36' },
        ],
      },
    });
    const actualMoney = usdMoney(0.68);
    mocks.sessionUsage = {
      actualMoney,
      estimatedValueMoney: null,
      totalMoney: actualMoney,
    };

    const view = render(<TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="session-1" />);
    await act(async () => {});

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('余额 ¥100.36');
    expect(trigger.textContent).toContain('本任务 $0.68');
    expect(trigger.textContent).not.toContain('本任务估值');

    mocks.sessionUsage = {
      actualMoney: usdMoney(0.25),
      estimatedValueMoney: usdMoney(0.5, 'value-estimate'),
      totalMoney: {
        ...usdMoney(0.75),
        approximate: true,
        estimateReasons: ['subscription-value'],
      },
    };
    view.rerender(<TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="session-2" />);
    await act(async () => {});

    expect(trigger.textContent).toContain('余额 ¥100.36');
    expect(trigger.textContent).toContain('本任务 $0.75');
    expect(trigger.textContent).not.toContain('本任务估值');
  });

  it('多币种纯估值在状态栏使用本任务估值并保留全部原生币种', async () => {
    mocks.providers = [{
      id: 'deepseek',
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
    } as ProviderView];
    mocks.fetchProviderAccountUsage.mockResolvedValue({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'deepseek-balance',
        fetchedAt: Date.now(),
        isAvailable: true,
        balances: [
          { currency: 'CNY', totalBalance: '100.36', grantedBalance: '0.00', toppedUpBalance: '100.36' },
        ],
      },
    });
    const usdEstimate = usdMoney(0.68, 'value-estimate');
    const cnyEstimate: RegionalMoney = { ...usdMoney(2, 'value-estimate'), currency: 'CNY' };
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney: usdEstimate,
      estimatedAmounts: [usdEstimate, cnyEstimate],
      totalMoney: null,
    };

    render(<TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="session-1" />);
    await act(async () => {});

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('余额 ¥100.36');
    expect(trigger.textContent).toContain('本任务估值 $0.68 + ¥2.00');
    expect(trigger.textContent).not.toContain('本任务价值');
  });

  it('等额累计投影仍只展示一份用户轮明细', () => {
    setLatestUsageMessage({
      turnMoney: usdMoney(0.46, 'value-estimate'),
      userTurnMoney: usdMoney(0.46, 'value-estimate'),
      turnCostIsEstimate: true,
      userTurnCostIsEstimate: true,
    });
    const equalAmount = renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('最近一轮')).toBeTruthy();
    expect(screen.queryByText('最后一个 SDK 分段')).toBeNull();
    expect(screen.getAllByText('本轮 token 价值：$0.46')).toHaveLength(1);

    equalAmount.unmount();
    vi.clearAllTimers();
    setLatestUsageMessage({
      turnMoney: usdMoney(0.2),
      userTurnMoney: usdMoney(0.7),
      turnCostIsEstimate: false,
      userTurnCostIsEstimate: false,
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();
    expect(screen.getByText('最近一轮')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.70')).toBeTruthy();
    expect(screen.queryByText('最后一个 SDK 分段')).toBeNull();
    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
  });

  it('聚合自动续跑前后的 Token 与逐模型费用', () => {
    mocks.displaySnapshot.messages = [
      {
        clientId: 'user-1',
        role: 'user',
        delivery: 'turn',
        content: '开始任务',
      },
      {
        clientId: 'assistant-fable',
        role: 'assistant',
        content: '第一段',
        turnMoney: usdMoney(0.2),
        turnUsageDetails: {
          inputTokens: 50,
          outputTokens: 20,
          cacheReadTokens: 60,
          cacheCreateTokens: 5,
          totalTokens: 135,
          cacheHitRate: 60 / 115,
          model: 'claude-fable-5',
          perModelCost: [{ model: 'claude-fable-5', money: usdMoney(0.2) }],
        },
      },
      {
        clientId: 'auto-resume-1',
        role: 'user',
        delivery: 'turn',
        systemCardType: 'auto-resume',
        content: '',
      },
      {
        clientId: 'assistant-opus',
        role: 'assistant',
        content: '第二段',
        turnMoney: usdMoney(0.5),
        userTurnMoney: usdMoney(0.7),
        turnUsageDetails: {
          inputTokens: 30,
          outputTokens: 12,
          cacheReadTokens: 15,
          cacheCreateTokens: 5,
          totalTokens: 62,
          cacheHitRate: 0.3,
          model: 'claude-opus-5',
          perModelCost: [{ model: 'claude-opus-5', money: usdMoney(0.5) }],
        },
      },
    ];

    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('最近一轮')).toBeTruthy();
    expect(screen.getByText('本轮消耗：$0.70')).toBeTruthy();
    expect(screen.getByText(/^197/)).toBeTruthy();
    expect(screen.getByText('按模型拆分：')).toBeTruthy();
    expect(screen.getByText('· Fable 5 $0.20')).toBeTruthy();
    expect(screen.getByText('· Opus 5 $0.50')).toBeTruthy();
    expect(screen.queryByText('最后一个 SDK 分段')).toBeNull();
  });

  it('无报价时说明费用不可用并保留 Token、缓存和模型明细', () => {
    setLatestUsageMessage({ turnMoney: undefined });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('本轮费用暂无法估算')).toBeTruthy();
    expect(screen.getByText(/^74\.0k/)).toBeTruthy();
    expect(screen.getByText('读 0 · 写 74.0k · 命中 0%')).toBeTruthy();
    expect(screen.getByText('claude-opus-5[1m]')).toBeTruthy();
  });

  it('保留用户轮的逐模型费用拆分', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        models: ['claude-opus-4-8[1m]', 'claude-haiku-4-5-20251001'],
        perModelCost: [
          { model: 'claude-opus-4-8[1m]', money: usdMoney(0.35) },
          { model: 'claude-haiku-4-5-20251001', money: usdMoney(0.11) },
        ],
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('按模型拆分：')).toBeTruthy();
    expect(screen.getByText('· Opus 4.8 $0.35')).toBeTruthy();
    expect(screen.getByText('· Haiku 4.5-20251001 $0.11')).toBeTruthy();
    expect(screen.queryByText('claude-opus-5[1m]')).toBeNull();
  });

  it('shows separate charges for the base and dated Qwen editions', () => {
    setLatestUsageMessage({
      turnUsageDetails: {
        ...TURN_USAGE_DETAILS,
        perModelCost: [
          { model: 'qwen/qwen3-235b-a22b', money: usdMoney(0.35) },
          { model: 'qwen/qwen3-235b-a22b-2507', money: usdMoney(0.11) },
        ],
      },
    });
    renderClaudeSubscriptionChip();
    openCardFromHover();

    expect(screen.getByText('· qwen3-235b-a22b $0.35')).toBeTruthy();
    expect(screen.getByText('· qwen3-235b-a22b-2507 $0.11')).toBeTruthy();
  });

  it.each([
    ['codex', 'openai', 'gpt-5.6-sol'],
    ['cc', 'openai', 'chatgpt/gpt-5.6-sol'],
    ['pi', 'xai', 'grok-4.6'],
    ['cc', 'xd', 'claude-opus-5'],
    ['codex', 'custom', 'custom-model'],
  ] as const)('共用卡片和本轮明细：%s / %s', (vendorKey, providerId, modelId) => {
    mocks.codexAuthInjection = 'oauth-bearer';
    render(
      <TodaySpendChip
        vendorKey={vendorKey}
        providerId={providerId}
        modelId={modelId}
        sessionId="session-1"
      />,
    );
    const trigger = screen.getByTestId('task-usage-trigger');
    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('本轮消耗：$0.46')).toBeTruthy();
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseLeave(trigger);
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(250));
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
  });

  it.each(['env-key', 'provider-oauth', null])(
    '所选独立账号显示自己的额度，不依赖本机 Codex 路由 %s',
    (route) => {
      mocks.codexAuthInjection = route;
      mocks.providers = ['account-a', 'account-b'].map(
        (id) =>
          ({
            id,
            auth: { method: 'oauth', native: 'codex' },
            openAiAccount: { source: 'oauth', identity: `${id}@example.com` },
          }) as ProviderView,
      );
      mocks.accountSnapshots = {
        'account-a': { planType: 'pro', primary: { usedPercent: 16, windowMinutes: 10080 } },
        'account-b': { planType: 'plus', primary: { usedPercent: 61, windowMinutes: 10080 } },
      };
      const view = render(
        <TodaySpendChip
          vendorKey="codex"
          providerId="account-a"
          modelId="gpt-6-astra"
          sessionId="session-1"
        />,
      );
      expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
        '84%',
      );
      act(() => screen.getByTestId('task-usage-trigger').focus());
      expect(within(screen.getByTestId('quota-hover-card')).getByText('Pro')).toBeTruthy();
      expect(screen.getByText('account-a@example.com')).toBeTruthy();
      expect(screen.queryByText('account-b@example.com')).toBeNull();

      view.rerender(
        <TodaySpendChip
          vendorKey="codex"
          providerId="account-b"
          modelId="gpt-6-astra"
          sessionId="session-1"
        />,
      );
      expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
        '39%',
      );
      expect(screen.queryByTestId('quota-hover-card')).toBeNull();

      fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByText('account-b@example.com')).toBeTruthy();
      expect(screen.queryByText('account-a@example.com')).toBeNull();

      view.rerender(
        <TodaySpendChip
          vendorKey="codex"
          providerId="custom-api"
          modelId="gpt-6-astra"
          sessionId="session-1"
        />,
      );
      expect(screen.queryByRole('button', { name: '打开 Codex 用量页面' })).toBeNull();
      expect(screen.getByRole('button', { name: '用量明细' }).textContent).not.toContain('%');
    },
  );

  it('未指定账号仍按运行路由判断，XD 折扣模型与自定义 API 不展示订阅额度', () => {
    mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 10080 } };
    mocks.codexAuthInjection = 'env-key';
    const view = render(<TodaySpendChip vendorKey="codex" modelId="gpt-6-astra" />);
    expect(screen.queryByRole('button', { name: '打开 Codex 用量页面' })).toBeNull();
    mocks.codexAuthInjection = 'oauth-bearer';
    view.rerender(<TodaySpendChip vendorKey="codex" modelId="gpt-6-astra" />);
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
      '84%',
    );
    for (const providerId of [undefined, 'xd', 'custom-api']) {
      view.rerender(
        <TodaySpendChip vendorKey="codex" providerId={providerId} modelId="codex/gpt-6-astra" />,
      );
      expect(screen.queryByRole('button', { name: '打开 Codex 用量页面' })).toBeNull();
    }
  });

  it.each([
    ['codex', 'openai', 'gpt-6-astra', 'openAiAccount'],
    ['cc', 'anthropic', 'claude-opus-5', 'subscriptionAccount'],
    ['pi', 'xai', 'xai/grok-4.6', 'subscriptionAccount'],
  ] as const)('默认 %s 订阅显示对应账号身份', (vendorKey, id, modelId, accountField) => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.providers = [
      {
        id,
        name: id,
        source: 'builtin',
        connected: true,
        agents: [],
        auth: { method: 'oauth' },
        routing: {},
        models: {},
        [accountField]: { source: 'oauth', identity: `${id}@example.com` },
      },
    ];
    render(<TodaySpendChip vendorKey={vendorKey} modelId={modelId} />);
    fireEvent.mouseEnter(screen.getByRole('button'));
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText(`${id}@example.com`)).toBeTruthy();
  });

  it('ChatGPT 动态窗口和套餐渲染为与 Claude 相同的进度条', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = {
      planType: 'plus',
      primary: { usedPercent: 22, windowMinutes: 120 },
      secondary: { usedPercent: 48, windowMinutes: 10080 },
    };
    render(<TodaySpendChip vendorKey="codex" providerId="openai" sessionId="session-1" />);
    act(() => screen.getByTestId('task-usage-trigger').focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).getByText('ChatGPT')).toBeTruthy();
    expect(within(card).getByText('Plus')).toBeTruthy();
    expect(within(card).getByText('2h')).toBeTruthy();
    expect(
      within(card)
        .getAllByRole('progressbar')
        .map((bar) => bar.getAttribute('aria-valuenow')),
    ).toEqual(['78', '52']);
    expect(within(card).getByText('剩余 52%')).toBeTruthy();
  });

  it('Grok 共享池只显示真实剩余周限，不将产品贡献伪装成独立额度，过期后移除旧百分比', () => {
    mocks.xaiSnapshot = {
      planLabel: 'SuperGrok Heavy',
      creditUsagePercent: 8,
      updatedAt: Date.now(),
      resetsAt: Date.now() / 1000 + 100,
      productUsage: [{ product: 'GrokBuild', usagePercent: 8 }],
    };
    const view = render(
      <TodaySpendChip vendorKey="pi" providerId="xai" modelId="grok-4.6" sessionId="session-1" />,
    );
    act(() => screen.getByTestId('task-usage-trigger').focus());
    expect(screen.getAllByRole('progressbar')).toHaveLength(1);
    expect(screen.queryByTestId('quota-window-breakdown')).toBeNull();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('92');
    expect(screen.getByText('剩余 92%')).toBeTruthy();
    expect(screen.getAllByText(/重置$/)).toHaveLength(1);
    mocks.xaiSnapshot = { ...mocks.xaiSnapshot, updatedAt: Date.now() - 31 * 60_000 };
    view.rerender(
      <TodaySpendChip vendorKey="pi" providerId="xai" modelId="grok-4.6" sessionId="session-1" />,
    );
    expect(screen.queryAllByRole('progressbar')).toHaveLength(0);
    expect(screen.getByText('SuperGrok Heavy')).toBeTruthy();
  });

  it('没有看板按钮时键盘进入滚动区并在 Escape 后归还焦点', () => {
    render(<TodaySpendChip vendorKey="cc" providerId="xd" sessionId="session-1" />);
    const trigger = screen.getByRole('button', { name: '用量明细' });
    act(() => trigger.focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(document.activeElement).toBe(within(card).getByRole('region'));
    expect(within(card).queryByRole('button')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('远程任务只显示任务用量，不混入本机配额', () => {
    mocks.codexAuthInjection = 'oauth-bearer';
    mocks.codexSnapshot = { primary: { usedPercent: 99 } };
    mocks.sessionTokens = 123_000;
    render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        sessionId="session-1"
        deviceLinkDeviceId="remote"
      />,
    );
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).queryByRole('progressbar')).toBeNull();
    expect(within(card).queryByRole('button')).toBeNull();
    expect(within(card).getByText('本任务 Token 123.0k')).toBeTruthy();
    expect(within(card).getByText('本轮消耗：$0.46')).toBeTruthy();
  });

  it('网关月预算与日软限额共用进度条，保留原生币种', () => {
    mocks.gatewaySnapshot = {
      spend: 40,
      maxBudget: 100,
      currency: 'CNY',
      todaySpend: 3,
      fetchedAt: Date.now(),
    };
    render(<TodaySpendChip vendorKey="cc" providerId="xd" sessionId="session-1" />);
    act(() => screen.getByRole('button', { name: '用量明细' }).focus());
    expect(
      screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-valuenow')),
    ).toEqual(['80', '60']);
  });
});

describe('TodaySpendChip mixed balance', () => {
  const exhausted: ClaudeSubscriptionUsageSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 100 },
    sevenDay: { utilization: 25 },
    rateLimitStatus: 'rejected',
    representativeClaim: 'five_hour',
  };
  const balance: RouteBalance = {
    name: 'Anthropic', left: 42,
    usageCard: { title: 'Anthropic', windows: [
      { key: 'a', title: 'ada@example.com', showRemaining: true, window: { utilization: 20 } },
      { key: 'b', title: 'lin@example.com', showRemaining: true, window: { utilization: 96 } },
    ] },
    resetSoon: [{ key: 'a', name: 'ada@example.com', level: 'warn', remaining: 80, resetsAt: Math.floor(Date.now() / 1000) + 20 * 3_600 }],
  };
  const props = { vendorKey: 'cc' as const, providerId: 'anthropic', modelId: 'claude-opus-5[1m]', sessionId: 'session-1' };

  it('states what the route has left instead of the one account the task is on, and marks only quota about to expire unused', () => {
    mocks.claudeSnapshot = exhausted;
    render(<TodaySpendChip {...props} mixedBalance={balance} />);

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(within(trigger).getByTestId('task-usage-mixed').getAttribute('data-mixed-remaining')).toBe('42');
    expect(within(trigger).getByTestId('task-usage-mixed').textContent).toBe('剩余 42%');
    expect(within(trigger).getByTestId('task-usage-expiring').textContent).toBe('modelGroups.balance.expiringShort');
    expect(trigger.textContent).not.toContain('5h');
    expect(trigger.textContent).not.toContain('todaySpend.claude.temporarilyLimited');
    expect(trigger.querySelector('[class*="error-fg"]')).toBeNull();

    const { card } = openCardFromHover();
    expect(within(card).getByTestId('mixed-balance-header').textContent).toContain('Anthropic');
    expect(within(card).getByTestId('quota-expiring').textContent).toContain('ada@example.com');
    expect(card.textContent).toContain('modelGroups.balance.current');
    expect(within(card).getAllByRole('progressbar').length).toBeGreaterThanOrEqual(2);
    const members = within(card).getByTestId('mixed-balance-members');
    expect(members.textContent).toContain('ada@example.com');
    expect(members.textContent).toContain('lin@example.com');
    expect(members.textContent).toContain('4%');
  });

  it('keeps the account view when there is no mix to state', () => {
    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 12 }, sevenDay: { utilization: 25 } };
    const view = render(<TodaySpendChip {...props} />);
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('5h 剩余 88%');
    view.rerender(<TodaySpendChip {...props} mixedBalance={{ ...balance, left: null }} />);
    expect(screen.queryByTestId('task-usage-mixed')).toBeNull();
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('5h 剩余 88%');
    expect(openCardFromHover().card.querySelector('[data-testid="mixed-balance-header"]')).toBeNull();
  });
});

it('shows MiniMax task quota for the active runtime only', async () => {
  const now = Date.now();
  mocks.providers = [{
    id: 'mini-test', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://api.minimax.io/v1', authStrategy: 'api-key-header' } },
  } as ProviderView];
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready', stale: false,
    snapshot: { kind: 'minimax-plan-quota', fetchedAt: now, windows: [
      { id: 'current', remainingPercent: 27, resetsAt: now + 3600_000, durationMs: 18_000_000 },
    ] },
  });
  render(<TodaySpendChip vendorKey="codex" providerId="mini-test" sessionId="session-1" />);
  await act(async () => {});
  expect(mocks.fetchProviderAccountUsage).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'mini-test', agent: 'codex' }));
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('27%');
  const { card } = openCardFromHover();
  expect(within(card).getByText('providerAccountUsage.kimi.limit_5h')).toBeTruthy();
  expect(within(card).queryByText('providerAccountUsage.kimi.limit_7d')).toBeNull();
});

it('keeps API token usage for a MiniMax pay-as-you-go connection', async () => {
  mocks.providers = [{
    id: 'mini-api', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://api.minimax.io/v1', authStrategy: 'api-key-header' } },
  } as ProviderView];
  mocks.sessionTokens = 123_000;
  mocks.fetchProviderAccountUsage.mockResolvedValue({ status: 'unsupported' });
  render(<TodaySpendChip vendorKey="codex" providerId="mini-api" sessionId="session-1" />);
  await act(async () => {});
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('123.0k');
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('未提供配额');
  const { card } = openCardFromHover();
  expect(card.textContent).toContain('未提供配额');
  expect(within(card).queryByText('providerAccountUsage.minimax.title')).toBeNull();
});

describe('TodaySpendChip Vercel AI Gateway balance', () => {
  const upstream = 'https://ai-gateway.vercel.sh/v1';
  const providerId = 'vercel-ai-gateway';
  const vercelProvider = (extra: Record<string, unknown> = {}) => ({
    id: providerId,
    name: 'Vercel AI Gateway',
    source: 'user',
    connected: true,
    auth: { method: 'apiKey' },
    access: { kind: 'api' },
    agents: ['pi'],
    models: {},
    routing: {
      pi: { upstream, authStrategy: 'api-key-header', catalogPresetId: 'vercel-ai-gateway' },
    },
    ...extra,
  }) as unknown as ProviderView;
  const ready = (snapshot: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    status: 'ready',
    stale: false,
    agent: 'pi',
    ...extra,
    snapshot: {
      kind: 'vercel-gateway-credits',
      balance: '95.50',
      tokenPass: null,
      fetchedAt: Date.now(),
      ...snapshot,
    },
  });
  const renderVercelChip = async (props: Record<string, unknown> = {}) => {
    render(
      <TodaySpendChip
        vendorKey="pi"
        providerId={providerId}
        sessionId="session-1"
        {...props}
      />,
    );
    await act(async () => {});
  };

  it('shows the team balance in the task chip and the pass and window details in the card', async () => {
    mocks.providers = [vercelProvider()];
    mocks.sessionUsage = { actualMoney: usdMoney(0.46), estimatedValueMoney: null, totalMoney: usdMoney(0.46) };
    const now = Date.now();
    mocks.fetchProviderAccountUsage.mockResolvedValue(ready({
      balance: '95.50',
      tokenPass: {
        remaining: '0',
        resetsAt: now + 86_400_000,
        window: { used: '0.0042', limit: '20', resetsAt: now + 3_600_000 },
      },
    }));

    await renderVercelChip();

    expect(mocks.fetchProviderAccountUsage).toHaveBeenCalledWith({
      providerId,
      agent: 'pi',
      forceRefresh: false,
    });
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('团队 API 余额 US$95.50');
    expect(trigger.textContent).toContain('本任务 $0.46');
    expect(trigger.textContent).not.toContain('95.96');
    const { card } = openCardFromHover();
    expect(within(card).getByText('团队 API 余额 US$95.50')).toBeTruthy();
    expect(within(card).getByText('Token Pass 剩余 US$0.00')).toBeTruthy();
    expect(within(card).getByText('5 小时窗口已用 US$0.0042 / US$20.00')).toBeTruthy();
    expect(within(card).getByText(/^Token Pass 恢复时间 /)).toBeTruthy();
    expect(within(card).getByText(/^5 小时窗口恢复时间 /)).toBeTruthy();
  });

  it.each([
    ['0', '团队 API 余额 US$0.00'],
    ['-0.02', '团队 API 余额 -US$0.02'],
    ['0.000001', '团队 API 余额 US$0.000001'],
  ])('shows balance %s without rounding it away and hides an absent pass', async (balance, expected) => {
    mocks.providers = [vercelProvider()];
    mocks.fetchProviderAccountUsage.mockResolvedValue(ready({ balance, tokenPass: null }));

    await renderVercelChip();

    expect(screen.getByTestId('task-usage-trigger').textContent).toContain(expected);
    const { card } = openCardFromHover();
    expect(within(card).getByText(expected)).toBeTruthy();
    expect(card.textContent).not.toContain('Token Pass');
    expect(card.textContent).not.toContain('5 小时窗口');
  });

  it('marks an unreadable pass as unknown instead of zero', async () => {
    mocks.providers = [vercelProvider()];
    mocks.fetchProviderAccountUsage.mockResolvedValue(ready({
      balance: '95.50',
      tokenPass: { remaining: null, resetsAt: null, window: null },
    }));

    await renderVercelChip();

    const { card } = openCardFromHover();
    expect(within(card).getByText('Token Pass 余额暂时无法读取')).toBeTruthy();
    expect(within(card).getByText('团队 API 余额 US$95.50')).toBeTruthy();
    expect(card.textContent).not.toContain('Token Pass 剩余');
    expect(card.textContent).not.toContain('US$0.00');
  });

  it('marks an elapsed pass as unreadable and hides its stale window', async () => {
    mocks.providers = [vercelProvider()];
    const now = Date.now();
    mocks.fetchProviderAccountUsage.mockResolvedValue(ready({
      balance: '95.50',
      tokenPass: {
        remaining: '3',
        resetsAt: now - 1_000,
        window: { used: '1', limit: '2', resetsAt: now - 1_000 },
      },
    }));

    await renderVercelChip();

    const { card } = openCardFromHover();
    expect(within(card).getByText('Token Pass 余额暂时无法读取')).toBeTruthy();
    expect(card.textContent).not.toContain('US$3.00');
    expect(card.textContent).not.toContain('5 小时窗口');
    expect(card.textContent).not.toContain('恢复时间');
  });

  it('hides an elapsed window while keeping the current pass', async () => {
    mocks.providers = [vercelProvider()];
    const now = Date.now();
    mocks.fetchProviderAccountUsage.mockResolvedValue(ready({
      balance: '95.50',
      tokenPass: {
        remaining: '3',
        resetsAt: now + 86_400_000,
        window: { used: '1', limit: '2', resetsAt: now - 1_000 },
      },
    }));

    await renderVercelChip();

    const { card } = openCardFromHover();
    expect(within(card).getByText('Token Pass 剩余 US$3.00')).toBeTruthy();
    expect(within(card).getByText(/^Token Pass 恢复时间 /)).toBeTruthy();
    expect(card.textContent).not.toContain('5 小时窗口');
  });

  it.each(['server', 'auth'] as const)('shows the %s failure without inventing a zero balance', async (error) => {
    mocks.providers = [vercelProvider()];
    mocks.fetchProviderAccountUsage.mockResolvedValue({
      status: 'unavailable',
      error,
      usageKind: 'vercel-gateway-credits',
    });

    await renderVercelChip();

    expect(mocks.fetchProviderAccountUsage).toHaveBeenCalledOnce();
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).not.toContain('$0');
    const { card } = openCardFromHover();
    expect(within(card).getByText(`providerAccountUsage.error.${error}`)).toBeTruthy();
    expect(card.textContent).not.toContain('团队 API 余额');
    expect(card.textContent).not.toContain('US$0');
    expect(within(card).queryByText('等待额度数据')).toBeNull();
  });

  it('marks a stale balance as stale while keeping the last amount', async () => {
    mocks.providers = [vercelProvider()];
    mocks.fetchProviderAccountUsage.mockResolvedValue(
      ready({ balance: '95.50' }, { stale: true, error: 'server' }),
    );

    await renderVercelChip();

    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('团队 API 余额 US$95.50');
    const { card } = openCardFromHover();
    expect(within(card).getByText('团队 API 余额 US$95.50')).toBeTruthy();
    expect(within(card).getByTestId('quota-status').textContent).toContain(
      'providerAccountUsage.kimi.stale',
    );
  });

  it.each([
    ['a custom upstream', {}, { routing: { pi: { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header', catalogPresetId: 'vercel-ai-gateway' } } }],
    ['a non-preset route', {}, { routing: { pi: { upstream, authStrategy: 'api-key-header' } } }],
    ['a disabled route', {}, { routing: { pi: { upstream, authStrategy: 'api-key-header', catalogPresetId: 'vercel-ai-gateway', disabled: true } } }],
    ['a disconnected connection', {}, { connected: false }],
    ['a suspended connection', {}, { suspended: true }],
    ['a removed connection', {}, { removed: true }],
    ['a remote host session', { remoteHostId: 'ssh-host' }, {}],
    ['a device-link session', { deviceLinkDeviceId: 'remote-device' }, {}],
  ])('does not read the balance for %s', async (_name, props, extra) => {
    mocks.providers = [vercelProvider(extra)];

    await renderVercelChip(props);

    expect(mocks.fetchProviderAccountUsage).not.toHaveBeenCalled();
    expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('团队 API 余额');
  });

  it('keeps the DeepSeek balance chip and card unchanged', async () => {
    mocks.providers = [{
      id: 'deepseek',
      source: 'user',
      connected: true,
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' } },
    } as ProviderView];
    mocks.fetchProviderAccountUsage.mockResolvedValue({
      status: 'ready',
      stale: false,
      agent: 'pi',
      snapshot: {
        kind: 'deepseek-balance',
        isAvailable: true,
        balances: [{ currency: 'USD', totalBalance: '12.5', grantedBalance: '2.5', toppedUpBalance: '10' }],
        fetchedAt: Date.now(),
      },
    });

    render(<TodaySpendChip vendorKey="pi" providerId="deepseek" sessionId="session-1" />);
    await act(async () => {});

    expect(mocks.fetchProviderAccountUsage).toHaveBeenCalledWith({
      providerId: 'deepseek',
      agent: 'pi',
      forceRefresh: false,
    });
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('余额 US$12.50');
    const { card } = openCardFromHover();
    expect(within(card).getByText('总额 US$12.50（赠送 US$2.50 · 充值 US$10.00）')).toBeTruthy();
    expect(card.textContent).not.toContain('团队 API 余额');
    expect(card.textContent).not.toContain('Token Pass');
  });
});
