import assert from 'node:assert/strict';

export default {
  name: 'group-thread-index',
  entry: './fixture.tsx',
  viewport: { width: 420, height: 510 },
  real: 'ChatThreadListPanel with production theme, filtering, unread mentions and code references',
  notCovered: 'Server synchronization, PR status requests and navigation outside the panel',
  cases: {
    default: { about: 'Topic previews before and after reading an unread mention' },
    'thread-progress': { about: 'Narrow thread list with an active first reply', viewport: { width: 280, height: 510 } },
  },
  async check(page, ui) {
    if (ui.role === 'before') return;
    const row = page.locator('[data-thread-index-row="review"]');
    await row.getByText(/Kai · @Mia/).waitFor();
    assert.equal(await page.locator('[data-thread-index-row] [role="status"]').count(), 1);
    assert.equal(await page.locator('[data-thread-index-row]').evaluateAll(rows =>
      rows.every(item => item.scrollWidth <= item.clientWidth)), true);
    await ui.capture('unread');
    await row.getByText(/Kai · @Mia/).click();
    await row.getByText(/Jo · 更新说明/).waitFor();
    assert.equal(await page.locator('[data-thread-index-row] [role="status"]').count(), 0);
    assert.equal(await page.locator('[data-thread-index-row="first"]').count(), 1);
    await page.getByText(/Nova · 汇总完成/).waitFor();
    await page.mouse.move(1, 1);
    await ui.capture('read');
  },
};
