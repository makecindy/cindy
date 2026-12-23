import assert from 'node:assert/strict';

export default {
  name: 'privacy-screen-permission',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 1000 },
  real: 'AwayFromComputerSection: its switch, the rows it reveals, the permission action and focus recheck.',
  notCovered: 'The OS permission decision and the input helper are simulated.',
  cases: {
    off: { about: 'Follow system selected: three choices for when you leave, each with one line; nothing else in the section.' },
    default: { about: 'Choosing the privacy screen while this Cindy copy lacks access on macOS 27.3 reveals the permission notice, delay and shortcut under it; Try it now appears once access is granted.' },
    shortcut: { about: 'Privacy screen chosen with access granted: Try it now, delay and the shortcut row with ⌃⌘L and the Touch ID and ⌃⌘Q note nested under it.' },
    battery: { about: 'Keep awake while plugged in and follow system sleep settings on battery power.' },
    artwork: {
      about: 'The privacy screen image row and picker reuse the Cindy wallpaper presets and a custom option.',
    },
  },
  async check(page, ui) {
    if (ui.case === 'battery') {
      const battery = page.getByRole('switch', { name: await ui.t('settings.awayFromComputer.keepAwakeOnBattery') });
      await battery.waitFor();
      const selectedMode = page.locator('[role="radio"][aria-checked="true"]');
      assert.ok((await selectedMode.textContent()).includes(await ui.t('settings.awayFromComputer.mode.awake.label')));
      assert.equal(await battery.getAttribute('aria-checked'), 'false');
      await ui.capture('battery-settings');
      await battery.click();
      assert.equal(await battery.getAttribute('aria-checked'), 'true');
      assert.ok((await selectedMode.textContent()).includes(await ui.t('settings.awayFromComputer.mode.awake.label')));
      return;
    }
    const shortcutLabel = await ui.t('settings.windowBehavior.awayGuard.shortcut.label');
    const preview = page.getByRole('button', { name: await ui.t('settings.windowBehavior.awayGuard.preview') });
    if (ui.case === 'artwork') {
      await page
        .getByRole('button', { name: await ui.t('settings.windowBehavior.awayGuard.image.choose') })
        .click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor();
      assert.equal(
        await dialog
          .getByRole('radio', { name: await ui.t('settings.appearance.wallpaper.options.cindy-whisper') })
          .getAttribute('aria-checked'),
        'true',
      );
      assert.ok(
        await dialog
          .getByRole('radio', { name: await ui.t('settings.windowBehavior.awayGuard.image.customOption') })
          .isVisible(),
      );
      return;
    }
    if (ui.case === 'shortcut') {
      await page.getByText(shortcutLabel).waitFor();
      await page.getByText(await ui.t('settings.windowBehavior.awayGuard.shortcut.hint')).waitFor();
      await page.getByRole('button', { name: await ui.t('settings.windowBehavior.awayGuard.shortcut.change') }).waitFor();
      await preview.waitFor();
      assert.equal(await page.getByRole('alert').count(), 0);
      await ui.capture('shortcut-row');
      return;
    }
    const toggle = page.getByRole('radio', { name: await ui.t('settings.windowBehavior.awayGuard.label') });
    await toggle.waitFor();
    assert.equal(await page.getByText(shortcutLabel).count(), 0);
    assert.equal(await preview.count(), 0);
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal(await page.getByRole('radio', { name: await ui.t('settings.awayFromComputer.mode.system.label') }).getAttribute('aria-checked'), 'true');
    await ui.capture('off');
    if (ui.case === 'off') return;
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    const alert = page.getByRole('alert');
    await alert.getByText(await ui.t('settings.windowBehavior.awayGuard.permissionMissing')).waitFor();
    assert.equal((await alert.getByTestId('permission-listed-app').innerText()).trim(), 'Cindy Personal');
    await page.getByText(shortcutLabel).waitFor();
    assert.equal(await preview.count(), 0);
    await ui.capture('permission-denied');
    await alert.getByRole('button', { name: new RegExp(await ui.t('regionScreenshot.permission.openSettings')) }).click();
    await page.waitForFunction(() => document.documentElement.dataset.openedPermission === 'accessibility');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.ok(await alert.isVisible());
    await ui.emit('systemGrant');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await alert.waitFor({ state: 'hidden' });
    await preview.waitFor();
  },
};
