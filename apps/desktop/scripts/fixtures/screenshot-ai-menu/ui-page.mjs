import assert from 'node:assert/strict';
export default {
  name: 'screenshot-ai-menu', entry: './fixture.tsx', viewport: { width: 360, height: 320 },
  real: 'ScreenshotAiMenu (screenshot toolbar Cindy menu)',
  notCovered: 'Screen capture, overlay positioning and the hand-off to the main window',
  cases: {
    default: { about: 'Open Cindy menu with "Add to composer" right after asking Cindy' },
  },
  async check(page, ui) {
    const menu = page.getByRole('menu', { name: await ui.t('regionScreenshot.cindy') });
    await menu.waitFor();
    const items = menu.locator(':scope > div > [role="menuitem"]:first-child');
    assert.equal(await items.count(), 5);
    assert.equal(await items.nth(1).textContent(), await ui.t('regionScreenshot.ai.attach'));
    await ui.capture('open');
  },
};
