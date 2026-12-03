import assert from 'node:assert/strict';

export default {
  name: 'plugin-catalog-filters', entry: './fixture.tsx', viewport: { width: 1040, height: 640 },
  real: 'PluginCatalogView, PluginCatalogBrowser source filters and sort, MarketPluginCard',
  notCovered: 'Server paging, install transactions, recommendations and device targets; catalog pages are scenario data.',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-user', membershipKind: 'org' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => ({ dataOwnerId: 'fixture', generation: 1 });`,
  },
  cases: {
    default: { about: 'Enterprise market: Official selected among All, Official, Community and Team.' },
    'enterprise-team': { about: 'Enterprise market with Team selected.' },
    'enterprise-narrow': { about: 'Enterprise filters at a narrow content width.', viewport: { width: 560, height: 640 } },
    'enterprise-wrap': { about: 'At the narrowest width the choices wrap instead of hiding in a scroller.', viewport: { width: 400, height: 640 } },
    'enterprise-search': { about: 'Search keeps the market title; the smaller filters sit apart from the sort menu.' },
    personal: { about: 'Personal market shows All, Official and Community as the same flat choices.' },
  },
  async ready(page) {
    await page.locator('[data-plugin-id]').first().waitFor();
  },
  async check(page, ui) {
    // The --compare baseline still has the source menu, so the flat-choice assertions do not apply.
    if (ui.role === 'before') return;
    const filters = page.getByRole('radiogroup', { name: await ui.t('settings.ghosts.page.filtersAria') });
    const choice = async key => filters.getByRole('radio', { name: new RegExp(`^${await ui.t(key)}`) });
    assert.equal(await filters.getByRole('radio').count(), ui.case === 'personal' ? 3 : 4);
    if (ui.case !== 'default') return;
    assert.equal(await (await choice('settings.ghosts.market.publisherKind.official')).getAttribute('aria-checked'), 'true');
    await (await choice('settings.ghosts.market.publisherKind.community')).hover();
    await ui.capture('hover-community');
    await page.mouse.move(0, 0);
    // Arrow keys move the choice and show the keyboard focus ring, which must not be clipped.
    await (await choice('settings.ghosts.market.publisherKind.official')).focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await (await choice('settings.ghosts.market.publisherKind.community')).getAttribute('aria-checked'), 'true');
    await ui.capture('keyboard-focus');
  },
};
