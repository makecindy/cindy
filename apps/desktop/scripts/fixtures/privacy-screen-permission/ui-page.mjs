import assert from 'node:assert/strict';

export default {
  name: 'privacy-screen-permission',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 600 },
  real: 'AwayFromComputerSection and its preview failure, permission action and focus recheck.',
  notCovered: 'The OS permission decision and the input helper are simulated.',
  cases: {
    default: { about: 'The running Cindy copy is denied access on macOS 27.3.' },
    shortcut: { about: 'Privacy screen on with access granted: the shortcut row with ⌃⌘L and the Touch ID and ⌃⌘Q note.' },
    'shortcut-permission': { about: 'Automatic privacy screen off; the shortcut was just refused for missing access, so the permission notice sits on the shortcut row.' },
  },
  async check(page, ui) {
    const shortcutLabel = await ui.t('settings.windowBehavior.awayGuard.shortcut.label');
    await page.getByText(shortcutLabel).waitFor();
    await page.getByText(await ui.t('settings.windowBehavior.awayGuard.shortcut.lockKeys')).waitFor();
    if (ui.case === 'shortcut-permission') {
      const row = page.locator('#settings-search-away-guard-shortcut');
      await row.getByRole('alert').getByText(await ui.t('settings.windowBehavior.awayGuard.permissionMissing')).waitFor();
      assert.equal(await page.getByRole('alert').count(), 1);
      await ui.capture('shortcut-permission');
      return;
    }
    if (ui.case === 'shortcut') {
      await page.getByRole('button', { name: await ui.t('settings.windowBehavior.awayGuard.shortcut.change') }).waitFor();
      assert.equal(await page.getByRole('alert').count(), 0);
      await ui.capture('shortcut-row');
      return;
    }
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.getByRole('button', { name: await ui.t('settings.windowBehavior.awayGuard.preview') }).click();
    const alert = page.getByRole('alert');
    await alert.getByText(await ui.t('settings.windowBehavior.awayGuard.permissionMissing')).waitFor();
    assert.match(await alert.innerText(), /\/Applications\/Cindy Personal\.app/);
    await ui.capture('permission-denied');
    await alert.getByRole('button', { name: await ui.t('regionScreenshot.permission.openSettings') }).click();
    await page.waitForFunction(() => document.documentElement.dataset.openedPermission === 'accessibility');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.ok(await alert.isVisible());
    await ui.emit('systemGrant');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await alert.waitFor({ state: 'hidden' });
  },
};
