// @vitest-environment jsdom

import { useState } from 'react';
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
import { providerPresetOAuth } from '@cindy/model-providers';
import type { ModelAccessCreditUsage } from '../../../../shared/modelAccess';
import type { RouteBalance } from '@/features/model-groups/relationGraph';

const mocks = vi.hoisted(() => ({
  claudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  codexSnapshot: null as RateLimitSnapshot | null,
  xaiSnapshot: null as XaiSubscriptionUsageSnapshot | null,
  gatewaySnapshot: null as ClaudeAccountUsageSnapshot | null,
  creditSnapshot: null as ModelAccessCreditUsage | null,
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
        'quotaCard.expandDetails': '展开用量明细',
        'quotaCard.collapseDetails': '收起用量明细',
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
        'todaySpend.codex.openAiApiLabel': 'OpenAI API',
        'menubar.detail.apiKey': 'API Key',
        'providerAccountUsage.copilot.shared': '组织共享配额',
        'providerAccountUsage.copilot.sharedExhausted': '组织共享配额不可用',
        'quotaCard.limitRejected': '已触发套餐限额',
        'todaySpend.claude.modelWeeklyLabel': '{{model}} 周限',
        'todaySpend.claude.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.codex.weekWindow': '周限',
        'todaySpend.codex.limitWindow': '限额',
        'todaySpend.codex.daysWindow': '{{days}}天',
        'todaySpend.codex.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.sessionCostLabel': '本任务 {{cost}}',
        'todaySpend.creditLabel': '{{used}}/{{total}}',
        'todaySpend.tooltip.creditUsed': '账号已用 {{used}} · 总额 {{total}}',
        'quotaCard.balanceLabel': '余额',
        'todaySpend.tooltip.sessionUsed': '本任务已用 {{cost}}',
        'todaySpend.codex.sessionValueLabel': '本任务价值 {{cost}}',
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
        'quotaCard.cacheLabel': '缓存',
        'quotaCard.timeLabel': '耗时',
        'quotaCard.timeAndRateValue': '{{duration}} 速度：{{rate}} token/秒',
        'quotaCard.modelLabel': '模型',
        'providerAccountUsage.commandCode.creditsLine': '剩余 {{remaining}} / {{total}} credits',
        'quotaCard.waiting': '等待额度数据',
        'quotaCard.latestMessageTitle': '最近一轮',
        'chat.messageActionBar.userTurnCostDetailsTitle': '本轮明细',
        'quotaCard.costLine': '本轮消耗：{{cost}}',
        'quotaCard.valueLine': '本轮 token 价值：{{cost}}',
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
vi.mock('@/hooks/useModelAccessCreditUsage', () => ({
  useModelAccessCreditUsage: (enabled: boolean) => (enabled ? mocks.creditSnapshot : null),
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
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';
import { QuotaFullCelebrations, quotaFullCelebrations } from '../quotaFullCelebrations';
import {
  __receiveExternalPreferenceSignalForTests,
  __resetUsageChipCollapsedForTests,
} from '@/hooks/useUsageChipCollapsed';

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
  __resetUsageChipCollapsedForTests();
  // Existing detail-card cases keep the expanded view; the compact default has its own case.
  localStorage.setItem('usageChip.collapsed', 'false');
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
  mocks.sessionTokens = null;
  mocks.codexAuthInjection = null;
  mocks.providers = [];
  mocks.accountSnapshots = {};
  mocks.fetchProviderAccountUsage.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openExternal: mocks.openExternal, maker: { fetchProviderAccountUsage: mocks.fetchProviderAccountUsage, usage: { consumeCodexRateLimitReset: mocks.consumeReset } } },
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

// #14690 / unit: the production chip must default to a compact label, persist explicit
// expansion, and show details on hover without changing the saved collapse preference.
// Existing coverage asserted expanded labels only; it did not exercise collapse state.
it('collapses usage by default and persists only an explicit display choice', () => {
  localStorage.clear();
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: true, kind: 'value-estimate' },
    totalMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: false, kind: 'actual-cost' },
  };
  const view = render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('5h 剩余 84%');
  expect(trigger.textContent).not.toContain('本任务');
  expect(trigger.getAttribute('aria-label')).toBeNull();
  expect(trigger.textContent).toContain('展开用量明细');
  expect(localStorage.getItem('usageChip.collapsed')).toBeNull();

  fireEvent.click(trigger);
  expect(trigger.textContent).toContain('本任务');
  expect(localStorage.getItem('usageChip.collapsed')).toBe('false');
  view.unmount();
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  expect(screen.getByTestId('task-usage-trigger').textContent).toContain('本任务');
  fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
  fireEvent.mouseLeave(screen.getByTestId('task-usage-trigger'));
  act(() => vi.advanceTimersByTime(300));
  act(() => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(screen.getByTestId('task-usage-trigger').textContent).not.toContain('本任务');
  expect(localStorage.getItem('usageChip.collapsed')).toBe('true');

  fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
  act(() => vi.advanceTimersByTime(300));
  expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
  expect(localStorage.getItem('usageChip.collapsed')).toBe('true');
});

// #14774 Codex follow-up / unit: a renderer-local failed write must not mask a
// later successful preference write from another window. The smallest failing
// sequence is local setItem failure, external value change, then a storage event;
// assert the production chip syncs and that the adopted value survives remount.
it('storage event replaces a failed-write fallback with the shared preference', () => {
  localStorage.clear();
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  const view = render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  fireEvent.click(screen.getByTestId('task-usage-trigger'));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });

  act(() => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(setItem).toHaveBeenCalled();
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();

  setItem.mockRestore();
  localStorage.setItem('usageChip.collapsed', 'false');
  // 生产序列：另一窗口的写入伴随携带可比较 revision 的 REV 事件；值事件在
  // 本窗口有更晚选择时不再单独生效（#14774 Codex follow-up）。
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: 'false' }));
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed.rev', newValue: `${Date.now() + 5}-cafe1-1` }));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();

  view.unmount();
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
});

