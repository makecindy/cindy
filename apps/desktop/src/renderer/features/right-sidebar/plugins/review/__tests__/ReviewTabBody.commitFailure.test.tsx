// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/state/newMakerDraft', () => ({ resetDraftWorkspaceTargets: vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  clearDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import type { ReviewCommitListData, ReviewData, ReviewScope, ReviewStatus } from '@/lib/gitReview.types';
import { parseGitDiffs } from '../../../../../../main/git-review/diffParser';
import type { ReviewState } from '..';
import { ReviewTabBody } from '../ReviewTabBody';

function buildReviewData(sessionId: string): ReviewData {
  const patch = [
    'diff --git a/src/cart.ts b/src/cart.ts',
    '--- a/src/cart.ts',
    '+++ b/src/cart.ts',
    '@@ -1 +1 @@',
    '-export const total = 0;',
    '+export const total = sum(items);',
    '',
  ].join('\n');
  const staged = parseGitDiffs(patch, { source: 'staged' });
  const scope: ReviewScope = {
    vcs: 'git',
    sessionId,
    workdir: '/fixture',
    worktreePath: null,
    workingDir: '/fixture',
    repoRoot: '/fixture',
    branch: 'main',
    headOid: '1111111111111111111111111111111111111111',
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
  const status: ReviewStatus = {
    scope,
    files: [],
    stagedCount: 1,
    unstagedCount: 0,
    untrackedCount: 0,
    unmergedCount: 0,
    inProgress: [],
    writeDisabledReasons: [],
    dirty: true,
  };
  return {
    scope,
    status,
    diffs: { staged, unstaged: [] },
    summary: {
      sessionId,
      disabledReason: null,
      disabledMessage: null,
      totalFiles: 1,
      stagedFiles: 1,
      unstagedFiles: 0,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: true,
    },
  };
}

function buildCommitsData(sessionId: string): ReviewCommitListData {
  return {
    scope: buildReviewData(sessionId).scope,
    baseRef: null,
    baseOid: null,
    headOid: '1111111111111111111111111111111111111111',
    commits: [],
    warning: null,
  };
}

const REVIEW_STATE: ReviewState = {
  descriptor: { kind: 'staged' },
  messageSnapshot: null,
  jumpTarget: null,
  diffsExpanded: false,
  diffViewMode: 'unified',
  fileTreeVisible: false,
  wordWrap: false,
  wordDiff: false,
  hideWhitespace: false,
  richMarkdownPreview: false,
  branchBaseRef: null,
};

function renderReview(sessionId: string) {
  return render(
    <ConfirmDialogProvider>
      <ReviewTabBody
        state={REVIEW_STATE}
        ctx={{
          tabId: 'review',
          sessionId,
          workdir: '/fixture',
          remoteHostId: null,
          deviceLinkDeviceId: null,
          patchState: vi.fn(),
          onVisibilityChange: vi.fn(),
          setCloseInterceptor: () => vi.fn(),
        }}
      />
    </ConfirmDialogProvider>,
  );
}

async function triggerCommit() {
  const trigger = await screen.findByRole('button', { name: 'rightSidebar.review.topAction.label' });
  await waitFor(() => expect(trigger.getAttribute('aria-disabled')).toBe('false'));
  fireEvent.click(trigger);
  const textarea = await screen.findByPlaceholderText('rightSidebar.review.commit.placeholder');
  fireEvent.change(textarea, { target: { value: 'feat: update cart' } });
  const submitItems = await screen.findAllByRole('menuitem', { name: /rightSidebar\.review\.commit\.submit/ });
  fireEvent.click(submitItems[0]!);
}

function stubElectronApi(commit: () => Promise<unknown>) {
  vi.stubGlobal('electronAPI', {
    gitReview: {
      get: async ({ sessionId }: { sessionId: string }) => buildReviewData(sessionId),
      commits: async ({ sessionId }: { sessionId: string }) => buildCommitsData(sessionId),
      commit,
    },
    maker: {
      onTurnChangeSetUpdated: () => () => {},
      listTurnChangeSets: async () => [],
      getTurnChangeSets: async () => [],
    },
  });
}

describe('ReviewTabBody commit failure handoff isolation', () => {
  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-a', 1);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    clearDraft('session-a');
    clearDraft('session-b');
    setDataOwnerGeneration('owner-b', 2);
    clearDraft('session-a');
    clearDraft('session-b');
    dataOwnerTesting.reset();
    vi.unstubAllGlobals();
  });

  it('fills the same session draft and preserves existing text and attachments', async () => {
    const attachment: AttachedFile = {
      id: 'att-1',
      name: 'notes.txt',
      path: '/fixture/notes.txt',
      ext: '.txt',
      size: 12,
      category: 'text',
      mimeType: 'text/plain',
    };
    saveDraft('session-a', {
      text: plainTextToTiptapDoc('existing draft'),
      attachments: [attachment],
    });
    stubElectronApi(async () => {
      throw new Error('[COMMIT_FAILED] lint error in cart.ts');
    });

    renderReview('session-a');
    await triggerCommit();

    const askButton = await screen.findByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' });
    fireEvent.click(askButton);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    });
    const draft = getDraft('session-a');
    expect(JSON.stringify(draft?.text)).toContain('existing draft');
    expect(JSON.stringify(draft?.text)).toContain('lint error in cart.ts');
    expect(draft?.attachments).toEqual([attachment]);
    expect(getDraft('session-b')).toBeUndefined();
  });

  it('drops an in-flight commit failure when switching to another session before it rejects', async () => {
    let rejectCommit!: (err: Error) => void;
    const commit = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectCommit = reject;
        }),
    );
    stubElectronApi(commit);

    const view = renderReview('session-a');
    await triggerCommit();
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-b',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );

    await act(async () => {
      rejectCommit(new Error('[COMMIT_FAILED] session-a hook failed'));
      await Promise.resolve();
    });

    expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    expect(screen.queryByText('rightSidebar.review.commit.failedTitle')).toBeNull();
    expect(getDraft('session-b')).toBeUndefined();
  });

  it('clears the commit failure notice and button when switching sessions or accounts', async () => {
    stubElectronApi(async () => {
      throw new Error('[COMMIT_FAILED] session-a hook failed');
    });

    const view = renderReview('session-a');
    await triggerCommit();
    await screen.findByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' });

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-b',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    });
    expect(getDraft('session-b')).toBeUndefined();

    view.rerender(
      <ConfirmDialogProvider>
        <ReviewTabBody
          state={REVIEW_STATE}
          ctx={{
            tabId: 'review',
            sessionId: 'session-a',
            workdir: '/fixture',
            remoteHostId: null,
            deviceLinkDeviceId: null,
            patchState: vi.fn(),
            onVisibilityChange: vi.fn(),
            setCloseInterceptor: () => vi.fn(),
          }}
        />
      </ConfirmDialogProvider>,
    );
    await triggerCommit();
    await screen.findByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' });

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    });
    expect(getDraft('session-a')).toBeUndefined();
  });

  it('drops an in-flight commit failure when switching accounts before it rejects', async () => {
    let rejectCommit!: (err: Error) => void;
    const commit = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectCommit = reject;
        }),
    );
    stubElectronApi(commit);

    renderReview('session-a');
    await triggerCommit();
    await waitFor(() => expect(commit).toHaveBeenCalledOnce());

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
    });

    await act(async () => {
      rejectCommit(new Error('[COMMIT_FAILED] owner-a hook failed'));
      await Promise.resolve();
    });

    expect(screen.queryByRole('button', { name: 'rightSidebar.review.commit.askAgentFix' })).toBeNull();
    expect(screen.queryByText('rightSidebar.review.commit.failedTitle')).toBeNull();
    expect(getDraft('session-a')).toBeUndefined();
  });
});
