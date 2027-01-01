import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { parseGitDiff } from '../../../src/main/git-review/diffParser';
import { ReviewTabBody } from '../../../src/renderer/features/right-sidebar/plugins/review/ReviewTabBody';
import type { ReviewState } from '../../../src/renderer/features/right-sidebar/plugins/review';
import type { ReviewData, ReviewReposResult } from '../../../src/renderer/lib/gitReview.types';

const apiDiff = parseGitDiff(
  [
    '@@ -14,5 +14,7 @@ export function retrySchedule(attempt: number) {',
    '   const baseDelayMs = 250;',
    '-  return baseDelayMs * attempt;',
    '+  const cappedAttempt = Math.min(attempt, 6);',
    '+  return baseDelayMs * 2 ** cappedAttempt;',
    ' }',
  ].join('\n'),
  {
    source: 'unstaged',
    pathHint: 'src/retrySchedule.ts',
    unifiedOnly: true,
  },
);

const webDiff = parseGitDiff(
  [
    '@@ -8,4 +8,5 @@ export function formatStatus(count: number) {',
    '-  return `${count} items`;',
    '+  if (count === 0) return "Clean";',
    '+  return `${count} changed`;',
    ' }',
  ].join('\n'),
  {
    source: 'unstaged',
    pathHint: 'src/statusBadge.ts',
    unifiedOnly: true,
  },
);

function makeReviewData(repoRoot: string, branch: string, diff: typeof apiDiff): ReviewData {
  return {
    scope: {
      sessionId: 'fixture-multi-repo',
      workdir: repoRoot,
      worktreePath: null,
      workingDir: '/workspace/demo-suite',
      repoRoot,
      branch,
      headOid: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      isDetached: false,
      isUnborn: false,
      source: 'workingDir',
      vcs: 'git',
      aheadBehind: { ahead: 1, behind: 0, upstream: `origin/${branch}`, stale: false },
      disabledReason: null,
      disabledMessage: null,
      resolutionChain: [],
    },
    status: {
      scope: {
        sessionId: 'fixture-multi-repo',
        workdir: repoRoot,
        worktreePath: null,
        workingDir: '/workspace/demo-suite',
        repoRoot,
        branch,
        headOid: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        isDetached: false,
        isUnborn: false,
        source: 'workingDir',
        vcs: 'git',
        aheadBehind: { ahead: 1, behind: 0, upstream: `origin/${branch}`, stale: false },
        disabledReason: null,
        disabledMessage: null,
        resolutionChain: [],
      },
      files: [
        {
          path: diff.path,
          oldPath: null,
          indexStatus: null,
          worktreeStatus: 'modified',
          isUntracked: false,
          isUnmerged: false,
          isSubmodule: false,
          sources: ['unstaged'],
          rawXY: ' M',
        },
      ],
      stagedCount: 0,
      unstagedCount: 1,
      untrackedCount: 0,
      unmergedCount: 0,
      inProgress: [],
      writeDisabledReasons: [],
      dirty: true,
    },
    diffs: { staged: [], unstaged: [{ ...diff, status: 'modified' }] },
    summary: {
      sessionId: 'fixture-multi-repo',
      disabledReason: null,
      disabledMessage: null,
      totalFiles: 1,
      stagedFiles: 0,
      unstagedFiles: 1,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: true,
    },
  };
}

const DEFAULT_REPOS: ReviewReposResult = {
  eligible: true,
  defaultRepoPath: 'services/billing-api',
  activeAutoRepo: null,
  truncated: false,
  truncatedReason: null,
  repos: [
    { relativePath: 'apps/customer-web', branch: 'main', isDetached: false, changedFiles: 0 },
    { relativePath: 'packages/shared-ui', branch: 'chore/tokens', isDetached: false, changedFiles: 1 },
    { relativePath: 'services/billing-api', branch: 'feat/invoice-retry', isDetached: false, changedFiles: 3 },
  ],
};

const EXPANDED_REPOS: ReviewReposResult = {
  eligible: true,
  defaultRepoPath: 'services/billing-api',
  activeAutoRepo: null,
  truncated: true,
  truncatedReason: 'max-repos',
  repos: [
    { relativePath: 'apps/admin-console', branch: 'main', isDetached: false, changedFiles: 0 },
    { relativePath: 'apps/customer-web', branch: 'feat/checkout-summary', isDetached: false, changedFiles: 4 },
    { relativePath: 'infra/terraform-modules', branch: 'main', isDetached: false, changedFiles: 0 },
    { relativePath: 'packages/design-tokens', branch: 'chore/radius', isDetached: false, changedFiles: 2 },
    { relativePath: 'packages/sdk-client', branch: null, isDetached: true, changedFiles: 1 },
    { relativePath: 'services/auth-gateway', branch: 'fix/token-refresh', isDetached: false, changedFiles: 5 },
    { relativePath: 'services/billing-api', branch: 'feat/invoice-retry', isDetached: false, changedFiles: 3 },
  ],
};