// #14774 Codex follow-up / unit: the storage adoption must not depend on a mounted
// chip. Smallest failing sequence: a renderer-local write fails, every chip unmounts
// (session view left), another window persists a new value while no hook effect is
// listening, then a chip remounts — the initializer must consult the shared value,
// not the stale failed-write fallback.
it('remounted chip adopts a preference written while unmounted', () => {
  localStorage.clear();
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  const view = render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  fireEvent.click(screen.getByTestId('task-usage-trigger'));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  act(() => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(setItem).toHaveBeenCalled();
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
  view.unmount();

  setItem.mockRestore();
  localStorage.setItem('usageChip.collapsed', 'false');
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: 'false' }));
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed.rev', newValue: `${Date.now() + 5}-cafe1-2` }));

  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
});

// #14774 Codex follow-up / unit: a recovered write that stores the same value as the
// persisted one fires no cross-window storage event (WebStorage skips same-value
// writes), so the other renderer keeps its failed-write fallback forever. Smallest
// failing sequence: persisted 'true', both renderers fall back to expanded, the
// secondary recovers and collapses — same-value write. Observable contract: the
// successful write must append an always-changing revision mutation (the only
// cross-window-visible signal), and the other renderer must adopt the shared value
// through the existing storage-event path when that revision event lands.
it('recovered same-value write still reaches the other window', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  const view = render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const failedWrite = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  fireEvent.click(screen.getByTestId('task-usage-trigger'));
  expect(failedWrite).toHaveBeenCalled();
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
  failedWrite.mockRestore();
  view.unmount();

  // Remount still serves the stale fallback (expanded) while storage says 'true'.
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const writes = vi.spyOn(Storage.prototype, 'setItem');
  act(() => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(writes).toHaveBeenCalledWith('usageChip.collapsed.rev', expect.any(String));
  writes.mockRestore();

  // The other window receives the revision event and adopts the shared value;
  // the event carries the revision the writer just persisted.
  fireEvent(window, new StorageEvent('storage', {
    key: 'usageChip.collapsed.rev',
    newValue: localStorage.getItem('usageChip.collapsed.rev') ?? '',
  }));
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
});

// #14774 Codex follow-up（"Reject delayed persistence signals after newer
// choices"）/ unit：A 窗口先写入、随后才做出相反选择且 setItem 失败的 B 窗口，
// 会先收到 A 排队的旧信号。旧值事件/旧 REV 事件都不得清掉 B 更新的失败写入
// 回退、不得把 state 拉回旧持久化值（否则 A 已采纳 B 的 memory 广播时双窗口
// 分叉，且 B 重挂载保留错值）；真正更新的外部写入仍照常生效。最小失败输入 =
// 回退后先派发 t 更早的 REV 事件（旧行为立即翻回旧值转红）。
it('ignores delayed storage revisions older than a newer failed-write choice', () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  const view = render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  fireEvent.click(screen.getByTestId('task-usage-trigger'));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  act(() => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(setItem).toHaveBeenCalled();
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
  setItem.mockRestore();

  // A 窗口更早的 persisted 'false'：值事件 + 携带更早 revision 的 REV 事件此刻
  // 才迟到到达。两者都必须被拒绝。
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: 'false' }));
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed.rev', newValue: '1-aaa0-1' }));
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();

  // 重挂载仍保持本窗口的选择（失败写入回退），不是旧持久化的展开态。
  view.unmount();
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();

  // 真正更新的外部写入（revision 更晚）照常解除回退并同步到共享值。
  fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed.rev', newValue: `${Date.now() + 10}-cafe1-9` }));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
});

