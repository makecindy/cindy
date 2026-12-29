import assert from 'node:assert/strict';

const GB = 1024 ** 3;
const item = (name, patch = {}) => ({
  path: `/projects/${name}`, name, managed: false, category: 'caution', dirtyFiles: 0, unpushedCommits: 0,
  merged: false, hasKeepSentinel: false, failedRecycle: false, idleDays: 0, ...patch,
});
const items = [
  item('demo-login', { dirtyFiles: 13, bytes: 85.3 * GB }),
  item('demo-search', { idleDays: 6, bytes: 12.4 * GB }),
  item('demo-app/.cindy-worktrees/bold-edison', { name: 'cindy/bold-edison', managed: true, dirtyFiles: 2, idleDays: 2, bytes: 3.8 * GB }),
];

export default {
  name: 'worktree-storage',
  entry: './fixture.tsx',
  viewport: { width: 480, height: 520 },
  real: 'WorktreeStorageChip, its popover, snapshot and size reads, storage model, Popover, themes and translations',
  notCovered: 'Git checks, disk measurement and cleanup run in the host and are covered by unit and host integration tests',
  stubs: {
    'src/renderer/hooks/useCCSessions': 'const sessions = [];\nexport const useCCSessions = () => ({ sessions, isLoading: false, error: null });',
    'src/renderer/hooks/useWorktreeStorageVisibility': 'export const useWorktreeStorageVisibility = () => true;',
  },
  cases: {
    default: { about: 'External checkouts show their changes and size and can be removed explicitly', data: { items, measured: 3 } },
    measuring: {
      about: 'Sizes fill in one at a time while the panel is open',
      data: { items: items.map((entry, index) => (index === 0 ? entry : { ...entry, bytes: undefined })), measured: 1 },
    },
    unchecked: {
      about: 'A checkout that was not checked yet does not claim to be used today, and a partial size is marked',
      data: { items: [item('demo-login', { unchecked: true, sizeBytes: 6.2 * GB, sizeApproximate: true, sizeMeasuredAt: 1 })], measured: 0 },
    },
  },
  async check(page, ui) {
    await page.getByTestId('worktree-storage-trigger').click();
    const popover = page.getByTestId('worktree-storage-popover');
    await popover.waitFor();
    await popover.getByText(await ui.t('ccAgent.worktreeStorage.measurementProgress', {
      measured: ui.data.measured, total: ui.data.items.length,
    })).waitFor();
    const text = await popover.innerText();
    const measuring = await ui.t('ccAgent.worktreeStorage.measuring');
    if (ui.case === 'default') {
      assert.ok(text.includes('85.3 GB') && text.includes('101.5 GB'));
      assert.ok(!text.includes(measuring) && !text.includes('≥'));
      assert.ok(await popover.getByTestId('worktree-storage-lock-btn').first().isEnabled());
    } else if (ui.case === 'measuring') {
      assert.ok(text.includes(measuring));
      assert.equal(await popover.getByTestId('worktree-storage-total').innerText(), '≥ 85.3 GB');
      assert.ok((await popover.getByTestId('worktree-storage-tab-inuse').innerText()).includes('≥ 85.3 GB'));
      assert.equal((await page.getByTestId('worktree-storage-trigger').innerText()).trim(), '≥ 85.3 GB');
    } else {
      assert.ok(text.includes('≥ 6.2 GB'));
      assert.equal((await page.getByTestId('worktree-storage-trigger').innerText()).trim(), '≥ 6.2 GB');
      assert.ok(!text.includes(await ui.t('ccAgent.worktreeStorage.activeRecently')));
    }
  },
};
