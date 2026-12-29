import assert from 'node:assert/strict';
import runLocation from '../provider-run-location/ui-page.mjs';

export default {
  name: 'provider-own-computers',
  entry: '../provider-run-location/fixture.tsx',
  viewport: { width: 1000, height: 720 },
  real: 'ProvidersSection detail header subtitle with ProviderRunLocationSubtitle, translations and themes',
  notCovered: 'Live device catalogs; settings are fixture data',
  stubs: {
    ...runLocation.stubs,
    'src/renderer/hooks/useModelRouteDevices': 'export const useModelRouteDevices = () => ({ devices: window.providerSourcesFixture.devices, leadAgentDeviceId: null });',
  },
  cases: {
    'remote-source-quota': { about: 'Routing source quota from a remote group and its hidden multi-account member, with navigation back to routing', viewport: { width: 1100, height: 840 } },
    default: { about: '允许被远程调用 is off (the default): no status' },
    'own-provider': { about: '允许被远程调用 is on: the header reads 我的其他电脑可用' },
    'own-remote-off': { about: '允许被远程调用 is on, but this computer does not allow connections: no status' },
    'merged-shared': { about: 'A connection merged into the OpenAI pool that still has shares: its switch shows the pool state, cannot be changed here, and says where to change it' },
  },
  async ready(page) {
    await page.getByRole('heading').first().waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'remote-source-quota') {
      const route = page.locator('[data-source-route="auto:fixture-quota"]');
      const open = () => route.filter({ hasText: '演示用量路由' }).click();
      await open();
      const rows = page.locator('[data-source-route-member]');
      const group = rows.filter({ has: page.locator('[data-provider-link="openai"]').getByText('演示订阅组', { exact: true }) });
      const member = rows.filter({ has: page.locator('[data-provider-link="openai"]').getByText('OpenAI', { exact: true }) });
      const accountCount = (count) => ui.t('modelGroups.auto.accounts', { count });
      const computerCount = await ui.t('modelGroups.auto.computers', { count: 2 });
      await member.getByText(`演示电脑 B · ${await accountCount(2)}`, { exact: false }).waitFor();
      assert.equal(await member.getByText(/属于.+电脑组/).count(), 0);
      await group.getByText(`演示电脑 A · ${computerCount} · ${await accountCount(3)}`, { exact: false }).waitFor();
      const memberLink = member.getByRole('button', {
        name: await ui.t('modelGroups.overview.openProvider', { name: 'OpenAI · 演示电脑 B' }),
        exact: true,
      });
      assert.equal(await memberLink.count(), 1);
      assert.ok(await rows.evaluateAll(items => items.every(row => row.scrollWidth <= row.clientWidth + 1)));
      assert.equal(await group.getByText(await ui.t('settings.providers.remote.groupBadge', { count: 2 }), { exact: false }).count(), 0);
      assert.equal(await member.locator('[data-source-quota-percent]').textContent(), '60%');
      assert.equal(await group.locator('[data-source-quota-percent]').textContent(), '63%');
      assert.equal(await rows.getByRole('checkbox').count(), 0);
      await group.evaluate(node => node.scrollIntoView({ block: 'center' }));
      await ui.capture('available-sources');
      await memberLink.click();
      await page.getByTestId('provider-detail-scroll').waitFor();
      const back = page.getByTestId('provider-back-to-routing');
      await back.waitFor();
      await page.getByText('演示订阅组', { exact: true }).first().waitFor();
      await ui.capture('group-from-member');
      await back.click();
      if (!(await group.isVisible())) await open();
      await group.locator('[data-provider-link="openai"]').click();
      await back.waitFor();
      assert.deepEqual(await page.evaluate(() => window.providerSourcesFixture.subscriptionControl.commands
        .filter(command => !['read', 'preview'].includes(command.action))), []);
      return;
    }
    if (ui.case === 'merged-shared') {
      await page.locator('[data-listed-source="local:openai"] button[aria-current="true"]').waitFor();
      const row = page.getByTestId('provider-remote-access');
      await row.waitFor();
      const remoteAccess = row.getByRole('switch');
      const poolChecked = await remoteAccess.getAttribute('aria-checked');
      assert.equal(poolChecked, 'false', 'remote access is off for the OpenAI pool');
      const alias = page.getByTestId('provider-share-owned').locator('[data-listed-source="local:openai-old"]');
      const title = `OpenAI · old connection · ${await ui.t('newChat.modelSelector.accountPoolAlias')}`;
      await alias.getByText(title, { exact: true }).click();
      await row.getByText(await ui.t('settings.providers.detail.remoteAccess.followsPool', { pool: 'OpenAI' }), { exact: true }).waitFor();
      assert.equal(await remoteAccess.getAttribute('aria-checked'), poolChecked, 'the merged connection follows the OpenAI pool');
      assert.equal(await remoteAccess.isDisabled(), true, 'the merged connection switch is read-only');
      await ui.capture('merged-row');
      return;
    }
    await page.getByTestId('provider-detail-metadata').waitFor();
    const status = page.getByTestId('provider-own-computers');
    if (ui.case === 'own-provider') await status.waitFor();
    else assert.equal(await status.count(), 0);
    await ui.capture('header');
  },
};
