// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../../shared/ipc-errors';
import { goalApiFor } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { NewGoalDialog } from '../NewGoalDialog';
import { WorktreeCreatingOverlay } from '../WorktreeCreatingOverlay';

vi.mock('react-i18next', async () => {
  const { default: enCommon } = await import('../../../i18n/locales/en/common.json');
  const hasLocaleKey = (key: string): boolean => {
    let cursor: unknown = enCommon;
    for (const part of key.split('.')) {
      if (!cursor || typeof cursor !== 'object' || !(part in cursor)) return false;
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return typeof cursor === 'string';
  };
  return {
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string }) =>
        hasLocaleKey(key)
          ? key
          : key.startsWith('ipcError.') && key !== 'ipcError.INTERNAL'
            ? 'ipcError.INTERNAL'
            : (options?.defaultValue ?? key),
      i18n: { exists: hasLocaleKey },
    }),
  };
});
vi.mock('@/lib/makerTransport', () => ({ goalApiFor: vi.fn(), readBackgroundTaskOutputTailFor: vi.fn() }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

// Cloud status gap 7 / component unit: submit through the actual remote task
// dialog; previous tests only covered local draft callback failures.
it.each([
  [createIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', "channel 'maker:goal:set' not allowed remotely"),
    'logic.errors.remoteCapabilityUnavailable'],
  [createIpcError('NOT_FOUND', 'goal not found'), 'goal.newGoalDialog.failed'],
])('shows localized copy for a remote goal rejection', async (error, expected) => {
  vi.mocked(getStickySessionDeviceId).mockReturnValue('remote-device');
  const setGoal = vi.fn().mockRejectedValue(error);
  vi.mocked(goalApiFor).mockReturnValue({
    setGoal, clearGoal: vi.fn(), pauseGoal: vi.fn(), resumeGoal: vi.fn(),
    updateGoal: vi.fn(), getGoalStatus: vi.fn(),
  });
  render(<NewGoalDialog open sessionId="remote-session" onOpenChange={vi.fn()} initialObjective="Keep the goal" />);
  fireEvent.click(await screen.findByRole('button', { name: 'goal.newGoalDialog.start' }));
  expect(await screen.findByText(expected)).toBeTruthy();
  expect(screen.queryByText(error.message)).toBeNull();
  expect(setGoal).toHaveBeenCalledOnce();
});

// #15924 Batch 4F-1: host client mode rejects duplicate maker:goal:set with a
// typed PRECONDITION_FAILED wrapped by Electron's IPC prefix; existing tests
// only checked remote rejections. Minimal input: one Electron-wrapped local
// PRECONDITION_FAILED error; component/unit tier.
it('shows localized copy instead of an Electron IPC error prefix on local duplicate goal rejection', async () => {
  vi.mocked(getStickySessionDeviceId).mockReturnValue(undefined);
  const rawMessage =
    "Error invoking remote method 'maker:goal:set': Error: [PRECONDITION_FAILED] goal changed while the update was being saved; review the latest state and try again";
  const setGoal = vi.fn().mockRejectedValue(new Error(rawMessage));
  vi.mocked(goalApiFor).mockReturnValue({
    setGoal, clearGoal: vi.fn(), pauseGoal: vi.fn(), resumeGoal: vi.fn(),
    updateGoal: vi.fn(), getGoalStatus: vi.fn(),
  });
  render(<NewGoalDialog open sessionId="local-session" onOpenChange={vi.fn()} initialObjective="Duplicate goal" />);
  fireEvent.click(await screen.findByRole('button', { name: 'goal.newGoalDialog.start' }));
  expect(await screen.findByText('ipcError.PRECONDITION_FAILED')).toBeTruthy();
  expect(screen.queryByText(/Error invoking remote method|\[PRECONDITION_FAILED\]|goal changed while/)).toBeNull();
  expect(setGoal).toHaveBeenCalledOnce();
});

// NewMakerDraftRoute onCreate passes through device-link/local IPC errors as well
// as plain localized or worktree diagnostic Errors. Verify mapped ipcError keys,
// defaultValue fallback for unmapped IpcErrorCodes, profile-hold mapping, and
// preserved non-IPC messages; component/unit tier.
it.each([
  [
    new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_BUSY] remote busy"),
    'ipcError.DEVICE_LINK_BUSY',
    /Error invoking remote method|\[DEVICE_LINK_BUSY\]|remote busy/,
  ],
  [
    new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_TIMEOUT] invoke timed out"),
    'goal.newGoalDialog.failed',
    /ipcError\.DEVICE_LINK_TIMEOUT|Error invoking remote method|invoke timed out/,
  ],
  [
    new Error("Error invoking remote method 'maker:goal:set': Error: [PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP: desktop holds profile"),
    'logic.errors.hostProfileInUseByDesktopRetry',
    /HOST_PROFILE_IN_USE_BY_DESKTOP|Error invoking remote method/,
  ],
  [
    new Error('Worktree branch already exists'),
    'Worktree branch already exists',
    /goal\.newGoalDialog\.failed/,
  ],
])('handles draft onCreate failure display as expected: %s -> %s', async (error, expected, forbidden) => {
  const create = vi.fn().mockRejectedValue(error);
  render(<NewGoalDialog open onOpenChange={vi.fn()} onCreate={create} initialObjective="Draft goal" />);
  fireEvent.click(await screen.findByRole('button', { name: 'goal.newGoalDialog.start' }));
  expect(await screen.findByText(expected)).toBeTruthy();
  expect(screen.queryByText(forbidden)).toBeNull();
  expect(create).toHaveBeenCalledOnce();
});

