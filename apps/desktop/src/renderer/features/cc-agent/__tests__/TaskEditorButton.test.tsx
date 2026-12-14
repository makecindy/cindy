// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { toast } from '@/lib/toast';
import { setTaskEditor } from '@/state/taskEditor';
import { TaskEditorButton } from '../TaskEditorButton';
import { composerWorkingDirPath } from '../sidebar/sessionWorktreeInfo';

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const owner = 'editor-test';
const openPath = vi.fn();

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  setDataOwnerGeneration(owner);
  vi.stubGlobal('electronAPI', { platform: 'darwin', openPath });
  openPath.mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  setTaskEditor(owner, null);
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function button(directory: string | null, remote = false) {
  return <Tooltip.Provider><TaskEditorButton ownerId={owner} directory={directory} remote={remote} /></Tooltip.Provider>;
}

it('opens the current task directory and follows live changes to the worktree and editor', async () => {
  const view = render(button('/repo'));
  expect(screen.queryByRole('button')).toBeNull();
  act(() => setTaskEditor(owner, 'vscode'));
  const trigger = screen.getByRole('button', { name: /VS Code/ });
  fireEvent.click(trigger);
  expect(openPath).toHaveBeenCalledExactlyOnceWith('/repo', 'vscode');
  await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false));
  act(() => setTaskEditor(owner, 'cursor'));
  const directory = composerWorkingDirPath({
    workingDir: '/repo', isRemote: false,
    liveWorktree: { path: '/repo/.cindy-worktrees/feature', name: 'feature', branch: 'feature', source: 'managed', canReveal: true },
  });
  view.rerender(button(directory));
  const selected = screen.getByRole('button', { name: /Cursor/ });
  fireEvent.click(selected);
  expect(openPath).toHaveBeenLastCalledWith('/repo/.cindy-worktrees/feature', 'cursor');
  await waitFor(() => expect(selected.hasAttribute('disabled')).toBe(false));
  expect(toast.error).not.toHaveBeenCalled();
});

it('hides the local editor on remote tasks, missing paths, delegated hosts and unsupported platforms', () => {
  setTaskEditor(owner, 'vscode');
  const view = render(button('/remote', true));
  expect(screen.queryByRole('button')).toBeNull();
  view.rerender(button(null));
  expect(screen.queryByRole('button')).toBeNull();
  vi.stubGlobal('electronAPI', { platform: 'darwin', hostClientMode: true, openPath });
  view.rerender(button('/host'));
  expect(screen.queryByRole('button')).toBeNull();
  vi.stubGlobal('electronAPI', { platform: 'win32', openPath });
  view.rerender(button('C:/repo'));
  expect(screen.queryByRole('button')).toBeNull();
  expect(openPath).not.toHaveBeenCalled();
});

it('allows a retry after a failed launch without showing raw system errors', async () => {
  setTaskEditor(owner, 'cursor');
  openPath.mockResolvedValueOnce({ success: false, error: '/private/diagnostic' });
  render(button('/repo'));
  const trigger = screen.getByRole('button');
  fireEvent.click(trigger);
  await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(i18n.t('settings.taskEditor.openFailed', { editor: 'Cursor' })));
  fireEvent.click(trigger);
  await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false));
  expect(openPath).toHaveBeenCalledTimes(2);
});

it('ignores stale clicks, suppresses duplicate launches and discards feedback after an account change', async () => {
  setTaskEditor(owner, 'vscode');
  const pending = Promise.withResolvers<{ success: boolean }>();
  openPath.mockReturnValueOnce(pending.promise);
  render(button('/repo'));
  const trigger = screen.getByRole('button');
  fireEvent.click(trigger);
  fireEvent.click(trigger);
  setDataOwnerGeneration('someone-else');
  await act(async () => { pending.resolve({ success: false }); });
  fireEvent.click(trigger);
  expect(openPath).toHaveBeenCalledTimes(1);
  expect(toast.error).not.toHaveBeenCalled();
});
