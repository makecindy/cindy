import assert from 'node:assert/strict';

export default {
  name: 'quota-routing-card',
  entry: './fixture.tsx',
  viewport: { width: 1220, height: 920 },
  real: 'QuotaHoverCard, MixedBalanceHeader, MixedBalanceMembers, CollapsibleUsageCostDetails, translations and themes',
  notCovered: 'Live IPC reads from TodaySpendChip / PluginEngineUsageChip popover hover timing (covered by unit tests).',
  cases: {
    default: { about: 'Three QuotaHoverCard scenarios: smart-route fallback, mixed-route pending fallback, and manual model switch' },
  },
  async check(page, ui) {
    const cards = ['smart-route-fallback', 'mixed-route-pending', 'manual-model-switch'];
    for (const id of cards) {
      const card = page.locator(`[data-card-case="${id}"]`).getByTestId('quota-hover-card');
      await card.waitFor();
      const box = await card.boundingBox();
      assert.ok(box && box.width >= 338 && box.width <= 380, `${id} card width ${box?.width}px should stay compact near 340px`);
    }

    await ui.capture('all-scenarios');

    // Capture the primary card cropped tightly so the user can inspect exact proportions at 2x.
    const primaryCard = page.locator('[data-card-case="smart-route-fallback"]').getByTestId('quota-hover-card');
    await ui.capture('primary-fallback-card', { clip: await primaryCard.boundingBox() });

    // Verify smooth disclosure toggle opens UsageCostDetails cleanly.
    const toggle = primaryCard.getByTestId('quota-cost-details-toggle');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  },
};
