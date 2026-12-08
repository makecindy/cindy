import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const devices = [
  { deviceId: 'studio', name: 'Mac Studio', platform: 'darwin', modelLabel: 'Mac Studio' },
  { deviceId: 'home-pc', name: 'Home PC', platform: 'win32', modelLabel: null },
  { deviceId: 'mbp', name: 'MacBook Pro', platform: 'darwin', modelLabel: 'MacBook Pro' },
];

export default {
  name: 'pinned-device-names',
  entry: './fixture.tsx',
  viewport: { width: 320, height: 340 },
  real: 'PinnedSection, SessionItem, SessionCard (list / card), ProjectNode header, SidebarDeviceNameMark, LinkedDeviceIcon, sidebar row identity rules, themes and translations',
  notCovered:
    'Machine switching itself (the pinned list is passed in already scoped to all devices), live device-link presence, the device info card on hover, drag reordering.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });',
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `export const useDeviceLinkDeviceList = () => ${data}.devices;
export const useDeviceLinkDeviceIconInputs = (target) => {
  const device = ${data}.devices.find((entry) => entry.deviceId === target);
  return device
    ? { deviceId: device.deviceId, platform: device.platform, modelLabel: device.modelLabel, osVersion: null, app: null, name: device.name }
    : null;
};`,
    },
  },
  cases: {
    default: {
      about: 'Text rows: local pin has no mark; Mac Studio, an offline Home PC and a MacBook Pro project are named',
      data: { devices },
      storage: { 'sidebar.cardMode': 'text' },
    },
    list: {
      about: 'List rows: the device name sits after the title',
      data: { devices },
      storage: { 'sidebar.cardMode': 'list' },
    },
    card: {
      about: 'Cards: the device name sits in the footer line',
      data: { devices },
      storage: { 'sidebar.cardMode': 'card' },
      viewport: { width: 320, height: 520 },
    },
    single: {
      about: 'Only this computer: pinned rows carry no device mark at all',
      data: { devices: [] },
      storage: { 'sidebar.cardMode': 'text' },
    },
  },
  async ready(page) {
    await page.getByText('整理本周的发布说明').first().waitFor();
  },
  async check(page, ui) {
    const marks = page.locator('[data-sidebar-device-name]');
    if (ui.case === 'single') {
      assert.equal(await marks.count(), 0, 'no device marks with only this computer');
      return;
    }
    const names = page.locator('[data-sidebar-device-name-text]');
    assert.deepEqual(
      (await names.allInnerTexts()).map((text) => text.trim()),
      ['Mac Studio', 'Home PC', 'MacBook Pro'],
      'every pin from another computer names it, in pinned order',
    );
    const subject = await page.locator('[data-ui-page-subject]').boundingBox();
    for (const [index, mark] of (await marks.all()).entries()) {
      const box = await mark.boundingBox();
      const name = await names.nth(index).boundingBox();
      assert.ok(name.width <= 76.5, `device name stays within 76px (got ${name.width})`);
      assert.ok(box.x + box.width <= subject.x + subject.width, 'device mark stays inside the sidebar');
    }
    const offline = marks.nth(1);
    assert.equal(await offline.locator('svg.lucide-monitor-off').count(), 1, 'offline device uses the off glyph');
    assert.equal(
      (await offline.locator('.sr-only').innerText()).trim(),
      await ui.t('ccAgent.remoteSession.actionsUnavailable'),
      'offline mark explains the read-only state to screen readers',
    );
    assert.equal(
      await page.locator('[data-device-info-trigger]').count(),
      3,
      'only the three device-name marks open the device card',
    );
  },
};
