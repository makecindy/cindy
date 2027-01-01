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
    default: { about: 'Round-trip a binding on an initially unbound row and restore a neighboring default', data: {} },
    'show-main-window': { about: 'Find the platform default, rebind it, handle a conflict, clear it and restore the default' },
    'show-main-window-voice': { about: 'Respect voice bindings without enabling a main-window shortcut on opt-in platforms' },
    'show-main-window-account-switch': { about: 'Keep, restore and clear a saved main-window binding used by another account for voice input' },
    'reset-all-occupied': { about: 'See the occupied key when resetting all shortcuts, retain the prior settings and retry' },
  },
  async check(page, ui) {
    if (ui.case === 'reset-all-occupied') {
      const name = await ui.t('settings.shortcuts.items.region-screenshot.label');
      await page.getByRole('textbox').fill(name);
      const shot = page.locator('#settings-shortcut-region-screenshot');
      const reset = await ui.t('settings.shortcuts.resetAll');
      const confirmReset = async () => {
        await page.getByRole('button', { name: reset, exact: true }).click();
        await page.getByRole('alertdialog').getByRole('button', { name: reset, exact: true }).click();
      };
      await confirmReset();
      const hint = await ui.t('settings.shortcuts.errors.globalOccupied');
      const occupied = page.getByText(hint);
      await occupied.waitFor();
      if (ui.role !== 'before') {
        const combo = { darwin: '⌃⇧A', win32: 'Ctrl+Alt+C', linux: 'Alt+Shift+A' }[ui.platform];
        assert.equal(await occupied.textContent(), `${combo} · ${hint}`);
      }
      assert.equal(await shot.locator('kbd').last().textContent(), 'F18');
      await ui.capture('occupied');
      await ui.emit('release-occupied-key', null);
      await confirmReset();
      await page.getByRole('button', { name: reset, exact: true }).waitFor({ state: 'detached' });
      await occupied.waitFor({ state: 'detached' });
      assert.equal(await shot.locator('kbd').last().textContent(), 'A');
      return;
    }
    if (ui.case.startsWith('show-main-window')) {
      if (ui.role === 'before' && ui.case === 'show-main-window-voice') return;
      const name = await ui.t('settings.shortcuts.items.show-main-window.label');
      await page.getByRole('textbox').fill(name);
      const row = page.locator('#settings-shortcut-show-main-window');
      const edit = row.getByRole('button', { name: await ui.t('settings.shortcuts.editAria', { name }) });
      const remove = row.getByRole('button', { name: await ui.t('settings.shortcuts.deleteAria', { name }) });
      if (ui.case === 'show-main-window-account-switch') {
        assert.equal(await edit.locator('kbd').last().textContent(), 'J');
        await ui.emit('switch-account', 'B');
        if (ui.role === 'before') return;
        const reason = row.getByText(await ui.t('settings.shortcuts.yielded.savedVoice'));
        await reason.waitFor({ timeout: 5000 });
        assert.equal(await edit.locator('kbd').last().textContent(), 'J');
        assert.ok(await remove.isEnabled());
        await ui.emit('switch-account', 'A');
        await reason.waitFor({ state: 'detached' });
        assert.equal(await edit.locator('kbd').last().textContent(), 'J');
        await ui.emit('switch-account', 'B');
        await reason.waitFor();
        await edit.click();
        await row.getByRole('status').waitFor();
        await page.keyboard.press('Backspace');
        await remove.waitFor({ state: 'detached' });
        await ui.emit('release-voice-shortcut', null);
        assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
        await ui.emit('switch-account', 'A');
        await edit.click();
        await row.getByRole('status').waitFor();
        await page.keyboard.press(ui.platform === 'darwin' ? 'Meta+Alt+J' : 'Control+Alt+J');
        assert.equal(await edit.locator('kbd').last().textContent(), 'J');
        await ui.emit('switch-account', 'B');
        await reason.waitFor();
        await page.mouse.move(0, 0);
        return;
      }
      if (ui.case === 'show-main-window-voice') {
        await remove.waitFor({ state: 'detached' });
        const yielded = row.getByText(await ui.t('settings.shortcuts.yielded.voice'));
        if (ui.platform === 'win32') {
          await yielded.waitFor();
          await ui.capture('reserved-for-voice');
          await ui.emit('release-voice-shortcut', null);
          await yielded.waitFor({ state: 'detached' });
          assert.ok(await remove.isEnabled());
        } else {
          assert.equal(await yielded.count(), 0);
          await ui.emit('release-voice-shortcut', null);
          assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
        }
        return;
      }
      const defaultKeys = ui.platform === 'win32' ? ['Ctrl', 'Alt', 'C'] : [];
      const assertDefault = async () => {
        await edit.waitFor();
        if (ui.role === 'before') return;
        assert.deepEqual(await edit.locator('kbd').allTextContents(), defaultKeys);
        if (defaultKeys.length) await remove.waitFor();
        else {
          assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
          await remove.waitFor({ state: 'detached' });
        }
      };
      await assertDefault();
      for (const key of ['J', 'K']) {
        await edit.click();
        await row.getByRole('status').waitFor();
        await page.keyboard.press(`Control+Alt+Shift+${key}`);
        assert.equal(await edit.locator('kbd').last().textContent(), key);
      }
      await page.mouse.move(0, 0);
      await ui.capture('configured');
      await edit.click();
      await row.getByRole('status').waitFor();
      await page.keyboard.press('Control+Alt+Shift+Y');
      await row.getByText(await ui.t('settings.shortcuts.errors.globalOccupied')).waitFor();
      assert.equal(await edit.locator('kbd').last().textContent(), 'K');
      await remove.click();
      await remove.waitFor({ state: 'detached' });
      assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
      await row.getByRole('button', { name: await ui.t('settings.shortcuts.reset') }).click();
      await assertDefault();
      await page.mouse.move(0, 0);
      return;
    }
    if (ui.case === 'companions') {
      if (ui.role === 'before') return;
      const record = async (name, combo) => {
        const button = page.getByRole('button', { name: await ui.t('settings.shortcuts.editAria', { name }) });
        await button.click();
        await page.getByRole('status').filter({ hasText: await ui.t('settings.shortcuts.recording') }).waitFor();
        await page.keyboard.press(combo);
        return button;
      };
      const a = await record('Atlas', 'Control+Alt+J');
      const b = await record('Fern', 'Control+Alt+L');
      await record('Fern', ui.platform === 'darwin' ? 'Meta+1' : 'Control+1');
      await page.getByRole('button', { name: await ui.t('settings.shortcuts.cancel'), exact: true }).click();
      assert.equal(await a.locator('kbd').last().textContent(), 'J');
      assert.equal(await b.locator('kbd').last().textContent(), 'L');
      await page.getByRole('radio', { name: await ui.t('settings.shortcuts.filter.customizedWithCount', { count: 3 }) }).click();
      const removed = await ui.t('settings.imBot.replyTarget.missingCompanion');
      const clear = page.getByRole('button', { name: await ui.t('settings.shortcuts.deleteAria', { name: removed }), exact: true });
      await clear.scrollIntoViewIfNeeded();
      await ui.capture('unavailable-buddy-binding');
      await clear.click();
      await clear.waitFor({ state: 'detached' });
      assert.equal(await a.locator('kbd').last().textContent(), 'J');
      assert.equal(await b.locator('kbd').last().textContent(), 'L');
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
    await page.locator('#settings-shortcuts-group-task button[aria-expanded="false"]').click();
    await edit.waitFor();
    await remove.waitFor({ state: 'detached' });
    assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
    await edit.click();
    await empty.getByRole('status').waitFor();
    await page.keyboard.press('Control+Alt+Shift+J');
    assert.ok(await remove.isEnabled());
    await remove.click();
    await remove.waitFor({ state: 'detached' });
    await page.mouse.move(0, 0);
    assert.equal(await edit.innerText(), await ui.t('settings.shortcuts.clickToSet'));
    const boundRemove = await action(bound, 'toggle-sidebar', 'delete');
    await boundRemove.click();
    await boundRemove.waitFor({ state: 'detached' });
    await bound.getByRole('button', { name: await ui.t('settings.shortcuts.reset') }).click();
    assert.ok(await boundRemove.isEnabled());
    await empty.getByRole('button', { name: await ui.t('settings.shortcuts.reset') }).click();
    await remove.waitFor({ state: 'detached' });
    await page.mouse.move(0, 0);
  },
};
