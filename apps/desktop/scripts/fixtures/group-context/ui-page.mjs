import assert from 'node:assert/strict';

export default {
  name: 'group-context',
  entry: './fixture.tsx',
  viewport: { width: 680, height: 620 },
  real: 'Group context preview, destination picker and editable text',
  notCovered: 'Host delivery, group membership and opening a new session',
  cases: {
    default: { about: 'Share loaded messages with a group' },
    selected: { about: 'Forward only the selected answer', viewport: { width: 390, height: 600 } },
  },
  async check(page, ui) {
    const dialog = page.getByRole('dialog');
    const text = dialog.getByRole('textbox');
    const value = await text.inputValue();
    assert.ok(value.includes('演示文稿'));
    assert.equal(value.includes('下周'), ui.case !== 'selected');
    await page.getByRole('combobox').click();
    await page.getByRole('option', { name: '产品设计组' }).click();
    await ui.capture('preview');
  },
};
