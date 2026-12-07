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

/** Main task list header: one list by default, device labels after switching the view. */
export default {
  name: 'sidebar-device-view',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 420 },
  real: 'MainListScopeHeader, DeviceViewToggle, DeviceChipStrip, MachineSwitcherMenu, deviceViewPrefs, SegmentedControl, shared dropdown menu, themes and translations',
  notCovered:
    'Device discovery, the per-device lamp sources and the task rows below the header; the selection and stored view are in-memory stand-ins, and the display-settings popover is left out.',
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
    // Selection lives in memory so a label click repaints like the real store.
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
        'Several devices: the list keeps its header and gains the view switch; switching shows device labels',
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
      about: 'Only this computer: no switch and no labels, even with the device view stored',
      data: { devices: [], lamps: {}, stored: { 'sidebar.deviceView.v1': 'devices' } },
    },
  },
  async ready(page) {
    await page.getByTestId('device-view-header').waitFor();
  },
  async check(page, ui) {
    const viewSwitch = page.getByRole('radiogroup', {
      name: await ui.t('ccAgent.sidebar.deviceView.label'),
    });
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

    if (ui.case === 'single') {
      assert.equal(await viewSwitch.count(), 0, 'no view switch with only this computer');
      assert.equal(await labels.count(), 0, 'no device labels with only this computer');
      return;
    }
    await inside(viewSwitch, 'view switch');

    if (ui.case === 'default') {
      assert.equal(await labels.count(), 0, 'one list by default');
      await viewSwitch
        .getByRole('radio', { name: await ui.t('ccAgent.sidebar.deviceView.devices') })
        .click();
      await labels.waitFor();
      // The open task lives on Mac Studio, so the device view lands there.
      assert.equal(
        await labels.getByRole('button', { name: 'Mac Studio' }).getAttribute('aria-pressed'),
        'true',
      );
      await ui.capture('after-switch');
      await viewSwitch
        .getByRole('radio', { name: await ui.t('ccAgent.sidebar.deviceView.list') })
        .click();
      await labels.waitFor({ state: 'detached' });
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

    // many: local + first two devices stay, the selected overflow device takes the last slot.
    assert.deepEqual(await labels.getByRole('button').allTextContents(), [
      local,
      'MacBook Pro',
      'Mac Studio',
      'Build machine',
      '+5',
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
    assert.equal(await menu.getByRole('menuitem').count(), 5);
    await ui.capture('more-devices');
  },
};
