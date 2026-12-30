import assert from 'node:assert/strict';

export default {
  name: 'session-pr-order',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 500 },
  real: 'Streaming MarkdownRenderer and user link menus, toast, PrRefsProvider, GitContextBadge and SessionPrManager',
  notCovered: 'Provider network, Device Link transport and persistence. PR links and statuses are fixtures.',
  stubs: {
    'src/renderer/contexts/WorktreeContext': 'export const useWorktreeForSession = () => null;',
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ dataOwnerId: "fixture" }); export const useOptionalAuthDeviceId = () => null; export const useOptionalAuthUser = () => null; export const useOptionalDataOwnerGeneration = () => 0;',
  },
  cases: {
    default: { about: 'Recently mentioned closed and merged PRs, and three open PRs' },
    'add-merged': { about: 'Finish streaming before the merged PR add returns, with three open PRs' },
    'add-closed-remote': { about: 'Add a closed PR to a remote task with three open PRs' },
  },
  async check(page, ui) {
    const adding = ui.case !== 'default';
    const before = !adding && ui.role === 'before';
    const branch = before ? 'closed-work' : 'active-work';
    const number = ui.case === 'add-merged' ? 14 : 15;
    const order = before ? ['#15', '#14', '#13', '#12', '#11']
      : ['#13', '#12', '#11', ...(adding ? [`#${number}`] : ['#15', '#14'])];
    const width = await page.evaluate(() => window.innerWidth);
    const branchLabel = page.getByText(branch, { exact: true });
    await branchLabel.waitFor({ state: 'attached' });
    assert.equal(await branchLabel.isVisible(), width >= 1100);
    const chips = page.locator('[data-pr-chip]');
    const checkHeader = async () => {
      assert.deepEqual(await chips.allTextContents(), order.slice(0, 3));
      const visible = page.locator('[data-pr-chip]:visible');
      const count = [520, 700, 1000].filter((minimum) => width >= minimum).length;
      assert.deepEqual(await visible.allTextContents(), order.slice(0, count));
    };
    await checkHeader();
    if (adding) {
      const link = page.locator(`a[href="https://github.com/example/sample/pull/${number}"]`);
      await link.click({ button: 'right' });
      await page.getByRole('menuitem', { name: await ui.t('chat.markdownRenderer.addPrToHeader') }).click();
      const message = ui.role === 'before'
        ? await ui.t('chat.markdownRenderer.prAddedToHeader')
        : await ui.t('chat.markdownRenderer.prSavedNotInHeader');
      const feedback = page.getByText(message, { exact: true });
      await feedback.waitFor();
      assert.equal(await feedback.count(), 1);
      await checkHeader();
      await ui.capture('add-feedback');
      await link.click({ button: 'right' });
      const saved = page.getByRole('menuitem', { name: await ui.t('chat.markdownRenderer.prAssociatedNotInHeader') });
      await saved.waitFor();
      assert.equal(await saved.getAttribute('aria-disabled'), 'true');
      await page.keyboard.press('Escape');
    } else await ui.capture('header');
    await chips.first().hover();
    const prTitle = before ? '最近提到的已关闭 PR' : '正在进行的 PR';
    await page.getByText(prTitle, { exact: true }).waitFor();
    await page.locator('[data-pr-manage]').click();
    const rows = page.locator('[data-sortable-id]');
    await rows.nth(order.length - 1).waitFor();
    const title = ui.case === 'add-closed-remote' ? '最近提到的已关闭 PR' : '最近提到的已合并 PR';
    await page.getByText(title, { exact: true }).waitFor();
    const rowOrder = await rows.evaluateAll((items) => items.map((row) => {
      const url = row.querySelector('a').href;
      return '#' + url.split('/').at(-1);
    }));
    assert.deepEqual(rowOrder, order);
    await ui.capture('manage');
  },
};
