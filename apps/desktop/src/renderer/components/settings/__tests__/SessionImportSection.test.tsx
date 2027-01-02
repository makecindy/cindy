// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ImportCandidate, ImportJobView } from '../../../../shared/sessionImport';
import { toast } from '@/lib/toast';
import { SessionImportSection } from '../SessionImportSection';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('../SessionShareImportWizard', () => ({ SessionShareImportWizard: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));

afterEach(() => {
  cleanup();
  window.localStorage.removeItem('cindy.sessionImport.dismissedJob');
  vi.unstubAllGlobals();
});

function job(requestId: string, status: ImportJobView['status']): ImportJobView {
  return {
    requestId, status, startedAt: 1, finishedAt: status === 'running' ? null : 2,
    items: [{
      key: 'gemini:example', title: requestId, source: 'gemini', step: null, messagesWritten: 0,
      status: status === 'done' ? 'failed' : status, mode: null, harness: null, issue: null, sessionId: null,
    }],
  };
}

async function showSection(status: () => Promise<ImportJobView | null>, candidates: (force: boolean) => ImportCandidate[] = () => []) {
  let progress!: (view: ImportJobView) => void;
  const off = vi.fn();
  const start = vi.fn(async () => {
    progress(job('retry', 'cancelled'));
    progress(job('other', 'done'));
    return job('retry', 'running');
  });
  vi.stubGlobal('electronAPI', { localDb: { sessionImport: {
    status, start, scan: async ({ force }: { force: boolean }) => ({ candidates: candidates(force), sources: [], sourceErrors: [],
      hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 } }),
    onProgress(cb: typeof progress) { progress = cb; return off; },
  } } });
  const view = render(<MemoryRouter><SessionImportSection /></MemoryRouter>);
  await act(async () => {});
  return { progress, start, off, view };
}

it('shows unconfirmed and missing folders separately and selects a slow project only after rescan confirms it', async () => {
  const project = (id: string, missingDir: boolean | null): ImportCandidate => ({
    key: 'claude:' + id, source: 'claude', id, title: 'Task ' + id, cwd: id, groupKey: id, groupName: id, groupPath: id,
    dialogue: false, updatedAt: 1, archived: false, sizeBytes: 0, missingDir, hidden: null, unsupportedVersion: null,
  });
  await showSection(async () => null, force => [
    project('share', force ? false : null), project('gone', true), project('local', false),
  ]);
  const selectExisting = () => fireEvent.click(screen.getByText('settings.sessionImport.quickSelectExistingDir'));
  const checked = () => screen.getAllByRole<HTMLInputElement>('checkbox', { name: 'settings.sessionImport.selectGroup' })
    .map(input => input.checked);
  expect(screen.getByTitle('share').textContent).toContain('settings.sessionImport.directoryUnconfirmed');
  expect(screen.getByTitle('gone').textContent).toContain('settings.sessionImport.missingDir');
  selectExisting();
  expect(checked()).toEqual([false, false, true]);
  await act(async () => { fireEvent.click(screen.getByLabelText('settings.sessionImport.rescan')); });
  expect(screen.getByTitle('share').textContent).toBe('share');
  selectExisting();
  expect(checked()).toEqual([true, false, true]);
});

it('keeps the matching early terminal event on retry and ignores late running and unrelated jobs', async () => {
  const { progress, start, off, view } = await showSection(async () => job('first', 'running'));
  expect(screen.getByRole('progressbar')).toBeTruthy();
  act(() => progress(job('first', 'done')));
  await act(async () => { fireEvent.click(screen.getByText('settings.sessionImport.result.retry')); });
  expect(start).toHaveBeenCalledWith(['gemini:example']);
  act(() => {
    progress(job('first', 'done'));
    progress(job('retry', 'running'));
  });
  expect(screen.getByText('settings.sessionImport.result.stoppedTitle')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByText('settings.sessionImport.result.done')); });
  act(() => progress(job('retry', 'running')));
  expect(screen.queryByRole('progressbar')).toBeNull();
  view.unmount();
  expect(off).toHaveBeenCalledOnce();
});

