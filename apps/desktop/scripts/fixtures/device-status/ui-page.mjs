import assert from 'node:assert/strict';

const UPDATE_PHASES = {
  'update-ready': 'Five computers and this one are due; nothing has started',
  'update-running': 'One computer is done, one restarts, one cloud computer updates, two wait their turn',
  'update-waiting': 'The remaining computers wait until nobody uses them',
  'update-halted': 'The first computer did not come back, so the others stay untouched',
  'update-failed': 'One download failed, the others are done',
  'update-last': 'Only this computer is left',
  'update-done': 'Every computer that can be reached is up to date',
};

const row = (page, id) => page.locator(`[data-status-row="${id}"]`);
const detail = (page, tab) => page.getByTestId(`device-status-page-${tab}`);
const focusedRow = (page) => page.evaluate(() => document.activeElement?.getAttribute('data-status-row') ?? null);

async function button(scope, ui, key, values, exact = true) {
  return scope.getByRole('button', { name: await ui.t(key, values), exact });
}

async function press(scope, ui, key, values) {
  await (await button(scope, ui, key, values)).click();
}

async function declineConfirm(page, ui, name) {
  const confirm = page.getByRole('alertdialog');
  await confirm.waitFor();
  await ui.capture(name);
  await press(confirm, ui, 'commonUi.confirmDialog.cancel');
  await confirm.waitFor({ state: 'detached' });
  await page.locator('.status-devices').waitFor();
}

async function moveBetweenDevices(page, ui) {
  const ids = await page.locator('[data-status-row]').evaluateAll((rows) => rows.map((node) => node.dataset.statusRow));
  const opened = await focusedRow(page);
  assert.equal(await row(page, opened).getAttribute('aria-current'), 'true');
  await page.keyboard.press('ArrowDown');
  const next = ids[ids.indexOf(opened) + 1];
  assert.equal(await focusedRow(page), next);
  assert.equal(await row(page, opened).getAttribute('aria-current'), 'true');
  await page.keyboard.press('Enter');
  await page.waitForFunction((id) => document.querySelector(`[data-status-row="${id}"]`)?.getAttribute('aria-current') === 'true', next);
  assert.equal(await focusedRow(page), next);
  await ui.capture('next-device');

  const search = page.getByRole('textbox', { name: await ui.t('statusDevices.list.search') });
  await search.fill('Mac Studio');
  await row(page, 'studio').waitFor();
  assert.equal(await row(page, 'iphone').count(), 0);
  await ui.capture('search');
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  await row(page, 'iphone').waitFor();
}

async function manageDevice(page, ui) {
  const name = 'Mac Studio · v0.1.193';
  const pane = detail(page, 'devices');
  await (await button(pane, ui, 'settings.devices.actions.powerAria', { name })).click();
  await ui.capture('power-menu');
  await page.getByRole('menuitem', { name: await ui.t('settings.devices.wol.restartButton') }).click();
  await declineConfirm(page, ui, 'restart-confirm');
  await press(pane, ui, 'settings.devices.control.disconnectAllShort');
  await declineConfirm(page, ui, 'disconnect-confirm');

  const more = await button(pane, ui, 'settings.devices.actions.menuAria', { name });
  await more.click();
  await ui.capture('more-menu');
  await page.getByRole('menuitem', { name: await ui.t('settings.devices.rename') }).click();
  const field = pane.getByRole('textbox', { name: await ui.t('statusDevices.nameLabel') });
  await field.waitFor();
  assert.ok(await field.evaluate((node) => node === document.activeElement));
  await field.press('Escape');
  await field.waitFor({ state: 'detached' });

  await more.click();
  await page.getByRole('menuitem', { name: await ui.t('remoteDevice.iconEditor.edit') }).click();
  await page.getByRole('dialog', { name: await ui.t('remoteDevice.iconEditor.title') }).waitFor();
  await ui.capture('icon-editor');
  await press(page, ui, 'remoteDevice.iconEditor.cancel');

  await pane.evaluate((node) => node.scrollTo(0, node.scrollHeight));
  await ui.capture('scrolled');
}

