// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { UsageHistorySection } from '../UsageHistorySection';

const state = vi.hoisted(() => ({ history: null as UsageHistoryPayload | null, taskRange: '' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useUsageHistory', () => ({
  useUsageHistory: () => ({ history: state.history, refreshing: false }),
}));
vi.mock('../UsageTaskTable', () => ({
  buildUsageTaskRows: (_history: unknown, range: string) => {
    state.taskRange = range;
    return [];
  },
  usageTaskCoverageStart: () => null,
  UsageTaskTable: () => null,
}));
vi.mock('../UsageStatRow', () => ({
  UsageStatRow: (props: unknown) => <output data-testid="summary">{JSON.stringify(props)}</output>,
}));
vi.mock('../UsageBreakdownTables', () => ({
  UsageAgentTable: (props: unknown) => (
    <output data-testid="agents">{JSON.stringify(props)}</output>
  ),
  UsageModelTable: (props: unknown) => (
    <output data-testid="models">{JSON.stringify(props)}</output>
  ),
}));
afterEach(() => {
  cleanup();
  localStorage.removeItem('usageHistory.range');
});
const money = {
  amount: 0,
  currency: 'USD' as const,
  approximate: false,
  kind: 'actual-cost' as const,
};
function history(): UsageHistoryPayload {
  return {
    generatedAt: 0,
    todayKey: '2026-08-22',
    days: [
      { day: '2026-08-20', money, tokens: 100 },
      { day: '2026-08-21', money, tokens: 200 },
    ],
    modelDaily: ['2026-08-20', '2026-08-21'].map((day, i) => ({
      day,
      agentKind: 'claude-code',
      model: 'fixture-model',
      money,
      apiMoney: money,
      subscriptionEstimateMoney: money,
      tokens: 100 * (i + 1),
      inputTokens: 100 * (i + 1),
    })),
    models: [
      {
        agentKind: 'claude-code',
        model: 'fixture-model',
        money,
        estimatedMoney: null,
        inputTokens: 300,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
    ],
    totals: {
      today: money,
      last30Days: money,
      last30DaysWithEstimatedValue: money,
      last30DaysEstimatedValue: money,
      todayTokens: 0,
      last30DaysTokens: 300,
    },
    streak: { current: 0, longest: 2 },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
  };
}

function emptyHistory(todayKey = '2026-08-22'): UsageHistoryPayload {
  const payload = history();
  return {
    ...payload,
    todayKey,
    days: [],
    modelDaily: [],
    models: [],
    totals: { ...payload.totals, last30DaysTokens: 0 },
  };
}

describe('Usage history selection behavior', () => {
  it('restores Today on reopening instead of the temporarily selected date', () => {
    state.history = emptyHistory();
    const view = render(<UsageHistorySection />);
    const rangeLabel = 'usageHistory.range.ariaLabel';
    const range = view.getByRole('combobox', { name: rangeLabel });

    fireEvent.keyDown(range, { key: 'ArrowDown' });
    fireEvent.click(view.getByRole('option', { name: 'usageHistory.range.today' }));
    expect(range.textContent).toContain('usageHistory.range.today');
    const date = view.getByLabelText('usageHistory.range.date');
    expect(date).toHaveProperty('value', '2026-08-22');
    fireEvent.change(date, { target: { value: '2026-08-21' } });
    expect(date).toHaveProperty('value', '2026-08-21');
    view.unmount();

    state.history = emptyHistory('2026-08-23');
    const reopened = render(<UsageHistorySection />);
    expect(reopened.getByRole('combobox', { name: rangeLabel }).textContent).toContain(
      'usageHistory.range.today',
    );
    expect(reopened.getByLabelText('usageHistory.range.date')).toHaveProperty('value', '2026-08-23');
  });

  it('returns to the selected preset after clearing a temporary date', () => {
    state.history = emptyHistory();
    const view = render(<UsageHistorySection />);
    const range = view.getByRole('combobox', { name: 'usageHistory.range.ariaLabel' });
    fireEvent.keyDown(range, { key: 'ArrowDown' });
    fireEvent.click(view.getByRole('option', { name: 'usageHistory.range.7d' }));

    const date = view.getByLabelText('usageHistory.range.date');
    fireEvent.change(date, { target: { value: '2026-08-21' } });
    expect(date).toHaveProperty('value', '2026-08-21');
    fireEvent.change(date, { target: { value: '' } });
    expect(range.textContent).toContain('usageHistory.range.7d');
  });

  it('waits for the history date anchor before accepting a day, then rejects future dates', () => {
    state.history = null;
    const view = render(<UsageHistorySection />);
    const date = view.getByLabelText('usageHistory.range.date') as HTMLInputElement;
    expect(date.disabled).toBe(true);
    fireEvent.change(date, { target: { value: '2099-12-31' } });
    expect(state.taskRange).toBe('30d');

    state.history = history();
    view.rerender(<UsageHistorySection />);
    expect(date.disabled).toBe(false);
    expect(date.max).toBe(state.history.todayKey);
    expect(date.value).toBe('');
    fireEvent.change(date, { target: { value: '2099-12-31' } });
    expect(state.taskRange).toBe('30d');
    fireEvent.change(date, { target: { value: '2026-08-21' } });
    expect(state.taskRange).toBe('day:2026-08-21');
  });

  it('registers every historical model even when absent from the 30-day chart window', () => {
    state.history = history();
    state.history.models.push(
      ...Array.from({ length: 35 }, (_, i) => ({
        ...state.history!.models[0],
        model: `old-model-${i}`,
        inputTokens: i + 1,
      })),
    );
    state.history.days.unshift({ day: '2026-05-01', money, tokens: 1 });
    state.history.modelDaily.push({
      ...state.history.modelDaily[0],
      day: '2026-05-01',
      model: 'old-model-34',
      tokens: 35,
      inputTokens: 35,
    });
    const view = render(<UsageHistorySection />);
    const colors = () => JSON.parse(view.getByTestId('models').textContent!).colorOrder;
    const before = colors();
    expect(before).toHaveLength(36);
    expect(before).toContain('claude-code old-model-34');
    fireEvent.click(view.getAllByRole('button', { name: /May 1, 2026/ })[0]);
    expect(colors()).toEqual(before);
    expect(JSON.parse(view.getByTestId('models').textContent!).rows[0].model).toBe('old-model-34');
  });

  it('keeps both chart filters equivalent and preserves default, repeated and outside clicks', () => {
    state.history = history();
    const view = render(<UsageHistorySection />);
    const marks = () =>
      [...view.container.querySelectorAll('[data-usage-mark]')].map((e) => e.outerHTML);
    const initialMarks = marks();
    const snapshot = () =>
      ['summary', 'agents', 'models'].map((id) => view.getByTestId(id).textContent);
    expect(state.taskRange).toBe('30d');
    expect(view.container.querySelector('[aria-pressed="true"]')).toBeNull();
    const date = view.getByLabelText('usageHistory.range.date') as HTMLInputElement;
    expect(date.type).toBe('date');
    expect(date.max).toBe(state.history.todayKey);
    const dayTargets = () => view.getAllByRole('button', { name: /Aug 21, 2026/ });
    expect(dayTargets()).toHaveLength(2);
    fireEvent.click(dayTargets()[0]);
    expect(state.taskRange).toBe('day:2026-08-21');
    const heatmapResult = snapshot();
    expect(date.value).toBe('2026-08-21');
    fireEvent.change(date, { target: { value: '2026-08-20' } });
    expect(state.taskRange).toBe('day:2026-08-20');
    fireEvent.change(date, { target: { value: '2026-08-21' } });
    expect(snapshot()).toEqual(heatmapResult);
    fireEvent.change(date, { target: { value: '' } });
    expect(state.taskRange).toBe('30d');
    fireEvent.change(date, { target: { value: '2026-08-23' } });
    expect(state.taskRange).toBe('30d');
    fireEvent.click(view.getAllByRole('button', { name: /Aug 20, 2026/ })[0]);
    fireEvent.click(dayTargets()[1]);
    expect(snapshot()).toEqual(heatmapResult);
    fireEvent.click(dayTargets()[1]);
    fireEvent.click(view.getByRole('heading'));
    expect(state.taskRange).toBe('day:2026-08-21');
    expect(snapshot()).toEqual(heatmapResult);
    expect(marks()).toEqual(initialMarks);
    // Zero-usage and padded history dates retain the same exact-day route.
    const oldestTarget = view.container.querySelector<HTMLButtonElement>('[aria-pressed]')!;
    fireEvent.click(oldestTarget);
    expect(state.taskRange).toMatch(/^day:/);
    expect(oldestTarget.getAttribute('aria-pressed')).toBe('true');
    expect(date.value).toBe(state.taskRange.slice(4));
    expect(marks()).toEqual(initialMarks);
  });
});
