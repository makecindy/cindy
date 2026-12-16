import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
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
const longName = 'Production workstation for integration testing 07';
const sixDevices = [...three, device('cloud', 'Cloud computer'), device('ci', 'Build machine')];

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
      data: { devices: three, lamps, taskDevice: 'studio', stored: { 'sidebar.deviceView.v1': 'list' } },
    },
    devices: {
      about: 'Three computers fit on one row with All and their existing lamps',
      data: {
        devices: three.slice(0, 2),
        width: 360,
        lamps,
        selection: ['mbp'],
      },
    },
    six: {
      about: 'Six computers: the current one stays visible and the menu has no search yet',
      data: { devices: sixDevices, selection: ['ci'], lamps, width: 360 },
    },
    seven: {
      about: 'Seven computers: the overflow menu becomes searchable',
      data: { devices: [...sixDevices, device('imac', 'iMac')], selection: ['ci'], lamps, width: 360 },
    },
    long: {
      about: 'The selected long name keeps its suffix and full accessible label in a narrow sidebar',
      data: { devices: [device('long', longName)], selection: ['long'] },
    },
    many: {
      about:
        'Nine computers in a narrow sidebar: the selected one stays visible beside More',
      data: {
        devices: [
          ...sixDevices,
          device('imac', 'iMac'),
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
    assert.ok(await labels.evaluate(node => node.scrollWidth <= node.clientWidth));
    const all = await ui.t('ccAgent.sidebar.machineSwitcher.allMachines');
    if (ui.case === 'long') {
      const selected = labels.getByRole('button', { name: longName });
      assert.equal(await selected.getAttribute('aria-pressed'), 'true');
      const suffix = selected.getByText('07', { exact: true });
      const button = await selected.boundingBox();
      const end = await suffix.boundingBox();
      assert.ok(end.x + end.width <= button.x + button.width);
      return;
    }
    if (ui.case === 'devices') {
      assert.deepEqual(await labels.getByRole('button').allTextContents(), [
        all,
        local,
        'MacBook Pro',
        'Mac Studio',
      ]);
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
      await labels.getByRole('button', { name: all, exact: true }).click();
      assert.equal(await labels.getByRole('button', { name: all, exact: true }).getAttribute('aria-pressed'), 'true');
      return;
    }

    assert.deepEqual(await labels.getByRole('button').allTextContents(), [
      all,
      ...(ui.case === 'many' ? [] : [local]),
      'Build machine',
      await ui.t('sidebar.navigation.more'),
    ]);
    await labels
      .getByRole('button', { name: await ui.t('ccAgent.sidebar.deviceView.moreDevices') })
      .click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    const menuBox = await menu.boundingBox();
    assert.ok(
      menuBox.x >= 0 && menuBox.x + menuBox.width <= ui.viewport.width,
      'overflow menu stays inside the window',
    );
    assert.equal(await menu.getByRole('menuitem').count(), { six: 4, seven: 5, many: 8 }[ui.case]);
    const search = menu.getByRole('searchbox');
    assert.equal(await search.count(), ui.case === 'six' ? 0 : 1);
    await ui.capture('more-devices');
    if (ui.case !== 'six') {
      await search.fill('IMAC');
      assert.equal(await menu.getByRole('menuitem').count(), 1);
      await menu.getByRole('menuitem', { name: 'iMac' }).click();
      assert.equal(await labels.getByRole('button', { name: 'iMac' }).getAttribute('aria-pressed'), 'true');
    }
  },
};
