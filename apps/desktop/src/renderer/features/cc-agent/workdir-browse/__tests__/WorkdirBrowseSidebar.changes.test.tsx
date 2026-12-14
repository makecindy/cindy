// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement, RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  params: new URLSearchParams('file=a.ts'),
  setParams: vi.fn(),
  confirmSwitchAway: vi.fn(),
  panelProps: null as Record<string, unknown> | null,
  toggleProps: null as Record<string, unknown> | null,
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useSearchParams: () => [state.params, state.setParams],
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/useFileBrowserPreference', () => ({
  useFileBrowserPreference: () => ({ showIgnoredDirs: false }),
}));
vi.mock('@/lib/fileBrowserTransport', () => ({ fileBrowserApiFor: () => ({}) }));
vi.mock('../hooks/useFileTree', () => ({
  useFileTree: () => ({
    entries: new Map(),
    expanded: new Set(),
    showIgnoredDirsSupported: true,
    collapseAll: vi.fn(),
    refresh: vi.fn(),
    toggleFolder: vi.fn(),
  }),
}));
vi.mock('../hooks/useProjectFileList', () => ({
  useProjectFileList: () => ({ files: [], refresh: vi.fn(), truncated: false, isLoading: false, error: null }),
}));
vi.mock('../hooks/useRevealFileInTree', () => ({ useRevealFileInTree: () => vi.fn() }));
vi.mock('../hooks/useConfirmSwitchAwayIfDirty', () => ({
  useConfirmSwitchAwayIfDirty: () => state.confirmSwitchAway,
}));
vi.mock('../search/hooks/useProjectSearch', () => ({
  useProjectSearch: () => ({ results: [], totalMatches: 0, totalFiles: 0, status: 'idle', errorMessage: null, errorCode: null }),
}));
vi.mock('../search/SearchPanel', () => ({ SearchPanel: () => <div data-testid="search-panel" /> }));
vi.mock('../FileTreeView', () => ({ FileTreeView: () => <div data-testid="file-tree" /> }));
vi.mock('../changes/ChangesPanel', () => ({
  ChangesPanel: (props: Record<string, unknown>) => {
    state.panelProps = props;
    return <div data-testid="changes-panel" />;
  },
}));
vi.mock('../changes/ChangesToggleButton', () => ({
  ChangesToggleButton: (props: Record<string, unknown>) => {
    state.toggleProps = props;
    return (
      <button
        type="button"
        ref={props.buttonRef as RefObject<HTMLButtonElement | null> | undefined}
        onClick={props.onToggle as () => void}
      >
        ccAgent.workdirBrowse.changes.toggle
      </button>
    );
  },
}));

import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

function renderSidebar() {
  return render(
    <WorkdirBrowseSidebar
      sessionId="session-1"
      workdir="/synthetic-project"
      remoteHostId="host-1"
      deviceId={null}
      displayName="synthetic-project"
      projectKey="project-1"
      switchProjects={[]}
    />,
  );
}

function lastAppliedParams(): URLSearchParams {
  const updater = state.setParams.mock.calls.at(-1)?.[0] as (prev: URLSearchParams) => URLSearchParams;
  return updater(new URLSearchParams(state.params));
}

const EXIT = 'ccAgent.workdirBrowse.changes.exit';
const SEARCH = 'ccAgent.workdirBrowse.searchPanel.searchFiles';
const EXIT_SEARCH = 'ccAgent.workdirBrowse.searchPanel.exit';
const TOGGLE = 'ccAgent.workdirBrowse.changes.toggle';

beforeEach(() => {
  state.params = new URLSearchParams('file=a.ts');
  state.setParams.mockReset();
  state.confirmSwitchAway.mockReset();
  state.panelProps = null;
  state.toggleProps = null;
});

afterEach(cleanup);