// 同一竞态的 BroadcastChannel 路径（jsdom 没有 BroadcastChannel，经生产入口
// `__receiveExternalPreferenceSignalForTests` 注入与 channel 派发等价的信号）：
// 排队的裸 'persisted' 与旧版本 memory 信号被拒，更新的 memory 信号被采纳且
// 作为失败写入回退跨重挂载保留。
it('rejects delayed channel signals and adopts newer memory signals by revision', () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  const view = render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  fireEvent.click(screen.getByTestId('task-usage-trigger'));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
  });
  act(() => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
  setItem.mockRestore();

  // A 窗口排队的旧信号此刻才到：裸 'persisted'（旧窗口无版本）与旧版本
  // memory（展开）都不得覆盖本窗口更新的收起选择。
  act(() => __receiveExternalPreferenceSignalForTests('persisted'));
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
  act(() => __receiveExternalPreferenceSignalForTests({ type: 'memory', value: false, revision: { t: 1, w: 'aaa0', c: 1 } }));
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();

  // 更新的 memory 广播被采纳：展开，且 canPersist=false 的回退链路保持到重挂载。
  act(() => __receiveExternalPreferenceSignalForTests({ type: 'memory', value: false, revision: { t: Date.now() + 10, w: 'cafe1', c: 2 } }));
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
  view.unmount();
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  expect(screen.getByTestId('task-usage-collapse')).toBeTruthy();
});

// #14774 Codex follow-up / unit: a synchronized collapse from another window unmounts
// the focused collapse button — focus silently drops to body. The direct-click path
// restores focus in handleUsageCollapse, but the storage-driven path bypasses it.
// Smallest failing sequence: expanded chip with the collapse control focused, an
// external write + storage event flips collapsed; the keyboard user must find focus
// on the surviving trigger, not on body.
it('同步收起后焦点落在触发器而不是 body', () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const collapseButton = screen.getByTestId('task-usage-collapse');
  collapseButton.focus();
  expect(document.activeElement).toBe(collapseButton);

  act(() => {
    localStorage.setItem('usageChip.collapsed', 'true');
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: 'true' }));
  });
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
  expect(document.activeElement).toBe(screen.getByTestId('task-usage-trigger'));
  // The synchronized transfer must reuse the restoring-focus guard: focusing the
  // trigger back must not reopen the details card (handleUsageCollapse semantics).
  expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  // A later expansion creates a new button; the removed button's ownership must
  // not survive and steal focus on a second synchronized collapse.
  act(() => {
    localStorage.setItem('usageChip.collapsed', 'false');
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed' }));
    (document.activeElement as HTMLElement).blur();
  });
  expect(document.activeElement).toBe(document.body);
  act(() => {
    localStorage.setItem('usageChip.collapsed', 'true');
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed' }));
  });
  expect(document.activeElement).toBe(document.body);
});

// A synchronized collapse must not steal focus if the user had already moved away
// from the collapse control to non-focusable composer space in this renderer.
it('同步收起不抢回已离开收起按钮的焦点', () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const collapseButton = screen.getByTestId('task-usage-collapse');
  collapseButton.focus();
  collapseButton.blur();
  expect(document.activeElement).toBe(document.body);

  act(() => {
    localStorage.setItem('usageChip.collapsed', 'true');
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: 'true' }));
  });
  expect(screen.queryByTestId('task-usage-collapse')).toBeNull();
  expect(document.activeElement).toBe(document.body);
});

// Unit regression #14774: keyboard collapse must leave focus on the surviving trigger.
it('restores keyboard focus to the trigger when collapsing', async () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  trigger.focus();
  await act(async () => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(document.activeElement).toBe(trigger);
});

