import assert from 'node:assert/strict';

export default {
  name: 'review-comments',
  entry: './fixture.tsx',
  viewport: { width: 520, height: 680 },
  real: 'Review panel, diff gutters and cross-file comment drafts',
  notCovered: 'Git reads and message delivery',
  cases: {
    default: { about: 'Review several files with long comments' },
    narrow: { about: 'Review comments in a narrow sidebar', viewport: { width: 360, height: 680 } },
  },
  async check(page, ui) {
    const add = await ui.t('rightSidebar.review.addComment');
    const side = await ui.t('rightSidebar.review.newSide');
    const rows = page.locator('[data-review-file-id]');
    const notes = [
      'Check the empty cart before counting active items. Include a regression test for checkout.',
      'Keep pending deliveries visible when calculating the total for this customer.',
      'Exclude expired discounts when an order includes both new and previously applied offers.',
      'The order summary should match the number displayed by the checkout service.',
      'Include pending payments until their status has been confirmed by the payment provider.',
    ];
    for (const [index, text] of notes.entries()) {
      await rows.nth(index).getByRole('button', { name: `${add} · ${side} 13`, exact: true }).click();
      await page.getByRole('textbox').last().fill(text);
    }
    await page.mouse.move(0, 0);
    await ui.capture('editing');
    if (ui.role === 'before') return;
    const editor = page.getByRole('textbox');
    assert.equal(await editor.inputValue(), notes.at(-1));
    const label = await ui.t('chat.browserComment.count', { count: notes.length });
    const toggle = page.getByRole('button', { name: label, exact: true });
    const height = () => page.getByRole('list').evaluate(list => list.clientHeight);
    const editing = await height();
    await toggle.click();
    const folded = await height();
    assert.ok(folded > editing);
    assert.equal(await editor.count(), 0);
    await ui.capture('collapsed');
    await toggle.click();
    assert.equal(await editor.count(), 0);
    assert.ok(await height() > editing);
    await ui.capture('summaries');
    await page.getByText(notes[0], { exact: true }).click();
    assert.equal(await editor.inputValue(), notes[0]);
    assert.equal(await page.locator('section').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await ui.capture('final');
  },
};
