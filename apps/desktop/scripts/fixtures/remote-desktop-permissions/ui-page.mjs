import assert from 'node:assert/strict';

export default {
  name: 'remote-desktop-permissions',
  entry: './fixture.tsx',
  viewport: { width: 600, height: 560 },
  real: 'RemoteDesktopSetting, RemoteDesktopPermissions, ComputerPermissionRow, themes and translations',
  notCovered: 'Real daemon permission reads, the native System Settings guide and Finder; covered by standbyGuide and native helper tests',
  cases: {
    default: { about: 'The background service still needs both permissions and names the app to look for in System Settings' },
    partial: { about: 'Screen recording is on; only keyboard and mouse control is left', data: { screenRecording: 'granted' } },
    modern: {
      about: 'macOS 27 asks for System & App Protection Override and explains whole-Mac control',
      data: { osRelease: '27.3.0', screenRecording: 'granted', appName: 'Cindy 远程桌面' },
    },
    'generic-icon': {
      about: 'An older service bundle without its own icon still shows the exact list name',
      data: { icon: false },
    },
    details: { about: 'More details keeps the longer instructions one click away', data: { expand: true } },
    ready: { about: 'Both permissions are on and the extra guidance steps away', data: { screenRecording: 'granted', accessibility: 'granted' } },
  },
  async check(page, ui) {
    const root = page.getByTestId('remote-desktop-permissions');
    await root.getByText(await ui.t('remoteDesktop.screenRecording'), { exact: true }).waitFor();
    if (ui.data.expand) {
      await root.getByRole('button', { name: await ui.t('settings.computerUse.directControl.permissions.moreDetails') }).click();
      await root.getByText(await ui.t('remoteDesktop.screenRecordingHelp', { app: 'CindyRemoteDaemon' })).waitFor();
      return;
    }
    if (ui.case === 'ready') {
      await root.getByText(await ui.t('remoteDesktop.permissionsReady')).waitFor();
      return;
    }
    const action = root.getByRole('button', { name: new RegExp(await ui.t('remoteDesktop.openPermissionSettings')) }).first();
    await action.click();
    await page.waitForFunction(() => document.documentElement.dataset.openedPermission);
    const opened = await page.evaluate(() => document.documentElement.dataset.openedPermission);
    assert.equal(opened, ui.data.screenRecording === 'granted' ? 'accessibility' : 'screenRecording');
  },
};
