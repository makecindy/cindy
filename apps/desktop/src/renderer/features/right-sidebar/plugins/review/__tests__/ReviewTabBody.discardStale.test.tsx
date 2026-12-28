// @vitest-environment jsdom

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { readDiffs } from '../../../../../../main/git-review/diffReader';
import { runGit } from '../../../../../../main/git-review/gitRunner';
import { readReviewData } from '../../../../../../main/git-review/readCore';
import { createReviewWriteCommands, parseTargets } from '../../../../../../main/git-review/reviewWriteCommandsCore';
import { readStatus } from '../../../../../../main/git-review/statusReader';
import type { GitReviewDeps, ReviewScope } from '../../../../../../main/git-review/types';
import type { TabKindBodyProps } from '../../../types';
import { ReviewTabBody } from '../ReviewTabBody';
import type { ReviewState } from '../index';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (!options) return key;
      const parts = Object.entries(options)
        .filter(([, value]) => value !== undefined)
        .map(([k, v]) => `${k}=${String(v)}`);
      return parts.length > 0 ? `${key} ${parts.join(' ')}` : key;
    },
  }),
}));

class StubResizeObserver {
  private callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element) {
    this.callback([{ target } as ResizeObserverEntry], {} as ResizeObserver);
  }
  unobserve() {}
  disconnect() {}
}

const WAIT_FOR_TIMEOUT_MS = process.platform === 'win32' ? 15_000 : 4_000;

function waitForReview<T>(callback: () => T | Promise<T>): Promise<T> {
  return waitFor(callback, { timeout: WAIT_FOR_TIMEOUT_MS });
}

let tempRoots: string[] = [];
let inFlightBackendOps = new Set<Promise<unknown>>();
let originalOffsetHeight: PropertyDescriptor | undefined;
let originalGetBoundingClientRect: typeof Element.prototype.getBoundingClientRect;
let originalElectronAPI: unknown;

