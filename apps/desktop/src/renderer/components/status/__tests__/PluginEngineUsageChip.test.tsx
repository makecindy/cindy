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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capacityGroupPoolKey, capacityShortPoolKey } from '@cindy/maker-shared/subscription-capacity';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';
import { pluginEngineUsageAccount } from '../pluginEngineUsageAccount';

afterEach(() => {
  cleanup();
  localStorage.clear();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

beforeEach(() => {
  // Existing label-parity cases assert the expanded view.
  localStorage.setItem('usageChip.collapsed', 'false');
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
          'quotaCard.expandDetails': '展开用量明细',
          'quotaCard.collapseDetails': '收起用量明细',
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
          'todaySpend.resetPendingSegment': '{{label}} resetting',
          'quotaCard.usageTitle': 'Usage',
          'quotaCard.expandDetails': 'Expand usage details',
          'quotaCard.collapseDetails': 'Collapse usage details',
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

  // #14690 / unit: the real plugin chip must honor the same compact preference and
  // expose every window on hover without persisting an expansion. Existing parity
  // cases covered expanded labels only, so they could not catch a collapsed popover.
  it('shows all quota windows on hover while the shared chip preference stays collapsed', async () => {
    localStorage.clear();
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-collapsed');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
        { label: 'weekly', windowMinutes: 10080, remainingPercent: 95, resetsAt: now + 86_400_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="agy-parity-collapsed:agy"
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
    expect(trigger.textContent).toContain('剩余 80%');
    expect(trigger.textContent).not.toContain('剩余 95%');
    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(card.textContent).toContain('5 小时限额');
    expect(card.textContent).toContain('每周限额');
    expect(trigger.textContent).not.toContain('剩余 95%');
    expect(localStorage.getItem('usageChip.collapsed')).toBeNull();
  });

  // #15000 / unit: the compact plugin chip summary follows the same rule as the task
  // chip — an alarming window must be readable before hover, not only inside the card.
  it('收起时优先显示告警窗口而不是最近的一段', async () => {
    localStorage.setItem('usageChip.collapsed', 'true');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-collapsed-alert');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
        { label: 'weekly', windowMinutes: 10080, remainingPercent: 20, resetsAt: now + 86_400_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="agy-parity-collapsed-alert:agy"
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
    expect(trigger.textContent).toContain('剩余 20%');
    expect(trigger.textContent).not.toContain('剩余 80%');
  });

  // #14774 Codex follow-up / unit: reset-pending suppresses a stale exhausted
  // percentage, so that old level must also be excluded from collapsed alert ranking.
  // Smallest failing input: pending 5h window at 0% + active weekly window at 20%.
  it('收起态告警排序忽略重置中的旧短周期水位', async () => {
    localStorage.setItem('usageChip.collapsed', 'true');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-pending-alert');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 0, resetsAt: now - 30_000 },
        { label: 'weekly', windowMinutes: 10080, remainingPercent: 20, resetsAt: now + 5 * 24 * 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="agy-parity-pending-alert:agy" name="Antigravity"
          deviceId={null} modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const trigger = screen.getByTestId('task-usage-trigger');
    expect(trigger.textContent).toContain('5天 剩余 20%');
    expect(trigger.textContent).not.toContain('重置中');
  });

  // #14774 Codex follow-up / unit: the plugin chip shares the footer flex row with
  // the context ring; a collapsed shrink-0 row keeps its content width and pushes
  // the sibling out of the viewport instead of ellipsizing its own summary. jsdom
  // computes no flex layout, so the observable contract is the row's class set.
  it('收起态额度行让出宽度给同行控件', async () => {
    localStorage.setItem('usageChip.collapsed', 'true');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-collapsed-yield');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="agy-parity-collapsed-yield:agy" name="Antigravity"
          deviceId={null} modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const trigger = screen.getByTestId('task-usage-trigger');
    const rowClasses = trigger.parentElement?.className.split(/\s+/) ?? [];
    expect(rowClasses).toContain('min-w-0');
    expect(rowClasses).not.toContain('shrink-0');
  });

  // #14774 Codex follow-up / unit: same contract as the task chip — a synchronized
  // collapse from another window unmounts the focused collapse control and focus
  // silently drops to body; the keyboard user must find focus on the surviving
  // trigger, not on body.
  it('同步收起后焦点落在触发器而不是 body', async () => {
    localStorage.setItem('usageChip.collapsed', 'false');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-synced-collapse-focus');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="agy-synced-collapse-focus:agy" name="Antigravity"
          deviceId={null} modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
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
    // The removed button must not retain focus ownership across re-expansion.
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

  // Same stale-flag contract as the task chip: the synchronized transfer has no
  // close path to consume the focus-ownership flag, so a later blur to body plus
  // the grace timer must not steal focus back into the chip.
  it('同步收起归还焦点后失焦到 body 不再把焦点抢回 chip', async () => {
    localStorage.setItem('usageChip.collapsed', 'false');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-synced-collapse-flag');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="agy-synced-collapse-flag:agy" name="Antigravity"
          deviceId={null} modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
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

  // A synchronized collapse must not steal focus if the user had already moved away
  // from the collapse control to non-focusable composer space in this renderer.
  it('同步收起不抢回已离开收起按钮的焦点', async () => {
    localStorage.setItem('usageChip.collapsed', 'false');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-synced-collapse-no-steal');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip engineKey="agy-synced-collapse-no-steal:agy" name="Antigravity"
          deviceId={null} modelId="gemini-4-neon" running={false} />
      </I18nextProvider>,
    );
    await act(async () => { await Promise.resolve(); });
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

  // #14774 复审 / unit: 展开态 trigger 必须接受同一 flex 行的剩余宽度并让额度分段换行，
  // 否则多窗口 + 窄输入框（或长语言）时行溢出到上下文指示器或视口外。
  // 最小失败输入：展开偏好 + 两个额度窗口 + 同行带折叠按钮的窄容器。
  // jsdom 不计算 flex 布局，宽度约束以类名为可观察契约（与 TodaySpendChip 的 Claude
  // 展开分支同一套 min-w-0 / max-w-full / flex-wrap 约定）。
  it('展开态 trigger 接受剩余宽度并允许额度分段换行', async () => {
    localStorage.setItem('usageChip.collapsed', 'false');
    vi.useFakeTimers();
    const now = new Date('2026-11-27T00:00:00.000Z').getTime();
    vi.setSystemTime(now);
    setDataOwnerGeneration('parity-chip-expanded-shrink');
    const snapshot = {
      updatedAt: now,
      windows: [
        { label: '5h', windowMinutes: 300, remainingPercent: 80, resetsAt: now + 3_600_000 },
        { label: 'weekly', windowMinutes: 10080, remainingPercent: 20, resetsAt: now + 86_400_000 },
      ],
    };
    vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: vi.fn(async () => snapshot) } });
    const i18n = await makeI18n('zh-CN');
    render(
      <I18nextProvider i18n={i18n}>
        <PluginEngineUsageChip
          engineKey="agy-parity-expanded-shrink:agy"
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
    const classes = trigger.className.split(/\s+/);
    expect(classes).toContain('min-w-0');
    expect(classes).toContain('max-w-full');
    expect(classes).toContain('flex-wrap');
    expect(classes).not.toContain('shrink-0');
    // 外层行同样不能是固定高度，换行后的第二段要可见。
    const row = trigger.closest('div');
    const rowClasses = row?.className.split(/\s+/) ?? [];
    expect(rowClasses).toContain('min-w-0');
    expect(rowClasses).toContain('min-h-7');
    expect(rowClasses).not.toContain('h-7');
  });
});
