import { WorktreeRecycleCard } from '../../../src/renderer/components/settings/WorktreeRecycleCard';
import type { WorktreeRecycleAction, WorktreeRecycleStatus } from '../../../src/shared/worktreeRecycle';
import { mountPage } from '../../ui-page/harness';

let rows: WorktreeRecycleStatus[] = ([['clever-turing', 'submodule-dirty'], ['brave-curie', 'locked']] as const)
  .map(([name, reason]) => ({
    id: name, generation: '1', name, path: `/workspace/Cindy/.cindy-worktrees/${name}`,
    state: 'paused', failures: 1, reason,
  }));

void mountPage({
  route: '/settings',
  host: {
    worktreeRecycle: {
      list: async () => rows,
      control: async (input: WorktreeRecycleAction) => {
        document.documentElement.dataset.recycleControl = `${input.id}:${input.action}`;
        rows = rows.filter((row) => row.id !== input.id);
      },
    },
  },
  render: () => <div className="min-h-screen bg-[var(--surface)] px-6 text-foreground"><WorktreeRecycleCard /></div>,
});
