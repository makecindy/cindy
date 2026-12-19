import assert from 'node:assert/strict';
export default {
  name: 'remote-desktop-input', entry: './fixture.tsx',
  viewport: { width: 1000, height: 700 },
  real: 'RemoteDesktopViewerWindow, DesktopViewerController, shared error classification and localized text',
  notCovered: 'Host API is a scenario fixture; actual XTest injection and Air-to-GX102 transport are not exercised',
  cases: {
    'file-progress': { about: 'A file transfer shows its progress and can be cancelled' },
    'file-paused': { about: 'An interrupted file drag offers resume and cancel' },
    'multi-display': { about: 'Mac remote control follows windows by default and allows explicit manual moves' },
    default: { about: 'Unsupported desktop input explains compatibility, not missing permission' },
    permission: { about: 'An actual missing permission retains the permission guidance' },
    'saved-unlock': { about: 'The security panel shows the saved Keychain preference before the first frame' },
  },
  async check(page, ui) {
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
