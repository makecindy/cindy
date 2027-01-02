// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { trustRepository } from '@/lib/__tests__/repositoryTrustFixture';
import DocumentGitChanges from '../DocumentGitChanges';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff', () => ({ PlainUnifiedDiff: () => null }));

afterEach(cleanup);

it('shows document changes after its repository is trusted', async () => {
  const scope = { sessionId: 'task', repoRoot: '/shared', headOid: 'head', disabledReason: null, source: 'local', vcs: 'git' };
  const fileDiff = vi.fn().mockResolvedValue({ scope: { ...scope, repoRoot: null, disabledReason: 'non-git' }, diff: null });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      gitReview: { fileDiff },
      fileBrowser: { stat: vi.fn(async ({ relPath }: { relPath: string }) =>
        relPath ? { type: 'file' } : { type: 'directory', resolvedPath: '/shared' }) },
    },
  });
  const onSettled = vi.fn();
  const target = { sessionId: 'task', workingDir: '/shared', relPath: 'notes.md' };
  render(<DocumentGitChanges target={target} onSettled={onSettled} />);
  await screen.findByText('rightSidebar.review.disabled.non-git.title');
  expect(onSettled).toHaveBeenLastCalledWith({ target, fresh: false });
  onSettled.mockClear();
  const pending: Array<() => void> = [];
  fileDiff.mockImplementation(() => new Promise(resolve => pending.push(() => resolve({ scope, diff: null }))));
  await act(() => trustRepository());
  expect(screen.getByText('rightSidebar.review.loadingTitle')).toBeTruthy();
  expect(onSettled).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
  fileDiff.mockResolvedValue({ scope, diff: null });
  await act(async () => pending.forEach(finish => finish()));
  expect(await screen.findByText('rightSidebar.review.emptyTitle')).toBeTruthy();
  expect(onSettled).toHaveBeenLastCalledWith({ target, fresh: true });
});
