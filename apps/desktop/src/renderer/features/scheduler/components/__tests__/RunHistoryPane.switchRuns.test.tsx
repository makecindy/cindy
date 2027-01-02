// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { RunHistoryPane } from '../RunHistoryPane';

const { listRuns, clearAttention, listeners } = vi.hoisted(() => ({
  listRuns: vi.fn(),
  clearAttention: vi.fn(),
  listeners: [] as Array<(event: unknown) => void>,
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, params?: object) => (params ? `${key}:${JSON.stringify(params)}` : key),
    i18n: { language: 'en', resolvedLanguage: 'en', exists: () => true },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({}) }));
vi.mock('../../hooks/useSessionReferences', () => ({ useSessionReferences: () => new Map() }));
vi.mock('../../hooks/useProjectLabel', () => ({ useProjectLabel: () => String }));
vi.mock('@/lib/sessionAttentionStore', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  clearSessionAttentionMany: clearAttention,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const runsOf = (scheduleId: string): ScheduleRun[] =>
  (['success', 'failed'] as const).map((status, index) => ({
    id: `${scheduleId}-${index}`,
    scheduleId,
    status,
    firedAt: 1_700_000_000_000,
    sessionId: `session-${scheduleId}-${index}`,
    totalTokens: 100,
  }));

function open(id: string) {
  vi.stubGlobal('CSS', { escape: String });
  vi.stubGlobal('electronAPI', {
    maker: {
      schedule: {
        listRuns,
        onEvent: (listener: (event: unknown) => void) => {
          listeners.push(listener);
          return () => listeners.splice(listeners.indexOf(listener), 1);
        },
      },
    },
    onUsageMessageTurnCost: () => () => undefined,
  });
  const pane = (scheduleId: string) => (
    <RunHistoryPane
      schedule={
        {
          id: scheduleId,
          name: scheduleId,
          cronExpr: '0 9 * * *',
          timezone: 'UTC',
          prompt: '',
          status: 'active',
        } as Schedule
      }
      onRunNow={vi.fn()}
      onTogglePause={vi.fn()}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
    />
  );
  const view = render(pane(id));
  return (next: string) => view.rerender(pane(next));
}

const count = (value: number) => screen.getByText(`scheduler.detail.recentRuns:{"count":${value}}`);
const failure = () => screen.queryByText(/runsLoadFailed/)?.textContent ?? null;
const cards = () => document.querySelectorAll('[data-run-id]');

it('shows nothing of the previous automation when an uncached one fails to load', async () => {
  listRuns.mockResolvedValueOnce(runsOf('a1')).mockRejectedValueOnce(new Error('b failed'));
  const show = open('a1');
  await waitFor(() => expect(cards()).toHaveLength(2));
  clearAttention.mockClear();
  show('b1');
  await waitFor(() => expect(failure()).toContain('b failed'));
  expect(count(0)).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'scheduler.runs.sparkbarAria' })).toBeNull();
  expect(screen.queryByRole('tablist', { name: 'scheduler.runs.filterAria' })).toBeNull();
  expect(screen.queryByText(/totalTokensSummary/)).toBeNull();
  expect(clearAttention).not.toHaveBeenCalled();
});

it('shows a cached automation its own runs, and keeps them and its own error', async () => {
  let failRefresh!: (reason: Error) => void;
  listRuns
    .mockReset()
    .mockResolvedValueOnce(runsOf('a2'))
    .mockRejectedValueOnce(new Error('b failed'))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => (failRefresh = reject)))
    .mockImplementation(() => new Promise(() => undefined));
  const show = open('a2');
  await waitFor(() => expect(cards()).toHaveLength(2));
  show('b2');
  await waitFor(() => expect(failure()).toContain('b failed'));
  show('a2');
  await waitFor(() => expect(cards()).toHaveLength(2));
  expect(failure()).toBeNull();

  await act(async () => failRefresh(new Error('a failed')));
  expect(failure()).toContain('a failed');
  expect(count(2)).toBeTruthy();
  act(() => listeners.forEach((listener) => listener({ type: 'changed', scheduleId: 'a2' })));
  await waitFor(() => expect(listRuns).toHaveBeenCalledTimes(4));
  expect(failure()).toContain('a failed');
});
