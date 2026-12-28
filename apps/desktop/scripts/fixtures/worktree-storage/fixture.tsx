import { WorktreeStorageChip } from '../../../src/renderer/components/status/WorktreeStorageChip';
import { mountPage } from '../../ui-page/harness';
import type { UiPageContext } from '../../ui-page/harness';

type Item = { path: string; bytes?: number };

const REPO = '/projects/demo-app';

void mountPage({
  host: (ctx: UiPageContext) => {
    const items = ctx.data.items as Item[];
    const listing = {
      baseRepo: REPO, isMacOs: false, usesMultibox: false, totalIdleBytes: 0, safeReclaimableBytes: 0,
      diskFreeBytes: 420 * 1024 ** 3, diskTotalBytes: 1000 * 1024 ** 3, candidateCount: items.length, measuredCount: 0,
      items: items.map(({ bytes: _bytes, ...item }) => item),
    };
    return {
      worktreeCleanupCandidates: async () => listing,
      worktreeCleanupCandidatesV3: async (request: { cacheOnly?: boolean }) =>
        request.cacheOnly ? { ...listing, items: [], candidateCount: undefined, measuredCount: undefined } : listing,
      worktreeCandidateSize: ({ path }: { path: string }) => {
        const bytes = items.find((item) => item.path === path)?.bytes;
        return bytes === undefined ? new Promise(() => {}) : Promise.resolve({ bytes, approximate: false, measuredAt: Date.now() });
      },
      worktreeCleanupIdle: async () => ({ removedCount: 0, reclaimedBytes: 0, results: [] }),
      worktreeGetAutoCleanupPolicy: async () => ({ enabled: false, idleDays: 14, deleteMergedBranches: true, customized: false }),
      worktreeSetAutoCleanupPolicy: async () => ({ enabled: false, idleDays: 14, deleteMergedBranches: true, customized: true }),
      onWorktreeChanged: () => () => {},
      gitContext: { onChanged: () => () => {} },
    };
  },
  render: () => (
    <main className="flex h-screen flex-col justify-end bg-content-area px-6 pb-4 text-foreground">
      <div className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
        <span>demo-app</span>
        <WorktreeStorageChip
          baseRepo={REPO}
          isWorktreeSession={false}
          currentWorktreePath={null}
          currentSessionId="s1"
          isRunning={false}
          onArchiveSession={async () => true}
        />
      </div>
    </main>
  ),
});
