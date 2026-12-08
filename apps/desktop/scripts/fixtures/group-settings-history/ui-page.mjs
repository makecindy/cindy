import assert from 'node:assert/strict';
import group from '../group-control/ui-page.mjs';

const scenario = (warm, dissolved) => ({ about: `Open ${dissolved ? 'dissolved' : 'archived'} history with ${warm ? 'an existing' : 'no initial'} summary`, data: { warm, dissolved } });
export default {
  name: 'group-settings-history',
  entry: './fixture.tsx',
  stubs: group.stubs,
  viewport: { width: 1280, height: 800 },
  real: 'Companion sidebar group entry, routed chat header, settings drawer, membership rows and group list store',
  notCovered: 'Server responses are controlled and no invitation is sent.',
  cases: {
    default: scenario(true, false),
    'cold-archive': scenario(false, false),
    'warm-dissolved': scenario(true, true),
    'cold-dissolved': scenario(false, true),
    'archive-list-first': { about: 'Open stale active summary with a cache miss and archived list before detail', data: { warm: true, dissolved: false, listFirst: true } },
  },
  async ready(page) { await page.getByRole('button', { name: 'Project Atlas', exact: true }).waitFor(); },
  async check(page, ui) {
    const { warm, dissolved, listFirst } = this.cases[ui.case].data;
    await page.getByRole('button', { name: 'Project Atlas', exact: true }).click();
    const settings = page.getByRole('button', { name: await ui.t('bots.groupChat.settings.open'), exact: true });
    const dialog = page.getByRole('dialog');
    if (listFirst) {
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-list-response')));
      await page.waitForFunction(() => document.querySelector('[data-testid="list-delivered"]')?.textContent === 'true');
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-detail-response')));
    } else if (warm) {
      await page.getByTestId('bot-group-content-header').getByRole('button', { name: /Project Atlas/ }).click();
      await dialog.getByTestId('chat-group-invite').waitFor();
      const control = dialog.getByRole('combobox', { name: await ui.t('bots.groupChat.server.settings.notifications.title') });
      assert.ok((await control.textContent()).includes(await ui.t('bots.groupChat.server.settings.notifications.mentions')));
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-detail-response')));
    }
    const notice = await ui.t(dissolved ? 'bots.groupChat.lifecycle.dissolved' : 'bots.groupChat.server.settings.archived');
    await page.getByText(notice, { exact: true }).first().waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-list-response')));
    await page.waitForFunction(() => document.querySelector('[data-testid="list-delivered"]')?.textContent === 'true');
    if (!warm || listFirst) await settings.click();
    const count = await ui.t('bots.groupChat.memberCount', { count: 3 });
    assert.equal(await page.getByTestId('bot-group-header-summary').textContent(), count);
    await dialog.getByText(count, { exact: false }).waitFor();
    await dialog.getByText(notice, { exact: true }).waitFor();
    assert.equal(await dialog.getByTestId('chat-group-invite').count(), 0);
    await ui.capture('settings');
    const tab = dialog.getByRole('tab', { name: /3/ });
    await tab.click();
    const rows = dialog.getByRole('tabpanel');
    for (const name of ['Robin', 'Aster', 'Nova']) await rows.getByText(name, { exact: true }).first().waitFor();
    for (const name of ['Pax', 'Lin']) assert.equal(await rows.getByText(name, { exact: true }).count(), 0);
    await ui.capture('members');
  },
};