// #14774 Codex 12:48Z finding / unit: the restoration focus (direct click and the
// cross-window synchronized collapse alike) dispatches focus through the row's
// onFocusCapture with target === trigger. Capture runs BEFORE the trigger's bubble
// guard, so an unguarded capture refresh starts a native quota read for a collapse
// the user made to see LESS. Smallest failing input: focus on the collapse control
// (so the restore actually moves focus onto the trigger), collapse — directly and
// via a storage event — and count the refreshes.
it('收起归还焦点（直点与同步）不触发额度刷新，真实聚焦仍刷新', async () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  // Direct path: focus sits on the collapse control, clicking collapses and
  // programmatically hands focus to the trigger.
  const collapseButton = screen.getByTestId('task-usage-collapse');
  collapseButton.focus();
  await act(async () => { fireEvent.click(collapseButton); });
  expect(document.activeElement).toBe(trigger);
  expect(mocks.refreshCodexRateLimits).not.toHaveBeenCalled();

  // Synchronized path: a peer window re-expands, this window focuses the fresh
  // collapse control, then the peer collapses again. Peer writes carry both the
  // value and a newer revision (bare value events are rejected by the gate), so
  // replay the same storage-event pair the production flow delivers.
  const expandRev = `${Date.now() + 10}-peer0001-1`;
  await act(async () => {
    localStorage.setItem('usageChip.collapsed', 'false');
    localStorage.setItem('usageChip.collapsed.rev', expandRev);
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed.rev', newValue: expandRev }));
  });
  const resurfacedCollapseButton = screen.getByTestId('task-usage-collapse');
  const collapseRev = `${Date.now() + 20}-peer0001-2`;
  await act(async () => {
    resurfacedCollapseButton.focus();
    localStorage.setItem('usageChip.collapsed', 'true');
    localStorage.setItem('usageChip.collapsed.rev', collapseRev);
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed.rev', newValue: collapseRev }));
  });
  expect(document.activeElement).toBe(trigger);
  expect(mocks.refreshCodexRateLimits).not.toHaveBeenCalled();

  // Contrast: a genuine keyboard focus on the trigger still starts the read —
  // the guard must not mute the real focus path.
  act(() => { trigger.blur(); });
  trigger.focus();
  expect(mocks.refreshCodexRateLimits).toHaveBeenCalledTimes(1);
});

// Same finding, unsupported quota source: the Claude subscription chip has no Codex
// quota to refresh (the hook is disabled), so the restoration must not issue the
// shared read call at all — not even the no-op it would collapse into.
it('不读 Codex 额度的形态在收起归还焦点时不发起全局额度读取', async () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  renderClaudeSubscriptionChip();
  const collapseButton = screen.getByTestId('task-usage-collapse');
  collapseButton.focus();
  await act(async () => { fireEvent.click(collapseButton); });
  expect(document.activeElement).toBe(screen.getByTestId('task-usage-trigger'));
  expect(mocks.refreshCodexRateLimits).not.toHaveBeenCalled();
});

// #14774 Codex follow-up / unit: the synchronized focus transfer has no popover close
// to consume the focus-ownership flag the way the direct path does (close →
// restoreQuotaPopoverFocus). Smallest failing sequence: synchronized collapse restores
// the trigger, the user blurs it to body (non-focusable composer space), the blur
// grace timer fires — a stale flag would treat body as popover-owned focus and steal
// focus back into the chip. It must stay on body, same contract as the direct path.
it('同步收起归还焦点后失焦到 body 不再把焦点抢回 chip', () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const collapseButton = screen.getByTestId('task-usage-collapse');
  collapseButton.focus();
  act(() => {
    localStorage.setItem('usageChip.collapsed', 'true');
    fireEvent(window, new StorageEvent('storage', { key: 'usageChip.collapsed', newValue: 'true' }));
  });
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(document.activeElement).toBe(trigger);
  act(() => { trigger.blur(); });
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(document.activeElement).not.toBe(trigger);
});

// #14774 复审 / unit：收起按钮把焦点显式交还触发器后不得留下悬空的 focus 所有权
// 标志——浮层已关，没有内容卸载路径再去清它；用户随后点进非可聚焦的空白处（焦点
// 掉到 body），失焦宽限定时器会误判「卡片失去已接管焦点」并把焦点抢回 chip。
// 最小失败输入：展开态 → 焦点在触发器 → 点收起 → 触发器失焦掉到 body → 推进宽限时间。
it('收起后失焦到 body 不再把焦点抢回 chip', async () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  trigger.focus();
  await act(async () => fireEvent.click(screen.getByTestId('task-usage-collapse')));
  expect(document.activeElement).toBe(trigger);
  act(() => { trigger.blur(); });
  await act(async () => { vi.advanceTimersByTime(1_000); });
  expect(document.activeElement).not.toBe(trigger);
});

// Unit regression #15000: the compact summary must keep the quota warning visible.
// Collapsing compresses the label, it must not hide the total-week alarm behind a
// healthy short-window number that only the hover card reveals.
it('收起时优先显示额度告警窗口，而不是健康的短周期数字', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 25 },
    sevenDay: { utilization: 76, severity: 'warning' },
    scoped: [{ modelDisplayName: 'Fable', utilization: 10, severity: 'normal' }],
  };
  render(
    <TodaySpendChip
      vendorKey="cc"
      providerId="anthropic"
      modelId="claude-fable-5-2"
      sessionId="session-1"
    />,
  );
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('总周 剩余 24%');
  expect(trigger.textContent).not.toContain('75%');
});

