// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff, FileStatus, ReviewData } from '@/lib/gitReview.types';

const hooks = vi.hoisted(() => ({
  gitState: {
    data: null as unknown,
    loading: false,
    error: null as string | null,
    errorCode: null as string | null,
    refresh: vi.fn(),
    setData: vi.fn(),
  },
  useReviewGitState: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      key.includes('.weird.') ? (options?.defaultValue ?? key) : key,
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/features/right-sidebar/plugins/review/useReviewGitState', () => ({
  useReviewGitState: (sessionId: string, ignoreWhitespace: boolean, deviceId: string | null, workdir: string, enabled: boolean) => {
    hooks.useReviewGitState(sessionId, ignoreWhitespace, deviceId, workdir, enabled);
    return hooks.gitState;
  },
}));

import { ChangesPanel } from '../ChangesPanel';

function diff(source: 'staged' | 'unstaged', path: string, patch: Partial<FileDiff> = {}): FileDiff {
  return {
    id: `${source}:${path}`,
    source,
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: 1,
    deletions: 0,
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

function reviewData(diffs: ReviewData['diffs'], files: FileStatus[] = []): ReviewData {
  const scope = {
    sessionId: 's1',
    workdir: '/repo',
    worktreePath: null,
    workingDir: '/repo',
    repoRoot: '/repo',
    branch: 'main',
    headOid: null,
    isDetached: false,
    isUnborn: false,
    source: 'worktree' as const,
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
  return {
    scope,
    status: {
      scope,
      files,
      stagedCount: diffs.staged.length,
      unstagedCount: diffs.unstaged.length,
      untrackedCount: 0,
      unmergedCount: 0,
      inProgress: [],
      writeDisabledReasons: [],
      dirty: true,
    },
    diffs,
    summary: {
      sessionId: 's1',
      disabledReason: null,
      disabledMessage: null,
      totalFiles: diffs.staged.length + diffs.unstaged.length,
      stagedFiles: diffs.staged.length,
      unstagedFiles: diffs.unstaged.length,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: true,
    },
  };
}

const STANDARD_DIFFS = {
  staged: [diff('staged', 'src/staged.ts')],
  unstaged: [
    diff('unstaged', 'src/app.ts', { additions: 3, deletions: 1 }),
    diff('unstaged', 'docs/notes.md', { status: 'untracked' }),
    diff('unstaged', 'old/name.ts', { path: 'new/name.ts', oldPath: 'old/name.ts', status: 'renamed' }),
    diff('unstaged', 'gone.ts', { status: 'deleted', deletions: 12 }),
  ],
  capped: { staged: null, unstaged: null },
};

function tree(): HTMLElement {
  return screen.getByRole('tree');
}

function rows(): HTMLElement[] {
  return Array.from(tree().querySelectorAll<HTMLElement>('[data-change-key]'));
}

function headers(): HTMLElement[] {
  return Array.from(tree().querySelectorAll<HTMLElement>('[aria-level="1"]'));
}

function activeNode(): HTMLElement | null {
  return document.getElementById(tree().getAttribute('aria-activedescendant') ?? '');
}

function StatefulPanel({ initial }: { initial: Selection | null }) {
  const [selection, setSelection] = useState<Selection | null>(initial);
  return <ChangesPanel sessionId="s1" deviceId={null} workdir="/repo" selection={selection} onSelect={setSelection} />;
}

type Selection = { source: 'staged' | 'unstaged'; path: string };

function renderPanel(selection: Selection | null = null, deviceId: string | null = null) {
  const onSelect = vi.fn();
  const view = render(
    <ChangesPanel
      sessionId="s1"
      deviceId={deviceId}
      workdir="/repo"
      selection={selection}
      onSelect={onSelect}
    />,
  );
  return { onSelect, ...view };
}

beforeEach(() => {
  hooks.gitState = { data: null, loading: false, error: null, errorCode: null, refresh: vi.fn(), setData: vi.fn() };
  hooks.useReviewGitState.mockClear();
});

afterEach(cleanup);

describe('ChangesPanel states', () => {
  it('shows a reading notice until the first snapshot lands', () => {
    hooks.gitState.loading = true;
    renderPanel();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.loading')).toBeTruthy();
    expect(screen.queryByRole('tree')).toBeNull();
  });

  it('holds the spinner back for the first 300ms of a read', async () => {
    vi.useFakeTimers();
    try {
      hooks.gitState.loading = true;
      const { container } = renderPanel();
      const spinner = () => container.querySelector('.animate-spinner');
      expect(spinner()).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(299));
      expect(spinner()).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(spinner()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('explains why git is unavailable with the localized reason', () => {
    const data = reviewData({ staged: [], unstaged: [], capped: { staged: null, unstaged: null } });
    data.scope = { ...data.scope, disabledReason: 'non-git', disabledMessage: 'Session not found' };
    hooks.gitState.data = data;
    renderPanel();
    expect(screen.getByText('rightSidebar.review.disabled.non-git.title')).toBeTruthy();
    expect(screen.getByText('rightSidebar.review.disabled.non-git.desc')).toBeTruthy();
    expect(screen.queryByText('Session not found')).toBeNull();
  });

  it('falls back to the generic copy for an unknown reason', () => {
    const data = reviewData({ staged: [], unstaged: [], capped: { staged: null, unstaged: null } });
    data.scope = { ...data.scope, disabledReason: 'weird' as never, disabledMessage: null };
    hooks.gitState.data = data;
    renderPanel();
    expect(screen.getByText('rightSidebar.review.disabled.default.title')).toBeTruthy();
  });

  it('shows the empty state when the tree is clean', () => {
    hooks.gitState.data = reviewData({ staged: [], unstaged: [], capped: { staged: null, unstaged: null } });
    renderPanel();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.emptyTitle')).toBeTruthy();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.emptyDesc')).toBeTruthy();
    expect(screen.queryByRole('tree')).toBeNull();
  });

  it('shows the git failure text when there is nothing to keep on screen', () => {
    hooks.gitState.error = 'boom';
    hooks.gitState.errorCode = 'SSH_HOST_UNVERIFIED';
    renderPanel();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.errorTitle')).toBeTruthy();
    expect(screen.getByText('rightSidebar.review.sshError.SSH_HOST_UNVERIFIED')).toBeTruthy();
    expect(screen.queryByText('boom')).toBeNull();
  });

  it('keeps the previous list and flags a failed refresh', () => {
    hooks.gitState.data = reviewData(STANDARD_DIFFS);
    hooks.gitState.error = 'boom';
    hooks.gitState.loading = true;
    renderPanel();
    expect(rows()).toHaveLength(5);
    expect(screen.getByText('ccAgent.workdirBrowse.changes.refreshError')).toBeTruthy();
  });

  it('explains where the task last worked instead of listing another folder', () => {
    const data = reviewData(STANDARD_DIFFS);
    data.scope = {
      ...data.scope,
      workdir: '/opt/toolbox',
      repoRoot: '/opt/toolbox',
      source: 'telemetry',
    };
    if (data.status) data.status.scope = data.scope;
    hooks.gitState.data = data;
    const { onSelect } = renderPanel({ source: 'staged', path: 'src/staged.ts' });
    expect(screen.getByText('ccAgent.workdirBrowse.changes.scopeDriftTitle')).toBeTruthy();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.scopeDriftDesc')).toBeTruthy();
    expect(screen.getByText('/opt/toolbox').className).toContain('font-mono');
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.queryByText('ccAgent.workdirBrowse.changes.emptyTitle')).toBeNull();
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('does not mistake a disabled folder for drift', () => {
    const data = reviewData({ staged: [], unstaged: [], capped: { staged: null, unstaged: null } });
    data.scope = { ...data.scope, source: 'telemetry', workdir: '/repo', disabledReason: 'non-git' };
    hooks.gitState.data = data;
    renderPanel();
    expect(screen.queryByText('ccAgent.workdirBrowse.changes.scopeDriftTitle')).toBeNull();
    expect(screen.getByText('rightSidebar.review.disabled.non-git.title')).toBeTruthy();
  });

  it('reads the session worktree through the shared review hook', () => {
    hooks.gitState.data = reviewData(STANDARD_DIFFS);
    renderPanel(null, 'dev-1');
    expect(hooks.useReviewGitState).toHaveBeenCalledWith('s1', false, 'dev-1', '/repo', true);
  });
});

describe('ChangesPanel list', () => {
  beforeEach(() => {
    hooks.gitState.data = reviewData(STANDARD_DIFFS);
  });

  it('groups working-tree changes before staged ones with counts and status letters', () => {
    renderPanel();
    const [unstaged, staged] = headers();
    expect(unstaged!.textContent).toBe('ccAgent.workdirBrowse.changes.groupChanges4');
    expect(staged!.textContent).toBe('ccAgent.workdirBrowse.changes.groupStaged1');
    const rowNodes = rows();
    expect(rowNodes.map((row) => row.getAttribute('data-change-key'))).toEqual([
      'unstaged:docs/notes.md',
      'unstaged:gone.ts',
      'unstaged:new/name.ts',
      'unstaged:src/app.ts',
      'staged:src/staged.ts',
    ]);
    expect(rowNodes[0]?.textContent).toContain('U');
    expect(rowNodes[1]?.textContent).toContain('D');
    expect(rowNodes[2]?.textContent).toContain('R');
    expect(rowNodes[3]?.textContent).toContain('M');
    expect(rowNodes[0]?.textContent).toContain('docs');
    expect(rowNodes[0]?.textContent).toContain('notes.md');
  });

  it('announces the list as a tree whose rows sit one level under their group', () => {
    renderPanel();
    const items = within(tree()).getAllByRole('treeitem');
    expect(items.map((item) => item.getAttribute('aria-level'))).toEqual(['1', '2', '2', '2', '2', '1', '2']);
    expect(items.map((item) => item.tagName)).toEqual(items.map(() => 'DIV'));
    expect(document.activeElement).not.toBe(tree());
  });

  it('colors each status letter with its semantic tone', () => {
    renderPanel();
    const letterClass = (path: string) => {
      const row = rows().find((item) => item.getAttribute('data-change-key') === path);
      return row?.querySelector('span[aria-hidden]')?.className ?? '';
    };
    expect(letterClass('unstaged:src/app.ts')).toContain('text-[var(--warning-fg)]');
    expect(letterClass('unstaged:docs/notes.md')).toContain('text-[var(--diff-add-fg)]');
    expect(letterClass('unstaged:gone.ts')).toContain('text-[var(--diff-del-fg)]');
    expect(letterClass('unstaged:new/name.ts')).toContain('text-sidebar-muted');
  });

  it('selects a row with its source and path', () => {
    const { onSelect } = renderPanel();
    fireEvent.click(rows()[3]!);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith({ source: 'unstaged', path: 'src/app.ts' });
  });

  it('hands the keyboard focus to the list when a row or a group header is clicked', () => {
    renderPanel();
    fireEvent.click(rows()[3]!);
    expect(document.activeElement).toBe(tree());
    fireEvent.click(headers()[0]!);
    expect(document.activeElement).toBe(tree());
  });

  it('marks the selected row and exposes it as the active descendant', () => {
    renderPanel({ source: 'staged', path: 'src/staged.ts' });
    expect(activeNode()?.getAttribute('data-change-key')).toBe('staged:src/staged.ts');
    expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual([
      'false',
      'false',
      'false',
      'false',
      'true',
    ]);
  });

  it('filters rows by path and reports when nothing matches', () => {
    renderPanel();
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'name' } });
    expect(rows().map((row) => row.getAttribute('data-change-key'))).toEqual(['unstaged:new/name.ts']);
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.filterEmpty')).toBeTruthy();
  });

  it('collapses a group without losing the other one', () => {
    renderPanel();
    const [unstagedHeader, stagedHeader] = headers();
    fireEvent.click(unstagedHeader!);
    expect(unstagedHeader!.getAttribute('aria-expanded')).toBe('false');
    expect(stagedHeader!.getAttribute('aria-expanded')).toBe('true');
    expect(rows().map((row) => row.getAttribute('data-change-key'))).toEqual(['staged:src/staged.ts']);
  });

  it('keeps both group headers reachable once every group is collapsed', () => {
    renderPanel();
    for (const header of headers()) fireEvent.click(header);
    expect(screen.queryByText('ccAgent.workdirBrowse.changes.filterEmpty')).toBeNull();
    expect(rows()).toHaveLength(0);
    expect(headers().map((header) => header.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
    fireEvent.click(headers()[0]!);
    expect(rows()).toHaveLength(4);
  });

  it('moves through headers and rows with the arrow, Home and End keys', () => {
    render(<StatefulPanel initial={null} />);
    const activeKey = () => activeNode()?.getAttribute('data-change-key');
    const isUnstagedHeader = () => activeNode()?.textContent === 'ccAgent.workdirBrowse.changes.groupChanges4';
    fireEvent.keyDown(tree(), { key: 'ArrowDown' });
    expect(isUnstagedHeader()).toBe(true);
    expect(activeKey()).toBeNull();
    fireEvent.keyDown(tree(), { key: 'ArrowDown' });
    expect(activeKey()).toBe('unstaged:docs/notes.md');
    expect(rows()[0]?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tree(), { key: 'ArrowDown' });
    expect(activeKey()).toBe('unstaged:gone.ts');
    fireEvent.keyDown(tree(), { key: 'ArrowUp' });
    expect(activeKey()).toBe('unstaged:docs/notes.md');
    fireEvent.keyDown(tree(), { key: 'End' });
    expect(activeKey()).toBe('staged:src/staged.ts');
    fireEvent.keyDown(tree(), { key: 'ArrowDown' });
    expect(activeKey()).toBe('staged:src/staged.ts');
    fireEvent.keyDown(tree(), { key: 'Home' });
    expect(isUnstagedHeader()).toBe(true);
    expect(rows()[4]?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tree(), { key: 'ArrowUp' });
    expect(isUnstagedHeader()).toBe(true);
  });

  it('collapses and expands groups from the keyboard', () => {
    render(<StatefulPanel initial={null} />);
    fireEvent.keyDown(tree(), { key: 'ArrowDown' });
    fireEvent.keyDown(tree(), { key: 'ArrowDown' });
    fireEvent.keyDown(tree(), { key: 'Enter' });
    expect(rows()).toHaveLength(5);
    fireEvent.keyDown(tree(), { key: 'ArrowLeft' });
    expect(activeNode()?.textContent).toBe('ccAgent.workdirBrowse.changes.groupChanges4');
    fireEvent.keyDown(tree(), { key: 'ArrowLeft' });
    expect(headers()[0]?.getAttribute('aria-expanded')).toBe('false');
    expect(rows().map((row) => row.getAttribute('data-change-key'))).toEqual(['staged:src/staged.ts']);
    fireEvent.keyDown(tree(), { key: ' ' });
    expect(headers()[0]?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(tree(), { key: 'ArrowRight' });
    expect(activeNode()?.getAttribute('data-change-key')).toBe('unstaged:docs/notes.md');
    fireEvent.keyDown(tree(), { key: 'ArrowLeft' });
    fireEvent.keyDown(tree(), { key: 'ArrowLeft' });
    expect(headers()[0]?.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(tree(), { key: 'ArrowRight' });
    expect(headers()[0]?.getAttribute('aria-expanded')).toBe('true');
  });

  it('ignores keys that are not navigation', () => {
    const { onSelect } = renderPanel();
    fireEvent.keyDown(tree(), { key: 'Enter' });
    fireEvent.keyDown(tree(), { key: 'ArrowLeft' });
    fireEvent.keyDown(tree(), { key: 'a' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('drops a selection that disappeared after a refresh, but not while refreshing', () => {
    const { onSelect, rerender } = renderPanel({ source: 'unstaged', path: 'src/app.ts' });
    expect(onSelect).not.toHaveBeenCalled();
    hooks.gitState.loading = true;
    hooks.gitState.data = reviewData({ ...STANDARD_DIFFS, unstaged: [] });
    rerender(
      <ChangesPanel sessionId="s1" deviceId={null} workdir="/repo" selection={{ source: 'unstaged', path: 'src/app.ts' }} onSelect={onSelect} />,
    );
    expect(onSelect).not.toHaveBeenCalled();
    hooks.gitState.loading = false;
    rerender(
      <ChangesPanel sessionId="s1" deviceId={null} workdir="/repo" selection={{ source: 'unstaged', path: 'src/app.ts' }} onSelect={onSelect} />,
    );
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('keeps a selection that survives a refresh', () => {
    const { onSelect, rerender } = renderPanel({ source: 'staged', path: 'src/staged.ts' });
    hooks.gitState.data = reviewData(STANDARD_DIFFS);
    rerender(
      <ChangesPanel sessionId="s1" deviceId={null} workdir="/repo" selection={{ source: 'staged', path: 'src/staged.ts' }} onSelect={onSelect} />,
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('renders long lists through the virtualized path without mounting every row', () => {
    hooks.gitState.data = reviewData({
      staged: [],
      unstaged: Array.from({ length: 150 }, (_, index) => diff('unstaged', `src/file-${String(index).padStart(3, '0')}.ts`)),
      capped: { staged: null, unstaged: null },
    });
    renderPanel();
    expect(within(tree()).queryAllByRole('treeitem').length).toBeLessThan(150);
    expect(tree().firstElementChild?.getAttribute('style')).toContain('height: 4228px');
  });

  it('withholds the active descendant while a virtualized list has no row on screen', () => {
    const unstaged = Array.from({ length: 150 }, (_, index) => diff('unstaged', `src/file-${String(index).padStart(3, '0')}.ts`));
    hooks.gitState.data = reviewData({ staged: [], unstaged, capped: { staged: null, unstaged: null } });
    const first = renderPanel({ source: 'unstaged', path: 'src/file-000.ts' });
    expect(tree().getAttribute('aria-activedescendant')).toBeNull();
    expect(first.onSelect).not.toHaveBeenCalled();
    first.unmount();
    renderPanel({ source: 'unstaged', path: 'src/file-149.ts' });
    expect(tree().getAttribute('aria-activedescendant')).toBeNull();
  });
});
