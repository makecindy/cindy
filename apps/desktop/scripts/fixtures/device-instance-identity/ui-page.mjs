import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const device = (deviceId, name, appVersion, options = {}) => ({
  deviceId, name, appVersion, platform: 'win32', online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false, lastSeenAt: null, ...options,
});
const release = device('release-fixture-123456', 'Workstation', '0.1.190');
const development = device('dev-fixture-654321', 'Workstation', '0.0.0', { remoteControlEnabled: false });
const local = device('local-fixture', 'Local PC', '0.1.190', { isSelf: true });

export default {
  name: 'device-instance-identity',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 780 },
  real: 'DeviceManagementCards, DeviceStatusModal, MachineSwitcherMenu, desktop theme and translations',
  notCovered: 'Live device discovery, sign-in, remote-control commands and network connectivity.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', isAuthenticated: true });
export const useOptionalAuthUser = () => null;`,
    },
    'src/renderer/hooks/useActiveMainView': {
      partial: 'export const useActiveMainView = () => ({ navigateToView() {} });',
    },
    'src/renderer/components/sidebar/MobileDownloadDialog':
      'export const MobileDownloadDialog = () => null; export const resolveMobileDownloadUrl = () => null;',
    'src/renderer/hooks/useDeviceLinkSettings': {
      partial: `const noop = async () => undefined; let settings;
export const useDeviceLinkSettings = () => settings ??= {
  stateKnown: true, enabled: true, linkStatus: 'online', connectionIssue: null, standby: false,
  devices: ${data}.directory, controlledBy: [], revokedControllers: [], disabledControlDeviceIds: [],
  listError: null, listDenied: false, refreshing: false, refresh: noop, disconnect: noop, setEnabled: noop, rename: noop, remove: noop, disconnectAll: noop,
  revoke: noop, restore: noop, setDeviceControlEnabled: noop, rejoining: false, rejoin: noop,
};`,
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `export const useDeviceLinkDeviceList = () => ${data}.directory;`,
    },
    'src/renderer/features/device-link/useMachineSwitcher': {
      partial: `export const useRemoteSessionBootstrapLoading = () => false;
export const useMachineSwitcher = () => ({
  devices: ${data}.switcher, selectedDeviceId: 'all', select() {}, toggle() {},
});`,
    },
    'src/renderer/features/cloud-computers/CloudComputerSlotProvider': {
      partial: 'export const CloudComputerSlotProvider = ({ children }) => children({ machinesCount: 0 });',
    },
    'src/renderer/features/cloud-settings/CloudDeviceDirectory': {
      partial: 'export const CloudDeviceDirectory = ({ children }) => children(undefined);',
    },
  },
  cases: {
    default: {
      about: 'Same-name production and development devices with distinct versions and remote-control states',
      data: {
        directory: [local, release, development],
        switcher: [development, release].map(({ deviceId, name }, index) => ({
          deviceId, name: `${name} (${index + 1})`, status: 'connected', online: true,
        })),
      },
    },
  },
  async ready(page) {
    await page.locator(`[data-device-id="${release.deviceId}"]`).waitFor();
  },
  async check(page, ui) {
    const modal = page.getByRole('dialog');
    const checkNames = async (row, remoteControlOff) => {
      assert.equal(await row(release).getByText('DEV', { exact: true }).count(), 0);
      await row(development).getByText('DEV', { exact: true }).waitFor();
      await row(release).getByText('v0.1.190', { exact: true }).waitFor();
      await row(development).getByText(await ui.t(remoteControlOff)).waitFor();
    };
    await ui.capture('device-list');
    if (ui.role === 'after') {
      const cards = page.getByTestId('device-list');
      await checkNames((entry) => cards.locator(`[data-device-id="${entry.deviceId}"]`), 'remoteDevice.statusModal.card.remoteControlOff');
    }
    await page.getByRole('button', { name: new RegExp(await ui.t('ccAgent.sidebar.machineSwitcher.menuTrigger')) }).click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    await ui.capture('switcher');
    if (ui.role === 'after') {
      await menu.getByRole('menuitemcheckbox', { name: /Workstation.*v0\.0\.0.*DEV/ }).waitFor();
    }
    await page.keyboard.press('Escape');
    await page.getByTestId('create-agent-device-pill').click();
    const taskTarget = page.getByTestId('create-agent-device-option').filter({ hasText: 'Workstation' });
    await taskTarget.waitFor();
    await ui.capture('task-device-switcher');
    if (ui.role === 'after') await taskTarget.getByText('v0.1.190', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('open-status').click();
    await modal.waitFor();
    await ui.capture('status-and-control');
    if (ui.role === 'after') {
      await checkNames((entry) => modal.locator(`[data-status-row="${entry.deviceId}"]`), 'statusDevices.device.hint.peerOff');
    }
  },
};
