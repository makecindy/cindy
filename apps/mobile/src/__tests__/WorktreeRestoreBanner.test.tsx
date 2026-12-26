// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { WorktreeRestoreBanner } from '@/session/WorktreeRestoreBanner';
import { deferred } from './fixtures/newSession';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null } }));
vi.mock('react-native', () => ({
  View: ({ children }: { children: ReactNode }) => children,
  Pressable: ({ accessibilityLabel, disabled, onPress, children }: {
    accessibilityLabel: string; disabled: boolean; onPress(): void; children: ReactNode;
  }) => createElement('button', { 'aria-label': accessibilityLabel, disabled, onClick: onPress }, children),
  ActivityIndicator: () => null,
}));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => createElement('span', null, children) }));
vi.mock('lucide-react-native', () => ({ FolderX: () => null, RefreshCw: () => null, X: () => null }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), iconSize: {}, iconStroke: {} }));

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  invoke.mockReset();
});
afterEach(cleanup);

const archived = { state: 'restorable', worktreePath: '/repo/archive', hasSnapshot: true };

it.each([
  [Object.assign(new Error('Could not verify worktree references'), { code: 'WORKTREE_REFERENCES_UNVERIFIED' }), 'referencesUnverified'],
  [new Error('[WORKTREE_REFERENCES_UNVERIFIED] Could not verify worktree references'), 'referencesUnverified'],
  [Object.assign(new Error('Another session is still using this worktree'), { code: 'WORKTREE_IN_USE' }), 'inUse'],
  [new Error('[WORKTREE_STATE_CHANGED] Worktree no longer matches its saved state'), 'stateChanged'],
  [new Error('[NOT_CONNECTED] Device offline'), 'unknown'],
] as const)('shows the retry feedback for %s', async (error, reason) => {
  invoke.mockResolvedValueOnce(archived).mockRejectedValueOnce(error);
  render(<WorktreeRestoreBanner deviceId="device" sessionId="archive" online hasWorktree />);
  const retry = await screen.findByRole('button', { name: i18n.t('session.worktreeRestore.restoreAction') });
  fireEvent.click(retry);
  const message = i18n.t('session.worktreeRestore.failed', {
    message: i18n.t(`session.worktreeRestore.failures.${reason}`),
  });
  expect(await screen.findByText(message)).toBeTruthy();
  expect(invoke).toHaveBeenLastCalledWith('device', 'worktree:restore-for-session', ['archive']);
  expect((retry as HTMLButtonElement).disabled).toBe(false);
});

it('keeps a late Host error on the task that requested the restore', async () => {
  const first = deferred<never>();
  const second = deferred<{ ok: boolean; reason: string }>();
  invoke.mockResolvedValueOnce(archived).mockResolvedValueOnce(archived)
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const earlier = render(<WorktreeRestoreBanner deviceId="device" sessionId="first" online hasWorktree />);
  const later = render(<WorktreeRestoreBanner deviceId="device" sessionId="second" online hasWorktree />);
  const firstBanner = within(earlier.container);
  const secondBanner = within(later.container);
  const button = { name: i18n.t('session.worktreeRestore.restoreAction') };
  fireEvent.click(await firstBanner.findByRole('button', button));
  fireEvent.click(await secondBanner.findByRole('button', button));
  await act(async () => second.resolve({ ok: false, reason: 'git-error' }));
  await act(async () => first.reject(new Error('[WORKTREE_REFERENCES_UNVERIFIED] Could not verify worktree references')));
  const failed = (reason: 'referencesUnverified' | 'gitError') => i18n.t('session.worktreeRestore.failed', {
    message: i18n.t(`session.worktreeRestore.failures.${reason}`),
  });
  expect(firstBanner.getByText(failed('referencesUnverified'))).toBeTruthy();
  expect(secondBanner.getByText(failed('gitError'))).toBeTruthy();
  expect(invoke.mock.calls.slice(2)).toEqual([
    ['device', 'worktree:restore-for-session', ['first']],
    ['device', 'worktree:restore-for-session', ['second']],
  ]);
});

it('keeps the gone explanation but removes Restore after the host confirms it cannot recover the worktree', async () => {
  invoke.mockResolvedValueOnce(archived).mockResolvedValueOnce({ ok: false, reason: 'gone' });
  const view = render(<WorktreeRestoreBanner deviceId="device" sessionId="first" online hasWorktree />);
  const button = { name: i18n.t('session.worktreeRestore.restoreAction') };
  fireEvent.click(await screen.findByRole('button', button));
  expect(await screen.findByText(i18n.t('session.worktreeRestore.failed', {
    message: i18n.t('session.worktreeRestore.failures.gone'),
  }))).toBeTruthy();
  expect(screen.queryByRole('button', button)).toBeNull();
  expect(invoke.mock.calls).toEqual([
    ['device', 'worktree:restore-status', ['first']],
    ['device', 'worktree:restore-for-session', ['first']],
  ]);

  invoke.mockResolvedValueOnce(archived).mockResolvedValueOnce({ ok: true });
  const restored = vi.fn();
  view.rerender(<WorktreeRestoreBanner deviceId="device" sessionId="second" online hasWorktree onRestored={restored} />);
  fireEvent.click(await screen.findByRole('button', button));
  await act(async () => {});
  expect(restored).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', button)).toBeNull();
});

it('does not introduce a restore affordance for an initially gone worktree', async () => {
  invoke.mockResolvedValueOnce({ state: 'gone', worktreePath: '/repo/archive' });
  render(<WorktreeRestoreBanner deviceId="device" sessionId="gone" online hasWorktree />);
  await act(async () => {});
  expect(invoke.mock.calls).toEqual([['device', 'worktree:restore-status', ['gone']]]);
  expect(screen.queryByRole('button', { name: i18n.t('session.worktreeRestore.restoreAction') })).toBeNull();
});

it.each(['status-first', 'manual-first'] as const)('keeps a manual Gone result when an overlapping status read settles %s', async order => {
  const manual = deferred<{ ok: false; reason: 'gone' }>();
  const overlappingStatus = deferred<typeof archived>();
  invoke.mockResolvedValueOnce(archived)
    .mockReturnValueOnce(manual.promise)
    .mockReturnValueOnce(overlappingStatus.promise);
  const banner = (key: string) => (
    <WorktreeRestoreBanner deviceId="device" sessionId="archive" online hasWorktree recheckKey={key} />
  );
  const view = render(banner('missing-1'));
  const button = { name: i18n.t('session.worktreeRestore.restoreAction') };
  fireEvent.click(await screen.findByRole('button', button));
  view.rerender(banner('missing-2'));
  expect(invoke.mock.calls).toEqual([
    ['device', 'worktree:restore-status', ['archive']],
    ['device', 'worktree:restore-for-session', ['archive']],
    ['device', 'worktree:restore-status', ['archive']],
  ]);

  const finishManual = () => act(async () => manual.resolve({ ok: false, reason: 'gone' }));
  const finishStatus = () => act(async () => overlappingStatus.resolve(archived));
  if (order === 'status-first') {
    await finishStatus();
    await finishManual();
  } else {
    await finishManual();
    await finishStatus();
  }
  const gone = i18n.t('session.worktreeRestore.failed', { message: i18n.t('session.worktreeRestore.failures.gone') });
  expect(await screen.findByText(gone)).toBeTruthy();
  expect(screen.queryByRole('button', button)).toBeNull();

  invoke.mockResolvedValueOnce(archived);
  view.rerender(banner('missing-3'));
  expect(await screen.findByRole('button', button)).toBeTruthy();
  expect(screen.queryByText(gone)).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(4);
});