// Unit regression #15000: a rejected request keeps its own status in the compact
// summary, next to the quota window that still needs attention.
it('收起时请求被拒仍显示暂时受限与告警窗口', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = {
    source: 'unified-headers',
    rateLimitStatus: 'rejected',
    representativeClaim: 'five_hour',
    fiveHour: { utilization: 25 },
    sevenDay: { utilization: 76 },
  };
  renderClaudeSubscriptionChip();
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('暂时受限');
  expect(trigger.textContent).toContain('周限 剩余 24%');
  expect(trigger.querySelector('[class*="error-fg"]')?.textContent).toBe('暂时受限');
});

// Unit regression #15000: without an alarm the compact summary stays the short
// nearest window, so the normal state does not crowd the composer.
it('收起且没有告警时只留最近的一段短摘要', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 25 },
    sevenDay: { utilization: 20 },
  };
  renderClaudeSubscriptionChip();
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('5h 剩余 75%');
  expect(trigger.textContent).not.toContain('周限');
});

// #14774 Codex follow-up / unit: a just-expired short window may retain a stale
// crit/warn level during reset-pending, but its percentage is hidden as “resetting”.
// The collapsed summary must rank only live windows so it cannot hide the longer alarm.
// Smallest failing input: 5h at 0% reset 30s ago + weekly at 15% remaining.
it('收起态告警排序忽略重置中的旧短周期水位', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  vi.useFakeTimers();
  const now = new Date('2026-12-06T00:00:00.000Z').getTime();
  vi.setSystemTime(now);
  mocks.codexAuthInjection = 'oauth-bearer';
  mocks.codexSnapshot = {
    primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now / 1000 - 30 },
    secondary: { usedPercent: 85, windowMinutes: 10_080, resetsAt: now / 1000 + 5 * 24 * 3600 },
  };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('5天 剩余 15%');
  expect(trigger.textContent).not.toContain('重置中');
});

// Codex review follow-up / unit: a Copilot org snapshot with the shared pool
// exhausted carries no percentage window, so its status text only reaches the
// expanded label while the compact summary fell through to the task-cost segment —
// hiding 「组织共享配额不可用」. The exhausted status must rank as a collapsed alert.
it('收起时 Copilot 组织共享配额不可用不被任务金额遮蔽', async () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = null;
  mocks.providers = [{
    id: 'github-copilot', source: 'user', connected: true,
    auth: { method: 'oauth', oauth: { ...providerPresetOAuth('github-copilot'), accessToken: 'gho_test' } },
    routing: { codex: { upstream: 'https://api.githubcopilot.com/v1' } },
    models: { codex: [{ id: 'copilot-model', name: 'model', contextWindow: 200000, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    stale: false,
    snapshot: {
      kind: 'copilot-quota', plan: 'business', unit: 'premiumRequests',
      state: 'shared', hasQuota: false, used: null, remaining: null,
      percentRemaining: null, resetsAt: null, fetchedAt: Date.now(),
    },
  });
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: false, kind: 'actual-cost' },
  };
  render(<TodaySpendChip vendorKey="codex" providerId="github-copilot" modelId="copilot-model" sessionId="copilot-shared" />);
  await act(async () => {});
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('组织共享配额不可用');
  expect(trigger.textContent).not.toContain('本任务');
});

