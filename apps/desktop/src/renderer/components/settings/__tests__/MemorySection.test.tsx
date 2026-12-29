// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: { resetAt?: string; start?: string; end?: string }) => options?.resetAt ? `${key}: ${options.resetAt}`
      : options?.start ? `${key}: ${options.start} / ${options.end}` : key,
    i18n: { language: 'en', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => false }),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MemorySection } from '../MemorySection';

const CLAUDE = 'settings.memory.agents.claude-code.label';
const CODEX = 'settings.memory.agents.codex.label';
const state = { isCustomized: false, customizedKeys: [], defaults: { maker: true, claudeCode: true, codex: true } };
const poolLimit = '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model';
const resetAt = Date.UTC(2099, 0, 17, 9, 30);
const localizedReset = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(resetAt);
const ordinary429 = `Unexpected request failure (HTTP 429)\nresetAtMs=${resetAt}`;
const loginFailure = '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Subscription login required';

describe('MemorySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('memory-section-test', 1);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          memoryGet: vi.fn(async () => ({ enabled: true, source: 'host-runtime' })),
          memoryGetSettings: vi.fn(async () => ({ maker: true, claudeCode: true, codex: true })),
          memoryGetSettingsState: vi.fn(async () => ({ maker: true, claudeCode: true, codex: true, ...state })),
          makerMemorySetEnabled: vi.fn(async () => ({ effective: 'next-session', codexRestartDeferred: false, ...state })),
          memoryTidyRun: vi.fn(),
        },
      },
    });
  });

  it('shows the Claude Code and Codex rows only while Cindy memory is off', async () => {
    render(<MemorySection openEntries={vi.fn()} />);
    expect(await screen.findByText('settings.memory.maker.label')).toBeTruthy();
    expect(screen.queryByText(CLAUDE)).toBeNull();
    expect(screen.queryByText(CODEX)).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('settings.memory.maker.toggleAria'));
    });
    await waitFor(() => expect(screen.getByText(CLAUDE)).toBeTruthy());
    expect(screen.getByText(CODEX)).toBeTruthy();
    expect(window.electronAPI.maker.makerMemorySetEnabled).toHaveBeenCalledWith(false);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('settings.memory.maker.toggleAria'));
    });
    await waitFor(() => expect(screen.queryByText(CLAUDE)).toBeNull());
    expect(screen.queryByText(CODEX)).toBeNull();
  });

  it.each([
    ['pool limit with reset', `${poolLimit}\nresetAtMs=${resetAt}`, `subscriptionAccounts.quotaExhausted chat.subscriptionAccountError.poolRetryUntil: ${localizedReset}`],
    ['pool limit without reset', poolLimit, 'subscriptionAccounts.quotaExhausted'],
    ['ordinary 429', ordinary429, ordinary429],
    ['subscription login failure', loginFailure, loginFailure],
  ])('shows the tidy failure for %s', async (_name, summary, expected) => {
    vi.mocked(window.electronAPI.maker.memoryTidyRun).mockResolvedValueOnce({ outcome: 'error', summary, touchedBots: [] });
    render(<MemorySection openEntries={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'settings.memory.tidy.runNow' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected));
    expect(window.electronAPI.maker.memoryTidyRun).toHaveBeenCalledTimes(1);
  });

  const tidyStatus = {
    cadence: 'weekly' as const, isCustomCadence: false, running: false, lastRunAt: null, lastOutcome: null,
    lastSummary: '', lastTouchedBots: [], nextEligibleAt: null,
  };
  const historyKey = 'settings.memory.tidy.history';

  it('shows recent tidy runs and refreshes them after a manual run', async () => {
    const first = { trigger: 'scheduled' as const, startedAt: resetAt, finishedAt: resetAt + 60_000, outcome: 'error' as const, reason: 'timeout' as const };
    const second = { trigger: 'manual' as const, startedAt: resetAt + 120_000, finishedAt: resetAt + 180_000, outcome: 'updated' as const };
    const readStatus = vi.fn(async () => ({ ...tidyStatus, recentRuns: [first] as Array<typeof first | typeof second> }));
    window.electronAPI.maker.memoryTidyStatus = readStatus;
    render(<MemorySection openEntries={vi.fn()} />);

    const toggle = await screen.findByRole('button', { name: `${historyKey}.title` });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listitem')).toBeNull();
    fireEvent.click(toggle);
    const row = await screen.findByRole('listitem');
    const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(row.textContent).toContain(`${historyKey}.triggers.scheduled · ${historyKey}.outcomes.error`);
    expect(row.textContent).toContain(`${format.format(first.startedAt)} / ${format.format(first.finishedAt)}`);
    expect(row.textContent).toContain(`${historyKey}.reasons.timeout`);

    readStatus.mockResolvedValue({ ...tidyStatus, recentRuns: [second, first] });
    vi.mocked(window.electronAPI.maker.memoryTidyRun).mockResolvedValueOnce({ outcome: 'updated', summary: '', touchedBots: [] });
    fireEvent.click(screen.getByRole('button', { name: 'settings.memory.tidy.runNow' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    expect(screen.getAllByRole('listitem')[0]!.textContent).toContain(`${historyKey}.triggers.manual · ${historyKey}.outcomes.updated`);
  });

  it('shows the matching scheduled summary as plain text and replaces it after a manual update', async () => {
    const scheduled = { trigger: 'scheduled', startedAt: resetAt, finishedAt: resetAt + 1000, outcome: 'updated' } as const;
    const manual = { trigger: 'manual', startedAt: resetAt + 2000, finishedAt: resetAt + 3000, outcome: 'updated' } as const;
    const readStatus = vi.fn<typeof window.electronAPI.maker.memoryTidyStatus>().mockResolvedValue({
      ...tidyStatus, lastRunAt: scheduled.finishedAt, lastOutcome: 'updated', recentRuns: [scheduled],
      lastSummary: '合并了报告偏好：先写结论。\n<b>周报</b> token=example-value',
    });
    window.electronAPI.maker.memoryTidyStatus = readStatus;
    render(<MemorySection openEntries={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: `${historyKey}.title` }));
    const row = await screen.findByRole('listitem');
    expect(row.textContent).toContain('合并了报告偏好：先写结论。\n<b>周报</b>');
    expect(row.textContent).not.toContain('example-value');

    const summary = '更新了周报格式。';
    readStatus.mockResolvedValue({
      ...tidyStatus, lastRunAt: manual.finishedAt, lastOutcome: 'updated', lastSummary: summary, recentRuns: [manual, scheduled],
    });
    vi.mocked(window.electronAPI.maker.memoryTidyRun).mockResolvedValueOnce({ outcome: 'updated', summary, touchedBots: [] });
    fireEvent.click(screen.getByRole('button', { name: 'settings.memory.tidy.runNow' }));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
    const [latest, older] = screen.getAllByRole('listitem');
    expect(latest!.textContent).toContain(summary);
    expect(older!.textContent).not.toContain(summary);
    expect(older!.textContent).not.toContain('合并了报告偏好');
  });

  it.each(['error', 'updated'] as const)('does not attach unrelated %s output to an earlier update', async (lastOutcome) => {
    const updated = { trigger: 'scheduled', startedAt: resetAt, finishedAt: resetAt + 1000, outcome: 'updated' } as const;
    const failed = { trigger: 'manual', startedAt: resetAt + 2000, finishedAt: resetAt + 3000, outcome: 'error' } as const;
    window.electronAPI.maker.memoryTidyStatus = vi.fn(async () => ({
      ...tidyStatus, lastOutcome, lastSummary: 'unrelated output',
      lastRunAt: lastOutcome === 'error' ? updated.finishedAt : resetAt + 4000,
      recentRuns: lastOutcome === 'error' ? [failed, updated] : [updated],
    }));
    render(<MemorySection openEntries={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: `${historyKey}.title` }));
    expect((await screen.findByRole('list')).textContent).not.toContain('unrelated output');
  });

  it('hides run history when the connected Host does not provide it and explains an empty history', async () => {
    const readStatus = vi.fn(async () => ({ ...tidyStatus }));
    window.electronAPI.maker.memoryTidyStatus = readStatus;
    const legacy = render(<MemorySection openEntries={vi.fn()} />);
    await screen.findByRole('button', { name: 'settings.memory.tidy.runNow' });
    await waitFor(() => expect(readStatus).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: `${historyKey}.title` })).toBeNull();
    legacy.unmount();

    window.electronAPI.maker.memoryTidyStatus = vi.fn(async () => ({ ...tidyStatus, recentRuns: [] }));
    render(<MemorySection openEntries={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: `${historyKey}.title` }));
    expect(await screen.findByText(`${historyKey}.empty`)).toBeTruthy();
  });
});