function trackBackendOp<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(
    () => {},
    () => {},
  );
  inFlightBackendOps.add(settled);
  void settled.finally(() => {
    inFlightBackendOps.delete(settled);
  });
  return promise;
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  await runGit(['init', '-q', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
  return dir;
}

async function commitAll(repoRoot: string, message: string): Promise<void> {
  await runGit(['add', '-A'], { cwd: repoRoot });
  await runGit(['commit', '--no-gpg-sign', '-q', '-m', message], { cwd: repoRoot });
}

function makeScope(sessionId: string, repoRoot: string): ReviewScope {
  return {
    sessionId,
    workdir: repoRoot,
    worktreePath: null,
    workingDir: repoRoot,
    repoRoot,
    branch: 'main',
    headOid: null,
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
}

function wireRealGitReviewBackend(getRepoRoot: () => string) {
  const deps: GitReviewDeps = {
    resolveScope: async (sessionId) => makeScope(sessionId, getRepoRoot()),
    readStatus,
    readDiffs,
  };
  const writeCommands = createReviewWriteCommands(deps);
  const gitReview = {
    get: (params: { sessionId: string; ignoreWhitespace?: boolean }) =>
      trackBackendOp(
        readReviewData(params.sessionId, { ignoreWhitespace: params.ignoreWhitespace === true }, deps),
      ),
    commits: (params: { sessionId: string }) =>
      trackBackendOp(
        Promise.resolve({
          scope: makeScope(params.sessionId, getRepoRoot()),
          baseRef: null,
          baseOid: null,
          headOid: null,
          commits: [],
          warning: null,
        }),
      ),
    discardFile: (payload: unknown) => {
      const parsed = parseTargets(payload) as ReturnType<typeof parseTargets> & {
        expectedRepoRoot?: string | null;
        ignoreWhitespace?: boolean;
      };
      return trackBackendOp(
        (writeCommands.runReviewFileStageOperation as (
          sessionId: string,
          action: 'discard',
          targets: typeof parsed.targets,
          overrideDeps?: GitReviewDeps,
          options?: { expectedRepoRoot?: string | null; ignoreWhitespace?: boolean },
        ) => ReturnType<typeof writeCommands.runReviewFileStageOperation>)(
          parsed.sessionId,
          'discard',
          parsed.targets.slice(0, 1),
          deps,
          { expectedRepoRoot: parsed.expectedRepoRoot, ignoreWhitespace: parsed.ignoreWhitespace },
        ),
      );
    },
    discardAll: (payload: unknown) => {
      const parsed = parseTargets(payload) as ReturnType<typeof parseTargets> & {
        expectedRepoRoot?: string | null;
        ignoreWhitespace?: boolean;
      };
      return trackBackendOp(
        (writeCommands.runReviewFileStageOperation as (
          sessionId: string,
          action: 'discard',
          targets: typeof parsed.targets,
          overrideDeps?: GitReviewDeps,
          options?: { expectedRepoRoot?: string | null; ignoreWhitespace?: boolean },
        ) => ReturnType<typeof writeCommands.runReviewFileStageOperation>)(
          parsed.sessionId,
          'discard',
          parsed.targets,
          deps,
          { expectedRepoRoot: parsed.expectedRepoRoot, ignoreWhitespace: parsed.ignoreWhitespace },
        ),
      );
    },
    stageFile: vi.fn(),
    stageAll: vi.fn(),
    unstageFile: vi.fn(),
    unstageAll: vi.fn(),
    stageHunk: vi.fn(),
    unstageHunk: vi.fn(),
    discardHunk: vi.fn(),
    commit: vi.fn(),
    push: vi.fn(),
    openFile: vi.fn(),
    fileDiff: vi.fn(),
    imagePreview: vi.fn(),
    markdownPreview: vi.fn(),
    summary: vi.fn(),
    commitDiff: vi.fn(),
    branchDiff: vi.fn(),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: process.platform,
    hostClientMode: false,
    gitReview,
    maker: {
      onTurnChangeSetUpdated: () => () => {},
      listTurnChangeSets: vi.fn().mockResolvedValue([]),
      getTurnChangeSet: vi.fn().mockResolvedValue(null),
    },
    deviceLink: {
      onRemotePush: () => () => {},
    },
    fileBrowser: {
      stat: vi.fn().mockResolvedValue({ exists: false }),
    },
  };
  return gitReview;
}

function makeProps(sessionId: string, workdir: string): TabKindBodyProps<ReviewState> {
  return {
    state: {
      descriptor: { kind: 'unstaged' },
      messageSnapshot: null,
      jumpTarget: null,
      diffsExpanded: true,
      diffViewMode: 'unified',
      fileTreeVisible: false,
      wordWrap: false,
      wordDiff: false,
      hideWhitespace: false,
      richMarkdownPreview: true,
      branchBaseRef: null,
    },
    ctx: {
      tabId: `review:${sessionId}`,
      sessionId,
      workdir,
      deviceLinkDeviceId: null,
      remoteHostId: null,
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: vi.fn(() => () => {}),
    },
    active: true,
    shellVisible: true,
  };
}

function renderReviewTab(sessionId: string, workdir: string) {
  return render(
    createElement(
      ConfirmDialogProvider,
      null,
      createElement(ReviewTabBody, makeProps(sessionId, workdir)),
    ),
  );
}

beforeEach(() => {
  tempRoots = [];
  inFlightBackendOps = new Set();
  originalElectronAPI = (window as unknown as { electronAPI?: unknown }).electronAPI;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = StubResizeObserver;
  (window as unknown as { ResizeObserver: unknown }).ResizeObserver = StubResizeObserver;

  originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.getAttribute('data-virtualized-file-list') !== null) return 800;
      if (this.querySelector('[data-review-file-id]')) return 240;
      return 120;
    },
  });

  originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 600,
      bottom: 800,
      width: 600,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect;
  };
});

afterEach(async () => {
  cleanup();
  while (inFlightBackendOps.size > 0) {
    await Promise.allSettled(Array.from(inFlightBackendOps));
  }
  if (originalOffsetHeight) {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
  }
  Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  (window as unknown as { electronAPI?: unknown }).electronAPI = originalElectronAPI;
  for (const dir of tempRoots) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  tempRoots = [];
});

