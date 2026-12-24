import assert from 'node:assert/strict';

export default {
  name: 'buddy-creation', entry: './fixture.tsx', viewport: { width: 800, height: 680 },
  real: 'BotRosterView, botStore optimistic creation, portrait picker, model editor, buttons, translations and themes',
  notCovered: 'Host persistence, account bootstrap, model execution and remote devices; unit tests cover completion and failure/retry',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: null });' },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList = () => [{ deviceId: "desk-b", name: "Studio B", platform: "darwin", online: true, controlEnabled: true, remoteControlEnabled: true }];',
    },
    'src/renderer/hooks/useModelRouteDevices': 'export const useModelRouteDevices = () => ({ devices: [], leadAgentDeviceId: null });',
  },
  cases: { 'remote-model-sync': { about: 'Edit a remote buddy after a model sync rejection' }, remote: { about: 'Select the main computer for a new buddy' }, default: { about: 'Pending optimistic creation must not show a duplicate-name error (#10298)' } },
  async ready(page) {
    await page.getByRole('dialog').waitFor();
    await page.locator('input').fill('Mika');
    await page.waitForFunction(() => !document.querySelector('button[type="submit"]')?.disabled);
  },
  async check(page, ui) {
    if (ui.case === 'remote' || ui.case === 'remote-model-sync') {
      const selector = page.getByRole('combobox', { name: await ui.t('bots.cloud.homeLabel') });
      assert.equal(await selector.innerText(), await ui.t('bots.cloud.thisComputer'));
      await selector.click();
      await page.getByRole('option', { name: 'Studio B' }).click();
      if (ui.case === 'remote-model-sync') {
        await page.locator('button[type="submit"]').click();
        const alert = page.getByRole('alert');
        await alert.waitFor();
        await ui.capture('model-sync');
        assert.equal(await alert.innerText(), await ui.t('bots.guided.remoteModelSyncRequired', { device: 'Studio B' }));
        assert.equal(await page.getByRole('textbox').isEditable(), true);
        assert.equal(await selector.isEnabled(), true);
        return;
      }
      await ui.capture('main-computer');
      return;
    }
    await page.locator('button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('button[type="submit"]')?.disabled);
    await page.waitForFunction(() => window.__buddyCreationPending === true);
    await ui.capture('creating');
    assert.equal(await page.getByRole('alert').count(), 0, 'Its own optimistic profile is not a duplicate');
  },
};
