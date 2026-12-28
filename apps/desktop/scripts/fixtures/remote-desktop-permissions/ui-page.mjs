import assert from 'node:assert/strict';

export default {
  name: 'remote-desktop-permissions',
  entry: './fixture.tsx',
  viewport: { width: 600, height: 560 },
  real: 'RemoteDesktopHost, RemoteDesktopSetting and the permission list, including the app identity, details and focus rechecks.',
  notCovered:
    'Windows service operations, the macOS permission service, System Settings and the native drag guide are simulated or outside the renderer.',
  cases: {
    'windows-consent': {
      about: 'Review which user keeps access, authorize once, and see the persistent status.',
      data: { windows: 'missing' },
      viewport: { width: 500, height: 360 },
    },
    'windows-revoke': {
      about: 'Remove the service even after remote desktop has been switched off.',
      data: { windows: 'ready', enabled: false },
      viewport: { width: 360, height: 360 },
    },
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
    'mac-legacy-drop': {
      about: 'macOS 27.2.9 still accepts direct list drops for both permissions.',
      data: { flow: true, modal: true, macSystemVersion: '27.2.9', osRelease: '27.3.0' },
      viewport: { width: 420, height: 600 },
    },
    'mac-permission-picker': {
      about: 'macOS 27.3 uses the recording picker, then the control list and info button.',
      data: { flow: true, modal: true, macSystemVersion: '27.3', osRelease: '26.3.0' },
      viewport: { width: 420, height: 600 },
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
      about: 'macOS 27.3 asks for System & App Protection Override and explains whole-Mac control',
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
    if (ui.data.windows) {
      const root = page.getByTestId('remote-desktop-permissions');
      const revoke = ui.case === 'windows-revoke';
      const label = await ui.t(revoke ? 'remoteDesktop.windowsDisable' : 'remoteDesktop.windowsEnable');
      const action = root.getByRole('button', { name: label, exact: true });
      const status = await ui.t(revoke ? 'remoteDesktop.windowsRegistered' : 'remoteDesktop.windowsPersistentHint');
      await root.getByText(status, { exact: true }).waitFor();
      await action.waitFor();
      if (ui.role === 'before') return;
      await action.click();
      if (revoke) {
        await root.getByText(await ui.t('remoteDesktop.windowsTitle'), { exact: true }).waitFor({ state: 'hidden' });
        assert.equal(await root.getByRole('switch').getAttribute('aria-checked'), 'false');
      } else {
        await root.getByText(await ui.t('remoteDesktop.windowsPersistentReady'), { exact: true }).waitFor();
        await root.getByRole('button', { name: await ui.t('remoteDesktop.windowsDisable') }).waitFor();
      }
      return;
    }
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
  const app = await dialog.getByTestId('permission-listed-app').locator('p').first().innerText();
  const legacy = ui.case === 'retry' || ui.case === 'mac-legacy-drop';
  const hint = (key) => ui.t(legacy ? 'remoteDesktop.standbyDragHint' : key, { app });
  await dialog.getByText(await hint('remoteDesktop.standbyPickerHint'), { exact: true }).waitFor();
  await ui.capture('permissions');
  if (ui.case === 'mac-permission-picker') {
    await input.click();
    await dialog
      .getByText(await hint('remoteDesktop.standbyControlHint'), { exact: true })
      .waitFor();
  }
  await screen.click();
  await dialog.getByText(await hint('remoteDesktop.standbyPickerHint'), { exact: true }).waitFor();
  assert.equal(
    await page.evaluate(() => document.documentElement.dataset.permission),
    'screenRecording',
  );
  await ui.emit('systemGrant', 'screenRecording');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await screen.waitFor({ state: 'detached' });
  await dialog.getByText(await hint('remoteDesktop.standbyControlHint'), { exact: true }).waitFor();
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
