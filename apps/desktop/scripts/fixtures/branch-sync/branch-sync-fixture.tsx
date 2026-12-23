import { useState } from 'react';
import { ChevronDown, FolderGit2 } from 'lucide-react';
import {
  BranchWorktreeChip,
  type SelectedExistingWorktree,
} from '../../../src/renderer/components/new-chat/WorktreeChipsRow';
import { forbid, mountPage, type UiPageContext } from '../../ui-page/harness';
import type { BranchSyncRequest, BranchSyncStatus } from '../../../src/shared/worktreeBranchSync';
import type { LinkedWorktreeInfo } from '../../../src/shared/worktreeCheckout';
import type { WorkspaceClutterRequest, WorkspaceClutterSummary } from '../../../src/shared/worktreeWorkspaceClutter';

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

const branches = ['main', 'feature/search', 'origin/main'];

const existingWorktreeSample: LinkedWorktreeInfo = {
  branch: 'feat/pay',
  path: '/projects/cindy/.cindy-worktrees/feat-pay',
  managed: true,
  dirtyFiles: 3,
  sessions: [],
};

function Fixture({ ctx }: { ctx: UiPageContext }) {
  const [branch, setBranch] = useState(
    ctx.case === 'existing-worktree' || ctx.case === 'oneoff-worktree' ? 'feat/pay' : 'main',
  );
  const [onDemand, setOnDemand] = useState(true);
  const [checked, setChecked] = useState(
    ctx.case !== 'unchecked' &&
      ctx.case !== 'existing-worktree' &&
      ctx.case !== 'oneoff-worktree',
  );
  const [isOneOff, setIsOneOff] = useState(ctx.case === 'oneoff-worktree');
  const [existingWorktree, setExistingWorktree] = useState<SelectedExistingWorktree | null>(
    ctx.case === 'existing-worktree'
      ? {
          path: existingWorktreeSample.path,
          branch: existingWorktreeSample.branch,
          dirtyFiles: existingWorktreeSample.dirtyFiles,
        }
      : null,
  );
  const [resolvedInfo, setResolvedInfo] = useState<string | null>(null);
  const [cleanupInfo, setCleanupInfo] = useState<string | null>(null);

  return (
    <main className="p-5 pt-10">
      <div className="flex items-center justify-end gap-2">
        {ctx.case !== 'worker' && (
          <button
            type="button"
            className="inline-flex h-[30px] items-center gap-1.5 rounded-full border border-[var(--create-agent-control-border)] bg-[var(--create-agent-control-bg)] px-3 text-12 font-medium leading-[1.167] text-[var(--create-agent-control-text)]"
          >
            <FolderGit2
              size={13}
              strokeWidth={1.8}
              aria-hidden
              className="shrink-0 text-[var(--create-agent-control-icon)]"
            />
            <span>cindy-src</span>
            <ChevronDown
              size={12}
              strokeWidth={2}
              aria-hidden
              className="shrink-0 text-[var(--create-agent-control-icon)]"
            />
          </button>
        )}
        <BranchWorktreeChip
          baseRepo="/projects/cindy"
          branchLabel={branch}
          mainBranch="main"
          deviceId={ctx.case === 'old-host' ? 'old-pc' : undefined}
          remoteDefaultBranch={ctx.case === 'old-host' ? undefined : 'refs/remotes/origin/main'}
          branches={branches}
          branchesLoading={false}
          branchesFailed={false}
          onRetryBranches={() => {}}
          checked={checked}
          onDemand={onDemand}
          onIsolationChange={ctx.case === 'on-demand' ? setOnDemand : undefined}
          recommendOnDemand={ctx.case === 'on-demand'}
          isOneOff={isOneOff}
          existingWorktree={existingWorktree}
          linkedWorktrees={
            ctx.case === 'existing-worktree' ? [existingWorktreeSample] : undefined
          }
          branchSourceSelected
          branchInteractive
          onPick={setBranch}
          onSelectExistingWorktree={(wt) => {
            setExistingWorktree(wt);
            if (!wt) setBranch('main');
          }}
          onCancelOneOff={() => {
            setIsOneOff(false);
            setBranch('main');
          }}
          onPromoteOneOff={() => {
            setIsOneOff(false);
            setChecked(true);
          }}
          onOpenRequested={() => {}}
          onToggle={(next) => {
            setChecked(next);
            if (next) setExistingWorktree(null);
          }}
          compact
          branchOnly={ctx.case === 'worker'}
          onResolveBranchConflict={
            ctx.case === 'diverged-conflict'
              ? (info) => setResolvedInfo(`${info.branch} -> ${info.remote}/${info.remoteBranch}`)
              : undefined
          }
          onOrganizeWorkspace={
            ctx.case.startsWith('cleanup-')
              ? (info) =>
                  setCleanupInfo(
                    `${info.baseRepo}:${info.protectedWorktreePaths.length}:${info.scopes.merged}`,
                  )
              : undefined
          }
        />
      </div>
      {resolvedInfo && (
        <p data-testid="resolved-handoff" className="mt-3 text-12 text-[var(--text-secondary)]">
          {resolvedInfo}
        </p>
      )}
      {cleanupInfo && (
        <p data-testid="cleanup-handoff" className="mt-3 text-12 text-[var(--text-secondary)]">
          {cleanupInfo}
        </p>
      )}
    </main>
  );
}