async function wakeDevice(page, ui) {
  await press(detail(page, 'devices'), ui, 'statusDevices.device.action.wake');
  await detail(page, 'devices').getByText(await ui.t('statusDevices.device.status.waking')).waitFor();
  await ui.capture('waking');
  await page.locator('[data-status-group="online"] [data-status-row="office"]').waitFor();
}

async function reconnectCloudComputer(page, ui) {
  await row(page, 'sv').click();
  await ui.capture('unreachable');
  await press(detail(page, 'devices'), ui, 'cloudComputer.menu.reconnect');
  await (await button(page, ui, 'cloudComputer.reconnect.startAction')).waitFor();
  await ui.capture('reconnect');
  await press(page, ui, 'commonUi.confirmDialog.cancel');
  await row(page, 'gz').click();
  await ui.capture('blocked');
}

async function deployRelay(page, ui) {
  const pane = detail(page, 'network');
  await press(pane, ui, 'settings.remoteControl.relay.actions.deploy');
  await page.getByRole('dialog', { name: await ui.t('settings.remoteControl.relay.deploy.title') }).waitFor();
  await ui.capture('deploy');
  await page.keyboard.press('Escape');
  await pane.waitFor();
  await pane.evaluate((node) => node.scrollTo(0, node.scrollHeight));
  await ui.capture('scrolled');
}

async function pairPhone(page, ui) {
  const show = await button(page, ui, 'statusDevices.start.phone.action');
  await show.click();
  await (await button(page, ui, 'sidebar.mobileDownload.close')).waitFor();
  await ui.capture('pair');
  await page.keyboard.press('Escape');
  await show.waitFor();
  assert.ok(await show.evaluate((node) => node === document.activeElement));
}

async function grantPermission(page, ui) {
  const pane = detail(page, 'this-device');
  const missing = pane.getByText(await ui.t('statusDevices.self.desktop.missing', { permissions: await ui.t('remoteDesktop.accessibility') }));
  await missing.waitFor();
  await press(pane, ui, 'remoteDesktop.openPermissionSettings');
  await missing.waitFor({ state: 'detached' });
}

async function switchPanes(page, ui) {
  await row(page, 'win4090').click();
  const back = await button(page, ui, 'statusDevices.list.back');
  await back.waitFor();
  assert.equal(await row(page, 'win4090').isVisible(), false);
  assert.ok(await back.evaluate((node) => node === document.activeElement));
  await ui.capture('detail');
  await detail(page, 'devices').evaluate((node) => node.scrollTo(0, node.scrollHeight));
  await ui.capture('scrolled');
  await back.click();
  await row(page, 'win4090').waitFor();
  assert.equal(await focusedRow(page), 'win4090');
}

async function askBeforeUpdating(page, ui) {
  const pane = detail(page, 'updates');
  await (await button(pane, ui, 'statusDevices.update.action.now')).first().click();
  await declineConfirm(page, ui, 'update-now-confirm');
}

async function finishThisComputer(page, ui) {
  const pane = detail(page, 'updates');
  await press(pane, ui, 'statusDevices.update.action.restartNow');
  await pane.getByText(await ui.t('statusDevices.update.step.downloading')).waitFor();
  await ui.capture('installing');
}

async function updateEverything(page, ui) {
  const pane = detail(page, 'updates');
  await press(pane, ui, 'statusDevices.update.action.all');
  await pane.getByText(await ui.t('statusDevices.update.step.downloading')).first().waitFor();
  await ui.capture('first');
  await pane.getByText(await ui.t('statusDevices.update.step.relaunching')).first().waitFor();
  await page.waitForTimeout(1_200);
  assert.equal(await page.locator('[data-status-group="offline"]').count(), 0);
  await ui.capture('restarting');
  await pane.getByText(await ui.t('statusDevices.update.row.done'), { exact: true }).first().waitFor({ timeout: 30_000 });
  await ui.capture('proven');
  await pane.getByText(await ui.t('statusDevices.update.last.title')).waitFor({ timeout: 60_000 });
  assert.equal(await pane.getByText(await ui.t('statusDevices.update.row.done'), { exact: true }).count(), 4);
  await ui.capture('last');
}