describe('ReviewTabBody whole-file and batch discard staleness protection', () => {
  it('refuses to discard a tracked file when external edits arrive before confirmation', async () => {
    const repo = await createTempRepo('review-discard-tracked-');
    await fs.writeFile(path.join(repo, 'a.txt'), 'base\n');
    await commitAll(repo, 'init');
    await fs.writeFile(path.join(repo, 'a.txt'), 'base\nseen change\n');

    wireRealGitReviewBackend(() => repo);
    renderReviewTab('session-tracked-stale', repo);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    await fs.writeFile(path.join(repo, 'a.txt'), 'base\nseen change\nunseen external edit\n');

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText(/rightSidebar\.review\.staleDiff/)).toBeTruthy();
    });
    expect(await fs.readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('base\nseen change\nunseen external edit\n');
  });

  it('refuses to delete an untracked file when external edits arrive before confirmation', async () => {
    const repo = await createTempRepo('review-discard-untracked-');
    await fs.writeFile(path.join(repo, 'seed.txt'), 'seed\n');
    await commitAll(repo, 'init');
    await fs.writeFile(path.join(repo, 'fresh.txt'), 'seen draft\n');

    wireRealGitReviewBackend(() => repo);
    renderReviewTab('session-untracked-stale', repo);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    await fs.writeFile(path.join(repo, 'fresh.txt'), 'seen draft\nnew important lines\n');

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText(/rightSidebar\.review\.staleDiff/)).toBeTruthy();
    });
    expect(await fs.readFile(path.join(repo, 'fresh.txt'), 'utf8')).toBe('seen draft\nnew important lines\n');
  });

  it('reverts only unchanged files on discard-all and keeps externally modified files with partial failure notice', async () => {
    const repo = await createTempRepo('review-discard-all-partial-');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a-base\n');
    await fs.writeFile(path.join(repo, 'b.txt'), 'b-base\n');
    await commitAll(repo, 'init');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a-seen\n');
    await fs.writeFile(path.join(repo, 'b.txt'), 'b-seen\n');

    wireRealGitReviewBackend(() => repo);
    renderReviewTab('session-discard-all-partial', repo);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discardAll' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discardAll' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    await fs.writeFile(path.join(repo, 'a.txt'), 'a-seen\na-unseen\n');

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(
        screen.getByText(/rightSidebar\.review\.actions\.partialFailure succeeded=1 failed=1/),
      ).toBeTruthy();
    });
    expect(await fs.readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('a-seen\na-unseen\n');
    expect(await fs.readFile(path.join(repo, 'b.txt'), 'utf8')).toBe('b-base\n');
  });

  it('blocks discarding binary files modified externally even when file size is unchanged', async () => {
    const repo = await createTempRepo('review-discard-binary-');
    const originalBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    const seenBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x04]);
    const unseenBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x05]);
    await fs.writeFile(path.join(repo, 'logo.bin'), originalBytes);
    await commitAll(repo, 'init binary');
    await fs.writeFile(path.join(repo, 'logo.bin'), seenBytes);

    wireRealGitReviewBackend(() => repo);
    renderReviewTab('session-binary-stale', repo);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    await fs.writeFile(path.join(repo, 'logo.bin'), unseenBytes);

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText(/rightSidebar\.review\.staleDiff/)).toBeTruthy();
    });
    expect(Buffer.compare(await fs.readFile(path.join(repo, 'logo.bin')), unseenBytes)).toBe(0);
  });

  it('blocks discarding large-text files modified externally even when file size is unchanged', async () => {
    const repo = await createTempRepo('review-discard-large-text-');
    const filler = 'x'.repeat(4_650_000);
    await fs.writeFile(path.join(repo, 'big.txt'), `${filler}A\n`);
    await commitAll(repo, 'init large text');
    await fs.writeFile(path.join(repo, 'big.txt'), `${filler}B\n`);

    wireRealGitReviewBackend(() => repo);
    renderReviewTab('session-large-text-stale', repo);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    await fs.writeFile(path.join(repo, 'big.txt'), `${filler}C\n`);

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText(/rightSidebar\.review\.staleDiff/)).toBeTruthy();
    });
    const content = await fs.readFile(path.join(repo, 'big.txt'), 'utf8');
    expect(content.endsWith('C\n')).toBe(true);
  });

  it('aborts in renderer without calling discardFile when workdir changes while confirm dialog is open', async () => {
    const repoA = await createTempRepo('review-discard-ui-repo-a-');
    const repoB = await createTempRepo('review-discard-ui-repo-b-');
    await fs.writeFile(path.join(repoA, 'shared.txt'), 'repoA-base\n');
    await commitAll(repoA, 'init A');
    await fs.writeFile(path.join(repoA, 'shared.txt'), 'repoA-dirty\n');

    await fs.writeFile(path.join(repoB, 'shared.txt'), 'repoB-base\n');
    await commitAll(repoB, 'init B');
    await fs.writeFile(path.join(repoB, 'shared.txt'), 'repoB-dirty\n');

    let activeRepo = repoA;
    const gitReview = wireRealGitReviewBackend(() => activeRepo);
    const discardFileSpy = vi.spyOn(gitReview, 'discardFile');

    const { rerender } = renderReviewTab('session-ui-repo-switch', repoA);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    activeRepo = repoB;
    rerender(
      createElement(
        ConfirmDialogProvider,
        null,
        createElement(ReviewTabBody, makeProps('session-ui-repo-switch', repoB)),
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText(/rightSidebar\.review\.staleDiff/)).toBeTruthy();
    });
    expect(discardFileSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(repoA, 'shared.txt'), 'utf8')).toBe('repoA-dirty\n');
    expect(await fs.readFile(path.join(repoB, 'shared.txt'), 'utf8')).toBe('repoB-dirty\n');
  });

  it('touches neither repository when the session repo changes while the confirm dialog is open', async () => {
    const repoA = await createTempRepo('review-discard-repo-a-');
    const repoB = await createTempRepo('review-discard-repo-b-');
    await fs.writeFile(path.join(repoA, 'shared.txt'), 'repoA-base\n');
    await commitAll(repoA, 'init A');
    await fs.writeFile(path.join(repoA, 'shared.txt'), 'repoA-dirty\n');

    await fs.writeFile(path.join(repoB, 'shared.txt'), 'repoB-base\n');
    await commitAll(repoB, 'init B');
    await fs.writeFile(path.join(repoB, 'shared.txt'), 'repoB-dirty\n');

    let activeRepo = repoA;
    wireRealGitReviewBackend(() => activeRepo);
    renderReviewTab('session-repo-switch', repoA);

    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discard' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });

    activeRepo = repoB;

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText(/rightSidebar\.review\.staleDiff/)).toBeTruthy();
    });
    expect(await fs.readFile(path.join(repoA, 'shared.txt'), 'utf8')).toBe('repoA-dirty\n');
    expect(await fs.readFile(path.join(repoB, 'shared.txt'), 'utf8')).toBe('repoB-dirty\n');
  });

  it('discards unchanged single files and batches normally as a control', async () => {
    const repo = await createTempRepo('review-discard-control-');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a-base\n');
    await fs.writeFile(path.join(repo, 'b.txt'), 'b-base\n');
    await fs.writeFile(path.join(repo, 'c.txt'), 'c-base\n');
    await commitAll(repo, 'init');
    await fs.writeFile(path.join(repo, 'a.txt'), 'a-dirty\n');
    await fs.writeFile(path.join(repo, 'b.txt'), 'b-dirty\n');
    await fs.writeFile(path.join(repo, 'c.txt'), 'c-dirty\n');

    wireRealGitReviewBackend(() => repo);
    renderReviewTab('session-control', repo);

    await waitForReview(() => {
      expect(screen.getAllByRole('button', { name: 'rightSidebar.review.actions.discard' }).length).toBe(3);
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'rightSidebar.review.actions.discard' })[0]);
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getAllByRole('button', { name: 'rightSidebar.review.actions.discard' }).length).toBe(2);
      const discardAllButton = screen.getByRole<HTMLButtonElement>('button', {
        name: 'rightSidebar.review.actions.discardAll',
      });
      expect(discardAllButton.disabled).toBe(false);
    });
    expect(await fs.readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('a-base\n');

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.actions.discardAll' }));
    await waitForReview(() => {
      expect(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));

    await waitForReview(() => {
      expect(screen.getByText('rightSidebar.review.emptyTitle')).toBeTruthy();
    });
    expect(await fs.readFile(path.join(repo, 'b.txt'), 'utf8')).toBe('b-base\n');
    expect(await fs.readFile(path.join(repo, 'c.txt'), 'utf8')).toBe('c-base\n');
  });
});
