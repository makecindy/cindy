import assert from 'node:assert/strict';

const CLOUD = 'cloud-device-0123456789abcdef01234567';
const PENDING = 'cloud-device-89abcdef0123456789abcdef';
const THIRD = 'cloud-device-456789abcdef0123456789ab';
const maintenance = {
  instanceId: 'fixture-running', revision: 'a'.repeat(64), defaultsRevision: 1, autoUpdate: true,
  raw: { policyMode: 'inherit', calendar: null, scheduledTaskPolicy: 'protect', pausedUntilMs: null },
  effective: {
    source: 'inherit',
    calendar: {
      timezone: 'Asia/Shanghai',
      windows: [{ id: 'daily', weekdays: [1, 2, 3, 4, 5, 6, 7], startLocal: '03:00', endLocal: '05:00' }],
    },
  },
  executionMode: 'scheduled', nextEligibleAtMs: 1793900000000, serverTimeMs: 1793860000000, windows: [],
};
const instance = (deviceId, extra) => ({
  instanceId: deviceId, deviceId, name: null, nameSequence: 1, ordinal: null, desiredState: 'running',
  runtimeState: 'running', ready: true, version: '0.1.121-cloud.10-cn-amd64', imageId: null,
  updateAvailable: false, latestVersion: null, upgradeState: 'idle', observedAtMs: null,
  manualUpgrade: true, ...extra,
});

const complexPolicy = {
  ...maintenance,
  raw: {
    ...maintenance.raw,
    policyMode: 'custom',
    calendar: {
      timezone: 'Asia/Shanghai',
      windows: [
        { id: 'workdays', weekdays: [1, 2, 3, 4, 5], startLocal: '01:00', endLocal: '03:00' },
        { id: 'weekend', weekdays: [6, 7], startLocal: '13:00', endLocal: '15:00' },
      ],
    },
  },
};
complexPolicy.effective = { source: 'custom', calendar: complexPolicy.raw.calendar };
const scheduleCase = (complex, width, extra = {}) => ({
  about: `The updates dialog's update hours, ${complex ? 'with a saved schedule of several windows' : 'following the default'}, ${width}px`,
  viewport: { width, height: 900 },
  data: {
    access: 'allowed', schedule: complex ? 'complex' : 'default', ...extra,
    instances: [instance(CLOUD, { instanceId: 'fixture-running', policy: complex ? complexPolicy : maintenance })],
  },
});

const MENU_STATES = {
  running: {},
  update: { updateAvailable: true, latestVersion: '0.1.126-cloud.3' },
  asleep: { desiredState: 'stopped', runtimeState: 'stopped', ready: false },
  upgrading: {
    updateAvailable: true, latestVersion: '0.1.126-cloud.3',
    upgradeOperation: { operationId: 'op', phase: 'backup-running', active: true, updatedAtMs: 1793860000000 },
  },
};
const menuCase = (state, width, extra = {}) => ({
  about: `Card actions in the Manage menu, ${state}, ${width}px`,
  viewport: { width, height: 900 },
  data: {
    access: 'allowed', menuState: state, ...extra,
    instances: [instance(CLOUD, { instanceId: 'fixture-running', policy: maintenance, ...MENU_STATES[state] })],
  },
});
const menuCases = Object.fromEntries(
  Object.keys(MENU_STATES).flatMap((state) =>
    [900, 360].map((width) => [`menu-${state}${width === 360 ? '-narrow' : ''}`, menuCase(state, width)]),
  ),
);

