import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { WorktreeStorageChip } from '../../../src/renderer/components/status/WorktreeStorageChip';

const baseRepo = '/demo/project';

void mountPage({
  host: {
    worktreeStorageSummary: async () => ({
      baseRepo, worktreeCount: 74, items: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: true,
    }),
    worktreeCleanupCandidates: forbid('unexpected full worktree scan'),
    onWorktreeChanged: subscription('worktree-changed'),
    gitContext: { onChanged: subscription('git-context-changed') },
  },
  render: () => (
    <div className="flex h-screen items-center justify-center bg-content-area">
      <div data-ui-page-subject className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
        <span>project</span>
        <WorktreeStorageChip
          baseRepo={baseRepo}
          isWorktreeSession={false}
          currentWorktreePath={null}
          currentSessionId={null}
          isRunning={false}
          onArchiveSession={async () => false}
        />
      </div>
    </div>
  ),
});
