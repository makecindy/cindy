import assert from 'node:assert/strict';
export default {
  name: 'remote-desktop-input', entry: './fixture.tsx',
  viewport: { width: 1000, height: 700 },
  real: 'RemoteDesktopViewerWindow, DesktopViewerController, shared error classification and localized text',
  notCovered: 'Host API is a scenario fixture; actual XTest injection and Air-to-GX102 transport are not exercised',
  cases: {
    floating: { about: 'The same live desktop fits a compact window with local-only controls' },
    'privacy-active': { about: 'Windows shows the physical double Esc gesture after coverage is confirmed' },
    'privacy-unsupported': { about: 'An older Windows host keeps ordinary viewing and disables protected startup' },
    'file-progress': { about: 'A file transfer shows its progress and can be cancelled' },
    'file-paused': { about: 'An interrupted file drag offers resume and cancel' },
    'multi-display': { about: 'Mac remote control follows windows by default and allows explicit manual moves' },
    default: { about: 'Unsupported desktop input explains compatibility, not missing permission' },
    permission: { about: 'An actual missing permission retains the permission guidance' },
    'saved-unlock': { about: 'The security panel shows the saved Keychain preference before the first frame' },
  },
  async check(page, ui) {
    if (ui.case === 'floating') {
      const enter = page.getByRole('button', { name: await ui.t('remoteDesktop.viewer.floatingWindow') });
      await enter.click();
      const restore = page.getByRole('button', { name: await ui.t('remoteDesktop.viewer.restoreWindow') });
      await restore.waitFor();
      await page.setViewportSize({ width: 400, height: 259 });
      await page.locator('#image[src]').waitFor({ state: 'attached' });
      await ui.capture('floating');
      await page.setViewportSize({ width: 320, height: 216 });
      await page.getByRole('button', { name: await ui.t('remoteDesktop.disconnect'), exact: true }).click();
      const dialog = page.getByRole('alertdialog');
      const cancel = dialog.getByRole('button', { name: await ui.t('commonUi.confirmDialog.cancel') });
      await cancel.waitFor();
      const description = dialog.getByText(await ui.t('remoteDesktop.viewer.confirmDisconnectHint'));
      assert.ok(await description.evaluate((text) => text.parentElement.clientHeight >= parseFloat(getComputedStyle(text).lineHeight)));
      await ui.capture('confirm-disconnect');
      await cancel.click();
      await dialog.waitFor({ state: 'hidden' });
      await restore.waitFor();
      await page.locator('.remote-viewer-floating-surface').dblclick();
      await enter.waitFor();
      await page.setViewportSize({ width: 1000, height: 700 });
      return;
    }
    if (ui.case.startsWith('privacy-')) {
      const active = ui.case === 'privacy-active';
      await page.getByRole('button', { name: await ui.t('remoteDesktop.viewer.securityPanel') }).click();
      const panel = page.getByRole('dialog', { name: await ui.t('remoteDesktop.viewer.securityPanel') });
      const toggle = panel.getByRole('switch', { name: await ui.t('remoteDesktop.privacyScreen'), exact: true });
      await toggle.waitFor();
      const hint = await ui.t(active ? 'remoteDesktop.windowsPrivacyActive' : 'remoteDesktop.settingUnsupported');
      await toggle.locator('xpath=ancestor::div[contains(@class,"remote-viewer-preference")]').getByText(hint, { exact: true }).waitFor();
      assert.equal(await toggle.isChecked(), active);
      assert.equal(await toggle.isEnabled(), active);
      return;
    }
    if (ui.case.startsWith('file-')) {
      const status = page.locator('.remote-viewer-feedback[role="status"]').filter({ hasText: '45%' });
      await status.getByRole('button', { name: await ui.t('commonUi.confirmDialog.cancel') }).waitFor();
      if (ui.case === 'file-progress') {
        const progress = status.getByRole('progressbar', { name: await ui.t('remoteDesktop.viewer.fileTransfer') });
        assert.equal(await progress.getAttribute('value'), '0.45');
      } else {
        await status.getByRole('button', { name: await ui.t('remoteDesktop.viewer.fileResume') }).waitFor();
      }
      return;
    }
    if (ui.case === 'multi-display') {
      await page.getByRole('button', { name: await ui.t('remoteDesktop.viewer.displayPanel') }).click();
      const follow = page.getByRole('switch', { name: await ui.t('remoteDesktop.followWindow'), exact: true });
      await follow.waitFor();
      assert.ok(await follow.isChecked());
      await page.getByRole('button', { name: await ui.t('remoteDesktop.moveWindowHere'), disabled: false }).waitFor();
      await ui.capture('follow');
      await follow.click();
      assert.ok(!(await follow.isChecked()));
      return;
    }
    if (ui.case === 'saved-unlock') {
      await page.getByRole('button', { name: await ui.t('remoteDesktop.viewer.securityPanel') }).click();
      for (const key of ['autoUnlock', 'biometricVerification']) {
        const toggle = page.getByRole('switch', { name: await ui.t(`remoteDesktop.${key}`), exact: true, checked: true });
        await toggle.waitFor();
        assert.ok(await toggle.isDisabled(), `${key} waits for the connection before accepting changes`);
      }
      await ui.capture('security');
      return;
    }
    const key = ui.case === 'permission' ? 'permissionHint' : 'inputUnsupported';
    await page.getByText(await ui.t(`remoteDesktop.${key}`), { exact: true }).waitFor();
    if (key === 'inputUnsupported') assert.equal(await page.getByText(await ui.t('remoteDesktop.permissionHint'), { exact: true }).count(), 0);
  },
};
