import assert from 'node:assert/strict';

export default {
  name: 'plugin-identity', entry: './fixture.tsx', viewport: { width: 900, height: 1050 },
  real: 'Production plugin cards and detail headers: five provenance identities, anonymous community and recommendation downloads.',
  notCovered: 'Host provenance verification, network statistics and install transactions; fixture data is explicitly simulated.',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-user', membershipKind: 'personal' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => ({ dataOwnerId: 'fixture', generation: 1 });`,
  },
  cases: {
    preview: { about: 'Chinese recommendations with package icons, alongside the same marketplace cards.' },
    default: { about: 'Five source identities and three recommendations with download counts.' },
    narrow: { about: 'Long names retain identity and download labels at 320px.', viewport: { width: 320, height: 1400 } },
    'detail-loading': { about: 'The detail page shows catalog identity immediately while the full content is loading.' },
    'detail-loading-narrow': { about: 'The immediately opened detail remains readable at 320px.', viewport: { width: 320, height: 1400 } },
    'install-loading': { about: 'Explicit installation keeps the install spinner in both card styles.' },
    'market-detail': { about: 'Community detail explains its identity without publishing an author.' },
    'local-detail': { about: 'Installed local detail keeps a distinct source mark.' },
    'team-added': { about: 'Marketplace plugins the organization added keep their publisher and gain the team shared mark, in market and installed cards.' },
    'team-added-detail': { about: 'The detail header of an organization-added marketplace plugin keeps its publisher next to the team shared mark.' },
  },
  async check(page, ui) {
    assert.equal(await page.getByText('PRIVATE_AUTHOR', { exact: true }).count(), 0);
    if (ui.case.startsWith('detail-loading')) {
      await page.getByRole('heading', { level: 1, name: 'ntfy' }).waitFor();
      assert.equal(await page.locator('.plugin-detail-identity-actions > button').isDisabled(), true);
    } else if (ui.case === 'team-added') {
      await page.getByText('周报助手', { exact: true }).waitFor();
      if (ui.role === 'before') return;
      const teamShared = await ui.t('settings.ghosts.page.origin.organization');
      assert.ok(await page.getByText(teamShared, { exact: true }).count() >= 4);
      assert.equal(await page.getByText(await ui.t('settings.ghosts.market.publisherKind.official'), { exact: true }).count(), 4);
      assert.equal(await page.getByText(await ui.t('settings.ghosts.market.publisherKind.community'), { exact: true }).count(), 1);
    } else if (ui.case === 'team-added-detail') {
      await page.getByRole('heading', { level: 1, name: '飞书' }).waitFor();
      if (ui.role === 'before') return;
      assert.equal(await page.getByText(await ui.t('settings.ghosts.page.origin.organization'), { exact: true }).count(), 1);
      assert.equal(await page.getByText(await ui.t('settings.ghosts.market.publisherKind.official'), { exact: true }).count(), 1);
    } else if (ui.case === 'market-detail') {
      await page.getByText(await ui.t('settings.ghosts.market.communityDisclaimer'), { exact: true }).waitFor();
    } else if (ui.case === 'local-detail') {
      await page.getByText(await ui.t('settings.ghosts.detail.infoTitle'), { exact: true }).click();
      await page.getByText(await ui.t('settings.ghosts.market.publisherDescription.local'), { exact: true }).waitFor();
    } else {
      const recommendations = page.locator('main > section').first();
      assert.equal(await recommendations.getByText(await ui.t('settings.ghosts.market.publisherKind.official'), { exact: true }).count(), 3);
      assert.equal(await recommendations.getByRole('group').count(), 3);
    }
  },
};