const NARROW_REPOS: ReviewReposResult = {
  eligible: true,
  defaultRepoPath: 'services/customer-billing-reconciliation-worker',
  activeAutoRepo: null,
  truncated: false,
  truncatedReason: null,
  repos: [
    {
      relativePath: 'services/customer-billing-reconciliation-worker',
      branch: 'feat/async-settlement-retry-pipeline',
      isDetached: false,
      changedFiles: 12,
    },
    {
      relativePath: 'apps/merchant-portal-dashboard',
      branch: 'main',
      isDetached: false,
      changedFiles: 0,
    },
  ],
};

const LONG_LIST_REPOS: ReviewReposResult = {
  eligible: true,
  defaultRepoPath: 'services/worker-22',
  activeAutoRepo: null,
  truncated: false,
  truncatedReason: null,
  repos: Array.from({ length: 22 }, (_, index) => {
    const num = String(index + 1).padStart(2, '0');
    return {
      relativePath: `services/worker-${num}`,
      branch: index === 21 ? 'feat/batch-checkpoint' : 'main',
      isDetached: false,
      changedFiles: index % 4,
    };
  }),
};

const SINGLE_REPOS: ReviewReposResult = {
  eligible: false,
  defaultRepoPath: null,
  activeAutoRepo: null,
  truncated: false,
  truncatedReason: null,
  repos: [],
};

function reposForCase(variant: string): ReviewReposResult {
  if (variant === 'dropdown-expanded') return EXPANDED_REPOS;
  if (variant === 'dropdown-long-list') return LONG_LIST_REPOS;
  if (variant === 'narrow-long-path') return NARROW_REPOS;
  if (variant === 'single-repo') return SINGLE_REPOS;
  return DEFAULT_REPOS;
}

function Fixture({ variant }: { variant: string }) {
  const [state, setState] = useState<ReviewState>({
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
  });
  return (
    <main className="flex h-screen flex-col">
      <ReviewTabBody
        state={state}
        ctx={{
          tabId: 'review',
          sessionId: `fixture-${variant}`,
          workdir: '/workspace/demo-suite',
          remoteHostId: null,
          deviceLinkDeviceId: null,
          patchState: (patch) =>
            setState((current) => ({ ...current, ...(patch as Partial<ReviewState>) })),
          onVisibilityChange: () => {},
          setCloseInterceptor: () => () => {},
        }}
      />
    </main>
  );
}

let activeVariant = 'default';

void mountPage({
  host: {
    hostClientMode: false,
    maker: {
      onTurnChangeSetUpdated: () => () => {},
      onTurnEnd: () => () => {},
      onTurnStart: () => () => {},
      onSessionEvent: () => () => {},
      getTurnChangeSets: async () => [],
      getSession: async () => null,
    },
    gitReview: {
      repos: async () => reposForCase(activeVariant),
      get: async (params: { repoPath?: string | null }) => {
        if (params?.repoPath === 'apps/customer-web') {
          return makeReviewData('/workspace/demo-suite/apps/customer-web', 'feat/checkout-summary', webDiff);
        }
        if (activeVariant === 'narrow-long-path') {
          return makeReviewData(
            '/workspace/demo-suite/services/customer-billing-reconciliation-worker',
            'feat/async-settlement-retry-pipeline',
            apiDiff,
          );
        }
        return makeReviewData(
          activeVariant === 'single-repo' ? '/workspace/demo-app' : '/workspace/demo-suite/services/billing-api',
          activeVariant === 'single-repo' ? 'main' : 'feat/invoice-retry',
          apiDiff,
        );
      },
      commits: async () => ({
        scope: makeReviewData('/workspace/demo-suite/services/billing-api', 'feat/invoice-retry', apiDiff).scope,
        baseRef: 'main',
        baseOid: '0000000000000000000000000000000000000000',
        headOid: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        commits: [],
        warning: null,
      }),
    },
  },
  render: (ctx) => {
    activeVariant = ctx.case;
    return <Fixture variant={ctx.case} />;
  },
});
