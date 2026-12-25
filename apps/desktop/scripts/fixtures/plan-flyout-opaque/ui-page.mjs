import assert from 'node:assert/strict';

function parseAlpha(color) {
  const rgba = color.match(/^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/);
  if (rgba) return Number(rgba[1]);
  const slash = color.match(/\/\s*([\d.]+)\s*\)$/);
  if (slash) return Number(slash[1]);
  if (/^(rgb|color)\(/.test(color)) return 1;
  return NaN;
}

export default {
  name: 'plan-flyout-opaque',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 480 },
  real: 'TodoListCard, useWallpaperBackground, globals.css wallpaper/desktop glass surface rules and CINDY themes',
  notCovered: 'Full CCAgentSessionView scroll-container mask-image, live streaming plan updates, native macOS/Windows window backdrop blur.',
  cases: {
    default: {
      about: 'Expanded TodoListCard flyout over chat text with wallpaper active',
    },
    'desktop-transparency': {
      about: 'Expanded TodoListCard flyout over chat text with desktop background transparency active',
    },
  },
  async check(page, ui) {
    const attr =
      ui.case === 'desktop-transparency' ? 'data-desktop-background' : 'data-wallpaper-active';
    await page.locator(`html[${attr}="true"]`).waitFor({ state: 'attached' });

    const trigger = page.locator('[data-plan-pill-anchor="true"] button');
    await trigger.waitFor();
    await trigger.click();
    await page.locator('[data-plan-flyout-positioner="composer"]').waitFor();
    const dot = page.locator('[data-plan-step-active] [data-plan-step-light-dot]');
    assert.equal(await dot.evaluate((element) => element.getAnimations().length), 0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await dot.evaluate((element) => element.getAnimations()[0]?.playState), 'running');
    await page.emulateMedia({ reducedMotion: 'reduce' });

    const colors = await page.evaluate(() => {
      const flyout = document.querySelector('[data-plan-flyout-positioner="composer"] > div');
      const pill = document.querySelector('[data-plan-pill-anchor="true"] button');
      const composer = document.querySelector('[data-fixture-composer-box="true"]');
      return {
        theme: document.documentElement.dataset.theme ?? null,
        flyoutBg: flyout ? getComputedStyle(flyout).backgroundColor : '',
        pillBg: pill ? getComputedStyle(pill).backgroundColor : '',
        composerBg: composer ? getComputedStyle(composer).backgroundColor : '',
      };
    });

    assert.ok(
      colors.theme === 'cindy-light' || colors.theme === 'cindy-dark',
      `expected CINDY theme, got ${colors.theme}`,
    );

    const flyoutAlpha = parseAlpha(colors.flyoutBg);
    const pillAlpha = parseAlpha(colors.pillBg);
    const composerAlpha = parseAlpha(colors.composerBg);

    assert.equal(
      flyoutAlpha,
      1,
      `plan flyout must remain opaque over messages (got ${colors.flyoutBg})`,
    );
    assert.ok(
      pillAlpha > 0 && pillAlpha < 1,
      `plan pill should keep in-page glass tint (got ${colors.pillBg})`,
    );
    assert.ok(
      composerAlpha > 0 && composerAlpha < 1,
      `composer input inside absolute overlay must keep glass tint (got ${colors.composerBg})`,
    );
  },
};
