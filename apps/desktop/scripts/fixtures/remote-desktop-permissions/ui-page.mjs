import assert from 'node:assert/strict';

export default {
  name: 'remote-desktop-permissions',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 560 },
  real: 'RemoteDesktopHost, RemoteDesktopSetting and the permission list, including the app identity, details and focus rechecks.',
  notCovered:
    'The macOS permission service, System Settings and the native drag guide are simulated or outside the renderer.',
  cases: {
    default: { about: 'The standalone app needs both permissions on macOS 27.3.' },
    settings: {
      about: 'The same permissions inside Remote Connection settings.',
      viewport: { width: 520, height: 830 },
    },
    retry: {
      about: 'Retry screen recording in another window on an earlier version of macOS.',
      viewport: { width: 360, height: 600 },
    },
  },
  async check(page, ui) {
    const inline = ui.case === 'settings';
    const dialog = page.getByRole(inline ? 'main' : 'dialog');
    await dialog.getByText(await ui.t('remoteDesktop.standbyIntro')).waitFor();
    const settings = await ui.t('regionScreenshot.permission.openSettings');
    const first =
      ui.case === 'retry' ? await ui.t('remoteDesktop.openPermissionInNewWindow') : settings;
    const screen = dialog.getByRole('button', {
      name: [await ui.t('remoteDesktop.screenRecording'), first].join(' '),
    });
    const input = dialog.getByRole('button', {
      name: [await ui.t('remoteDesktop.accessibility'), settings].join(' '),
    });
    await input.waitFor();
    await screen.waitFor();
    await ui.capture('permissions');
    await screen.click();
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.permission),
      'screenRecording',
    );
    await ui.emit('systemGrant', 'screenRecording');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await screen.waitFor({ state: 'detached' });
    await input.click();
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.permission),
      'accessibility',
    );
    await dialog.getByText(await ui.t('remoteDesktop.standbySteps')).click();
    await ui.capture('control');
    await ui.emit('systemGrant', 'accessibility');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dialog.getByText(await ui.t('remoteDesktop.permissionsReady')).waitFor();
    assert.equal(await dialog.locator('details').count(), 0);
    await ui.capture('ready');
    if (inline) return;
    await dialog
      .getByRole('button', { name: await ui.t('remoteDesktop.closePermissionGuide') })
      .click();
    await dialog.waitFor({ state: 'detached' });
  },
};
