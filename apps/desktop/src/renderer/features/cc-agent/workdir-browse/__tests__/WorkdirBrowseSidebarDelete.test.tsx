// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

const workdir = '/sidebar-delete';
const listDir = vi.fn();
const deleteEntry = vi.fn();
const startWatch = vi.fn();

function file(relPath: string) {
  return { name: relPath.split('/').at(-1), relPath, type: 'file', size: 1, mtimeMs: 1 };
}

beforeEach(() => {
  listDir.mockReset();
  deleteEntry.mockReset().mockResolvedValue({ ok: true });
  startWatch.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, deleteEntry, onEvent: () => () => {}, startWatch, stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Selection() {
  return <output>{new URLSearchParams(useLocation().search).get('file')}</output>;
}

function renderSidebar(selected: string) {
  render(
    <ConfirmDialogProvider>
      <MemoryRouter initialEntries={['/?file=' + selected]}>
        <Selection />
        <WorkdirBrowseSidebar sessionId="s" workdir={workdir} displayName="Project"
          projectKey={null} switchProjects={[]} />
      </MemoryRouter>
    </ConfirmDialogProvider>,
  );
}

async function requestDelete(confirm: boolean) {
  fireEvent.contextMenu(await screen.findByRole('button', { name: 'remove.txt' }));
  fireEvent.click(await screen.findByText(i18n.t('ccAgent.workdirBrowse.treeMenu.deleteFile')));
  const dialog = await screen.findByRole('alertdialog');
  const name = i18n.t(confirm ? 'ccAgent.workdirBrowse.deleteFile.confirm' : 'ccAgent.workdirBrowse.deleteFile.cancel');
  fireEvent.click(within(dialog).getByRole('button', { name }));
}

it('removes the selected root file without a watcher event and leaves its sibling available', async () => {
  startWatch.mockRejectedValueOnce(new Error('watch unavailable'));
  listDir.mockResolvedValueOnce([file('remove.txt'), file('keep.txt')]).mockResolvedValue([file('keep.txt')]);
  renderSidebar('remove.txt');
  await requestDelete(true);
  await waitFor(() => expect(screen.queryByText('remove.txt')).toBeNull());
  expect(deleteEntry).toHaveBeenCalledWith({ workdir, remoteHostId: null, relPath: 'remove.txt' });
  expect(screen.getByRole('status').textContent).toBe('');
  expect(screen.getByRole('button', { name: 'keep.txt' })).toBeTruthy();
});

it('refreshes only the expanded parent while watch startup is pending, preserving the selected sibling', async () => {
  startWatch.mockReturnValue(new Promise(() => {}));
  listDir.mockResolvedValueOnce([{ ...file('docs'), type: 'directory' }])
    .mockResolvedValueOnce([file('docs/remove.txt'), file('docs/keep.txt')])
    .mockResolvedValue([file('docs/keep.txt')]);
  renderSidebar('docs/keep.txt');
  fireEvent.click(await screen.findByRole('button', { name: 'docs' }));
  await requestDelete(true);
  await waitFor(() => expect(listDir.mock.calls.map(([p]) => p.relPath)).toEqual(['', 'docs', 'docs']));
  expect(screen.queryByRole('button', { name: 'remove.txt' })).toBeNull();
  expect(screen.getByRole('button', { name: 'keep.txt' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('docs/keep.txt');
});

it.each(['cancel', 'failure'])('retains the file and selection on %s', async (outcome) => {
  const error = vi.spyOn(toast, 'error').mockReturnValue('error');
  listDir.mockResolvedValue([file('remove.txt')]);
  deleteEntry.mockResolvedValue({ ok: false, message: 'denied' });
  renderSidebar('remove.txt');
  await requestDelete(outcome === 'failure');
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(deleteEntry).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
  if (outcome === 'failure') {
    expect(error).toHaveBeenCalledWith(i18n.t('ccAgent.workdirBrowse.deleteFailed', { message: 'denied' }));
  } else {
    expect(error).not.toHaveBeenCalled();
  }
  expect(screen.getByRole('button', { name: 'remove.txt' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('remove.txt');
  expect(listDir).toHaveBeenCalledTimes(1);
});