// #7395 review: exercise the real dialog after a handled picker failure.
// The existing route tests inject goal creation and cannot observe its error UI.
// Minimal input: picker error followed by an unrelated retry error; component/unit tier.
it('shows a new goal creation error even while directory recovery remains visible', async () => {
  const create = vi.fn()
    .mockRejectedValueOnce(createIpcError('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED', 'Picker proof required'))
    .mockRejectedValueOnce(new Error('Collaboration policy is still loading'));
  render(<NewGoalDialog open onOpenChange={vi.fn()} onCreate={create}
    initialObjective="Keep the original goal" creationRecovery={<span>Folders reselected</span>} />);

  const start = await screen.findByRole('button', { name: 'goal.newGoalDialog.start' });
  await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
  fireEvent.click(start);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(screen.queryByText('Picker proof required')).toBeNull();

  await waitFor(() => expect(start.hasAttribute('disabled')).toBe(false));
  fireEvent.click(start);
  expect(await screen.findByText('Collaboration policy is still loading')).toBeTruthy();
  expect(screen.getByText('Folders reselected')).toBeTruthy();
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Keep the original goal');
});

// #7395 macOS acceptance: Main rejects an expired grant, then the parent adds
// the recovery notice in the same failed submit. The existing case starts with
// that notice already present, so it misses this render timing. Component/unit.
it('does not expose a handled picker error when recovery appears during creation', async () => {
  function Harness() {
    const [recovering, setRecovering] = useState(false);
    return <NewGoalDialog open onOpenChange={vi.fn()} initialObjective="Original goal"
      onCreate={async () => {
        setRecovering(true);
        throw createIpcError('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED', 'Raw picker error');
      }}
      creationRecovery={recovering
        ? <button type="button" onClick={() => setRecovering(false)}>Clear recovery</button>
        : undefined} />;
  }
  render(<Harness />);
  fireEvent.click(await screen.findByRole('button', { name: 'goal.newGoalDialog.start' }));
  expect(await screen.findByRole('button', { name: 'Clear recovery' })).toBeTruthy();
  await waitFor(() => expect(screen.queryByText(/Raw picker error/)).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Clear recovery' }));
  expect(screen.queryByText(/Raw picker error/)).toBeNull();
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Original goal');
});

// PR #10836: a pending Goal keeps its modal open, so background progress is invisible.
// Exercise the real dialog + loading card; the existing error-only cases never wait for
// worktree creation. Minimal input is one unresolved onCreate Promise; component/unit.
it('shows worktree waiting inside the open goal dialog and clears it when creation settles', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const close = vi.fn();
  function Harness() {
    const [startedAt, setStartedAt] = useState<number>();
    return <NewGoalDialog open onOpenChange={close} initialObjective="Create a goal"
      onCreate={async () => {
        setStartedAt(Date.now());
        try { await pending; } finally { setStartedAt(undefined); }
      }}
      creationProgress={startedAt === undefined ? undefined : (
        <WorktreeCreatingOverlay
          branchName="cindy/goal"
          startedAt={startedAt}
          progress={{ phase: 'cloning', percent: 36, filesDone: 360, filesTotal: 1000, bytesText: '29.7/95.9 GiB' }}
        />
      )} />;
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'goal.newGoalDialog.start' }));
  const dialog = within(screen.getByRole('alertdialog'));
  expect(dialog.getByRole('status')).toBeTruthy();
  expect(dialog.getByText(/36% · 29\.7\/95\.9 GiB/)).toBeTruthy();
  expect(dialog.queryByText('newChat.worktreeCreatingOverlay.elapsed')).toBeNull();
  act(() => { vi.advanceTimersByTime(4_000); });
  expect(dialog.getByText('newChat.worktreeCreatingOverlay.elapsed')).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  await act(async () => { finish(); await pending; });
  expect(dialog.queryByRole('status')).toBeNull();
  expect(close).toHaveBeenCalledWith(false);
});
