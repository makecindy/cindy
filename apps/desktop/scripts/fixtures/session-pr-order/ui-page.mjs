import assert from 'node:assert/strict';

export default {
  name: 'session-pr-order',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 500 },
  real: 'GitContextBadge, PrRefsProvider, SessionPrManager and production order',
  notCovered: 'Provider network and persistence; PR links and statuses are fixtures.',
  stubs: {
    'src/renderer/contexts/WorktreeContext': 'export const useWorktreeForSession = () => null;',
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ dataOwnerId: "fixture" }); export const useOptionalAuthDeviceId = () => null; export const useOptionalAuthUser = () => null; export const useOptionalDataOwnerGeneration = () => 0;',
  },
  cases: { default: { about: 'Recently mentioned closed and merged PRs, and three open PRs' } },
  async check(page, ui) {
    const before = ui.role === 'before';
    const branch = before ? 'closed-work' : 'active-work';
    const order = before ? ['#15', '#14', '#13', '#12', '#11'] : ['#13', '#12', '#11', '#15', '#14'];
    await page.getByText(branch, { exact: true }).waitFor();
    const chips = page.locator('[data-pr-chip]');
    assert.deepEqual(await chips.allTextContents(), order.slice(0, 3));
    await ui.capture('header');
    await chips.first().hover();
    const prTitle = before ? '最近提到的已关闭 PR' : '正在进行的 PR';
    await page.getByText(prTitle, { exact: true }).waitFor();
    await page.locator('[data-pr-manage]').click();
    const rows = page.locator('[data-sortable-id]');
    await rows.nth(4).waitFor();
    await page.getByText('最近提到的已合并 PR', { exact: true }).waitFor();
    const rowOrder = await rows.evaluateAll((items) => items.map((row) => {
      const url = row.querySelector('a').href;
      return '#' + url.split('/').at(-1);
    }));
    assert.deepEqual(rowOrder, order);
    await ui.capture('manage');
  },
};
