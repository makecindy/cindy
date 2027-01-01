import assert from 'node:assert/strict';

export default {
  name: 'svn-review',
  entry: './fixture.tsx',
  viewport: { width: 420, height: 360 },
  real: 'Review panel, diff lines and available controls without a registered comment sender',
  notCovered: 'SVN execution and session lookup (integration test)',
  cases: { default: { about: 'Read a working-copy edit in the existing Review tab', data: {} } },
  async check(page, ui) {
    await page.getByText('SVN', { exact: true }).waitFor();
    await page.getByText('WalkSpeed = 6', { exact: false }).last().waitFor();
    assert.equal(await page.locator('[data-review-file-id]').count(), 1);
    assert.equal(await page.getByRole('button', { name: await ui.t('rightSidebar.review.addComment') }).count(), 0);
    await ui.capture('working-copy');
  },
};
