// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff } from '@/lib/gitReview.types';

const state = vi.hoisted(() => ({
  params: new URLSearchParams('file=a.ts'),
  setParams: vi.fn(),
  contentRelPath: undefined as string | null | undefined,
  tabsBarProps: null as Record<string, unknown> | null,
  diffViewProps: null as Record<string, unknown> | null,
  fileBodyMounts: 0,
  shortcuts: [] as Array<{ id: string; handler: (event: KeyboardEvent) => boolean; enabled: boolean }>,
  diffState: { data: null as unknown, loading: false, error: null as string | null, errorCode: null as string | null },
  useReviewFileDiff: vi.fn(),
  storeAddTab: vi.fn(),
  saveSelectedFile: vi.fn(),
  emptySessions: [] as never[],
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ sessionId: 'file-task' }),
  useSearchParams: () => [state.params, state.setParams],
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({
    sessions: [{ id: 'file-task', title: 'file-task', status: 'active', workingDir: '/synthetic-project', workspaceKind: 'project' }],
    patchLocal: vi.fn(),
    refreshSessions: vi.fn(),
    createSession: vi.fn(),
  }),
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { refreshInBackground: vi.fn() } }));
vi.mock('@/lib/sessionService', () => ({ setStatus: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map(), closeSessionQuery: vi.fn(), purgeSession: vi.fn() },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), confirmThree: vi.fn() }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/features/scheduler/lib/archiveScheduleWarning', () => ({
  ArchiveScheduleStateError: class extends Error {},
  archiveWithBoundSchedules: vi.fn(),
  loadActiveBoundSchedules: vi.fn(),
}));
vi.mock('@/hooks/useAgentIslandSettings', () => ({ isAgentIslandSupported: () => false }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: { subscribe: () => () => {}, getVisibleMergedRemoteSessions: () => state.emptySessions },
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({ CCAgentSessionView: () => null }));
vi.mock('@/features/cc-agent/CindyMakeSessionGate', () => ({
  CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/cc-agent/OrcaSplitView', () => ({ OrcaSplitView: () => null }));
vi.mock('@/components/interaction-portal', () => ({ InteractionPromptSlot: () => null }));
vi.mock('../hooks/useFileContent', () => ({
  useFileContent: (_workdir: string, relPath: string | null) => {
    state.contentRelPath = relPath;
    return { content: null, setLocal: vi.fn() };
  },
}));
vi.mock('../hooks/useChatRailResize', () => ({ useChatRailResize: () => ({ width: 400 }) }));
vi.mock('../hooks/useChatRailCollapsed', () => ({ useChatRailCollapsed: () => ({ collapsed: false }) }));
vi.mock('../hooks/useConfirmSwitchAwayIfDirty', () => ({ useConfirmSwitchAwayIfDirty: () => vi.fn() }));
vi.mock('../FileBodyView', () => ({
  FileBodyView: () => {
    state.fileBodyMounts += 1;
    return <div data-testid="file-body" />;
  },
}));
vi.mock('../FileTabsBar', () => ({
  FileTabsBar: (props: Record<string, unknown>) => {
    state.tabsBarProps = props;
    const trailing = props.pinnedTrailing as ReactNode;
    return (
      <div data-testid="file-tabs-bar">
        {trailing}
        {String(props.pinnedTab ? 'pinned' : 'plain')}
      </div>
    );
  },
}));
vi.mock('../SessionTabsBar', () => ({ SessionTabsBar: () => null }));
vi.mock('../lib/openTabsStore', () => ({ addTab: state.storeAddTab, removeTab: vi.fn() }));
vi.mock('../lib/selectedFileStore', () => ({ saveSelectedFile: state.saveSelectedFile, loadSelectedFile: () => null }));
vi.mock('@/features/right-sidebar/plugins/review/useReviewGitState', () => ({
  useReviewFileDiff: (...args: unknown[]) => {
    state.useReviewFileDiff(...args);
    return state.diffState;
  },
}));
vi.mock('../changes/ChangeDiffView', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../changes/ChangeDiffView')>()),
  ChangeDiffView: (props: Record<string, unknown>) => {
    state.diffViewProps = props;
    return <div data-testid="change-diff-view" />;
  },
}));
vi.mock('../changes/DiffTools', () => ({ DiffTools: () => <div data-testid="diff-tools" /> }));
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut: (id: string, handler: (event: KeyboardEvent) => boolean, options?: { enabled?: boolean }) => {
    state.shortcuts.push({ id, handler, enabled: options?.enabled ?? true });
  },
}));

