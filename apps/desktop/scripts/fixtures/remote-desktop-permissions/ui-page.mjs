import assert from 'node:assert/strict';

export default {
  name: 'remote-desktop-permissions',
  entry: './fixture.tsx',
  viewport: { width: 600, height: 560 },
  real: 'RemoteDesktopHost, RemoteDesktopSetting and the permission list, including the app identity, details and focus rechecks.',
  notCovered:
    'The macOS permission service, System Settings and the native drag guide are simulated or outside the renderer.',
  cases: {
    dialog: {
      about: 'First-time setup or an upgrade with both permissions missing.',
      data: { flow: true, modal: true, osRelease: '27.3.0' },
      viewport: { width: 640, height: 560 },
    },
    settings: {
      about: 'Grant both permissions from Remote Connection settings.',
      data: { flow: true, osRelease: '27.3.0' },
      viewport: { width: 520, height: 830 },
    },
    retry: {
      about: 'Retry screen recording in another window on an earlier version of macOS.',
      data: { flow: true, modal: true, osRelease: '26.4.0' },
      viewport: { width: 360, height: 600 },
    },
    default: {
      about:
        'The background service still needs both permissions and names the app to look for in System Settings',
    },
    partial: {
      about: 'Screen recording is on; only keyboard and mouse control is left',
      data: { screenRecording: 'granted' },
    },
    modern: {
      about: 'macOS 27 asks for System & App Protection Override and explains whole-Mac control',
      data: { osRelease: '27.3.0', screenRecording: 'granted', appName: 'Cindy 远程桌面' },
    },
    'generic-icon': {
      about: 'An older service bundle without its own icon still shows the exact list name',
      data: { icon: false },
    },
    details: {
      about: 'More details keeps the longer instructions one click away',
      data: { expand: true },
    },
    ready: {
      about: 'Both permissions are on and the extra guidance steps away',
      data: { screenRecording: 'granted', accessibility: 'granted' },
    },
  },
  async check(page, ui) {
    if (ui.data.flow) return checkPermissionFlow(page, ui);
    const root = page.getByTestId('remote-desktop-permissions');
    await root.getByText(await ui.t('remoteDesktop.screenRecording'), { exact: true }).waitFor();
    if (ui.data.expand) {
      await root.getByText(await ui.t('remoteDesktop.standbySteps')).click();
      await root
        .getByText(await ui.t('remoteDesktop.screenRecordingHelp', { app: 'CindyRemoteDaemon' }))
        .waitFor();
      return;
    }
    if (ui.case === 'ready') {
      await root.getByText(await ui.t('remoteDesktop.permissionsReady')).waitFor();
      return;
    }
    const identity = root.getByTestId('permission-listed-app');
    await identity.getByText(ui.data.appName ?? 'CindyRemoteDaemon', { exact: true }).waitFor();
    assert.equal(await identity.locator('img').count(), ui.data.icon === false ? 0 : 1);
    const action = root
      .getByRole('button', {
        name: new RegExp(await ui.t('regionScreenshot.permission.openSettings')),
      })
      .first();
    await action.click();
    await page.waitForFunction(() => document.documentElement.dataset.permission);
    const opened = await page.evaluate(() => document.documentElement.dataset.permission);
    assert.equal(
      opened,
      ui.data.screenRecording === 'granted' ? 'accessibility' : 'screenRecording',
    );
  },
};

async function checkPermissionFlow(page, ui) {
  const inline = ui.case === 'settings';
  const dialog = page.getByRole(inline ? 'main' : 'dialog');
  if (ui.role === 'before') {
    await page.getByTestId('permission-listed-app').waitFor();
    await ui.capture('permissions');
    return;
  }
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
}
