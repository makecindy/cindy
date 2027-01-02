import assert from 'node:assert/strict';

const copy = 'settings.providers.use.keys';

export default {
  name: 'provider-cross-computer',
  entry: './fixture.tsx',
  viewport: { width: 860, height: 420 },
  real: 'ProviderSyncSwitchCell, ProviderKeySyncCell, ProviderKeyApprovalHost, ProviderUseSection, ProviderKeyEntryRow',
  notCovered: 'Account storage, device link, key encryption and real providers; computers, codes and states are fixture data',
  cases: {
    default: { about: 'Key sync is off by default under the cross-computer switch' },
    code: { about: 'A new computer compares the 6-digit code' },
    'start-over': { about: 'No approved computer can be reached: retry or start over' },
    approve: { about: 'The computer that has the keys is asked to allow the new one' },
    members: { about: 'Approved computers, each removable' },
    provider: { about: 'One provider: key state and how each computer uses it' },
    narrow: { about: 'One provider whose key differs on this computer, at 390 px', viewport: { width: 390, height: 520 } },
  },
  async check(page, ui) {
    const button = async (key) => page.getByRole('button', { name: await ui.t(`${copy}.${key}`), exact: true });
    const sent = () => page.evaluate(() => globalThis.providerKeyActions);
    if (ui.case === 'provider' || ui.case === 'narrow') {
      await page.getByTestId('provider-use').getByRole('button').first().click();
      await page.getByTestId('provider-key-entry').waitFor();
      assert.equal(await page.getByTestId('provider-use-device').count(), 3);
      await ui.capture('opened');
      return;
    }
    const control = page.getByTestId('provider-key-sync-switch');
    await control.waitFor();
    if (ui.case === 'default') {
      assert.equal(await control.getAttribute('aria-checked'), 'false');
      assert.equal(await page.getByTestId('provider-key-join').count(), 0);
      await ui.capture('off');
      await control.click();
      await page.getByTestId('provider-key-join').waitFor();
      await ui.capture('not-approved');
      await control.click();
      await page.getByTestId('provider-key-join').waitFor({ state: 'detached' });
    } else if (ui.case === 'code') {
      await page.getByText('123 456').waitFor();
      await ui.capture('compare');
      await (await button('same')).click();
      assert.deepEqual(await sent(), [{ type: 'join-answer', same: true }]);
    } else if (ui.case === 'start-over') {
      await (await button('startOver')).click();
      await page.getByRole('alertdialog').waitFor();
      assert.deepEqual(await sent(), []);
      await ui.capture('confirm');
    } else if (ui.case === 'approve') {
      await page.getByRole('alertdialog').getByText('123 456').waitFor();
      assert.deepEqual(await sent(), []);
    } else {
      assert.equal(await page.getByTestId('provider-key-member').count(), 2);
    }
  },
};