import { WorkdirBrowseRoute } from '../WorkdirBrowseRoute';

function fileDiff(path: string, patch: Partial<FileDiff> = {}): FileDiff {
  return {
    id: `unstaged:${path}`,
    source: 'unstaged',
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: 2,
    deletions: 1,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [],
    error: null,
    ...patch,
  };
}

function withDiff(diff: FileDiff | null, repoRoot: string | null = '/synthetic-project') {
  state.diffState = {
    data: {
      scope: { sessionId: 'file-task', repoRoot },
      diff,
    },
    loading: false,
    error: null,
    errorCode: null,
  };
}

function lastAppliedParams(): URLSearchParams {
  const updater = state.setParams.mock.calls.at(-1)?.[0] as (prev: URLSearchParams) => URLSearchParams;
  return updater(new URLSearchParams(state.params));
}

const WORKDIR = '/synthetic-project';

beforeEach(() => {
  state.params = new URLSearchParams('file=a.ts');
  state.setParams.mockReset();
  state.contentRelPath = undefined;
  state.tabsBarProps = null;
  state.diffViewProps = null;
  state.fileBodyMounts = 0;
  state.shortcuts = [];
  state.diffState = { data: null, loading: false, error: null, errorCode: null };
  state.useReviewFileDiff.mockClear();
  state.storeAddTab.mockReset();
  state.saveSelectedFile.mockReset();
});

afterEach(() => {
  state.diffState = { data: null, loading: false, error: null, errorCode: null };
  cleanup();
});

