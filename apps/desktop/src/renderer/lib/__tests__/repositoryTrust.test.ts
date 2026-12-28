// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { askRepositoryTrust, installRepositoryTrustPrompt, onRepositoryTrusted } from '../repositoryTrust';

const invoke = vi.fn();
const confirm = vi.fn();
const reportFailure = vi.fn();
let uninstall: () => void;

beforeEach(() => {
  invoke.mockReset();
  confirm.mockReset();
  reportFailure.mockReset();
  (window as unknown as { electronAPI?: unknown }).electronAPI = { worktreeRepositoryTrust: invoke };
  uninstall = installRepositoryTrustPrompt({ confirm, reportFailure });
});

afterEach(() => {
  uninstall();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('askRepositoryTrust', () => {
  it('does not interrupt when the folder needs no confirmation', async () => {
    invoke.mockResolvedValue({ status: 'settled' });
    const beforePrompt = vi.fn();
    const refreshed = vi.fn();
    const stop = onRepositoryTrusted(refreshed);
    await askRepositoryTrust('/work', beforePrompt);
    stop();
    expect(confirm).not.toHaveBeenCalled();
    expect(beforePrompt).not.toHaveBeenCalled();
    expect(refreshed).not.toHaveBeenCalled();
  });

  it('refreshes folder details without asking when a managed worktree is trusted automatically', async () => {
    invoke.mockResolvedValue({ status: 'trusted' });
    const beforePrompt = vi.fn();
    const refreshed = vi.fn();
    const stop = onRepositoryTrusted(refreshed);
    await askRepositoryTrust('/work/.cindy-worktrees/calm-lake', beforePrompt);
    stop();
    expect(confirm).not.toHaveBeenCalled();
    expect(beforePrompt).not.toHaveBeenCalled();
    expect(refreshed).toHaveBeenCalledOnce();
  });

  it('asks once and changes nothing when the user declines', async () => {
    invoke.mockResolvedValue({ status: 'confirm', repository: '/work' });
    confirm.mockResolvedValue(false);
    await askRepositoryTrust('/work/app');
    expect(confirm).toHaveBeenCalledExactlyOnceWith('/work');
    expect(invoke.mock.calls).toEqual([[{ cwd: '/work/app' }]]);
  });

  it('sends the confirmed path and refreshes folder details', async () => {
    invoke.mockResolvedValueOnce({ status: 'confirm', repository: '/work' }).mockResolvedValueOnce({ status: 'trusted' });
    confirm.mockResolvedValue(true);
    const refreshed = vi.fn();
    const stop = onRepositoryTrusted(refreshed);
    await askRepositoryTrust('/work/app');
    stop();
    expect(invoke).toHaveBeenLastCalledWith({ cwd: '/work/app', confirmedRepository: '/work' });
    expect(refreshed).toHaveBeenCalledOnce();
  });

  it('asks again for a different repository but not endlessly', async () => {
    let count = 0;
    invoke.mockImplementation(async () => ({ status: 'confirm', repository: `/work-${count += 1}` }));
    confirm.mockResolvedValue(true);
    await askRepositoryTrust('/work');
    expect(confirm.mock.calls).toEqual([['/work-1'], ['/work-2'], ['/work-3']]);
  });

  it('tells the user when the choice could not be saved', async () => {
    invoke.mockResolvedValueOnce({ status: 'confirm', repository: '/work' }).mockRejectedValueOnce(new Error('locked'));
    confirm.mockResolvedValue(true);
    await askRepositoryTrust('/work');
    expect(reportFailure).toHaveBeenCalledOnce();
  });
});
