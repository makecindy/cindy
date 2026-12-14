// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { useEffect, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff, ReviewFileDiffData, ReviewScope } from '@/lib/gitReview.types';
import type { ChangeSelection } from '../changesParams';

const mocks = vi.hoisted(() => ({
  imagePreview: vi.fn(),
  apiFor: vi.fn(),
  diffProps: [] as Array<Record<string, unknown>>,
  diffMounts: 0,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { message?: string }) =>
      options?.message === undefined ? key : `${key}:${options.message}`,
  }),
}));
vi.mock('@/lib/gitReviewTransport', () => ({
  gitReviewApiFor: (deviceId: string | null) => {
    mocks.apiFor(deviceId);
    return { imagePreview: mocks.imagePreview };
  },
  isReviewRemoteOversizeError: (err: unknown) =>
    err instanceof Error && err.message.includes('GIT_REVIEW_REMOTE_OVERSIZE'),
}));
vi.mock('@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff', () => ({
  PlainUnifiedDiff: (props: Record<string, unknown>) => {
    useEffect(() => {
      mocks.diffMounts += 1;
    }, []);
    mocks.diffProps.push(props);
    const diff = props.diff as FileDiff;
    return (
      <div data-testid="plain-diff" data-diff-id={diff.id} data-view-mode={String(props.viewMode)} data-word-wrap={String(props.wordWrap)} data-fill={props.fill ? 'true' : 'false'} />
    );
  },
}));

import { ChangeDiffView, type ChangeDiffState } from '../ChangeDiffView';
import { _resetChangesViewPrefsForTests } from '../changesViewPrefs';

const scope: ReviewScope = {
  sessionId: 's1',
  workdir: '/repo',
  worktreePath: null,
  workingDir: '/repo',
  repoRoot: '/repo',
  branch: 'main',
  headOid: null,
  isDetached: false,
  isUnborn: false,
  source: 'worktree',
  aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: true },
  disabledReason: null,
  disabledMessage: null,
  resolutionChain: [],
};

