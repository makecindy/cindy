import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const longDeviceName = 'iMac Studio Engineering 2026';
const device = (deviceId, name, patch = {}) => ({
  deviceId,
  name,
  status: 'connected',
  online: true,
  ...patch,
});
const three = [
  device('mbp', 'MacBook Pro'),
  device('studio', 'Mac Studio'),
  device('pc', 'Home PC', { status: 'connecting', online: false }),
];
const lamps = {
  local: { running: true, dotTone: null },
  mbp: { running: true, dotTone: 'awaiting' },
  studio: { running: false, dotTone: 'done' },
};

export default {
  name: 'sidebar-device-view',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 420 },
  real: 'MainListScopeHeader, DeviceChipStrip, MachineSwitcherMenu, deviceViewPrefs, shared dropdown menu, themes and translations',
  notCovered:
    'Device discovery, the per-device lamp sources and the task rows below the header; the selection and stored view are in-memory stand-ins. The device-bar choice lives in the display-settings popover, which is left out here (covered by unit tests).',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture" });',
    },
    'src/renderer/hooks/useActiveMainView': {
      partial: 'export const useActiveMainView = () => ({ navigateToView() {} });',
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList = () => [];',
    },
    'src/renderer/features/device-link/remoteProjectsStore': {
      partial: `export const getSessionDeviceId = () => ${data}.taskDevice;`,
    },
    'src/renderer/features/device-link/useMachineSwitcher': {
      partial: `import { useSyncExternalStore as __sync } from 'react';
const __subs = new Set(); let __selection;
const __get = () => __selection ?? ${data}.selection ?? 'all';
const __set = (next) => { __selection = next; __subs.forEach((notify) => notify()); };
const __subscribe = (notify) => { __subs.add(notify); return () => __subs.delete(notify); };
export const useRemoteSessionBootstrapLoading = () => false;
export const useMachineSwitcher = () => {
  const selectedDeviceId = __sync(__subscribe, __get);
  return {
    devices: ${data}.devices, selectedDeviceId, hasRemote: ${data}.devices.length > 0, select: __set,
    toggle: (id) => {
      const current = selectedDeviceId === 'all' ? [] : selectedDeviceId;
      const next = current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id];
      __set(next.length ? next : 'all');
    },
  };
};`,
    },
    'src/renderer/lib/sidebarOwnerStorage': {
      partial: `const __stored = new Map();
export const readSidebarOwnerStorage = (key) => __stored.get(key) ?? ${data}.stored?.[key] ?? null;
export const writeSidebarOwnerStorage = (key, _owner, value) => { __stored.set(key, value); return true; };`,
    },
    'src/renderer/features/cc-agent/sidebar/SidebarFilterPopover':
      'export const SidebarFilterPopover = () => null;',
  },
  cases: {
    default: {
      about:
        'Several devices with the device bar hidden: the header stays as it was and shows no labels',
      data: { devices: three, lamps, taskDevice: 'studio' },
    },
    devices: {
      about: 'Device view: one device selected, lamps on the others, an offline device',
      data: {
        devices: three,
        lamps,
        selection: ['mbp'],
        stored: { 'sidebar.deviceView.v1': 'devices' },
      },
    },
    many: {
      about:
        'Nine devices: four labels stay, the rest sit under +N and the selected one is promoted',
      data: {
        devices: [
          ...three,
          device('cloud', 'Cloud computer'),
          device('ci', 'Build machine'),
          device('imac', longDeviceName),
          device('win', 'Windows test machine', { status: 'rejected' }),
          device('cloud2', 'Cloud computer 2'),
        ],
        lamps: {
          ...lamps,
          ci: { running: true, dotTone: null },
          imac: { running: false, dotTone: 'error' },
        },
        selection: ['ci'],
        stored: { 'sidebar.deviceView.v1': 'devices' },
      },
    },
    single: {
      about: 'Only this computer: no labels, even with the device bar stored as shown',
      data: { devices: [], lamps: {}, stored: { 'sidebar.deviceView.v1': 'devices' } },
    },
  },
  async ready(page) {
    await page.getByTestId('device-view-header').waitFor();
  },
  async check(page, ui) {
    const labels = page.getByRole('group', {
      name: await ui.t('ccAgent.sidebar.deviceView.devices'),
    });
    const local = await ui.t('ccAgent.sidebar.machineSwitcher.localMachine');
    const sidebar = await page.locator('[data-ui-frame="sidebar"]').boundingBox();
    const inside = async (locator, what) => {
      const box = await locator.boundingBox();
      assert.ok(
        box.x >= sidebar.x && box.x + box.width <= sidebar.x + sidebar.width,
        `${what} stays inside the sidebar`,
      );
    };

    if (ui.case === 'single' || ui.case === 'default') {
      assert.equal(await labels.count(), 0, 'no device labels while the device bar is hidden or unavailable');
      return;
    }

    await inside(labels, 'device labels');
    if (ui.case === 'devices') {
      assert.deepEqual(await labels.getByRole('button').allTextContents(), [
        local,
        'MacBook Pro',
        'Mac Studio',
        'Home PC',
      ]);
      const studio = labels.getByRole('button', { name: 'Mac Studio' });
      const unread = await ui.t('agentIsland.native.summaryUnread');
      assert.equal(await studio.getAttribute('aria-description'), unread);
      await labels.getByRole('button', { name: 'MacBook Pro' }).focus();
      await page.keyboard.press('Tab');
      assert.ok(await studio.evaluate((el) => el === document.activeElement));
      await page.getByRole('tooltip').filter({ hasText: unread }).waitFor({ timeout: 2500 });
      await page.keyboard.press('Tab');
      const offline = await ui.t('ccAgent.sidebar.deviceGroup.offline');
      await page.getByRole('tooltip').filter({ hasText: offline }).waitFor({ timeout: 2500 });
      await ui.capture('offline-keyboard');
      await studio.hover();
      await page.getByRole('tooltip').filter({ hasText: unread }).waitFor();
      await ui.capture('unread-result');
      await labels.getByRole('button', { name: local }).click();
      assert.equal(
        await labels.getByRole('button', { name: local }).getAttribute('aria-pressed'),
        'true',
      );
      assert.equal(
        await labels.getByRole('button', { name: 'MacBook Pro' }).getAttribute('aria-pressed'),
        'false',
      );
      await ui.capture('local-selected');
      return;
    }

    assert.deepEqual(await labels.getByRole('button').allTextContents(), [
      local,
      'MacBook Pro',
      'Mac Studio',
      'Build machine',
      '+5',
    ]);
    const more = labels.getByRole('button', { name: await ui.t('ccAgent.sidebar.deviceView.moreDevices') });
    await more.click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    const menuBox = await menu.boundingBox();
    assert.ok(
      menuBox.x >= 0 && menuBox.x + menuBox.width <= ui.viewport.width,
      'overflow menu stays inside the window',
    );
    assert.equal(await menu.getByRole('menuitem').count(), 5);
    await ui.capture('more-devices');
    const imac = menu.getByRole('menuitem', { name: longDeviceName });
    const name = imac.getByText(longDeviceName, { exact: true });
    const nameWidths = () => name.evaluate((el) => [el.scrollWidth, el.clientWidth]);
    const before = await nameWidths();
    assert.ok(before[0] <= before[1], 'device name fits at rest');
    const error = await ui.t('agentIsland.native.error');
    assert.equal(await imac.getAttribute('aria-description'), error);
    await imac.hover();
    await page.getByRole('tooltip').filter({ hasText: error }).waitFor();
    await ui.capture('error-in-menu');
    const after = await nameWidths();
    assert.ok(after[0] <= after[1], `highlighted name needs ${after[0]}px, has ${after[1]}px`);
    const cloud = menu.getByRole('menuitem', { name: 'Cloud computer', exact: true });
    const expectFocus = (locator) => locator.and(page.locator(':focus')).waitFor({ timeout: 2500 });
    await cloud.hover();
    await expectFocus(cloud);
    await page.getByRole('tooltip').waitFor({ state: 'hidden', timeout: 2500 });
    await page.keyboard.press('ArrowDown');
    await expectFocus(imac);
    await page.getByRole('tooltip').filter({ hasText: error }).waitFor({ timeout: 2500 });
    assert.deepEqual(await nameWidths(), before);
    await page.keyboard.press('Escape');
    await page.getByRole('tooltip').waitFor({ state: 'hidden', timeout: 2500 });
    await ui.capture('escape-from-status');
    await menu.waitFor({ state: 'hidden', timeout: 2500 });
    await expectFocus(more);
    await page.keyboard.press('Enter');
    await menu.waitFor();
    await expectFocus(menu.getByRole('menuitem').first());
    await page.keyboard.press('ArrowDown');
    await expectFocus(cloud);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden', timeout: 2500 });
    await expectFocus(more);
  },
};