describe('WorkdirBrowseSidebar changes wiring', () => {
  it('offers the changes toggle for the browsed session while the tree is shown', () => {
    renderSidebar();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.toggle')).toBeTruthy();
    expect(state.toggleProps).toMatchObject({ sessionId: 'session-1', deviceId: null });
    expect(screen.queryByTestId('changes-panel')).toBeNull();
    expect(screen.getByTestId('file-tree')).toBeTruthy();
    expect(screen.getByRole('button', { name: SEARCH })).toBeTruthy();
    expect(screen.queryByRole('button', { name: EXIT })).toBeNull();
  });

  it('refuses to enter the changes view while an unsaved file is being kept', async () => {
    state.confirmSwitchAway.mockResolvedValue(false);
    renderSidebar();
    await clickToggle();
    expect(state.confirmSwitchAway).toHaveBeenCalledWith('a.ts', null);
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it('enters the changes view after the unsaved-file check and keeps the open file', async () => {
    state.confirmSwitchAway.mockResolvedValue(true);
    renderSidebar();
    await clickToggle();
    expect(state.confirmSwitchAway).toHaveBeenCalledWith('a.ts', null);
    const next = lastAppliedParams();
    expect(next.toString()).toBe('file=a.ts&view=changes');
    expect(state.params.toString()).toBe('file=a.ts');
  });

  it('swaps the tree for the changes list and the header actions for an exit button', () => {
    state.params = new URLSearchParams('file=a.ts&view=changes&change=unstaged%3Ab.ts');
    renderSidebar();
    expect(state.panelProps).toMatchObject({
      sessionId: 'session-1',
      deviceId: null,
      workdir: '/synthetic-project',
      selection: { source: 'unstaged', path: 'b.ts' },
    });
    expect(screen.getByText('ccAgent.workdirBrowse.changes.title')).toBeTruthy();
    expect(screen.getByRole('button', { name: EXIT })).toBeTruthy();
    expect(screen.queryByRole('button', { name: SEARCH })).toBeNull();
    expect(screen.queryByText('ccAgent.workdirBrowse.changes.toggle')).toBeNull();
    const treeFilter = screen.getAllByRole('textbox')[0]!;
    expect(treeFilter.closest('.hidden')).not.toBeNull();
    expect(screen.getByTestId('changes-panel').closest('.hidden')).toBeNull();
    expect(screen.getByTestId('search-panel').closest('.hidden')).not.toBeNull();
  });

  it('lets project search cover the changes view and returns to it with the selection intact', async () => {
    state.params = new URLSearchParams('file=a.ts&view=changes&change=staged%3Ac.ts');
    renderSidebar();
    await act(async () => {
      window.dispatchEvent(new Event('workdir-open-project-search'));
    });
    expect(screen.getByTestId('search-panel').closest('.hidden')).toBeNull();
    expect(screen.getByTestId('changes-panel').closest('.hidden')).not.toBeNull();
    expect(screen.queryByRole('button', { name: EXIT })).toBeNull();
    expect(screen.queryByRole('button', { name: SEARCH })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: EXIT_SEARCH }));
    expect(screen.getByTestId('search-panel').closest('.hidden')).not.toBeNull();
    expect(screen.getByTestId('changes-panel').closest('.hidden')).toBeNull();
    expect(screen.getByRole('button', { name: EXIT })).toBeTruthy();
    expect(state.panelProps).toMatchObject({ selection: { source: 'staged', path: 'c.ts' } });
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it('hands the keyboard focus back to the changes toggle after leaving the changes view', () => {
    const view = renderChangesView();
    const exit = screen.getByRole('button', { name: EXIT });
    exit.focus();
    expect(document.activeElement).toBe(exit);
    fireEvent.click(exit);
    expect(screen.getByText(TOGGLE)).toBe(document.activeElement);
  });

  it('leaves the focus where it is when something else took it on the way out', () => {
    const view = renderChangesView();
    const elsewhere = document.createElement('button');
    document.body.appendChild(elsewhere);
    view.onParamsApplied(() => elsewhere.focus());
    fireEvent.click(screen.getByRole('button', { name: EXIT }));
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });
});

function renderChangesView() {
  state.params = new URLSearchParams('file=a.ts&view=changes');
  const view = renderSidebar();
  const applied = { onParamsApplied: () => {} };
  state.setParams.mockImplementation((updater: (prev: URLSearchParams) => URLSearchParams) => {
    state.params = updater(new URLSearchParams(state.params));
    view.rerender(
      <WorkdirBrowseSidebar
        sessionId="session-1"
        workdir="/synthetic-project"
        remoteHostId="host-1"
        deviceId={null}
        displayName="synthetic-project"
        projectKey="project-1"
        switchProjects={[]}
      />,
    );
    applied.onParamsApplied();
  });
  return { onParamsApplied: (fn: () => void) => { applied.onParamsApplied = fn; } };
}

async function clickToggle(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByText('ccAgent.workdirBrowse.changes.toggle'));
  });
}
