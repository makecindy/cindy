// @vitest-environment jsdom
/**
 * Desktop bottom-right PluginEngineUsageChip & QuotaHoverCard parity with built-in TodaySpendChip.
 *
 * 测试价值
 * - 生产入口与可观察结果：真实 PluginEngineUsageChip + pluginEngineUsageAccount + QuotaHoverCard；
 *   用户看到的底部状态栏分段（仅当前模型组、5h 在前周在后、单单位紧凑倒计时、竖线分隔、仅百分比着色、
 *   reset-pending 省略号）与悬停卡片（当前模型组排首、保留 paceWindowMinutes 与各窗口）。
 * - 规则依据：内置 Claude / Codex / Kimi / GLM 底部额度栏展示规范（TodaySpendChip + QuotaHoverCard）。
 * - 现有覆盖缺口：此前仅测试了单窗口缓存共享与余额回退，未覆盖多模型分组过滤（如 Antigravity
 *   v0.5.0 无 models[]）、双窗口排序、单单位倒计时、单数字警戒着色与 reset-pending 态。
 * - 最小失败输入与 tier：unit(jsdom)；Gemini 任务显示 Claude and GPT 组、仅显示单窗口、整段文字被染红、
 *   或 reset-pending 窗口被直接隐藏。
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capacityGroupPoolKey, capacityShortPoolKey } from '@cindy/maker-shared/subscription-capacity';
import { PLUGIN_USAGE_READ_INTERVAL_MS } from '@cindy/plugin-protocol';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { RouteBalance } from '@/features/model-groups/relationGraph';
import { makerChatStore } from '@/lib/makerChatStore';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../../shared/pluginEngines';
import { usdMoney } from '../../../../shared/regionalMoney';
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';
import { pluginEngineUsageAccount } from '../pluginEngineUsageAccount';

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function makeI18n(lng: 'en' | 'zh-CN' = 'zh-CN') {
  const i18n = createInstance();
  await i18n.init({
    lng,
    resources: {
      'zh-CN': {
        translation: {
          'todaySpend.claude.windowSegment': '{{label}} 剩余 {{remaining}}',
          'todaySpend.resetPendingSegment': '{{label}} 重置中',
          'quotaCard.usageTitle': '用量',
          'quotaCard.resetPending': '重置中',
          'quotaCard.fiveHourLabel': '5 小时限额',
          'quotaCard.weeklyLabel': '每周限额',
          'quotaCard.remainingPercent': '剩余 {{percent}}%',
          'quotaCard.resetIn': '{{duration}}后重置',
          'quotaCard.timeUnit.day': '天',
          'quotaCard.timeUnit.hour': '小时',
          'quotaCard.timeUnit.minute': '分钟',
          'quotaCard.timeUnit.second': '秒',
          'todaySpend.unit.day': '天',
          'todaySpend.unit.hour': '小时',
          'todaySpend.unit.minute': '分钟',
          'todaySpend.unit.second': '秒',
          'providerAccountUsage.kimi.limit_5h': '5 小时',
          'providerAccountUsage.kimi.limit_7d': '7 天',
        },
      },
      en: {
        translation: {
          'todaySpend.claude.windowSegment': '{{label}} {{remaining}} left',
          'todaySpend.tooltip.sessionUsed': 'Task cost {{cost}}',
          'todaySpend.codex.sessionTokensLine': '{{tokens}} tokens',
          'todaySpend.resetPendingSegment': '{{label}} resetting',
          'quotaCard.usageTitle': 'Usage',
          'quotaCard.resetPending': 'Resetting',
          'quotaCard.fiveHourLabel': '5-hour limit',
          'quotaCard.weeklyLabel': 'Weekly limit',
          'quotaCard.remainingPercent': '{{percent}}% left',
          'quotaCard.resetIn': 'Resets in {{duration}}',
          'quotaCard.timeUnit.day': 'd',
          'quotaCard.timeUnit.hour': 'h',
          'quotaCard.timeUnit.minute': 'm',
          'quotaCard.timeUnit.second': 's',
          'todaySpend.unit.day': 'd',
          'todaySpend.unit.hour': 'h',
          'todaySpend.unit.minute': 'm',
          'todaySpend.unit.second': 's',
          'providerAccountUsage.kimi.limit_5h': '5h',
          'providerAccountUsage.kimi.limit_7d': '7d',
          'modelGroups.balance.recoveryKindUnlock': 'Unlock',
          'modelGroups.balance.recoveryKindRefill': 'Refill',
          'modelGroups.balance.recoveryWaveTokens': '~{{tokens}} tokens',
        },
      },
    },
  });
  return i18n;
}

describe('PluginEngineUsageChip parity with TodaySpendChip', () => {
  it('recovers the remote task quota after its first read fails while the conversation stays open', async () => {
    const i18n = await makeI18n();
    vi.useFakeTimers();
    setDataOwnerGeneration('remote-quota-recovery');
    const invoke = vi.fn().mockRejectedValueOnce(new Error('connection interrupted')).mockResolvedValue({
      updatedAt: Date.now(), windows: [{ label: 'Gemini', remainingPercent: 73 }],
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });

    render(<I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey="agy:agy" deviceId="computer-a" sessionId="project-task" running={false} />
    </I18nextProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByRole('button')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(PLUGIN_USAGE_READ_INTERVAL_MS + 1); });
    expect(screen.getByRole('button').textContent).toContain('73%');
    await act(async () => { await vi.advanceTimersByTimeAsync(PLUGIN_USAGE_READ_INTERVAL_MS * 2); });
    expect(invoke.mock.calls).toEqual(Array(2).fill(['computer-a', 'maker:get-plugin-engine-usage', ['agy:agy', { sessionId: 'project-task' }]]));
  });

  it('filters multi-group usage to the active model, orders 5h before weekly with compact countdown, and colors only the alert percentage', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-1');
    const agySnapshot = {
      updatedAt: now,
      windows: [
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 60, resetsAt: now + 6 * 24 * 3_600_000 },
        { label: 'Claude and GPT models · 5h', windowMinutes: 300, remainingPercent: 8, resetsAt: now + 4 * 3_600_000 + 44 * 60_000 },
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 7 * 24 * 3_600_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 4 * 3_600_000 + 20 * 60_000 },
      ],
    };
    const getPluginEngineUsage = vi.fn(async () => agySnapshot);
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage } });
    const i18n = await makeI18n('zh-CN');

    // Gemini task: shows ONLY Gemini 5h | weekly in compact single-unit format, never Claude/GPT.
    const geminiView = render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="agy-parity-gemini:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toBe('4小时 剩余 80%7天 剩余 95%');
    expect(trigger.textContent).not.toContain('Claude');
    expect(trigger.textContent).not.toContain('分钟');
    // Vertical separator matches TodaySpendChip.
    expect(trigger.querySelector('span[aria-hidden="true"]')?.className).toContain('w-px');
    geminiView.unmount();

    // Claude task: selects Claude/GPT group and applies critical color ONLY to the "8%" number, not "剩余".
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="agy-parity-claude:agy"
          name="Antigravity"
          deviceId={null}
          modelId="claude-opus-4-7"
          modelName="Claude Opus 4.7"
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const claudeTrigger = screen.getByTestId('task-usage-trigger');
    expect(claudeTrigger.textContent).toBe('4小时 剩余 8%6天 剩余 60%');
    const critSpan = claudeTrigger.querySelector('[class*="quota-bar-crit"]');
    expect(critSpan?.textContent).toBe('8%');

    // Hover card model puts the active model's group first, keeps both groups, and sets paceWindowMinutes.
    const account = pluginEngineUsageAccount(agySnapshot, {
      title: 'Antigravity',
      now,
      language: 'zh-CN',
      t: i18n.t.bind(i18n),
      model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
    });
    expect(account.windows.map((w) => [w.title, w.paceWindowMinutes])).toEqual([
      ['Gemini Models · 5 小时限额', 300],
      ['Gemini Models · 每周限额', 10080],
      ['Claude and GPT models · 5 小时限额', 300],
      ['Claude and GPT models · 每周限额', 10080],
    ]);
  });

  it.each([
    { layout: 'separate pools', includeClaude: true, calibrated: true, expected: '~20M tokens · Unlock' },
    { layout: 'uncalibrated active pool', includeClaude: true, calibrated: false, expected: 'Unlock' },
    { layout: 'one named group stored as a whole-account pool', includeClaude: false, calibrated: true, expected: '~20M tokens · Unlock' },
  ])('forecasts recovery with the active model’s capacity ($layout)', async ({ includeClaude, calibrated, expected }) => {
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-recovery');
    const claudePool = capacityGroupPoolKey('Claude Models');
    const geminiPool = includeClaude ? capacityGroupPoolKey('Gemini Models') : 'weekly';
    const snapshot = {
      updatedAt: now,
      windows: [
        ...(includeClaude ? [
          { label: 'Claude Models · weekly', windowMinutes: 10_080, remainingPercent: 80, resetsAt: now + 432_000_000 },
          { label: 'Claude Models · 5h', windowMinutes: 300, remainingPercent: 60, resetsAt: now + 7_200_000 },
        ] : []),
        { label: 'Gemini Models · weekly', windowMinutes: 10_080, remainingPercent: 30, resetsAt: now + 432_000_000 },
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now + 7_200_000 },
      ],
    };
    const estimates = [
      ...(includeClaude ? [
        { poolKey: claudePool, windowMinutes: 10_080, fullUsd: 500, fullTokens: 1_000_000_000 },
        { poolKey: capacityShortPoolKey(claudePool), windowMinutes: 300, fullUsd: 50, fullTokens: 100_000_000 },
      ] : []),
      ...(calibrated ? [
        { poolKey: geminiPool, windowMinutes: 10_080, fullUsd: 100, fullTokens: 200_000_000 },
        { poolKey: capacityShortPoolKey(geminiPool), windowMinutes: 300, fullUsd: 10, fullTokens: 20_000_000 },
      ] : []),
    ].map((estimate) => ({ ...estimate, status: 'ready' }));
    vi.stubGlobal('electronAPI', { maker: {
      getPluginEngineUsage: vi.fn(async () => snapshot),
      usage: { getSubscriptionCapacity: vi.fn(async () => estimates) },
    } });
    const i18n = await makeI18n('en');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="agy-parity-recovery:agy" name="Antigravity" deviceId={null}
          modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });

    const recovery = screen.getByTestId('quota-recovery');
    expect(recovery.textContent).toContain('+30%');
    expect(within(recovery).getByText(expected)).toBeTruthy();
    expect(recovery.textContent).toContain('+70%');
    expect(within(recovery).getByText(calibrated ? '~0 tokens · Refill' : 'Refill')).toBeTruthy();
  });

  it('reads task-wide estimates only while the usage popover is open', async () => {
    const now = Date.now();
    setDataOwnerGeneration('plugin-usage-estimates');
    const estimatedSessionValue = vi.fn(async (_id: string, _options?: { includeBreakdown?: boolean }) => ({ entries: [], costBreakdown: [] }));
    vi.stubGlobal('electronAPI', {
      maker: { getPluginEngineUsage: vi.fn(async () => ({
        updatedAt: now,
        windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
      })) },
      localDb: { messages: { estimatedSessionValue }, sessions: { get: async () => null } },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('en');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="estimate-gating:agy" name="Antigravity" deviceId={null}
          modelId="gemini-4-neon" taskSessionId="task-estimate-gating" running={false} />
      </I18nextProvider>,
    );
    await act(async () => {});
    expect(estimatedSessionValue).not.toHaveBeenCalled();

    const trigger = screen.getByTestId('task-usage-trigger');
    await act(async () => { trigger.focus(); });
    expect(estimatedSessionValue).toHaveBeenCalledWith('task-estimate-gating');
    expect(estimatedSessionValue).toHaveBeenCalledWith('task-estimate-gating', { includeBreakdown: true });

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
    expect(estimatedSessionValue).toHaveBeenCalledTimes(2);
  });

  it.each([
    { history: [1_000, 9_000], recordedTaskTokens: undefined, expected: '10.0k' },
    { history: [1_000, 9_000], recordedTaskTokens: 100_000, expected: '100.0k' },
    { history: [90_000], historyIncludesInheritedUsage: true, recordedTaskTokens: 0, expected: null },
    { history: [90_000, 1_000], historyIncludesInheritedUsage: true, recordedTaskTokens: 1_000, expected: '1.0k' },
  ])('shows the ACP task token total within its own billing scope ($expected)', async ({
    history, historyIncludesInheritedUsage, recordedTaskTokens, expected,
  }) => {
    const taskSessionId = 'task-acp-token-total';
    const providerId = 'acp-plugin:token-total:acp';
    const modelId = 'gemini-4-neon';
    const now = Date.now();
    const snapshot = makerChatStore.getSnapshot(taskSessionId);
    vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue({
      ...snapshot,
      historyLoaded: true,
      hasMoreMessages: false,
      messages: history.map((tokens, index) => ({
        clientId: `acp-turn-${index}`, role: 'assistant', content: '',
        turnUsageDetails: {
          providerId, model: modelId, totalTokens: tokens, inputTokens: tokens,
          outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, cacheHitRate: null,
        },
      })),
    });
    setDataOwnerGeneration(taskSessionId);
    vi.stubGlobal('electronAPI', {
      maker: { getPluginEngineUsage: async () => ({
        updatedAt: now,
        windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
      }) },
      localDb: {
        messages: { estimatedSessionValue: async () => ({ entries: [], costBreakdown: [], recordedTaskTokens }) },
        sessions: { get: async () => ({ totalTokenUsage: 0 }) },
      },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('en');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="token-total:acp" providerId={providerId} name="ACP Engine"
          deviceId={null} modelId={modelId} taskSessionId={taskSessionId} running={false}
          routingContext={{ historyIncludesInheritedUsage }} />
      </I18nextProvider>,
    );
    await act(async () => {});
    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });

    expect(screen.queryByTestId('quota-provider-breakdown')).toBeNull();
    const usage = screen.queryByTestId('quota-session-usage');
    if (expected === null) {
      expect(usage).toBeNull();
    } else {
      expect(usage && within(usage).queryByText(`${expected} tokens`)).not.toBeNull();
    }
  });

  it.each([
    { route: 'host-routed', providerId: 'acp-plugin:usage-routing:acp@xai' },
    { route: 'direct', providerId: 'acp-plugin:usage-routing:acp' },
    { route: 'engine key only', providerId: undefined },
    { route: 'delegated model', providerId: 'acp-plugin:usage-routing:acp@xai', modelId: PLUGIN_ENGINE_DEFAULT_MODEL },
    { route: 'delegated model after a provider switch', providerId: 'acp-plugin:usage-routing:acp@xai',
      modelId: PLUGIN_ENGINE_DEFAULT_MODEL, multiProvider: true },
  ])('attributes ACP receipts to the current source ($route)', async ({
    route, providerId, modelId = 'grok-4', multiProvider = modelId !== PLUGIN_ENGINE_DEFAULT_MODEL,
  }) => {
    const engineKey = 'usage-routing:acp';
    const receiptProviderId = providerId ?? `acp-plugin:${engineKey}`;
    const now = Date.now();
    setDataOwnerGeneration(`usage-routing-${route}`);
    vi.stubGlobal('electronAPI', {
      maker: { getPluginEngineUsage: vi.fn(async () => ({
        updatedAt: now,
        windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
      })) },
      localDb: {
        messages: { estimatedSessionValue: async () => ({
          entries: [],
          costBreakdown: [
            { category: 'conversation', providerId: multiProvider ? 'openai' : receiptProviderId, model: 'gpt-5', money: usdMoney(1) },
            { category: 'conversation', providerId: receiptProviderId, model: 'grok-4', money: usdMoney(2) },
          ],
        }) },
        sessions: { get: async () => ({ totalMoney: usdMoney(3) }) },
      },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('en');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey={engineKey} providerId={providerId} name="ACP Engine" deviceId={null}
          modelId={modelId} taskSessionId="task-usage-routing" running={false} />
      </I18nextProvider>,
    );
    await act(async () => {});
    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });

    const breakdown = screen.queryByTestId('quota-provider-breakdown');
    if (!multiProvider) {
      expect(breakdown).toBeNull();
      expect(screen.getByTestId('quota-session-usage').textContent).toContain('$3.00');
      const details = screen.getByTestId('quota-cost-details-toggle');
      fireEvent.click(details);
      expect(details.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTestId('quota-hover-card').textContent).toContain('$2.00');
      return;
    }
    expect(breakdown).not.toBeNull();
    expect(breakdown?.querySelector('[data-segment-role="current"]')?.textContent).toContain('$2.00');
    expect(breakdown?.querySelector('[data-segment-role="previous"]')?.textContent).toContain('$1.00');
  });

  it('keeps reset-pending windows visible with pulse ellipsis instead of showing stale percentages', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-pending');
    const pendingSnapshot = {
      updatedAt: now - 60_000,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now - 30_000 },
        { label: 'weekly', windowMinutes: 10080, remainingPercent: 72, resetsAt: now + 5 * 24 * 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => pendingSnapshot) } });
    const i18n = await makeI18n('en');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="agy-parity-pending:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('5h resetting…');
    expect(trigger.textContent).toContain('5d 72% left');
    expect(trigger.textContent).not.toContain('0%');
  });

  it('lists per-account remaining percentages for multi-account plugin engines, collapses >4 members, and falls back for single/empty member lists', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-04T06:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-mixed');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: 'Gemini Models · 5h', windowMinutes: 300, remainingPercent: 78, resetsAt: now + 4 * 3_600_000 },
        { label: 'Gemini Models · weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 6 * 24 * 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const zh = await makeI18n('zh-CN');
    const en = await makeI18n('en');

    const threeAccounts: RouteBalance = {
      name: 'Gemini 4 Neon · Antigravity',
      left: 28,
      usageCard: {
        title: 'Gemini 4 Neon · Antigravity',
        windows: [
          { key: 'a1', title: 'acct1@example.com', showRemaining: true, window: { utilization: 99 } },
          { key: 'a2', title: 'acct2@example.com', showRemaining: true, window: { utilization: 96 } },
          { key: 'a3', title: 'acct3@example.com', showRemaining: true, window: { utilization: 22 } },
        ],
      },
      resetSoon: [],
    };
    const sixAccounts: RouteBalance = {
      name: 'Antigravity',
      left: 70,
      usageCard: {
        title: 'Antigravity',
        windows: [
          { key: 'm1', title: 'm1', showRemaining: true, window: { utilization: 29 } },
          { key: 'm2', title: 'm2', showRemaining: true, window: { utilization: 36 } },
          { key: 'm3', title: 'm3', showRemaining: true, window: { utilization: 20 } },
          { key: 'm4', title: 'm4', showRemaining: true, window: { utilization: 42 } },
          { key: 'm5', title: 'm5', showRemaining: true, window: { utilization: 23 } },
          { key: 'm6', title: 'm6', showRemaining: true, window: { utilization: 31 } },
        ],
      },
      resetSoon: [],
    };
    const emptyMembers: RouteBalance = {
      name: 'Antigravity',
      left: 28,
      usageCard: { title: 'Antigravity', windows: [] },
      resetSoon: [],
    };

    const view = render(
      <I18nextProvider i18n={zh}>
        <PluginEngineUsageChip
          engineKey="agy-mixed:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
          mixedBalance={threeAccounts}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const mixed = within(screen.getByTestId('task-usage-trigger')).getByTestId('task-usage-mixed');
    expect(mixed.getAttribute('data-mixed-remaining')).toBe('28');
    expect(mixed.textContent).toBe('剩余 1% · 4% · 78%');
    expect([...mixed.querySelectorAll('[class*="quota-bar-crit"]')].map((el) => el.textContent)).toEqual(['1%', '4%']);

    // Suffix-style locale template ("{{percent}}% left") keeps suffix after the joined percentages.
    view.rerender(
      <I18nextProvider i18n={en}>
        <PluginEngineUsageChip
          engineKey="agy-mixed:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
          mixedBalance={threeAccounts}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('task-usage-mixed').textContent).toBe('1% · 4% · 78% left');

    // >4 members collapse after the first 3 with "+N".
    view.rerender(
      <I18nextProvider i18n={zh}>
        <PluginEngineUsageChip
          engineKey="agy-mixed:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
          mixedBalance={sixAccounts}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('task-usage-mixed').textContent).toBe('剩余 71% · 64% · 80% · +3');

    // Empty member list falls back to the single aggregate remaining percent.
    view.rerender(
      <I18nextProvider i18n={zh}>
        <PluginEngineUsageChip
          engineKey="agy-mixed:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
          mixedBalance={emptyMembers}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('task-usage-mixed').textContent).toBe('剩余 28%');

    // Narrow pane (compact) collapses multi-account expansion to the aggregate percent and allows wrapping.
    view.rerender(
      <I18nextProvider i18n={zh}>
        <PluginEngineUsageChip
          engineKey="agy-mixed:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
          mixedBalance={threeAccounts}
          compact
        />
      </I18nextProvider>,
    );
    const compactTrigger = screen.getByTestId('task-usage-trigger');
    expect(screen.getByTestId('task-usage-mixed').textContent).toBe('剩余 28%');
    expect(compactTrigger.className).toContain('flex-wrap');
    expect(compactTrigger.className).not.toContain('shrink-0');
    expect(compactTrigger.parentElement?.className).not.toContain('shrink-0');
  });
});