function diff(path: string, patch: Partial<FileDiff> = {}): FileDiff {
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

function loaded(d: FileDiff, repoRoot: string | null = '/repo'): ChangeDiffState {
  const data: ReviewFileDiffData = { scope: repoRoot === null ? { ...scope, repoRoot: null } : { ...scope, repoRoot }, diff: d };
  return { data, loading: false, error: null, errorCode: null };
}

const IDLE: ChangeDiffState = { data: null, loading: false, error: null, errorCode: null };
const SELECTION = { source: 'unstaged' as const, path: 'src/app.ts' };
const LOGO = { source: 'unstaged' as const, path: 'logo.png' };

function renderView(
  state: ChangeDiffState,
  selection: ChangeSelection | null = SELECTION,
  workdir = '/repo',
  deviceId: string | null = null,
) {
  const onOpenFile = vi.fn();
  const view = render(
    <ChangeDiffView
      sessionId="s1"
      deviceId={deviceId}
      workdir={workdir}
      selection={selection}
      state={state}
      onOpenFile={onOpenFile}
    />,
  );
  return { onOpenFile, ...view };
}

beforeEach(() => {
  localStorage.clear();
  _resetChangesViewPrefsForTests();
  mocks.diffProps.length = 0;
  mocks.diffMounts = 0;
  mocks.imagePreview.mockReset();
  mocks.apiFor.mockClear();
});

afterEach(cleanup);

describe('ChangeDiffView states', () => {
  it('asks for a file while nothing is selected', () => {
    renderView(IDLE, null);
    expect(screen.getByRole('status').textContent).toContain('ccAgent.workdirBrowse.changes.selectFile');
    expect(screen.queryByTestId('plain-diff')).toBeNull();
  });

  it('reads the diff quietly before the first render', () => {
    renderView({ ...IDLE, loading: true });
    expect(screen.getByRole('status').textContent).toContain('ccAgent.workdirBrowse.changes.diffLoading');
  });

  it('ignores a cached diff that belongs to another selection', () => {
    renderView({ ...loaded(diff('src/app.ts')), loading: true }, { source: 'unstaged', path: 'src/other.ts' });
    expect(screen.getByRole('status').textContent).toContain('ccAgent.workdirBrowse.changes.diffLoading');
    expect(mocks.diffMounts).toBe(0);
    cleanup();
    renderView({ ...loaded(diff('src/app.ts')), error: 'boom' }, { source: 'staged', path: 'src/app.ts' });
    expect(screen.getByRole('alert').textContent).toContain('ccAgent.workdirBrowse.changes.diffError');
    expect(mocks.diffMounts).toBe(0);
    cleanup();
    renderView({ ...loaded(diff('src/app.ts', { oldPath: 'src/old.ts', status: 'renamed' })), loading: true }, SELECTION);
    expect(mocks.diffMounts).toBe(1);
  });

  it('shows a raw failure with its message', () => {
    renderView({ ...IDLE, error: 'git exploded' });
    expect(screen.getByRole('alert').textContent).toBe('ccAgent.workdirBrowse.changes.diffError:git exploded');
  });

  it('localizes SSH connection failures instead of the raw error', () => {
    renderView({ ...IDLE, error: 'host key unknown', errorCode: 'SSH_HOST_UNVERIFIED' });
    expect(screen.getByRole('alert').textContent).toBe(
      'ccAgent.workdirBrowse.changes.diffError:rightSidebar.review.sshError.SSH_HOST_UNVERIFIED',
    );
    expect(screen.queryByText(/host key unknown/)).toBeNull();
  });

  it('explains that the selected file no longer differs', () => {
    renderView({ ...IDLE, data: { scope, diff: null } });
    expect(screen.getByRole('status').textContent).toContain('ccAgent.workdirBrowse.changes.diffGone');
  });
});

describe('ChangeDiffView diff body', () => {
  it('renders side by side with word wrap and the two column headings by default', () => {
    renderView(loaded(diff('src/app.ts')));
    const body = screen.getByTestId('plain-diff');
    expect(body.getAttribute('data-view-mode')).toBe('split');
    expect(body.getAttribute('data-word-wrap')).toBe('true');
    expect(body.getAttribute('data-fill')).toBe('true');
    expect(screen.getByText('ccAgent.workdirBrowse.changes.sideOriginal')).toBeTruthy();
    expect(screen.getByText('ccAgent.workdirBrowse.changes.sideModified')).toBeTruthy();
  });

  it('honors the saved layout and wrap preferences', () => {
    localStorage.setItem(
      'cc-agent.workdirBrowse.changesView.v1',
      JSON.stringify({ viewMode: 'unified', wordWrap: false }),
    );
    renderView(loaded(diff('src/app.ts')));
    const body = screen.getByTestId('plain-diff');
    expect(body.getAttribute('data-view-mode')).toBe('unified');
    expect(body.getAttribute('data-word-wrap')).toBe('false');
    expect(screen.queryByText('ccAgent.workdirBrowse.changes.sideOriginal')).toBeNull();
  });

  it('starts a fresh scroll position whenever another file is selected', () => {
    const { rerender } = renderView(loaded(diff('src/app.ts')));
    expect(mocks.diffMounts).toBe(1);
    rerender(
      <ChangeDiffView
        sessionId="s1"
        deviceId={null}
        workdir="/repo"
        selection={{ source: 'unstaged', path: 'other.ts' }}
        state={loaded(diff('other.ts'))}
        onOpenFile={vi.fn()}
      />,
    );
    expect(mocks.diffMounts).toBe(2);
    expect(screen.getByTestId('plain-diff').getAttribute('data-diff-id')).toBe('unstaged:other.ts');
  });

  it('offers to open the working-tree file relative to the browsed folder', () => {
    const { onOpenFile } = renderView(
      loaded(diff('packages/app.ts'), '/repo'),
      { source: 'unstaged', path: 'packages/app.ts' },
      '/repo/packages',
    );
    const onOpenFileProp = mocks.diffProps.at(-1)?.onOpenFile as undefined | (() => void);
    expect(onOpenFileProp).toBeTypeOf('function');
    onOpenFileProp!();
    expect(onOpenFile).toHaveBeenCalledWith('app.ts');
  });

  it('does not offer to open deleted files or files outside the browsed folder', () => {
    renderView(loaded(diff('src/app.ts', { status: 'deleted' })));
    expect(mocks.diffProps.at(-1)?.onOpenFile).toBeUndefined();
    renderView(loaded(diff('packages/app.ts'), '/repo'), { source: 'unstaged', path: 'packages/app.ts' }, '/repo/apps');
    expect(mocks.diffProps.at(-1)?.onOpenFile).toBeUndefined();
  });

  it('loads image previews through the local review API with the full diff', async () => {
    mocks.imagePreview.mockResolvedValue({ diffId: 'x', old: null, new: null, maxBytes: 1 });
    renderView(loaded(diff('logo.png', { isBinary: true })), LOGO);
    const loadImagePreview = mocks.diffProps.at(-1)?.loadImagePreview as (d: FileDiff) => Promise<unknown>;
    const target = diff('logo.png', { isBinary: true, hunks: [{ index: 0 }] as never });
    await loadImagePreview(target);
    expect(mocks.apiFor).toHaveBeenCalledWith(null);
    expect(mocks.imagePreview).toHaveBeenCalledWith({
      sessionId: 's1',
      diff: target,
      commitOid: null,
      branchBaseRef: null,
    });
  });

  it('trims the diff before sending it to another device', async () => {
    mocks.imagePreview.mockResolvedValue({ diffId: 'x', old: null, new: null, maxBytes: 1 });
    renderView(loaded(diff('logo.png', { isBinary: true })), LOGO, '/repo', 'device-9');
    const loadImagePreview = mocks.diffProps.at(-1)?.loadImagePreview as (d: FileDiff) => Promise<unknown>;
    await loadImagePreview(diff('logo.png', { isBinary: true, hunks: [{ index: 0 }] as never, rawPatch: '@@' }));
    const payload = mocks.imagePreview.mock.calls.at(-1)?.[0] as { diff: Record<string, unknown> };
    expect(payload.diff).toEqual({
      source: 'unstaged',
      id: 'unstaged:logo.png',
      path: 'logo.png',
      oldPath: null,
      index: { oldOid: null, newOid: null },
      kind: 'text',
      size: 10,
      status: 'modified',
      isTooLarge: false,
      isBinary: true,
    });
  });

  it('turns an oversize remote payload into the readable notice', async () => {
    mocks.imagePreview.mockRejectedValue(new Error('GIT_REVIEW_REMOTE_OVERSIZE: too big'));
    renderView(loaded(diff('logo.png', { isBinary: true })), LOGO, '/repo', 'device-9');
    const loadImagePreview = mocks.diffProps.at(-1)?.loadImagePreview as (d: FileDiff) => Promise<unknown>;
    await expect(loadImagePreview(diff('logo.png'))).rejects.toThrow('rightSidebar.review.remote.oversizeDesc');
  });
});

describe('ChangeDiffView element contract', () => {
  it('keeps the column headings aligned with the diff gutters', () => {
    const { container } = renderView(loaded(diff('src/app.ts')));
    const cells = Array.from(container.querySelectorAll('.grid.grid-cols-2 > div'));
    expect(cells.map((node) => node.className)).toEqual([
      'flex min-w-0 items-center pl-14 pr-3 border-r border-[var(--border-default)]',
      'flex min-w-0 items-center pl-14 pr-3 ',
    ]);
    expect(cells.map((node) => Array.from(node.children).map((child) => child.className))).toEqual([
      ['w-5 shrink-0', 'truncate'],
      ['w-5 shrink-0', 'truncate'],
    ]);
  });
});