mountPage({
  host: (ctx) => {
    const read = (req: BranchSyncRequest): BranchSyncStatus => ({
      branch: req.branch,
      remote: 'origin',
      remoteBranch: 'main',
      remoteOnly: req.branch.startsWith('refs/'),
      ahead: ['diverged', 'diverged-rebase', 'diverged-conflict', 'ahead'].includes(ctx.case)
        ? ctx.case === 'diverged-rebase' || ctx.case === 'diverged-conflict'
          ? 2
          : 1
        : 0,
      behind:
        ctx.case === 'ahead' ||
        ctx.case === 'guide' ||
        ctx.case.startsWith('cleanup-') ||
        ctx.case === 'existing-worktree' ||
        ctx.case === 'oneoff-worktree'
          ? 0
          : ['default', 'diverged-rebase', 'diverged-conflict'].includes(ctx.case)
            ? 3
            : 1,
      dirtyFiles:
        ctx.case === 'diverged-rebase' ||
        ctx.case === 'diverged-conflict' ||
        ctx.case === 'guide' ||
        ctx.case.startsWith('cleanup-')
          ? 0
          : ctx.case === 'diverged'
            ? 2
            : ctx.case === 'default'
              ? 3
              : 1,
      checkoutPath: '/projects/cindy',
      ...(ctx.case === 'diverged' || ctx.case === 'conflict' ? { blocked: ctx.case } : {}),
      ...(ctx.case === 'diverged-rebase'
        ? { blocked: 'diverged' as const, divergedConflict: false }
        : {}),
      ...(ctx.case === 'diverged-conflict'
        ? {
            blocked: 'diverged' as const,
            divergedConflict: true,
            divergedConflictFiles: ['src/auth.ts', 'src/sync.ts'],
          }
        : {}),
    });

    const clutterSummary: WorkspaceClutterSummary =
      ctx.case === 'cleanup-urgent' || ctx.case === 'cleanup-retry'
        ? {
            localBranchCount: 24,
            cindyBranchCount: 16,
            worktreeCount: 7,
            idleWorktreeCount: 6,
            activeWorktreeCount: 1,
            failedCleanupCount: 1,
            protectedWorktreePaths: ['/projects/cindy/.cindy-worktrees/live-task'],
            tier: 'urgent',
          }
        : ctx.case === 'cleanup-branches'
          ? {
              localBranchCount: 20,
              cindyBranchCount: 0,
              worktreeCount: 0,
              idleWorktreeCount: 0,
              activeWorktreeCount: 0,
              failedCleanupCount: 0,
              protectedWorktreePaths: [],
              tier: 'urgent',
            }
          : {
              localBranchCount: 4,
              cindyBranchCount: 1,
              worktreeCount: 1,
              idleWorktreeCount: 0,
              activeWorktreeCount: 1,
              failedCleanupCount: 0,
              protectedWorktreePaths: ['/projects/cindy/.cindy-worktrees/live-task'],
              tier: 'healthy',
            };

    return {
      deviceLink: {
        invoke: async () => {
          throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Old host');
        },
      },
      worktreeBranchSyncStatus: async (req: BranchSyncRequest) => read(req),
      worktreeSyncBranch: async (req: BranchSyncRequest) => ({
        status: {
          ...read(req),
          behind: 0,
          blocked: undefined,
          divergedConflict: undefined,
        },
        updated: ctx.case === 'ahead' ? 0 : ctx.case === 'worker' ? 1 : 3,
        ...(req.strategy === 'rebase' ? { syncedMode: 'rebase' as const } : {}),
      }),
      worktreeWorkspaceClutterSummaryV3: async () => clutterSummary,
      ...(ctx.case === 'cleanup-retry' && {
        worktreeCleanupCandidates: forbid('worktreeCleanupCandidates'),
        worktreeCleanupCandidatesV3: async ({ forceRefresh, cacheOnly }: { forceRefresh?: boolean; cacheOnly?: boolean }) => {
          if (!forceRefresh && !cacheOnly) throw new Error('Worktree scan cooling down after Git timeout');
          return {
            baseRepo: '/projects/cindy', items: [], measuredCount: 0, candidateCount: 0,
            totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false,
          };
        },
        worktreeCleanupIdle: forbid('worktreeCleanupIdle'),
      }),
      ...(ctx.case === 'cleanup-branches' && {
        worktreeCleanupCandidates: async () => ({
          baseRepo: '/projects/cindy', items: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: true,
        }),
        worktreeCleanupIdle: forbid('worktreeCleanupIdle'),
      }),
      ...(ctx.case.startsWith('cleanup-') && {
        worktreeWorkspaceClutterSummaryV3: async ({ baseRepo }: WorkspaceClutterRequest): Promise<WorkspaceClutterSummary> => {
          if (baseRepo !== '/projects/cindy') throw new Error('Unexpected cleanup repository');
          if (ctx.case !== 'cleanup-partial' && ctx.case !== 'cleanup-unmeasured') return clutterSummary;
          return {
            localBranchCount: 0,
            cindyBranchCount: 0,
            worktreeCount: 4,
            idleWorktreeCount: 4,
            activeWorktreeCount: 0,
            failedCleanupCount: 0,
            protectedWorktreePaths: [],
            tier: 'suggest',
            countsPartial: true,
            ...(ctx.case === 'cleanup-partial' && { measuredCount: 3, estimatedIdleBytes: 36 * 1024 }),
          };
        },
      }),
    };
  },
  render: (ctx) => <Fixture ctx={ctx} />,
});
