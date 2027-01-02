import assert from 'node:assert/strict';

export default {
  name: 'plugin-catalog-filters', entry: './fixture.tsx', viewport: { width: 1040, height: 640 },
  real: 'PluginCatalogView, PluginRecommendationSlots, PluginCatalogBrowser source filters and sort, MarketPluginCard',
  notCovered: 'Server paging, install transactions and device targets; catalog pages and recommendations are scenario data.',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-user', membershipKind: 'org' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => ({ dataOwnerId: 'fixture', generation: 1 });`,
  },
  cases: {
    default: { about: 'Enterprise market opens with all sources sorted by recent popularity.' },
    'enterprise-team': { about: 'Enterprise market with Team selected.' },
    'enterprise-team-added': { about: 'Team lists marketplace plugins the organization added next to its own, and counts them together.' },
    'enterprise-narrow': { about: 'Enterprise filters at a narrow content width.', viewport: { width: 560, height: 640 } },
    'enterprise-wrap': { about: 'At the narrowest width the choices wrap instead of hiding in a scroller.', viewport: { width: 400, height: 640 } },
    'enterprise-search': { about: 'Search keeps the market title; the smaller filters sit apart from the sort menu.' },
    'sticky-wallpaper': { about: 'Catalog tabs stay on the same wallpaper while the list scrolls underneath.', viewport: { width: 720, height: 340 } },
    'recommendations-wallpaper': { about: 'The progress line stays inside the featured card and passes behind sticky tabs.' },
    'installed-wallpaper': { about: 'The installed list and device picker share the sticky catalog backdrop.', viewport: { width: 720, height: 340 } },
    personal: { about: 'Personal market shows All, Official and Community as the same flat choices.' },
  },
  async ready(page) {
    await page.locator('[data-plugin-id]').first().waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'recommendations-wallpaper') {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const line = page.locator('.plugin-recommendation-progress-line');
      await line.waitFor({ state: 'visible' });
      await line.evaluate(el => {
        const [clock] = el.getAnimations();
        clock.pause();
        clock.currentTime = clock.effect.getTiming().duration * 0.8;
      });
      await ui.capture('progress');
      const card = await page.locator('.plugin-recommendation-card[data-featured="true"]').boundingBox();
      const bar = await line.boundingBox();
      const main = page.getByRole('main');
      const heading = await page.locator('[data-catalog-region="heading"]').boundingBox();
      await main.evaluate((el, y) => { el.scrollTop = y - el.getBoundingClientRect().top; }, bar.y - heading.height / 2);
      await ui.capture('scrolled');
      if (ui.role === 'before') return;
      const behindHeading = await line.evaluate(el => {
        const rect = el.getBoundingClientRect();
        el.style.pointerEvents = 'auto';
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        el.style.removeProperty('pointer-events');
        return Boolean(hit?.closest('[data-catalog-region="heading"]'));
      });
      assert.ok(behindHeading, 'Recommendation progress must scroll behind the sticky header');
      assert.ok(bar.x - card.x >= 8 && card.y + card.height - (bar.y + bar.height) >= 8, 'Progress must clear the card corner');
      return;
    }
    if (ui.case.endsWith('-wallpaper')) {
      const heading = page.locator('[data-catalog-region="heading"]');
      const scroller = page.getByRole('main');
      await scroller.evaluate(el => { el.scrollTop = 160; });
      await page.waitForFunction(() => {
        const main = document.querySelector('main');
        const header = document.querySelector('[data-catalog-region="heading"]');
        return main.scrollTop > 0 && Math.abs(main.getBoundingClientRect().top - header.getBoundingClientRect().top) < 1;
      });
      await ui.capture('scrolled');
      if (ui.role === 'before') return;
      const backdrop = heading.locator(':scope > [aria-hidden="true"]');
      const wallpaper = await page.locator('body').evaluate(el => getComputedStyle(el, '::before').backgroundImage);
      assert.notEqual(wallpaper, 'none');
      const headerImage = await heading.evaluate(el => getComputedStyle(el.querySelector(':scope > [aria-hidden="true"]') ?? el).backgroundImage);
      assert.equal(headerImage, wallpaper);
      assert.ok(await backdrop.isVisible());
      assert.ok(await backdrop.evaluate(el => getComputedStyle(el).backgroundAttachment.split(', ').every(value => value === 'fixed')));
      for (const mode of ['wallpaperMotion', 'wallpaperBlur', 'desktopBackground']) {
        await page.evaluate(key => {
          const root = document.documentElement;
          if (key === 'desktopBackground') delete root.dataset.wallpaperActive;
          root.dataset[key] = key === 'wallpaperMotion' ? 'dynamic' : 'true';
        }, mode);
        await scroller.evaluate(el => { el.scrollTop = 160; });
        await backdrop.waitFor({ state: 'visible' });
        assert.notEqual(await backdrop.evaluate(el => getComputedStyle(el).backdropFilter), 'none');
        await scroller.evaluate(el => { el.scrollTop = 0; });
        await backdrop.waitFor({ state: 'hidden' });
        await page.evaluate(key => { delete document.documentElement.dataset[key]; }, mode);
      }
      assert.equal(await heading.evaluate(el => getComputedStyle(el).backgroundColor), await scroller.evaluate(el => getComputedStyle(el).backgroundColor));
      await page.evaluate(() => { document.documentElement.dataset.wallpaperActive = 'true'; });
      await scroller.evaluate(el => { el.scrollTop = 160; });
      return;
    }
    if (ui.role === 'before') return;
    const filters = page.getByRole('radiogroup', { name: await ui.t('settings.ghosts.page.filtersAria') });
    const choice = async key => filters.getByRole('radio', { name: new RegExp(`^${await ui.t(key)}`) });
    assert.equal(await filters.getByRole('radio').count(), ui.case === 'personal' ? 3 : 4);
    if (ui.case === 'enterprise-team-added') {
      const teamChoice = await choice('settings.ghosts.page.origin.organization');
      assert.equal(await teamChoice.getAttribute('aria-checked'), 'true');
      assert.match(await teamChoice.innerText(), /30$/);
      assert.equal(await page.locator('[data-plugin-id="added-0"], [data-plugin-id="added-1"]').count(), 2);
      assert.equal(await page.locator('[data-plugin-id="team-0"]').count(), 1);
    }
    if (ui.case !== 'default') return;
    assert.equal(await (await choice('settings.ghosts.page.filterAll')).getAttribute('aria-checked'), 'true');
    assert.equal(await page.getByRole('combobox', { name: await ui.t('settings.ghosts.page.marketSort.label') }).innerText(), '最近热门');
    assert.ok(await page.locator('[data-plugin-id="community-0"]').isVisible());
    await (await choice('settings.ghosts.market.publisherKind.community')).hover();
    await ui.capture('hover-community');
    await page.mouse.move(0, 0);
    await (await choice('settings.ghosts.market.publisherKind.official')).focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await (await choice('settings.ghosts.market.publisherKind.community')).getAttribute('aria-checked'), 'true');
    await ui.capture('keyboard-focus');
  },
};