export default {
  name: 'cloud-access',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 900 },
  real: 'RemoteControlSection, DeviceManagementCards and CloudDeviceDirectory (device details, cloud management, CIS-only cards, no claim entry), CloudMaintenanceDialog with the embedded CloudInstanceSection and the upgrade confirmation and CloudInstanceAccessProvider',
  notCovered:
    'Real CIS/authentication, the device-link directory, the relay/SSH panels and instance mutations (all forbidden here); navigation, search and the dialog draft guard have unit coverage',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth=()=>({mode:"cloud",isAuthenticated:true,isInitializing:false,canEnterApp:true,dataOwnerId:"fixture-owner",dataOwnerGeneration:1});',
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList':
      'export const useDeviceLinkDeviceList=()=>[];export const useDeviceLinkDeviceListAuthoritative=()=>true;',
    'src/renderer/hooks/useDeviceLinkSettings': `const d=(deviceId,name,platform,appVersion,online,isSelf=false)=>({deviceId,name,platform,appVersion,lastSeenAt:Date.now()-3600e3,online,busy:false,remoteControlEnabled:true,controlEnabled:true,isSelf,deviceInfo:null});
const noop=async()=>{};
export const useDeviceLinkSettings=()=>({enabled:true,linkStatus:"online",connectionIssue:null,standby:false,devices:[d("self","Studio Mac","darwin","0.1.126",true,true),d("${CLOUD}","云端 Cindy","linux","0.1.121-cloud.10",!window.__uiPage?.ctx?.data?.offline),...(window.__uiPage?.ctx?.data?.several?[d("${THIRD}","测试机","linux","0.1.121-cloud.10",false)]:[]),d("mac-mini","Mac mini","darwin","0.1.125",false)],controlledBy:[],revokedControllers:[],disabledControlDeviceIds:[],listError:null,refreshing:false,refresh:noop,setEnabled:noop,rename:noop,remove:async()=>false,disconnectAll:noop,revoke:noop,restore:noop,setDeviceControlEnabled:noop});`,
    'src/renderer/components/settings/RemoteDesktopSetting':
      'export const RemoteDesktopSetting=()=>null;',
    'src/renderer/components/settings/RemoteSection': {
      partial: 'export const RemoteSection=()=>null;',
    },
    'src/renderer/components/settings/RelayServicePanel': {
      partial: 'export const RelayServicePanel=()=>null;',
    },
  },
  cases: {
    default: {
      about: 'Admitted account without an instance: My devices offers no claim entry',
      data: { access: 'allowed', instances: [] },
    },
    listed: {
      about: 'The cloud device card gains CIS state and the Manage menu, marked for an available update; the updates dialog opens from it and the upgrade asks first; a CIS-only instance waiting for login gets its own row',
      data: {
        access: 'allowed',
        instances: [
          instance(CLOUD, {
            instanceId: 'fixture-running', policy: maintenance, updateAvailable: true,
            latestVersion: '0.1.126-cloud.3', ordinal: 1,
          }),
          instance(PENDING, {
            instanceId: 'fixture-pending', nameSequence: 2, ordinal: 2, runtimeState: 'starting',
            ready: false, loginRequired: true, version: null,
          }),
        ],
      },
    },
    running: {
      about: 'Running and up to date: the Manage menu, no update mark, no reason',
      data: { access: 'allowed', instances: [instance(CLOUD, { instanceId: 'fixture-running', policy: maintenance })] },
    },
    'claim-another': {
      about: 'Below the owner\'s limit: no count and no button to claim another under the card',
      data: {
        access: 'allowed',
        capacity: { limit: 3, used: 1 },
        instances: [instance(CLOUD, { instanceId: 'fixture-running', policy: maintenance })],
      },
    },
    several: {
      about:
        'Three cloud Cindys at the owner\'s limit: each by its device list name (one renamed by the user), two of the same name told apart with the client\'s usual (1)/(2), one waking while the others stay free, and no claim count or button',
      data: {
        access: 'allowed',
        several: true,
        capacity: { limit: 3, used: 3 },
        instances: [
          instance(THIRD, {
            instanceId: 'fixture-third', nameSequence: 3, ordinal: 3, desiredState: 'stopped',
            runtimeState: 'stopped', ready: false,
          }),
          instance(CLOUD, { instanceId: 'fixture-running', policy: maintenance, ordinal: 1 }),
          instance(PENDING, {
            instanceId: 'fixture-pending', nameSequence: 2, ordinal: 2, runtimeState: 'starting',
            ready: false, loginRequired: true, version: null,
          }),
        ],
      },
    },
    'upgrade-offline': {
      about: 'CIS still reports running/ready from before an upgrade while DeviceLink has the instance offline: the card says upgrading',
      data: {
        access: 'allowed',
        offline: true,
        instances: [
          instance(CLOUD, {
            instanceId: 'fixture-running', policy: maintenance, observedAtMs: 1793860000000,
            upgradeOperation: { operationId: 'op', phase: 'completed', active: false, updatedAtMs: 1793860300000 },
          }),
        ],
      },
    },
    upgrading: {
      about: 'Upgrading: progress in the subtitle, a spinner on the Updates item of the menu, and why instance settings wait',
      data: {
        access: 'allowed',
        instances: [
          instance(CLOUD, {
            instanceId: 'fixture-running', policy: maintenance, updateAvailable: true,
            latestVersion: '0.1.126-cloud.3',
            upgradeOperation: { operationId: 'op', phase: 'backup-running', active: true, updatedAtMs: 1793860000000 },
          }),
        ],
      },
    },
    login: {
      about: 'Waiting for cloud sign-in: the sign-in row, and only sleep in the menu',
      data: {
        access: 'allowed',
        instances: [
          instance(CLOUD, {
            instanceId: 'fixture-running', policy: maintenance, runtimeState: 'starting',
            ready: false, loginRequired: true,
          }),
        ],
      },
    },
    asleep: {
      about: 'An asleep instance: state in the subtitle, instance settings and remote desktop disabled, wake on offer',
      data: {
        access: 'allowed',
        instances: [
          instance(CLOUD, {
            instanceId: 'fixture-running', policy: maintenance, desiredState: 'stopped',
            runtimeState: 'stopped', ready: false, updateAvailable: true,
            latestVersion: '0.1.126-cloud.3',
          }),
        ],
      },
    },
    ...menuCases,
    schedule: scheduleCase(false, 900),
    'schedule-narrow': scheduleCase(false, 360),
    'schedule-complex': scheduleCase(true, 900),
    'schedule-complex-narrow': scheduleCase(true, 360),
    'schedule-open': scheduleCase(false, 900, { scheduleOpen: true }),
    'menu-open': menuCase('update', 900, { menuOpen: true }),
    'menu-upgrading-open': menuCase('upgrading', 900, { menuOpen: true }),
    denied: { about: 'Rejected membership: the device list is unchanged and CIS is never read', data: { access: 'hidden', section: 'remoteControl.devices' } },
    terminal: {
      about: 'An online computer whose ssh alias is ready: its details offer 终端 beside 远程桌面',
      data: {
        access: 'allowed', instances: [], section: 'remoteControl.devices', terminal: true,
        sshHosts: [{ deviceId: CLOUD, alias: 'cindy-studio-cloud', hostId: 'cindy-studio-cloud', state: 'ready', reason: null, blocked: null }],
      },
    },
    pending: {
      about: 'Pending admission never flashes cloud controls',
      data: { access: 'checking', section: 'remoteControl.devices' },
    },
  },
  async ready(page) {
    await page.waitForFunction(
      () =>
        globalThis.document.querySelector('[data-access]')?.getAttribute('data-access') ===
        globalThis.__uiPage.ctx.data.access,
    );
    await page.locator(`[data-device-id="${CLOUD}"]`).first().waitFor();
  },
  async check(page, ui) {
    const allowed = ui.data.access === 'allowed';
    if (ui.data.terminal) {
      await page.locator(`[role="button"][data-device-id="${CLOUD}"]`).click();
      const dialog = page.getByRole('dialog');
      const terminal = dialog.getByRole('button', { name: await ui.t('deviceTerminal.title'), exact: true });
      await terminal.waitFor();
      await dialog.getByRole('button', { name: await ui.t('remoteDesktop.title'), exact: true }).waitFor();
      await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
      await ui.capture('terminal', { locator: dialog });
      return;
    }
    const deviceCard = id => page.locator(`[role="button"][data-device-id="${id}"]`);
    const details = page.getByRole('dialog');
    const closeLabel = await ui.t('remoteDevice.statusModal.drawer.close');
    const manageLabel = await ui.t('cloudSettings.instance.manage');
    const manage = details.getByRole('button', { name: manageLabel, exact: true });
    const desktop = details.getByRole('button', { name: await ui.t('remoteDesktop.title'), exact: true });
    const card = deviceCard(CLOUD);
    const closeDetails = async () => {
      await details.getByRole('button', { name: closeLabel, exact: true }).click();
      await details.waitFor({ state: 'detached' });
    };
    if (ui.data.section) await card.click();
    await details.waitFor();
    if (ui.data.instances?.length) await manage.waitFor();
    assert.equal(await page.locator('main .border-dashed').count(), 0);
    if (ui.data.several) {
      await closeDetails();
      const title = deviceId => deviceCard(deviceId).locator('span[title]').first().innerText();
      const sole = await ui.t('cloudSettings.onboarding.defaultNameSole');
      await card.getByText(`${sole} (1)`).waitFor();
      assert.equal(await title(CLOUD), `${sole} (1)`);
      assert.equal(await title(PENDING), `${sole} (2)`);
      assert.equal(await title(THIRD), '测试机');
      const order = await page.locator('[role="button"][data-device-id^="cloud-device-"]').evaluateAll((rows) =>
        rows.map((row) => row.getAttribute('data-device-id')),
      );
      assert.ok(order.indexOf(CLOUD) < order.indexOf(PENDING), '(1) comes before (2)');
      assert.equal(
        await page.getByText(await ui.t('cloudSettings.onboarding.capacityFull')).count(),
        0,
      );
      assert.equal(
        await page.getByRole('button', { name: await ui.t('cloudSettings.onboarding.claimAnother') }).count(),
        0,
      );
      await ui.capture('several');
      const third = deviceCard(THIRD);
      await third.click();
      await manage.click();
      await page
        .getByRole('menu')
        .getByRole('menuitem', { name: new RegExp(`^${await ui.t('cloudSettings.instance.wake')}`) })
        .click();
      await third.getByText(await ui.t('cloudSettings.instance.state.starting')).waitFor();
      await closeDetails();
      await card.click();
      await manage.click();
      const sleep = page
        .getByRole('menu')
        .getByRole('menuitem', { name: new RegExp(`^${await ui.t('cloudSettings.instance.sleep')}`) });
      await sleep.waitFor();
      assert.equal(await sleep.getAttribute('aria-disabled'), null, 'another instance waking must not hold this one');
      await ui.capture('several-waking');
      return;
    }
    if (ui.data.capacity) {
      await closeDetails();
      await card.waitFor();
      assert.equal(
        await page.getByRole('button', { name: await ui.t('cloudSettings.onboarding.claimAnother'), exact: true }).count(),
        0,
      );
      assert.equal(
        await page.getByText(await ui.t('cloudSettings.onboarding.capacity', { used: 1, limit: 3 })).count(),
        0,
      );
      await ui.capture('claim-another');
      return;
    }
    const openMenu = async () => {
      await manage.click();
      const menu = page.getByRole('menu');
      await menu.waitFor();
      return menu;
    };
    const menuItem = async (menu, key) =>
      menu.getByRole('menuitem', { name: new RegExp(`^${await ui.t(key)}`) });
    const closeMenu = async (menu) => {
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
    };
    if (ui.data.schedule) {
      await (await menuItem(await openMenu(), 'cloudSettings.instance.updates')).click();
      const dialog = page.getByRole('dialog', { name: await ui.t('cloudSettings.instance.updates') });
      const hours = dialog.getByRole('combobox', { name: await ui.t('cloudSettings.instance.schedule') });
      await hours.waitFor();
      assert.equal(await dialog.locator('details, input[type="time"]').count(), 0);
      assert.equal(await dialog.getByRole('button', { pressed: true }).count(), 0);
      if (ui.data.schedule === 'complex') {
        assert.equal((await hours.textContent()).trim(), await ui.t('cloudSettings.instance.scheduleKeepMany'));
        await dialog.getByText(new RegExp(`^${(await ui.t('cloudSettings.instance.scheduleKept', { schedule: 'X', zone: 'Y' })).split('X')[0]}`)).waitFor();
      } else {
        assert.equal(
          (await hours.textContent()).trim(),
          await ui.t('cloudSettings.instance.scheduleDefault', {
            schedule: await ui.t('cloudSettings.instance.windowDaily', { start: '03:00', end: '05:00' }),
          }),
        );
      }
      await dialog.getByRole('button', { name: await ui.t('cloudSettings.instance.done'), exact: true }).waitFor();
      await ui.capture('dialog');
      if (ui.data.scheduleOpen) {
        await hours.click();
        const options = page.getByRole('option');
        await options.first().waitFor();
        assert.equal(await options.count(), 24);
        await ui.capture('dropdown');
        await page.keyboard.press('Escape');
        await options.first().waitFor({ state: 'detached' });
      }
      await dialog.getByRole('button', { name: await ui.t('cloudSettings.instance.done'), exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      return;
    }
    if (ui.data.menuState) {
      const state = ui.data.menuState;
      const stateKey = state === 'upgrading'
        ? 'cloudSettings.instance.cardUpdating'
        : `cloudSettings.instance.state.${state === 'asleep' ? 'asleep' : 'running'}`;
      const subtitle = card.getByText(await ui.t(stateKey), { exact: false });
      await subtitle.waitFor();
      assert.ok(await subtitle.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight <= 3 * 17), 'the status fits the card');
      assert.equal(await card.locator('[data-cloud-instance]').count(), 0);
      const header = details.locator('[data-cloud-header-actions]').locator('..');
      const name = await card.locator('span[title]').first().getAttribute('title');
      const more = await ui.t('settings.devices.actions.menuAria', { name });
      const actions = await header.locator('button').evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect();
        return { label: button.getAttribute('aria-label'), left: box.left, right: box.right, center: Math.round(box.top + box.height / 2) };
      }));
      assert.deepEqual(actions.map(action => action.label), [manageLabel, more, closeLabel]);
      assert.equal(new Set(actions.map(action => action.center)).size, 1, 'actions stay on the same line');
      for (let i = 1; i < actions.length; i++) {
        const gap = actions[i].left - actions[i - 1].right;
        assert.ok(Math.abs(gap - 4) <= 1, `unexpected action gap ${gap}px`);
      }
      assert.equal(await manage.locator('.bg-\\[var\\(--status-bar-accent\\)\\]').count(), state === 'update' ? 1 : 0);
      assert.equal(await manage.locator('.animate-spinner').count(), 0);
      assert.equal(await desktop.count(), state === 'running' || state === 'update' ? 1 : 0);
      const title = card.locator('span[title] .truncate').first();
      assert.ok(await title.evaluate(el => el.scrollWidth <= el.clientWidth), 'the card name is not cut');
      assert.ok(await details.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'details fit the viewport');
      await ui.capture('card', { locator: details });
      if (ui.data.menuOpen) {
        const menu = await openMenu();
        const updates = await menuItem(menu, 'cloudSettings.instance.updates');
        await updates.waitFor();
        if (state === 'upgrading') {
          assert.equal(await updates.locator('.animate-spinner').count(), 1);
          assert.equal(await updates.getAttribute('data-disabled'), null);
          assert.equal(await menu.getByRole('menuitem').last().getAttribute('data-disabled'), '');
        }
        await ui.capture('menu');
        await closeMenu(menu);
      }
      return;
    }
    assert.equal(await page.locator('#settings-search-target-remote-devices > button').getAttribute('aria-expanded'), 'true');
    const checkDelete = async (name, managed, online) => {
      const label = await ui.t('settings.devices.actions.menuAria', { name });
      await details.getByRole('button', { name: label, exact: true }).click();
      const menu = page.getByRole('menu');
      await menu.waitFor();
      const remove = await menuItem(menu, 'settings.devices.delete');
      assert.equal(await remove.count(), managed ? 0 : 1);
      if (!managed) assert.equal(await remove.getAttribute('data-disabled'), online ? '' : null);
      await closeMenu(menu);
    };
    const managed = Boolean(ui.data.instances?.length);
    await checkDelete(await card.locator('span[title]').first().getAttribute('title'), managed, !ui.data.offline);
    if (!managed) {
      assert.equal(await manage.count(), 0);
      await closeDetails();
      assert.equal(await page.getByRole('button', { name: await ui.t('cloudSettings.onboarding.claim'), exact: true }).count(), 0);
      assert.equal(await deviceCard('cloud-claim').count(), 0);
      if (allowed) {
        await page.waitForFunction(() => globalThis.__uiPage.ctx.data.directoryRead === true);
        await card.waitFor();
        assert.equal(await page.locator('[role="dialog"]').count(), 0, 'loading the cloud directory must not reopen details');
        await ui.capture('claim');
      }
      return;
    }
    const other = deviceCard('mac-mini');
    await closeDetails();
    await other.click();
    await checkDelete('Mac mini', false, false);
    assert.equal(await manage.count(), 0);
    assert.equal(await details.locator('[data-cloud-instance]').count(), 0);
    await closeDetails();
    await card.click();
    await manage.waitFor();
    const view = ui.data.instances[0];
    if (view.loginRequired) {
      await card.getByText(await ui.t('cloudSettings.onboarding.needsLogin')).waitFor();
      await details.getByRole('button', { name: await ui.t('cloudSettings.onboarding.initialize'), exact: true }).waitFor();
      await card.scrollIntoViewIfNeeded();
      await ui.capture('card');
      const menu = await openMenu();
      assert.deepEqual(
        await menu.getByRole('menuitem').evaluateAll((items) => items.map((item) => item.textContent)),
        [await ui.t('cloudSettings.instance.sleep')],
      );
      await closeMenu(menu);
      return;
    }
    const settingsItem = async (reasonKey) => {
      const menu = await openMenu();
      const settings = await menuItem(menu, 'cloudSettings.onboarding.openSettings');
      if (reasonKey) {
        assert.equal(await settings.getAttribute('data-disabled'), '');
        await settings.getByText(await ui.t(reasonKey)).waitFor();
      } else assert.equal(await settings.getAttribute('data-disabled'), null);
      return menu;
    };
    if (view.upgradeOperation) {
      await card.getByText(await ui.t('cloudSettings.instance.cardUpdating'), { exact: false }).waitFor();
      await card.scrollIntoViewIfNeeded();
      await ui.capture('card');
      await closeMenu(await settingsItem('cloudSettings.instance.settingsUpgrading'));
      return;
    }
    if (view.desiredState === 'stopped') {
      await card.getByText(await ui.t('cloudSettings.instance.state.asleep'), { exact: false }).waitFor();
      assert.equal(await desktop.count(), 0);
      await card.scrollIntoViewIfNeeded();
      await ui.capture('card');
      const menu = await settingsItem('cloudSettings.instance.settingsWakeFirst');
      await (await menuItem(menu, 'cloudSettings.instance.wake')).waitFor();
      await closeMenu(menu);
      return;
    }
    await card.getByText(await ui.t('cloudSettings.instance.state.running'), { exact: false }).waitFor();
    await card.scrollIntoViewIfNeeded();
    await ui.capture('card');
    const menu = await settingsItem(null);
    const updates = await menuItem(menu, 'cloudSettings.instance.updates');
    assert.equal(
      await updates.getByText(await ui.t('cloudSettings.instance.updateBadge')).count(),
      view.updateAvailable ? 1 : 0,
    );
    if (!view.updateAvailable) {
      await closeMenu(menu);
      return;
    }
    await updates.click();
    const dialog = page.getByRole('dialog', { name: await ui.t('cloudSettings.instance.updates') });
    await dialog.getByText(/0\.1\.121-cloud\.10/).first().waitFor();
    await dialog.getByRole('switch', { name: await ui.t('cloudSettings.instance.autoUpdateEnable') }).waitFor();
    await ui.capture('dialog');
    await dialog.getByRole('button', { name: await ui.t('cloudSettings.instance.upgradeNow'), exact: true }).click();
    const confirm = page.getByRole('alertdialog');
    await confirm.getByRole('button', { name: await ui.t('cloudSettings.instance.upgradeConfirm'), exact: true }).waitFor();
    await ui.capture('upgrade-confirm');
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'detached' });
    await dialog.getByRole('button', { name: await ui.t('cloudSettings.instance.done'), exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await closeDetails();
    const pending = deviceCard(PENDING);
    await pending.click();
    await details.getByRole('button', { name: await ui.t('cloudSettings.onboarding.initialize'), exact: true }).waitFor();
    await ui.capture('cis-only', { locator: details });
    await closeDetails();
    await page.locator('#settings-search-target-remote-devices > button').click();
    await card.waitFor({ state: 'hidden' });
    assert.equal(await pending.isVisible(), false);
    assert.equal(await other.isVisible(), false);
    await page.locator('#settings-search-target-remote-devices').scrollIntoViewIfNeeded();
    await ui.capture('folded');
  },
};