it.each([true, false])('relocates with a scoped picker only in Host client mode (%s)', async hostClientMode => {
  const view: ImportJobView = {
    requestId: 'relocate', status: 'done', startedAt: 1, finishedAt: 2,
    items: [{
      key: 'gemini:example', title: 'Relocate', source: 'gemini', step: null, messagesWritten: 0,
      status: 'action', mode: null, harness: null, issue: 'directory-unconfirmed', sessionId: 'session-1',
    }],
  };
  const relocate = vi.fn(async () => ({ ok: true as const }));
  const showOpenDirectory = vi.fn(async () => ({ success: true, path: '/picked/folder' }));
  vi.stubGlobal('electronAPI', {
    hostClientMode, dialog: { showOpenDirectory },
    showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: '/local/folder' })),
    localDb: { sessionImport: {
      status: async () => view, start: vi.fn(), relocate,
      scan: async () => ({ candidates: [], sources: [], sourceErrors: [],
        hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 } }),
      onProgress: () => vi.fn(),
    } },
  });
  render(<MemoryRouter><SessionImportSection /></MemoryRouter>);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByText('settings.sessionImport.result.chooseFolder')); });
  if (hostClientMode) expect(showOpenDirectory).toHaveBeenCalledWith({ writableGrantScope: 'session-1' });
  else expect(showOpenDirectory).not.toHaveBeenCalled();
  expect(relocate).toHaveBeenCalledWith('session-1', hostClientMode ? '/picked/folder' : '/local/folder');
});

it('shows the relocate failure when the folder picker fails', async () => {
  const view: ImportJobView = {
    requestId: 'relocate', status: 'done', startedAt: 1, finishedAt: 2,
    items: [{
      key: 'gemini:example', title: 'Relocate', source: 'gemini', step: null, messagesWritten: 0,
      status: 'action', mode: null, harness: null, issue: 'directory-unconfirmed', sessionId: 'session-1',
    }],
  };
  const relocate = vi.fn(async () => ({ ok: true as const }));
  const showOpenDirectory = vi.fn(async () => { throw new Error('picker failed'); });
  vi.stubGlobal('electronAPI', {
    hostClientMode: true, dialog: { showOpenDirectory },
    localDb: { sessionImport: {
      status: async () => view, start: vi.fn(), relocate,
      scan: async () => ({ candidates: [], sources: [], sourceErrors: [],
        hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 } }),
      onProgress: () => vi.fn(),
    } },
  });
  vi.mocked(toast.error).mockClear();
  render(<MemoryRouter><SessionImportSection /></MemoryRouter>);
  await act(async () => {});
  await act(async () => { fireEvent.click(screen.getByText('settings.sessionImport.result.chooseFolder')); });
  expect(showOpenDirectory).toHaveBeenCalledWith({ writableGrantScope: 'session-1' });
  expect(relocate).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith('settings.sessionImport.result.relocateFailed');
});

it('keeps the result when progress overtakes the running status snapshot on re-entry', async () => {
  const snapshot = Promise.withResolvers<ImportJobView>();
  const { progress } = await showSection(() => snapshot.promise);
  act(() => progress(job('first', 'done')));
  await act(async () => snapshot.resolve(job('first', 'running')));
  expect(screen.getByText('settings.sessionImport.result.retry')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('keeps the retried job when the previous result is dismissed while starting', async () => {
  const startGate = Promise.withResolvers<ImportJobView>();
  let progress!: (view: ImportJobView) => void;
  const start = vi.fn(() => startGate.promise);
  vi.stubGlobal('electronAPI', { localDb: { sessionImport: {
    status: async () => job('first', 'done'),
    start,
    scan: async () => ({ candidates: [], sources: [], sourceErrors: [],
      hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 } }),
    onProgress(cb: typeof progress) { progress = cb; return vi.fn(); },
  } } });
  render(<MemoryRouter><SessionImportSection /></MemoryRouter>);
  await act(async () => {});
  act(() => { fireEvent.click(screen.getByText('settings.sessionImport.result.retry')); });
  expect(start).toHaveBeenCalledWith(['gemini:example']);
  await act(async () => { fireEvent.click(screen.getByText('settings.sessionImport.result.done')); });
  await act(async () => { startGate.resolve(job('retry', 'running')); });
  expect(screen.getByRole('progressbar')).toBeTruthy();
  act(() => progress(job('retry', 'done')));
  expect(screen.getByText('settings.sessionImport.result.retry')).toBeTruthy();
});

it('restores the latest result when an older background import reports progress during re-entry', async () => {
  const snapshot = Promise.withResolvers<ImportJobView>();
  const { progress } = await showSection(() => snapshot.promise);
  const running = { ...job('latest', 'running'), startedAt: 2 };
  const completed = { ...job('latest', 'done'), startedAt: 2, finishedAt: 3 };
  completed.items = completed.items.map(item => ({ ...item, status: 'action', sessionId: 'imported', issue: 'missing-dir' }));
  act(() => {
    progress(job('background', 'running'));
    progress(completed);
  });
  await act(async () => snapshot.resolve(running));
  act(() => progress(job('background', 'running')));
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByText('settings.sessionImport.result.chooseFolder')).toBeTruthy();
  expect(screen.getByText('settings.sessionImport.result.done')).toBeTruthy();
});
