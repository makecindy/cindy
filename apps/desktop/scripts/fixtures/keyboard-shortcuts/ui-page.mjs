import assert from 'node:assert/strict';

export default {
  name: 'keyboard-shortcuts',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 540 },
  real: 'KeyboardShortcutsSection, shortcut registry and renderer store, buttons and tooltips',
  notCovered: 'Main process persistence, OS shortcut registration and physical accessories',
  cases: { default: { about: 'Align an unbound row with a bound neighbor and round-trip the binding', data: {} } },
  async check(page, ui) {
    const empty = page.locator('#settings-shortcut-copy-session-link');
    const bound = page.locator('#settings-shortcut-toggle-sidebar');
    const action = async (row, id, kind) => row.getByRole('button', {
      name: await ui.t(`settings.shortcuts.${kind}Aria`, { name: await ui.t(`settings.shortcuts.items.${id}.label`) }),
    });
    const edit = await action(empty, 'copy-session-link', 'edit');
    const remove = await action(empty, 'copy-session-link', 'delete');
    if (ui.role === 'before') return;
    assert.ok(await remove.isDisabled());
    for (const [kind, button] of [['edit', edit], ['delete', remove]]) {
      const neighbor = await action(bound, 'toggle-sidebar', kind);
      const rightEdge = async (control) => {
        const { x, width } = await control.boundingBox();
        return x + width;
      };
      // Keycaps can grow with their label; align the edge next to the delete control.
      assert.equal(await rightEdge(button), await rightEdge(neighbor));
    }
    const checkEmptyTip = async () => {
      await remove.scrollIntoViewIfNeeded();
      const box = await remove.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByRole('tooltip', { name: await ui.t('settings.shortcuts.none') }).waitFor();
    };
    await checkEmptyTip();
    await edit.click();
    await page.keyboard.press('Control+Alt+Shift+J');
    assert.ok(await remove.isEnabled());
    await remove.click();
    assert.ok(await remove.isDisabled());
    await page.mouse.move(0, 0);
    await checkEmptyTip();
    const boundRemove = await action(bound, 'toggle-sidebar', 'delete');
    await boundRemove.click();
    assert.ok(await boundRemove.isDisabled());
    await bound.getByRole('button', { name: await ui.t('settings.shortcuts.reset') }).click();
    assert.ok(await boundRemove.isEnabled());
    await empty.getByRole('button', { name: await ui.t('settings.shortcuts.reset') }).click();
    assert.ok(await remove.isDisabled());
    await page.mouse.move(0, 0);
  },
};