// Codex review follow-up / unit: the codex-api branch prepends the provider
// identity label (「OpenAI API」/「API Key」) before the usage segments, and the
// compact summary selected index 0 — showing only the identity. The collapsed
// summary must skip the identity prefix and select the first usage/alert segment;
// the expanded label keeps the identity segment.
it('收起时 Codex API 形态优先显示用量段而不是身份标签', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = null;
  mocks.providers = [{
    id: 'custom-api', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header' } },
    models: { codex: [{ id: 'custom-model', name: 'model', contextWindow: 200000, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: false, kind: 'actual-cost' },
  };
  render(<TodaySpendChip vendorKey="codex" providerId="custom-api" modelId="custom-model" sessionId="api-key-1" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('本任务');
  expect(trigger.textContent).not.toContain('OpenAI API');
});

// Codex review follow-up / unit: an API-key provider that also carries a provider
// account-usage form (DeepSeek official route) ranks the identity label before the
// task spend in the collapsed fallback: while the balance read is loading or
// unavailable, a session with recorded spend showed only 「API Key」. Usage must win;
// the identity segment is the last-resort fallback only.
it('收起时账户形态加载中的 API-key 供应商优先显示任务金额而不是身份标签', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = null;
  mocks.providers = [{
    id: 'deepseek-codex', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: {
      codex: { upstream: 'https://api.deepseek.com/v1', authStrategy: 'api-key-header' },
      'claude-code': { upstream: 'https://api.deepseek.com/v1' },
    },
    models: { codex: [{ id: 'deepseek-model', name: 'model', contextWindow: 128_000, efforts: [], defaultEffort: null }] },
  } as unknown as ProviderView];
  // 余额读取悬而不决（加载中）→ 没有余额段可显示。
  mocks.fetchProviderAccountUsage.mockReturnValue(new Promise(() => {}));
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: false, kind: 'actual-cost' },
  };
  render(<TodaySpendChip vendorKey="codex" providerId="deepseek-codex" modelId="deepseek-model" sessionId="deepseek-1" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('本任务');
  expect(trigger.textContent).not.toContain('API Key');
});

// Codex review follow-up / unit: the chip row refreshes Codex quota on mouse enter,
// but entering the row straight onto the collapse button only ever means "hide the
// details" — that hover must not start a read. Hovering via the trigger keeps its
// existing refresh.
it('悬停收起按钮不开额度读取，经触发器悬停仍刷新', () => {
  localStorage.setItem('usageChip.collapsed', 'false');
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  mocks.refreshCodexRateLimits.mockClear();
  fireEvent.mouseEnter(screen.getByTestId('task-usage-collapse'));
  expect(mocks.refreshCodexRateLimits).not.toHaveBeenCalled();
  fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
  expect(mocks.refreshCodexRateLimits).toHaveBeenCalledTimes(1);
});

// #14774 Codex follow-up / unit: the expanded label is a flex-wrap container; a
// divider left as its own flex item can occupy a line alone when the status bar is
// narrow. The divider must live inside the same atomic span as its following
// segment (the pattern PluginEngineUsageChip already uses). Smallest failing
// input = expanded non-Claude chip with a window segment plus the task segment.
it('展开标签的分隔线与后随段同属一个不可拆分项', () => {
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: true, kind: 'value-estimate' },
    totalMoney: { amount: 1.25, currency: DEFAULT_USAGE_CURRENCY, approximate: false, kind: 'actual-cost' },
  };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('5h 剩余 84%');
  expect(trigger.textContent).toContain('本任务');
  // 展开态 UsageChipLabel：[Gauge 图标, flex-wrap 标签 span]；先守住选择器假设。
  const label = screen.getByTestId('task-usage-label');
  const wrap = label.children[1] as HTMLElement;
  expect(wrap.className).toContain('flex-wrap');
  // 分隔线若是容器的直接子元素，就是独立 flex item，窄容器下会独占一行。
  const loose = Array.from(wrap.children).filter((el) => el.getAttribute('aria-hidden') === 'true');
  expect(loose).toHaveLength(0);
  const dividers = wrap.querySelectorAll('span[aria-hidden="true"]');
  expect(dividers.length).toBeGreaterThanOrEqual(1);
  dividers.forEach((divider) => {
    expect(divider.parentElement?.getAttribute('aria-hidden')).toBeNull();
    expect(divider.parentElement?.textContent?.trim()).not.toBe('');
  });
});

// #14774 Codex follow-up（"Keep the collapse button in forward tab order"）
// / unit：展开态收起按钮必须排在浮层宿主之后——Tab 从卡片向前接力按 DOM 顺序
// 走（focusTraversal），按钮在卡前会被跳过，只能反向 Tab 或先关卡才能到。
// 最小失败输入 = 展开芯片打开卡片后比较文档序（jsdom 不算布局，但 Tab 接力
// 用的就是文档序）。
it('展开态收起按钮排在浮层之后，Tab 从卡片前进可达', () => {
  mocks.codexSnapshot = { primary: { usedPercent: 16, windowMinutes: 300 } };
  render(<TodaySpendChip vendorKey="codex" providerId="openai" />);
  const { trigger, card } = openCardFromHover();
  const collapse = screen.getByTestId('task-usage-collapse');
  // PRECEDING：卡片在收起按钮之前 ⇒ 前进 Tab 从卡片先到收起按钮。
  expect(Boolean(collapse.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_PRECEDING)).toBe(true);
  // 守住 chip 行内序：触发器仍在收起按钮之前。
  expect(Boolean(trigger.compareDocumentPosition(collapse) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});

// #14774 Codex follow-up / unit: collapsed Claude status must retain the compact
// 20px row contract; only the expanded wrapping label is allowed to grow to 28px.
it('Claude 收起态保持紧凑行高', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 25 },
    sevenDay: { utilization: 20 },
  };
  renderClaudeSubscriptionChip();
  const trigger = screen.getByTestId('task-usage-trigger');
  const rowClasses = trigger.parentElement?.className.split(/\s+/) ?? [];
  expect(rowClasses).toContain('h-5');
  expect(rowClasses).not.toContain('min-h-7');
});

