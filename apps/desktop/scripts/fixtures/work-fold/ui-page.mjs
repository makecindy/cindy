import assert from 'node:assert/strict';

export default {
  name: 'work-fold', entry: './fold-fixture.tsx', viewport: { width: 760, height: 720 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
  },
  real: 'MessageStream and its message locator, shared work-run grouping and process fold, WorkGroupBlock summary, rhythm bar with phase cards, overview line and headless current group, Markdown, CindyMakeTabBody, todo animation and desktop turn event projection, theme and i18n',
  notCovered: 'Full CCAgentSessionView, live streaming updates, remote Host lines, #msg= navigation and the mobile renderer',
  cases: {
    default: { about: 'Running: finished phases fold under one working line; the current narration and live steps stay below' },
    completed: { about: 'Completed: one worked line with the rhythm bar, the answer directly below; a phase card on hover, the failed step on click, the overview line as legend' },
    stopped: { about: 'Stopped without an answer: the last narration and group stay out of the fold' },
    single: { about: 'One phase so far: no outer fold, the running group keeps its own header' },
    focus: { about: 'Locating folded narration in a running turn expands the summary and highlights the exact message' },
    'todo-activity': { about: 'The inline todo indicator animates for foreground work, not during questions, after Stop, after completion, or with reduced motion' },
    'cindy-make-todo-activity': { about: 'The CindyMake sidebar animates the current todo during work, and stays steady on wait, Stop, completion, and reduced motion' },
  },
  async check(page, ui) {
    if (ui.case === 'todo-activity' || ui.case === 'cindy-make-todo-activity') {
      const dot = page.locator('[data-inline-plan-step-active] [data-plan-step-light-dot]');
      const animationCount = () => dot.evaluate((element) => element.getAnimations().length);
      await dot.waitFor({ state: 'visible' });
      assert.equal(await animationCount(), 0, 'reduced motion keeps the working dot steady');
      await ui.capture('reduced-motion');

      await page.emulateMedia({ reducedMotion: 'no-preference' });
      for (const [action, capture] of [
        ['Wait for input', 'waiting'],
        ['Stop work', 'stopped'],
        ['Complete turn', 'completed'],
        ...(ui.case === 'todo-activity' ? [['Render sealed plan', 'sealed']] : []),
      ]) {
        await page.getByRole('button', { name: 'Resume work' }).click();
        assert.equal(await dot.evaluate((element) => element.getAnimations()[0]?.playState), 'running');
        if (capture === 'waiting') await ui.capture('working');
        await page.getByRole('button', { name: action }).click();
        assert.equal(await animationCount(), 0, `${action} keeps the dot steady`);
        await ui.capture(capture);
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      return;
    }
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
      const clusters = summary.locator('.work-rhythm-cluster');
      assert.equal(await clusters.count(), 3);
      const card = page.locator('[data-work-rhythm-card]').first();
      await clusters.nth(1).hover();
      await card.waitFor({ state: 'visible' });
      assert.match(await card.textContent(), /config\.ts/);
      await ui.capture('phase-card');
      await clusters.nth(0).click();
      await summary.locator('[data-located] [data-message-client-id="build-1"]').waitFor({ state: 'visible' });
      await page.mouse.move(0, 0);
      await ui.capture('failed-step');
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
      assert.equal(await page.locator('.work-group-title').count(), 1);
    }
    await summary.locator('button[data-scroll-disclosure-header]').first().click();
    await page.waitForTimeout(400);
    await ui.capture('expanded');
    await summary.locator('button[data-scroll-disclosure-header]').first().click();
    await page.waitForTimeout(400);
  },
};
