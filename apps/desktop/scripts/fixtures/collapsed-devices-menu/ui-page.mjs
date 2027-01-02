import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const roster = [
  ['mini', 'Home Mini', 'darwin', true],
  ['build', 'Build Server', 'linux', true],
  ['laptop', 'Travel Laptop', 'darwin', false],
  ['studio', 'Studio Desktop', 'darwin', true],
  ['office', 'Office PC', 'win32', true],
];
const devices = roster.map(([deviceId, name, , online]) => ({
  deviceId, name, online, status: online ? 'connected' : 'connecting',
}));
const directory = [
  { deviceId: 'fixture-local', name: 'This Mac', platform: 'darwin', online: true, isSelf: true },
  ...roster.map(([deviceId, name, platform, online]) => ({
    deviceId, name, platform, online, isSelf: false, remoteControlEnabled: true, controlEnabled: true,
    remoteDesktopEnabled: deviceId !== 'build',
  })),
];

export default {
  name: 'collapsed-devices-menu',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'Full CCAgentSidebarUpper in the collapsed rail, devices icon, hover menu, MachineMenuItems, rail panel store, routing',
  notCovered: 'Device discovery, sign-in, the remote desktop window and the device management dialog',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "ui-fixture" }, dataOwnerId: "ui-fixture", dataOwnerGeneration: 1, deviceId: "fixture-local" }); export const useOptionalAuthUser = () => ({ id: "ui-fixture" }); export const useOptionalAuthDeviceId = () => "fixture-local"; export const useOptionalDataOwnerGeneration = () => 1;',
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `export const useDeviceLinkDeviceList = () => ${data}.directory;`,
    },
    'src/renderer/features/device-link/useMachineSwitcher': {
      partial: `import { useSyncExternalStore as __sync } from 'react';
const __subs = new Set(); let __selection;
const __get = () => __selection ?? ${data}.selection;
const __set = (next) => { __selection = next; __subs.forEach((notify) => notify()); };
const __subscribe = (notify) => { __subs.add(notify); return () => __subs.delete(notify); };
export const useRemoteSessionBootstrapLoading = () => false;
export const useMachineSwitcher = () => {
  const selectedDeviceId = __sync(__subscribe, __get);
  return {
    devices: ${data}.devices, selectedDeviceId, hasRemote: true, select: __set,
    toggle: (id) => {
      const current = selectedDeviceId === 'all' ? [] : selectedDeviceId;
      const next = current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id];
      __set(next.length ? next : 'all');
    },
  };
};`,
    },
  },
  cases: {
    default: {
      about: 'Hovering the devices icon under buddies opens the full device menu to the right',
      data: { devices, directory, selection: ['local', 'mini', 'studio', 'office'] },
    },
  },
  async check(page, ui) {
    const scope = await ui.t('ccAgent.sidebar.machineSwitcher.menuTrigger');
    const buddies = page.locator('[data-rail-panel-trigger="teammates"]');
    const button = buddies.locator('xpath=following-sibling::*[1][self::button]');
    const composer = page.getByTestId('fixture-composer');
    const menu = page.getByRole('menu');
    const row = (name) => menu.getByRole('menuitemcheckbox', { name: new RegExp(name) });
    const away = () => page.mouse.move(600, 560);
    await button.waitFor();
    assert.ok((await button.getAttribute('aria-label')).startsWith(`${scope}:`));
    const [buttonBox, buddiesBox] = [await button.boundingBox(), await buddies.boundingBox()];
    assert.ok(buttonBox.y >= buddiesBox.y + buddiesBox.height, 'the devices icon sits under buddies');
    assert.equal(Math.round(buttonBox.x), Math.round(buddiesBox.x), 'both icons share one column');

    await composer.focus();
    await button.hover();
    await menu.waitFor();
    assert.equal(await menu.getByRole('menuitemcheckbox').count(), devices.length + 2);
    assert.equal(await row('Home Mini').getAttribute('aria-checked'), 'true');
    assert.equal(await row('Travel Laptop').getAttribute('aria-checked'), 'false');
    assert.equal(await composer.evaluate((node) => node === document.activeElement), true, 'hovering keeps the typing position');
    await page.waitForTimeout(700);
    const menuBox = await menu.boundingBox();
    assert.ok(menuBox.x >= buttonBox.x + buttonBox.width, 'the menu opens to the right of the icon');
    assert.ok(menuBox.y >= 8 && menuBox.y + menuBox.height <= ui.viewport.height - 8, 'the menu stays inside the window');
    assert.equal(await page.getByRole('tooltip').count(), 0, 'the icon tooltip does not cover the menu');

    await row('Studio Desktop').hover();
    assert.equal(await row('Studio Desktop').locator('[data-machine-remote-desktop]').isVisible(), true);
    assert.equal(await menu.locator('[data-machine-remote-desktop]').count(), 3, 'offline and unsupported devices have no remote desktop button');
    await row('Travel Laptop').hover();
    await row('Travel Laptop').locator('[data-machine-check-slot] > span').click();
    assert.equal(await row('Travel Laptop').getAttribute('aria-checked'), 'true');
    assert.equal(await menu.count(), 1, 'ticking another device keeps the menu open');
    await row('Travel Laptop').locator('[data-machine-check-slot] > span').click();
    await away();
    await menu.waitFor({ state: 'detached' });
    assert.equal(await composer.evaluate((node) => node === document.activeElement), true, 'closing returns to the typing position');

    await buddies.hover();
    await page.locator('[data-rail-panel-level="1"]').waitFor();
    await button.hover();
    await menu.getByRole('menuitemcheckbox').first().waitFor();
    assert.equal(await page.locator('[data-rail-panel-level="1"]').count(), 0, 'the buddies panel gives way to the devices menu');
    await buddies.hover();
    await page.locator('[data-rail-panel-level="1"]').waitFor();
    await page.getByRole('menuitemcheckbox').first().waitFor({ state: 'detached' });
    await away();
    await page.locator('[data-rail-panel-level="1"]').waitFor({ state: 'detached' });

    await button.focus();
    await page.keyboard.press('Enter');
    await menu.waitFor();
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    assert.equal(await button.evaluate((node) => node === document.activeElement), true, 'Escape returns focus to the icon');

    await away();
    await button.hover();
    await row('Studio Desktop').hover();
    await page.waitForTimeout(300);
  },
};
