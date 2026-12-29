// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capacityGroupPoolKey, capacityShortPoolKey } from '@cindy/maker-shared/subscription-capacity';
import { PLUGIN_USAGE_READ_INTERVAL_MS } from '@cindy/plugin-protocol';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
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
          'todaySpend.codex.sessionValueLabel': '本任务价值 {{cost}}',
          'todaySpend.sessionEstimateLabel': '本任务估算费用 {{cost}}',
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
          'usageHistory.byModel.col.hitRate': 'Cache hit rate',
          'todaySpend.claude.windowSegment': '{{label}} {{remaining}} left',
          'todaySpend.tooltip.sessionUsed': 'Task cost {{cost}}',
          'todaySpend.codex.sessionValueLabel': 'Session value {{cost}}',
          'todaySpend.sessionEstimateLabel': 'Estimated session cost {{cost}}',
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

  it('drops the previous owner\'s usage and reads again when the data owner changes without remounting', async () => {
    const i18n = await makeI18n();
    vi.useFakeTimers();
    setDataOwnerGeneration('owner-switch-a');
    const getPluginEngineUsage = vi.fn()
      .mockResolvedValueOnce({ updatedAt: Date.now(), windows: [{ label: 'Gemini', remainingPercent: 73 }] })
      .mockResolvedValue({ updatedAt: Date.now(), windows: [{ label: 'Gemini', remainingPercent: 41 }] });
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage } });
    const view = render(<I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey="owner-switch:agy" deviceId={null} running={false} />
    </I18nextProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('button').textContent).toContain('73%');

    setDataOwnerGeneration('owner-switch-b');
    view.rerender(<I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey="owner-switch:agy" deviceId={null} running={false} />
    </I18nextProvider>);
    expect(screen.queryByRole('button')?.textContent ?? '').not.toContain('73%');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getPluginEngineUsage).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button').textContent).toContain('41%');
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
    expect(trigger.querySelector('span[aria-hidden="true"]')?.className).toContain('w-px');
    geminiView.unmount();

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

  it('portals the usage card to document.body while keeping Tab traversal anchored to the trigger', async () => {
    const now = Date.now();
    setDataOwnerGeneration('plugin-usage-portal-tab');
    vi.stubGlobal('electronAPI', {
      maker: { getPluginEngineUsage: vi.fn(async () => ({
        updatedAt: now,
        windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
      })) },
      localDb: { messages: { estimatedSessionValue: vi.fn(async () => ({ entries: [], costBreakdown: [] })) }, sessions: { get: async () => null } },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('en');

    render(
      <I18nextProvider i18n={i18n}>
        <div className="wallpaper-composer-zone">
          <PluginEngineUsageChip engineKey="portal-tab:agy" name="Antigravity" deviceId={null}
            modelId="gemini-4-neon" running={false} />
          <button type="button">Next status control</button>
        </div>
      </I18nextProvider>,
    );
    await act(async () => {});

    const trigger = screen.getByTestId('task-usage-trigger');
    const nextControl = screen.getByRole('button', { name: 'Next status control' });
    await act(async () => { trigger.focus(); });

    const card = screen.getByTestId('quota-hover-card');
    const wrapper = card.closest('[data-radix-popper-content-wrapper]');
    expect(wrapper?.parentElement).toBe(document.body);
    expect(trigger.closest('.wallpaper-composer-zone')?.contains(wrapper)).toBe(false);

    const region = within(card).getByRole('region');
    expect(document.activeElement).toBe(region);

    fireEvent.keyDown(region, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(trigger);

    fireEvent.keyDown(trigger, { key: 'Tab' });
    expect(document.activeElement).toBe(region);

    fireEvent.keyDown(region, { key: 'Tab' });
    expect(document.activeElement).toBe(nextControl);
  });

  it('closes the body-portaled usage card when visible becomes false', async () => {
    const now = Date.now();
    setDataOwnerGeneration('plugin-usage-hide-close');
    vi.stubGlobal('electronAPI', {
      maker: { getPluginEngineUsage: vi.fn(async () => ({
        updatedAt: now,
        windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
      })) },
      localDb: { messages: { estimatedSessionValue: vi.fn(async () => ({ entries: [], costBreakdown: [] })) }, sessions: { get: async () => null } },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('en');

    const view = render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip visible engineKey="hide-close:agy" name="Antigravity" deviceId={null}
          modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => {});

    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });
    expect(screen.getByTestId('quota-hover-card')).toBeTruthy();

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip visible={false} engineKey="hide-close:agy" name="Antigravity" deviceId={null}
          modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip visible engineKey="hide-close:agy" name="Antigravity" deviceId={null}
          modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('quota-hover-card')).toBeNull();
  });

  it('preserves data-rsb-territory on the body-portaled card only when hosted in the right sidebar', async () => {
    const now = Date.now();
    setDataOwnerGeneration('plugin-usage-rsb-territory');
    vi.stubGlobal('electronAPI', {
      maker: { getPluginEngineUsage: vi.fn(async () => ({
        updatedAt: now,
        windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
      })) },
      localDb: { messages: { estimatedSessionValue: vi.fn(async () => ({ entries: [], costBreakdown: [] })) }, sessions: { get: async () => null } },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('en');

    const mainView = render(
      <I18nextProvider i18n={i18n}>
        <main data-panel-drag-root="chat-main">
          <PluginEngineUsageChip engineKey="rsb-territory:agy" name="Antigravity" deviceId={null}
            modelId="gemini-4-neon" running={false} />
        </main>
      </I18nextProvider>,
    );
    await act(async () => {});
    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });
    expect(screen.getByTestId('quota-hover-card').closest('[data-rsb-territory]')).toBeNull();
    mainView.unmount();

    render(
      <I18nextProvider i18n={i18n}>
        <aside data-panel-drag-root="right-tabs">
          <PluginEngineUsageChip engineKey="rsb-territory:agy" name="Antigravity" deviceId={null}
            modelId="gemini-4-neon" running={false} />
        </aside>
      </I18nextProvider>,
    );
    await act(async () => {});
    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });
    expect(screen.getByTestId('quota-hover-card').closest('[data-rsb-territory]')).not.toBeNull();
  });

  it.each([
    {
      label: 'subscription estimate',
      entries: [
        {
          clientId: 'turn-sub',
          money: usdMoney(1.25, 'value-estimate'),
          turnUsageDetails: { inputTokens: 100, outputTokens: 50, billingSource: 'subscription' as const },
        },
      ],
      expected: '本任务价值 $1.25',
      unexpected: '本任务估算费用',
    },
    {
      label: 'non-subscription estimate',
      entries: [
        {
          clientId: 'turn-provider',
          money: usdMoney(1.25, 'value-estimate'),
          turnUsageDetails: { inputTokens: 100, outputTokens: 50, billingSource: 'provider' as const },
        },
      ],
      expected: '本任务估算费用 $1.25',
      unexpected: '本任务价值',
    },
    {
      label: 'mixed subscription and non-subscription estimates',
      entries: [
        {
          clientId: 'turn-sub',
          money: usdMoney(1.25, 'value-estimate'),
          turnUsageDetails: { inputTokens: 100, outputTokens: 50, billingSource: 'subscription' as const },
        },
        {
          clientId: 'turn-provider',
          money: usdMoney(1, 'value-estimate'),
          turnUsageDetails: { inputTokens: 100, outputTokens: 50, billingSource: 'provider' as const },
        },
      ],
      expected: '本任务估算费用 $2.25',
      unexpected: '本任务价值',
    },
  ])('labels session estimates by billing source when consumptionSummary is absent ($label)', async ({
    label,
    entries,
    expected,
    unexpected,
  }) => {
    const now = Date.now();
    const taskSessionId = `task-estimate-label-${label.replace(/\s+/g, '-')}`;
    setDataOwnerGeneration(taskSessionId);
    vi.stubGlobal('electronAPI', {
      maker: {
        getPluginEngineUsage: vi.fn(async () => ({
          updatedAt: now,
          windows: [{ label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 }],
        })),
      },
      localDb: {
        messages: {
          estimatedSessionValue: vi.fn(async () => ({ entries, costBreakdown: [] })),
        },
        sessions: { get: async () => null },
      },
      onUsageSessionSpendChanged: () => () => {},
    });
    const i18n = await makeI18n('zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="estimate-label:agy"
          name="Antigravity"
          deviceId={null}
          modelId="gemini-4-neon"
          taskSessionId={taskSessionId}
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => {});
    await act(async () => { screen.getByTestId('task-usage-trigger').focus(); });

    expect(screen.queryByTestId('quota-provider-breakdown')).toBeNull();
    const usage = screen.getByTestId('quota-session-usage');
    expect(usage.textContent).toContain(expected);
    expect(usage.textContent).not.toContain(unexpected);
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
      if (recordedTaskTokens === undefined) {
        expect(usage?.textContent).toContain('Cache hit rate 0%');
      } else {
        expect(usage?.textContent).not.toContain('Cache hit rate');
      }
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

  it('does not show a lone legacy Claude pool window on a Gemini Antigravity session chip', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-lone-legacy');
    const claudeOnlySnapshot = {
      updatedAt: now,
      windows: [
        { label: 'Claude and GPT models · weekly', windowMinutes: 10_080, remainingPercent: 0, resetsAt: now + 5 * 86_400_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => claudeOnlySnapshot) } });
    const i18n = await makeI18n('en');

    const geminiView = render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="cindy-antigravity-acp:agy"
          name="Google Gemini"
          deviceId={null}
          modelId="gemini-4-neon"
          modelName="Gemini 4 Neon"
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('task-usage-trigger')).toBeNull();
    geminiView.unmount();

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="cindy-antigravity-acp:agy"
          name="Google Gemini"
          deviceId={null}
          modelId="claude-opus-4-7"
          modelName="Claude Opus 4.7"
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('task-usage-trigger').textContent).toContain('0%');
  });

  it('still renders Gemini quota in the status chip when Antigravity returns unresolved empty models[] arrays', async () => {
    const now = Date.UTC(2026, 11, 14, 7, 30, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    setDataOwnerGeneration('agy-unresolved-empty-models');
    const unresolvedSnapshot = {
      updatedAt: now,
      windows: [
        { label: 'Gemini models · 5h', windowMinutes: 300, remainingPercent: 45, resetsAt: now + 4 * 3_600_000 + 20 * 60_000, models: [] },
        { label: 'Gemini models · weekly', windowMinutes: 10080, remainingPercent: 82, resetsAt: now + 6 * 86_400_000, models: [] },
        { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 0, resetsAt: now + 6 * 86_400_000, models: [] },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => unresolvedSnapshot) } });
    const i18n = await makeI18n('zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="_root__cindy-antigravity-acp:agy"
          providerId="acp-plugin:_root__cindy-antigravity-acp:agy"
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
    expect(trigger.textContent).toContain('45%');
    expect(trigger.textContent).toContain('82%');
    expect(trigger.textContent).not.toContain('0%');
  });

  it('keeps resolved quota and hides excluded empty models[] windows on the default model', async () => {
    const now = Date.UTC(2026, 11, 14, 7, 30, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    setDataOwnerGeneration('agy-default-mixed-resolved');
    vi.stubGlobal('electronAPI', {
      maker: {
        getPluginEngineUsage: vi.fn(async () => ({
          updatedAt: now,
          windows: [
            { label: '5h', windowMinutes: 300, remainingPercent: 82, resetsAt: now + 3_600_000, models: ['gemini-4-neon'] },
            { label: 'Claude and GPT models · weekly', windowMinutes: 10080, remainingPercent: 0, resetsAt: now + 6 * 86_400_000, models: [] },
          ],
        })),
      },
    });
    const i18n = await makeI18n('zh-CN');

    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="_root__cindy-antigravity-acp:agy"
          providerId="acp-plugin:_root__cindy-antigravity-acp:agy"
          name="Antigravity"
          deviceId={null}
          modelId={PLUGIN_ENGINE_DEFAULT_MODEL}
          running={false}
        />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('82%');
    expect(trigger.textContent).not.toContain('0%');
  });
});
