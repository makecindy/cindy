import assert from 'node:assert/strict';

/** P4-2: a long task folds its finished phases into one summary line with a rhythm bar; a cluster
 *  of the bar is one phase, with a card on hover and a jump on click. */
export default {
  name: 'work-fold', entry: './fold-fixture.tsx', viewport: { width: 760, height: 720 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
  },
  real: 'MessageStream and its message locator, shared work-run grouping and process fold, WorkGroupBlock summary, rhythm bar with phase cards, overview line and headless current group, Markdown, theme and i18n',
  notCovered: 'Full CCAgentSessionView, live streaming updates, remote Host lines, #msg= navigation and the mobile renderer',
  cases: {
    default: { about: 'Running: finished phases fold under one working line; the current narration and live steps stay below' },
    completed: { about: 'Completed: one worked line with the rhythm bar, the answer directly below; a phase card on hover, the failed step on click, the overview line as legend' },
    stopped: { about: 'Stopped without an answer: the last narration and group stay out of the fold' },
    single: { about: 'One phase so far: no outer fold, the running group keeps its own header' },
    focus: { about: 'Locating folded narration in a running turn expands the summary and highlights the exact message' },
  },
  async check(page, ui) {
    const summary = page.locator('[data-work-summary]');
    if (ui.case === 'single') {
      assert.equal(await summary.count(), 0);
      return;
    }
    assert.equal(await summary.count(), 1);
    assert.ok(await summary.locator('.work-rhythm-beat').count() >= 2);
    assert.equal(await summary.locator('.work-rhythm-beat[data-error]').count(), 1);
    if (ui.case === 'focus') {
      const narration = summary.locator('[data-message-client-id="note-1"]');
      const highlightedNarration = narration.and(summary.locator('[class*="bg-[var(--surface-hover)]"]'));
      const locate = page.getByRole('button', { name: 'Locate early narration' });
      assert.equal(await narration.count(), 0);
      await locate.click();
      await highlightedNarration.waitFor({ state: 'visible' });
      await ui.capture('located');
      await summary.locator('button[data-scroll-disclosure-header]').first().click();
      await narration.waitFor({ state: 'detached' });
      await locate.click();
      await highlightedNarration.waitFor({ state: 'visible' });
      return;
    }
    if (ui.case === 'completed') {
      // Three phases, three clusters: pointing at one explains it with its narration and its files.
      const clusters = summary.locator('.work-rhythm-cluster');
      assert.equal(await clusters.count(), 3);
      // Radix keeps a second, visually hidden copy of the tooltip for assistive tech.
      const card = page.locator('[data-work-rhythm-card]').first();
      await clusters.nth(1).hover();
      await card.waitFor({ state: 'visible' });
      assert.match(await card.textContent(), /config\.ts/);
      await ui.capture('phase-card');
      // The phase with the failed build opens on that step, with the fold and the phase expanded.
      await clusters.nth(0).click();
      await summary.locator('[data-located] [data-message-client-id="build-1"]').waitFor({ state: 'visible' });
      await page.mouse.move(0, 0);
      await ui.capture('failed-step');
      // The overview line is the legend: pointing at a kind lights its ticks in the strip.
      await summary.locator('[data-work-rhythm-overview] [data-rhythm-kind="4"]').hover();
      assert.equal(await summary.locator('.work-rhythm[data-brush="4"]').count(), 1);
      await ui.capture('legend');
      await page.mouse.move(0, 0);
      await summary.locator('button[data-scroll-disclosure-header]').first().click();
      await page.waitForTimeout(400);
      return;
    }
    if (ui.case === 'default') {
      assert.equal(await page.locator('[data-work-group-headless]').count(), 1);
      // Only the summary carries a heading; the current group shows its live steps directly.
      assert.equal(await page.locator('.work-group-title').count(), 1);
    }
    await summary.locator('button[data-scroll-disclosure-header]').first().click();
    await page.waitForTimeout(400);
    await ui.capture('expanded');
    // Close it again so the final capture (the one a PR shows) is the default, folded form.
    await summary.locator('button[data-scroll-disclosure-header]').first().click();
    await page.waitForTimeout(400);
  },
};
