import { mountPage, forbid } from '../../ui-page/harness';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { WorktreeRestoreBanner } from '../../../src/renderer/components/chat/WorktreeRestoreBanner';

const worktreePath = '/Users/demo/project/.cindy-worktrees/thoughtful-turing';

void mountPage({
  host: (ctx) => ({
    worktreeRestoreStatus: async () => {
      if (ctx.data.state === 'gone') return { state: 'gone', worktreePath };
      if (ctx.data.state === 'present') return { state: 'present', worktreePath, hasSnapshot: true };
      return ctx.data.autoRestoreFailed === undefined
        ? { state: 'restorable', worktreePath, hasSnapshot: false }
        : { state: 'restorable', worktreePath, hasSnapshot: false,
            autoRestoreFailed: ctx.data.autoRestoreFailed, autoRestoreFailureReason: ctx.data.autoRestoreFailureReason };
    },
    worktreeRestoreForSession: ctx.data.manualFailure
      ? async () => ({ ok: false, reason: ctx.data.manualFailure })
      : forbid('worktreeRestoreForSession'),
  }),
  render: (ctx) => (
    <main className="flex h-screen min-w-0 flex-col bg-content-area p-4">
      <div data-testid="worktree-restore-banner-slot">
        <WorktreeRestoreBanner sessionId="demo-task" online recheckKey={ctx.data.state === 'gone' ? 'blocked' : null} />
      </div>
      <ToastContainer />
    </main>
  ),
});