async function openDeviceWhileUnread(page, ui) {
  assert.equal(await page.getByRole('switch', { name: await ui.t('statusDevices.self.control.allow') }).count(), 0);
  await page.locator('[data-status-row="macmini"]').click();
  await page.getByText(await ui.t('statusDevices.device.access.in')).waitFor();
  await ui.capture('device');
}

const STEPS = {
  attention: moveBetweenDevices,
  device: manageDevice,
  wake: wakeDevice,
  cloud: reconnectCloudComputer,
  'own-relay': deployRelay,
  empty: pairPhone,
  'self-permission': grantPermission,
  'self-twin': async (page, ui) => {
    await press(detail(page, 'this-device'), ui, 'statusDevices.self.action.newIdentity');
    await declineConfirm(page, ui, 'identity-confirm');
  },
  narrow: switchPanes,
  'self-unread': openDeviceWhileUnread,
  'update-waiting': askBeforeUpdating,
  'update-last': finishThisComputer,
  live: updateEverything,
};

export default {
  name: 'device-status',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 760 },
  real: 'DeviceStatusModal with its list, device, this-computer, network and update pages, the update queue and all hooks behind them',
  notCovered: 'Live device discovery, sign-in, real downloads and restarts, waking, SSH and remote desktop sessions.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => globalThis.__uiPageAuth; export const useOptionalAuthUser = () => globalThis.__uiPageAuth.user; export const useOptionalDataOwnerGeneration = () => 0;',
    },
  },
  cases: {
    default: { about: 'Four devices, nothing to do: opens on this computer' },
    attention: { about: 'Nineteen devices; opens on the first one that needs attention' },
    device: { about: 'A computer two devices are connected to, with running tasks' },
    'app-closed': { about: 'An online computer whose app is closed; remote desktop still works' },
    'in-use': { about: 'Three devices use this computer' },
    wake: { about: 'An offline computer that another one can wake' },
    cloud: { about: 'Cloud computers in every state' },
    network: { about: 'Connection graph, relay, recent activity and traffic' },
    'own-relay': { about: 'A relay on the user’s own server with one join request' },
    'relay-down': { about: 'The relay is unreachable; direct connections stay' },
    'self-off': { about: 'This computer does not accept remote control' },
    'self-permission': { about: 'This computer lacks system permissions' },
    'self-windows-persistent': { about: 'Windows lock screen approval survives restarts and routine updates' },
    'self-windows-session': { about: 'Windows lock screen approval lasts only for this session' },
    'self-removed': { about: 'This computer was removed from the account' },
    'self-twin': { about: 'Another computer has the same identity' },
    ...Object.fromEntries(Object.entries(UPDATE_PHASES).map(([name, about]) => [name, { about }])),
    crowd: { about: 'Thirty devices with search' },
    empty: { about: 'No other device yet' },
    loading: { about: 'The device list has not arrived' },
    failed: { about: 'The device list could not be read' },
    'self-unread': { about: 'The state of this computer could not be read' },
    'signed-out': { about: 'Not signed in' },
    narrow: { about: 'One pane at a time in a narrow window', viewport: { width: 620, height: 720 } },
    live: { about: 'Updates every computer from start to finish against a simulated fleet', timeout: 120_000 },
  },
  async ready(page) {
    await page.getByRole('button').click();
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(900);
  },
  async check(page, ui) {
    assert.equal(await page.getByRole('dialog').count(), 1);
    if (ui.case === 'self-windows-persistent' || ui.case === 'self-windows-session') {
      const hint = ui.case === 'self-windows-persistent' ? 'remoteDesktop.windowsPersistentReady' : 'statusDevices.self.lock.ready';
      await detail(page, 'this-device').getByText(await ui.t(hint), { exact: true }).waitFor();
    }
    if (ui.case === 'app-closed') {
      const label = await ui.t('settings.devices.status.appNotRunning');
      await row(page, 'macmini').getByText(label, { exact: true }).waitFor();
      await detail(page, 'devices').getByText(label).waitFor();
      assert.equal(await (await button(detail(page, 'devices'), ui, 'remoteDesktop.title')).isEnabled(), true);
    }
    await ui.capture('open');
    await STEPS[ui.case]?.(page, ui);
  },
};
