import assert from 'node:assert/strict';

export default {
  name: 'keyboard-shortcuts',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 540 },
  real: 'KeyboardShortcutsSection, shortcut registry and renderer store, buttons and tooltips',
  notCovered: 'Main process persistence, OS shortcut registration and physical accessories',
  stubs: { 'src/renderer/features/bots/botStore': './companion-roster.ts' },
  cases: {
    companions: { about: 'Bind two synthetic Buddies and cancel a collision with Ctrl+1' },
    'page-comment': { about: 'Assign and remove a shortcut for browser page comments' },
    default: { about: 'Align an unbound row with a bound neighbor and round-trip the binding', data: {} },
  },
  async check(page, ui) {
    if (ui.case === 'page-comment') {
      if (ui.role === 'before') return;
      const group = page.locator('#settings-shortcuts-group-browser');
      await group.locator('button[aria-expanded="false"]').click();
      const row = group.locator('#settings-shortcut-browser-toggle-comment');
      const name = await ui.t('settings.shortcuts.items.browser-toggle-comment.label');
      const edit = row.getByRole('button', { name: await ui.t('settings.shortcuts.editAria', { name }) });
      const remove = row.getByRole('button', { name: await ui.t('settings.shortcuts.deleteAria', { name }) });
      const unbound = await ui.t('settings.shortcuts.clickToSet');
      assert.equal(await edit.innerText(), unbound);
      assert.equal(await remove.count(), 0);
      await ui.capture('unbound', { locator: group });
      await edit.click();
      await page.keyboard.press('Control+Alt+Shift+M');
      assert.ok(await remove.isEnabled());
      assert.match(await edit.innerText(), /M$/);
      await ui.capture('bound', { locator: group });
      await remove.click();
      await remove.waitFor({ state: 'detached' });
      assert.equal(await edit.innerText(), unbound);
      return;
    }
    if (ui.case === 'companions') {
      if (ui.role === 'before') return;
      const record = async (name, combo) => {
        const button = page.getByRole('button', { name: await ui.t('settings.shortcuts.editAria', { name }) });
        await button.click();
        await page.keyboard.press(combo);
        return button;
      };
      const a = await record('Atlas', 'Control+Alt+J');
      const b = await record('Fern', 'Control+Alt+L');
      await record('Fern', 'Control+1');
      await page.getByRole('button', { name: await ui.t('settings.shortcuts.cancel'), exact: true }).click();
      assert.match(await a.innerText(), /J$/);
      assert.match(await b.innerText(), /L$/);
      await page.getByRole('radio', { name: await ui.t('settings.shortcuts.filter.customizedWithCount', { count: 3 }) }).click();
      const removed = await ui.t('settings.imBot.replyTarget.missingCompanion');
      const clear = page.getByRole('button', { name: await ui.t('settings.shortcuts.deleteAria', { name: removed }), exact: true });
      await clear.scrollIntoViewIfNeeded();
      await ui.capture('unavailable-buddy-binding');
      await clear.click();
      await clear.waitFor({ state: 'detached' });
      assert.match(await a.innerText(), /J$/);
      assert.match(await b.innerText(), /L$/);
      await ui.capture('buddy-bindings');
      return;
    }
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
