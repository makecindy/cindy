// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorktreeDependencyStatus } from '../../../../shared/worktreeDependencies';
import { WorktreeDependenciesBanner } from '../WorktreeDependenciesBanner';

const view = vi.hoisted(() => ({ worktree: null as { path: string; pendingCommit?: string } | null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key.replace('chat.worktreeDependencies.', '') }),
}));
vi.mock('@/contexts/WorktreeContext', () => ({ useWorktreeForSession: () => view.worktree }));

const fingerprint = 'a'.repeat(64);
const approval: WorktreeDependencyStatus = {
  state: 'needs-approval', approval: 'first', manager: 'npm', command: 'npm ci', lockfile: 'package-lock.json',
  fingerprint, scripts: ['package.json · postinstall: node setup.js'], scriptCount: 1,
};
const running: WorktreeDependencyStatus = { state: 'running', manager: 'npm', command: 'npm ci' };
const worktreeDependencyStatus = vi.fn<(id: string) => Promise<WorktreeDependencyStatus>>();
const worktreeDependencyControl = vi.fn<(request: unknown) => Promise<WorktreeDependencyStatus>>();

beforeEach(() => {
  vi.useFakeTimers();
  view.worktree = { path: '/repo/.cindy-worktrees/demo' };
  vi.stubGlobal('electronAPI', { worktreeDependencyStatus, worktreeDependencyControl });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  worktreeDependencyStatus.mockReset();
  worktreeDependencyControl.mockReset();
});

const show = async () => {
  render(<WorktreeDependenciesBanner sessionId="demo" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

it('shows what will run and approves exactly what was shown', async () => {
  worktreeDependencyStatus.mockResolvedValue(approval);
  worktreeDependencyControl.mockResolvedValue(running);
  await show();
  expect(screen.getByText('npm ci')).toBeTruthy();
  expect(screen.getByText('checkLimit')).toBeTruthy();
  await click('showScripts');
  expect(screen.getByText('package.json · postinstall: node setup.js')).toBeTruthy();
  expect(worktreeDependencyControl).not.toHaveBeenCalled();
  await click('approve');
  expect(worktreeDependencyControl).toHaveBeenCalledExactlyOnceWith({ sessionId: 'demo', action: 'approve', fingerprint });
  expect(screen.getByText('running')).toBeTruthy();
});

it('follows an install to completion and then gets out of the way', async () => {
  worktreeDependencyStatus.mockResolvedValue(running);
  await show();
  expect(screen.getByRole('button', { name: 'cancel' })).toBeTruthy();
  worktreeDependencyStatus.mockResolvedValue({ state: 'done' });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(screen.getByText('done')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(screen.queryByRole('status')).toBeNull();
  const reads = worktreeDependencyStatus.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(worktreeDependencyStatus).toHaveBeenCalledTimes(reads);
});

it('explains a failure and resumes polling after retry', async () => {
  worktreeDependencyStatus.mockResolvedValue({ state: 'failed', failure: 'exit', manager: 'npm', output: 'broken' });
  worktreeDependencyControl.mockResolvedValue({ state: 'queued' });
  await show();
  expect(screen.getByText('failures.exit')).toBeTruthy();
  expect(screen.getByText('canContinue')).toBeTruthy();
  await click('retry');
  expect(screen.getByText('queued')).toBeTruthy();
  worktreeDependencyStatus.mockResolvedValue(running);
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(screen.getByText('running')).toBeTruthy();
});

it('stops reading while the window is hidden and catches up when it returns', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const change = async (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  worktreeDependencyStatus.mockResolvedValue(running);
  await show();
  await change('hidden');
  const reads = worktreeDependencyStatus.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(worktreeDependencyStatus).toHaveBeenCalledTimes(reads);
  worktreeDependencyStatus.mockResolvedValue({ state: 'done' });
  await change('visible');
  expect(worktreeDependencyStatus).toHaveBeenCalledTimes(reads + 1);
  expect(screen.getByText('done')).toBeTruthy();
  visibility.mockRestore();
});

it('stays hidden for finished, absent and still reserved worktrees', async () => {
  worktreeDependencyStatus.mockResolvedValue({ state: 'done' });
  await show();
  expect(screen.queryByRole('status')).toBeNull();
  cleanup();
  worktreeDependencyStatus.mockClear();
  view.worktree = { path: '/repo/.cindy-worktrees/demo', pendingCommit: 'b'.repeat(40) };
  await show();
  expect(worktreeDependencyStatus).not.toHaveBeenCalled();
});

it('keeps the prompt and says so when approval cannot be recorded', async () => {
  worktreeDependencyStatus.mockResolvedValue(approval);
  worktreeDependencyControl.mockRejectedValue(new Error('disk full'));
  await show();
  await click('approve');
  expect(screen.getByRole('alert').textContent).toBe('actionFailed');
  expect(screen.getByRole('button', { name: 'approve' })).toBeTruthy();
});