// #14774 Codex follow-up / unit: in the real session footer the collapsed chip
// shares one shrinkable flex row with the context ring; a shrink-0 row keeps its
// content width and pushes the sibling control out of the viewport instead of
// ellipsizing its own summary. jsdom computes no flex layout, so the observable
// contract is the row's class set: it must yield width (min-w-0), never lock it.
it('收起态额度行让出宽度给同行控件', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 25 },
    sevenDay: { utilization: 20 },
  };
  renderClaudeSubscriptionChip();
  const trigger = screen.getByTestId('task-usage-trigger');
  const rowClasses = trigger.parentElement?.className.split(/\s+/) ?? [];
  expect(rowClasses).toContain('min-w-0');
  expect(rowClasses).not.toContain('shrink-0');
});

// Unit regression #15000: a collapsed chip must stay keyboard-reachable. Moving
// focus into the card on focus leaves Enter/Space with no way to persist the
// expansion, because the collapsed trigger is the only control that expands it.
it('收起态键盘聚焦时焦点留在触发器上，点击可展开并记住偏好', () => {
  localStorage.setItem('usageChip.collapsed', 'true');
  mocks.claudeSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 25 },
    sevenDay: { utilization: 20 },
  };
  renderClaudeSubscriptionChip();
  const trigger = screen.getByTestId('task-usage-trigger');
  act(() => trigger.focus());
  expect(screen.getByTestId('quota-hover-card')).toBeTruthy();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  expect(localStorage.getItem('usageChip.collapsed')).toBe('false');
  expect(trigger.textContent).toContain('周限');
});

// Unit regression #14774: the collapsed summary keeps the quota/balance-first choice
// even when the same provider also shows an API Key segment.
it('summarizes the account balance instead of the API Key segment when collapsed', async () => {
  localStorage.clear();
  mocks.providers = [{
    id: 'deepseek',
    connected: true,
    auth: { method: 'apiKey' },
    routing: {
      pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' },
      codex: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' },
    },
  } as unknown as ProviderView];
  mocks.fetchProviderAccountUsage.mockResolvedValue({
    status: 'ready',
    snapshot: {
      kind: 'deepseek-balance',
      isAvailable: true,
      balances: [{ currency: 'USD', totalBalance: '12.5', grantedBalance: '12.5', toppedUpBalance: '0' }],
      fetchedAt: 1_700_000_000_000,
    },
  });
  render(<TodaySpendChip vendorKey="codex" providerId="deepseek" sessionId="session-1" />);
  await act(async () => {});
  const trigger = screen.getByTestId('task-usage-trigger');
  expect(trigger.textContent).toContain('providerAccountUsage.deepSeek.chipBalance');
  expect(trigger.textContent).not.toContain('menubar.detail.apiKey');
  fireEvent.click(trigger);
  expect(trigger.textContent).toContain('API Key');
});

// Unit regression for #14774: storage failure must not discard the in-memory
// choice and remount a stale reader; both chips share the custom event.
function UnavailableStorageChip() {
  const [retry, setRetry] = useState(0);
  return <>
    <button onClick={() => setRetry((value) => value + 1)}>切换账号</button>
    <TodaySpendChip vendorKey="codex" providerId="openai" key={retry} />
    <PluginEngineUsageChip engineKey="parity" deviceId={null} running={false} />
  </>;
}
it('keeps a storage-unavailable expansion across chip remounts', async () => {
  localStorage.clear();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  try {
    render(<UnavailableStorageChip />);
    const trigger = () => screen.getAllByTestId('task-usage-trigger')[0];
    expect(trigger().textContent).toContain('展开用量明细');
    fireEvent.click(trigger());
    expect(trigger().textContent).not.toContain('展开用量明细');
    fireEvent.click(screen.getByRole('button', { name: '切换账号' }));
    // 重挂载后仍读得到本会话的选择：写不进 localStorage 时不能退回默认收起。
    expect(trigger().textContent).not.toContain('展开用量明细');
  } finally {
    setItem.mockRestore();
    __resetUsageChipCollapsedForTests();
  }
});

