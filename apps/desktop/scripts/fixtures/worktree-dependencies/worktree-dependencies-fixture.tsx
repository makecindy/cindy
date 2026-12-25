import { mountPage } from '../../ui-page/harness';
import { WorktreeDependenciesBanner } from '../../../src/renderer/components/chat/WorktreeDependenciesBanner';
import type { WorktreeDependencyControl, WorktreeDependencyStatus } from '../../../src/shared/worktreeDependencies';

const plan = { manager: 'pnpm', command: 'pnpm install --frozen-lockfile', lockfile: 'pnpm-lock.yaml' } as const;

void mountPage({
  host: (ctx) => {
    let status = { ...plan, ...ctx.data.status } as WorktreeDependencyStatus;
    return {
      worktreeDependencyStatus: async () => status,
      worktreeDependencyControl: async ({ action }: WorktreeDependencyControl) => {
        if (action === 'skip') status = { state: 'none' };
        else if (action === 'cancel') status = { ...plan, state: 'cancelled' };
        else status = { ...plan, state: 'running' };
        return status;
      },
    };
  },
  render: () => (
    <main className="flex h-screen min-w-0 flex-col bg-content-area p-4">
      <div data-testid="worktree-dependencies-slot">
        <WorktreeDependenciesBanner sessionId="demo-task" />
      </div>
    </main>
  ),
});
