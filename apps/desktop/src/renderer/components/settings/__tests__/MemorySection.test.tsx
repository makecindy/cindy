// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';

const confirmMock = vi.fn(async () => false);

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (
      key: string,
      options?: { resetAt?: string; start?: string; end?: string; count?: number; restored?: number; skipped?: number },
    ) => options?.resetAt ? `${key}: ${options.resetAt}`
      : options?.start ? `${key}: ${options.start} / ${options.end}`
        : options?.restored !== undefined || options?.skipped !== undefined
          ? `${key}: ${options.restored ?? 0}/${options.skipped ?? 0}`
          : options?.count !== undefined ? `${key}: ${options.count}`
            : key,
    i18n: { language: 'en', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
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

  it('tidies Cindy memory from "Tidy now", shows what changed, and undoes one change', async () => {
    const change = {
      id: 'c1', kind: 'misplaced', status: 'done', reason: 'Only about one project', at: 1,
      before: [{ scopeName: null, type: 'feedback', title: 'Moved', body: 'text before' }],
      after: { scopeName: 'shop', type: 'feedback', title: 'Moved', body: 'text after' },
    };
    let current = { enabled: true, running: false, lastRunAt: null, failure: null, changes: [] as unknown[] };
    const undo = vi.fn(async () => {
      current = { ...current, changes: [{ ...change, status: 'undone' }] };
      return { outcome: 'done', status: current };
    });
    const run = vi.fn(async () => {
      current = { ...current, changes: [change] };
      return { outcome: 'updated', changed: 1, status: current };
    });
    Object.assign(window.electronAPI.maker, {
      memoryTidyRun: vi.fn(async () => ({ outcome: 'skipped', summary: '', touchedBots: [] })),
      cindyMemoryTidy: { status: vi.fn(async () => current), run, undo, setEnabled: vi.fn() },
    });
    render(<MemorySection openEntries={vi.fn()} />);
    const toggle = await screen.findByLabelText('settings.memory.cindyTidy.toggleAria');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByText('settings.memory.tidy.runNow'));
    fireEvent.click(await screen.findByText('settings.memory.cindyTidy.record'));
    expect(toast.success).toHaveBeenCalledWith('settings.memory.cindyTidy.toast.tidied: 1');
    expect(screen.queryByText('text after')).toBeNull();
    fireEvent.click(screen.getByText('settings.memory.cindyTidy.view'));
    expect(['text before', 'text after', 'shop'].every((text) => screen.queryByText(text))).toBe(true);

    const button = screen.getByText('settings.memory.tidy.history.undo').closest('button')!;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByText('settings.memory.tidy.history.undo')).toBeNull());
    expect(undo).toHaveBeenCalledWith('c1');
  });

  it('leaves Cindy memory alone from "Tidy now" while its tidying is switched off', async () => {
    const run = vi.fn();
    const off = { enabled: false, running: false, lastRunAt: null, failure: null, changes: [] };
    Object.assign(window.electronAPI.maker, {
      memoryTidyRun: vi.fn(async () => ({ outcome: 'skipped', summary: '', touchedBots: [] })),
      cindyMemoryTidy: { status: vi.fn(async () => off), run, undo: vi.fn(), setEnabled: vi.fn() },
    });
    render(<MemorySection openEntries={vi.fn()} />);
    await screen.findByLabelText('settings.memory.cindyTidy.toggleAria');
    fireEvent.click(screen.getByText('settings.memory.tidy.runNow'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.memory.tidy.toast.skipped'));
    expect(run).not.toHaveBeenCalled();
  });

  it('hides Cindy memory tidying and still tidies buddies when the running Host does not offer it', async () => {
    const run = vi.fn();
    Object.assign(window.electronAPI.maker, {
      memoryTidyRun: vi.fn(async () => ({ outcome: 'skipped', summary: '', touchedBots: [] })),
      cindyMemoryTidy: { status: vi.fn(async () => { throw new Error('unsupported'); }), run, undo: vi.fn(), setEnabled: vi.fn() },
    });
    render(<MemorySection openEntries={vi.fn()} />);
    fireEvent.click(await screen.findByText('settings.memory.tidy.runNow'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.memory.tidy.toast.skipped'));
    expect(screen.queryByLabelText('settings.memory.cindyTidy.toggleAria')).toBeNull();
    expect(run).not.toHaveBeenCalled();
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

  it('expands a recorded run to render file diffs, confirms undo, and displays partially skipped files', async () => {
    const run = {
      id: 'tidy-100-abc',
      trigger: 'manual' as const,
      startedAt: resetAt,
      finishedAt: resetAt + 1000,
      outcome: 'updated' as const,
      changeStatus: 'recorded' as const,
      changedFileCount: 2,
      undoableFileCount: 2,
    };
    const readStatus = vi.fn<typeof window.electronAPI.maker.memoryTidyStatus>().mockResolvedValue({
      ...tidyStatus,
      recentRuns: [run],
    });
    const readDetail = vi.fn<NonNullable<typeof window.electronAPI.maker.memoryTidyRunDetail>>().mockResolvedValue({
      runId: run.id,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      bots: [{
        botId: 'bot-a',
        displayName: 'Alpha',
        concurrentActivity: false,
        files: [
          {
            relativePath: '.cindy/memory/MEMORY.md',
            status: 'modified',
            beforeContent: 'old line\n',
            afterContent: 'new line\n',
            undoable: true,
          },
          {
            relativePath: '.cindy/memory/edited.md',
            status: 'modified',
            beforeContent: 'v1\n',
            afterContent: 'v2\n',
            undoable: true,
          },
        ],
      }],
    });
    const undoRun = vi.fn<NonNullable<typeof window.electronAPI.maker.memoryTidyRunUndo>>().mockResolvedValue({
      runId: run.id,
      status: 'undone',
      undoneAt: resetAt + 5000,
      restoredCount: 1,
      skippedCount: 1,
      skippedFiles: [{
        botId: 'bot-a',
        displayName: 'Alpha',
        relativePath: '.cindy/memory/edited.md',
        reason: 'modified-after-tidy',
      }],
    });

    window.electronAPI.maker.memoryTidyStatus = readStatus;
    window.electronAPI.maker.memoryTidyRunDetail = readDetail;
    window.electronAPI.maker.memoryTidyRunUndo = undoRun;

    const { container } = render(<MemorySection openEntries={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: `${historyKey}.title` }));

    const viewChangesBtn = await screen.findByRole('button', { name: `${historyKey}.viewChanges: 2` });
    fireEvent.click(viewChangesBtn);
    await waitFor(() => expect(readDetail).toHaveBeenCalledWith(run.id));
    expect(await screen.findByText('.cindy/memory/MEMORY.md')).toBeTruthy();
    await waitFor(() => {
      expect(container.textContent).toContain('old line');
      expect(container.textContent).toContain('new line');
    });

    confirmMock.mockResolvedValueOnce(false);
    const undoBtn = screen.getByRole('button', { name: `${historyKey}.undo` });
    fireEvent.click(undoBtn);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(undoRun).not.toHaveBeenCalled();

    confirmMock.mockResolvedValueOnce(true);
    readStatus.mockResolvedValue({
      ...tidyStatus,
      recentRuns: [{ ...run, undoneAt: resetAt + 5000 }],
    });
    fireEvent.click(undoBtn);
    await waitFor(() => expect(undoRun).toHaveBeenCalledExactlyOnceWith(run.id));
    expect(toast.success).toHaveBeenCalledWith(`${historyKey}.undoResult.partial: 1/1`);
    expect(await screen.findByText(`${historyKey}.undoneBadge`)).toBeTruthy();
    expect(await screen.findByText(`${historyKey}.skipReasons.modifiedAfterTidy`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${historyKey}.undo` })).toBeNull();
  });

  it('hides undo when a run has only concurrent-activity or oversized changes and shows unavailable notice', async () => {
    const concurrentRun = {
      id: 'tidy-200-busy',
      trigger: 'scheduled' as const,
      startedAt: resetAt,
      finishedAt: resetAt + 1000,
      outcome: 'updated' as const,
      changeStatus: 'recorded' as const,
      changedFileCount: 1,
      undoableFileCount: 0,
    };
    const unavailableRun = {
      trigger: 'manual' as const,
      startedAt: resetAt + 2000,
      finishedAt: resetAt + 3000,
      outcome: 'updated' as const,
      changeStatus: 'unavailable' as const,
    };
    const readStatus = vi.fn<typeof window.electronAPI.maker.memoryTidyStatus>().mockResolvedValue({
      ...tidyStatus,
      recentRuns: [unavailableRun, concurrentRun],
    });
    const readDetail = vi.fn<NonNullable<typeof window.electronAPI.maker.memoryTidyRunDetail>>().mockResolvedValue({
      runId: concurrentRun.id,
      startedAt: concurrentRun.startedAt,
      finishedAt: concurrentRun.finishedAt,
      bots: [
        {
          botId: 'bot-b',
          displayName: 'Beta',
          concurrentActivity: true,
          files: [
            {
              relativePath: '.cindy/memory/big.md',
              status: 'added',
              tooLarge: true,
              undoable: false,
            },
            {
              relativePath: '.cindy/memory/asset.bin',
              status: 'modified',
              unrecorded: true,
              undoable: false,
            },
          ],
        },
        {
          botId: 'bot-c',
          displayName: 'Gamma',
          concurrentActivity: false,
          files: [
            {
              relativePath: '.cindy/memory/note-001.md',
              status: 'deleted',
              beforeContent: 'old note\n',
              undoable: false,
            },
          ],
        },
      ],
    });
    const undoRun = vi.fn<NonNullable<typeof window.electronAPI.maker.memoryTidyRunUndo>>();
    window.electronAPI.maker.memoryTidyStatus = readStatus;
    window.electronAPI.maker.memoryTidyRunDetail = readDetail;
    window.electronAPI.maker.memoryTidyRunUndo = undoRun;

    render(<MemorySection openEntries={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: `${historyKey}.title` }));
    expect(await screen.findByText(`${historyKey}.changesUnavailable`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${historyKey}.undo` })).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: `${historyKey}.viewChanges: 1` }));
    expect(await screen.findByText(`${historyKey}.concurrentActivityReason`)).toBeTruthy();
    expect(await screen.findByText(`${historyKey}.incompleteRecordReason`)).toBeTruthy();
    expect(await screen.findByText(`${historyKey}.fileTooLarge`)).toBeTruthy();
    expect(await screen.findByText(`${historyKey}.fileUnrecorded`)).toBeTruthy();
  });
});
