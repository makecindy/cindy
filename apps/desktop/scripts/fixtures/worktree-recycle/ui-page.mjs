import assert from 'node:assert/strict';
export default {
  name: 'worktree-recycle',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'WorktreeRecycleCard paused rows, per-row actions, shared delete confirmation, themes and translations',
  notCovered: 'Git checks, recycling and storage overview run in the host and are covered by integration tests',
  cases: {
    default: { about: 'Submodule rows offer deletion while other paused rows offer a retry' },
  },
  async check(page, ui) {
    await page.getByRole('button', { name: await ui.t('settings.worktreeRecycle.showDetails'), exact: true }).click();
    const rows = page.getByRole('listitem');
    const submodule = rows.filter({ hasText: 'clever-turing' });
    const locked = rows.filter({ hasText: 'brave-curie' });
    const remove = await ui.t('settings.worktreeRecycle.delete');
    const retry = await ui.t('settings.worktreeRecycle.retry');
    await locked.getByRole('button', { name: retry, exact: true }).waitFor();
    assert.equal(await locked.getByRole('button', { name: remove, exact: true }).count(), 0);
    assert.equal(await submodule.getByRole('button', { name: retry, exact: true }).count(), 0);
    await ui.capture('rows');
    await submodule.getByRole('button', { name: remove, exact: true }).click();
    await page.getByRole('alertdialog')
      .getByRole('button', { name: await ui.t('settings.worktreeRecycle.confirmDelete.confirm'), exact: true }).click();
    await submodule.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.recycleControl), 'clever-turing:discard');
  },
};