describe('WorkdirBrowseRoute changes view', () => {
  it('keeps the plain file body and leaves the diff reader idle outside the changes view', () => {
    state.params = new URLSearchParams('file=a.ts&change=unstaged%3Ab.ts');
    render(<WorkdirBrowseRoute />);
    expect(state.fileBodyMounts).toBe(1);
    expect(screen.queryByTestId('change-diff-view')).toBeNull();
    expect(state.contentRelPath).toBe('a.ts');
    expect(state.useReviewFileDiff).toHaveBeenCalledWith('file-task', null, 0, null, WORKDIR, false);
    expect(state.tabsBarProps).toMatchObject({ activePath: 'a.ts', pinnedTab: null, pinnedTrailing: null });
    expect(screen.getByText('plain')).toBeTruthy();
    expect(screen.queryByTestId('diff-tools')).toBeNull();
  });

  it('swaps the file body for the diff view and stops reading the open file', () => {
    state.params = new URLSearchParams('file=a.ts&view=changes&change=unstaged%3Ab.ts');
    render(<WorkdirBrowseRoute />);
    expect(state.fileBodyMounts).toBe(0);
    expect(screen.getByTestId('change-diff-view')).toBeTruthy();
    expect(state.contentRelPath).toBeNull();
    expect(state.diffViewProps).toMatchObject({
      sessionId: 'file-task',
      deviceId: null,
      workdir: WORKDIR,
      selection: { source: 'unstaged', path: 'b.ts' },
    });
    expect(state.useReviewFileDiff).toHaveBeenCalledWith(
      'file-task',
      { source: 'unstaged', path: 'b.ts' },
      0,
      null,
      WORKDIR,
      true,
    );
    expect(state.tabsBarProps).toMatchObject({ activePath: null });
    expect(screen.getByText('pinned')).toBeTruthy();
  });

  it('labels the pinned tab with the changes title until a diff arrives', () => {
    state.params = new URLSearchParams('file=a.ts&view=changes');
    render(<WorkdirBrowseRoute />);
    expect(state.tabsBarProps?.pinnedTab).toEqual({
      label: 'ccAgent.workdirBrowse.changes.title',
      tooltip: 'ccAgent.workdirBrowse.changes.title',
      statusLetter: null,
      statusLabel: null,
      statusTone: 'neutral',
    });
    expect(state.useReviewFileDiff).toHaveBeenCalledWith('file-task', null, 0, null, WORKDIR, true);
    expect(screen.queryByTestId('diff-tools')).toBeNull();
  });

  it('names the pinned tab after the changed file and shows the diff tools', () => {
    state.params = new URLSearchParams('view=changes&change=staged%3Asrc%2Fapp.ts');
    withDiff(fileDiff('src/app.ts', { source: 'staged', id: 'staged:src/app.ts', oldPath: 'src/old.ts', status: 'renamed' }));
    render(<WorkdirBrowseRoute />);
    expect(state.tabsBarProps?.pinnedTab).toEqual({
      label: 'app.ts',
      tooltip: 'src/old.ts → src/app.ts',
      statusLetter: 'R',
      statusLabel: 'ccAgent.workdirBrowse.changes.status.renamed',
      statusTone: 'neutral',
    });
    expect(screen.getByTestId('diff-tools')).toBeTruthy();
  });

  it('hides the tools when the selected file no longer has a diff', () => {
    state.params = new URLSearchParams('view=changes&change=unstaged%3Ab.ts');
    withDiff(null);
    render(<WorkdirBrowseRoute />);
    expect(screen.queryByTestId('diff-tools')).toBeNull();
    expect(state.tabsBarProps?.pinnedTab).toMatchObject({ label: 'ccAgent.workdirBrowse.changes.title' });
  });

  it('keeps the pinned tab on the changes title until the selected file owns the loaded diff', () => {
    state.params = new URLSearchParams('view=changes&change=unstaged%3Ab.ts');
    withDiff(fileDiff('a.ts'));
    state.diffState.loading = true;
    const view = render(<WorkdirBrowseRoute />);
    expect(state.tabsBarProps?.pinnedTab).toMatchObject({ label: 'ccAgent.workdirBrowse.changes.title', statusLetter: null });
    expect(screen.queryByTestId('diff-tools')).toBeNull();
    state.diffState = { ...state.diffState, loading: false, error: 'boom', errorCode: 'GIT_FAILED' };
    view.rerender(<WorkdirBrowseRoute />);
    expect(state.tabsBarProps?.pinnedTab).toMatchObject({ label: 'ccAgent.workdirBrowse.changes.title' });
    expect(screen.queryByTestId('diff-tools')).toBeNull();
    withDiff(fileDiff('b.ts'));
    view.rerender(<WorkdirBrowseRoute />);
    expect(state.tabsBarProps?.pinnedTab).toMatchObject({ label: 'b.ts', statusLetter: 'M' });
    expect(screen.getByTestId('diff-tools')).toBeTruthy();
  });

  it('keeps the project search shortcut registered while the file body is swapped out', () => {
    state.params = new URLSearchParams('view=changes&change=unstaged%3Ab.ts');
    render(<WorkdirBrowseRoute />);
    const registered = state.shortcuts.filter((entry) => entry.id === 'search-in-project');
    expect(registered).toHaveLength(1);
    expect(registered[0]?.enabled).toBe(true);
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    expect(registered[0]?.handler(new KeyboardEvent('keydown'))).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'workdir-open-project-search' }));
    dispatch.mockRestore();
  });

  it('leaves the project search shortcut to the file body outside the changes view', () => {
    state.params = new URLSearchParams('file=a.ts');
    render(<WorkdirBrowseRoute />);
    const registered = state.shortcuts.filter((entry) => entry.id === 'search-in-project');
    expect(registered).toHaveLength(1);
    expect(registered[0]?.enabled).toBe(false);
  });

  it('closing the pinned tab returns to the previously open file', () => {
    state.params = new URLSearchParams('file=a.ts&view=changes&change=unstaged%3Ab.ts');
    render(<WorkdirBrowseRoute />);
    act(() => {
      (state.tabsBarProps!.onClosePinnedTab as () => void)();
    });
    expect(lastAppliedParams().toString()).toBe('file=a.ts');
  });

  it('opening the changed file leaves the changes view and opens it as a tab', async () => {
    state.params = new URLSearchParams('view=changes&change=unstaged%3Asrc%2Fb.ts');
    withDiff(fileDiff('src/b.ts'));
    render(<WorkdirBrowseRoute />);
    await act(async () => {
      (state.diffViewProps!.onOpenFile as (relPath: string) => void)('src/b.ts');
    });
    expect(lastAppliedParams().toString()).toBe('file=src%2Fb.ts');
    expect(state.saveSelectedFile).toHaveBeenCalledWith(WORKDIR, 'src/b.ts');
    expect(state.storeAddTab).toHaveBeenCalledWith(WORKDIR, 'src/b.ts');
  });
});