// PR #7031: replace the brittle three-route source regex with actual navigation.
// Unit/jsdom: each selected provider has its own observable URL; gateway stays local.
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

  it('shows the exact used amount instead of rounding sub-unit usage up to a whole unit', () => {
    mocks.creditSnapshot = {
      ...creditSnapshot(new Date().toISOString()),
      available: '2.48',
      plan: { remaining: '2.48', used: '0.52', total: '3' },
    };
    render(gatewayChip());
    const symbol = DEFAULT_USAGE_CURRENCY === 'CNY' ? '¥' : '$';
    const trigger = screen.getByRole('button', { name: '用量明细' });
    expect(trigger.textContent).toContain(`${symbol}0.52/${symbol}3`);
    const card = openUsageCard();
    expect(within(card).getByText(`账号已用 ${symbol}0.52 · 总额 ${symbol}3`)).toBeTruthy();
  });

  it('rounds half-cent ledger amounts the same way as the billing page', () => {
    mocks.creditSnapshot = {
      ...creditSnapshot(new Date().toISOString()),
      available: '0.325',
      plan: { remaining: '0.325', used: '2.675', total: '3' },
    };
    render(gatewayChip());
    const symbol = DEFAULT_USAGE_CURRENCY === 'CNY' ? '¥' : '$';
    expect(screen.getByRole('button', { name: '用量明细' }).textContent).toContain(
      `${symbol}2.68/${symbol}3`,
    );
  });

  it('shows the retained balance observation time and clears it after a fresh snapshot', () => {
    mocks.creditSnapshot = creditSnapshot(new Date(Date.now() - 10 * 60_000).toISOString());
    const view = render(gatewayChip());
    const card = openUsageCard();
    expect(within(card).getByText('数据更新于 10 分钟前')).toBeTruthy();
    const balance = within(card).getByRole('progressbar');
    expect(balance.getAttribute('aria-valuenow')).toBe('60');
    const balanceText = card.textContent;

    mocks.creditSnapshot = { ...mocks.creditSnapshot, observedAt: new Date().toISOString() };
    view.rerender(gatewayChip());
    expect(within(card).queryByText(/数据更新于/)).toBeNull();
    expect(card.textContent).toBe(balanceText?.replace('数据更新于 10 分钟前', ''));
  });

  it.each([null, '', 'invalid-time'])(
    'does not invent a snapshot time for missing or invalid observations (%s)',
    (observedAt) => {
      mocks.creditSnapshot = observedAt === null ? null : creditSnapshot(observedAt);
      render(gatewayChip());
      expect(within(openUsageCard()).queryByText(/数据更新于/)).toBeNull();
    },
  );

  it('keeps the enterprise quota fetchedAt when a credit snapshot is also present', () => {
    mocks.creditSnapshot = creditSnapshot(new Date(Date.now() - 10 * 60_000).toISOString());
    mocks.gatewaySnapshot = {
      spend: 40, maxBudget: 100, currency: 'CNY', todaySpend: 3,
      fetchedAt: Date.now() - 20 * 60_000,
    };
    render(gatewayChip());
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
    expect(trigger.textContent).toContain('本任务价值 $7.82');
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
    expect(trigger.textContent).toContain('本任务价值 $8.15');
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
      <>
        <TodaySpendChip
          vendorKey="cc"
          providerId="anthropic"
          modelId="claude-opus-5[1m]"
          sessionId="session-1"
        />
        <button type="button">下一控件</button>
      </>,
    );
    const trigger = screen.getByTestId('task-usage-trigger');

    act(() => trigger.focus());
    const dashboardButton = within(screen.getByTestId('quota-hover-card')).getByRole('button', {
      name: '打开 Claude 用量页面',
    });
    const nextButton = screen.getByRole('button', { name: '下一控件' });
    expect(document.activeElement).toBe(dashboardButton);

    act(() => nextButton.focus());
    act(() => vi.advanceTimersByTime(200));

    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(document.activeElement).toBe(nextButton);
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
    expect(chip.textContent).toContain('本任务价值 $0.50');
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

  it('纯订阅价值估算仍标为本任务价值', () => {
    const estimatedValueMoney = usdMoney(0.5, 'value-estimate');
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney,
      totalMoney: estimatedValueMoney,
    };

    renderClaudeSubscriptionChip();
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain(
      '本任务价值 $0.50',
    );
    const { card } = openCardFromHover();
    const sessionSection = within(card).getByTestId('quota-session-usage');

    expect(within(sessionSection).getByText('本任务价值 $0.50')).toBeTruthy();
    expect(within(sessionSection).queryByText('本任务已用 $0.50')).toBeNull();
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
    fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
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

  // #15000 同类：收起态也要保留路由级「快过期」提示，不能只剩一个百分比。
  it('收起态保留路由的快过期提示', () => {
    localStorage.setItem('usageChip.collapsed', 'true');
    mocks.claudeSnapshot = exhausted;
    render(<TodaySpendChip {...props} mixedBalance={balance} />);

    const trigger = screen.getByTestId('task-usage-trigger');
    expect(within(trigger).getByTestId('task-usage-mixed').textContent).toBe('剩余 42%');
    expect(within(trigger).getByTestId('task-usage-expiring')).toBeTruthy();
  });

  it('keeps the account view when there is no mix to state', () => {    mocks.claudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 12 }, sevenDay: { utilization: 25 } };
    const view = render(<TodaySpendChip {...props} />);
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('5h 剩余 88%');
    view.rerender(<TodaySpendChip {...props} mixedBalance={{ ...balance, left: null }} />);
    expect(screen.queryByTestId('task-usage-mixed')).toBeNull();
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('5h 剩余 88%');
    expect(openCardFromHover().card.querySelector('[data-testid="mixed-balance-header"]')).toBeNull();
  });
});
