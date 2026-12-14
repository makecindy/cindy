import assert from 'node:assert/strict';

export default {
  name: 'worktree-storage',
  entry: './fixture.tsx',
  viewport: { width: 420, height: 120 },
  real: 'WorktreeStorageChip, summary loading, trigger, typography and theme',
  notCovered: 'Git, filesystem, session data and explicit cleanup actions',
  stubs: {
    'src/renderer/hooks/useCCSessions': { partial: 'export const useCCSessions = () => ({ sessions: [] });' },
    'src/renderer/features/cc-agent/hooks/useConfirmTaskArchive': 'export const useConfirmTaskArchive = () => {};',
    'src/renderer/features/cc-agent/hooks/useSessionLifecycleActions': 'export const useSessionLifecycleActions = () => {};',
  },
  cases: { default: { about: 'Collapsed storage count for a repository with 74 worktrees' } },
  async ready(page) {
    await page.getByTestId('worktree-storage-count').waitFor();
  },
  async check(page) {
    assert.equal(await page.getByTestId('worktree-storage-trigger').textContent(), '74');
  },
};
