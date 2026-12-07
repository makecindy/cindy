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
    default: { about: 'Align an unbound row with a bound neighbor and round-trip the binding', data: {} },
    'show-main-window': { about: 'Find the platform default, rebind it, handle a conflict, clear it and restore the default' },
    'show-main-window-voice': { about: 'Keep an existing voice shortcut when it matches the new main-window default' },
  },
  async check(page, ui) {
    if (ui.case === 'show-main-window' || ui.case === 'show-main-window-voice') {
      if (ui.role === 'before') return;
      const name = await ui.t('settings.shortcuts.items.show-main-window.label');
      await page.getByRole('textbox').fill(name);
      const row = page.locator('#settings-shortcut-show-main-window');
      const edit = row.getByRole('button', { name: await ui.t('settings.shortcuts.editAria', { name }) });
      const remove = row.getByRole('button', { name: await ui.t('settings.shortcuts.deleteAria', { name }) });
      if (ui.case === 'show-main-window-voice') {
        assert.ok(await remove.isDisabled());
        if (ui.platform !== 'linux') {
          const yielded = row.getByText(await ui.t('settings.shortcuts.yielded.voice'));
          await yielded.waitFor();
          await ui.capture('reserved-for-voice');
          await ui.emit('release-voice-shortcut', null);
          await yielded.waitFor({ state: 'detached' });
          assert.ok(await remove.isEnabled());
        }
        return;
      }
      const defaultLabel = {
        win32: 'Ctrl+Alt+C',
        darwin: '⌥⌘C',
        linux: await ui.t('settings.shortcuts.clickToSet'),
      }[ui.platform];
      assert.equal(await edit.innerText(), defaultLabel);
      assert.equal(await remove.isEnabled(), ui.platform !== 'linux');
      for (const key of ['J', 'K']) {
        await edit.click();
        await page.keyboard.press(`Control+Alt+Shift+${key}`);
        assert.match(await edit.innerText(), new RegExp(`${key}$`));
      }
      await page.mouse.move(0, 0);
      await ui.capture('configured');
      await edit.click();
      await page.keyboard.press('Control+Alt+Shift+Y');
      await row.getByText(await ui.t('settings.shortcuts.errors.globalOccupied')).waitFor();
      assert.match(await edit.innerText(), /K$/);
      await remove.click();
      assert.ok(await remove.isDisabled());
      assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
      await row.getByRole('button', { name: await ui.t('settings.shortcuts.reset') }).click();
      assert.equal(await edit.innerText(), defaultLabel);
      await page.mouse.move(0, 0);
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
      await record('Fern', ui.platform === 'darwin' ? 'Meta+1' : 'Control+1');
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
