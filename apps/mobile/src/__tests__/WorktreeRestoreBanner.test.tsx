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
