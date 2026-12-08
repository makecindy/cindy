import assert from 'node:assert/strict';

async function checkSheenAlignment(row, time) {
  const differences = await row.evaluate(async (element, time) => {
    const sheen = element.querySelector('.work-step-sheen');
    const animations = sheen.getAnimations({ subtree: true });
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = time;
    }
    await Promise.all(animations.map(animation => animation.ready));
    const base = element.querySelector('.work-step-text > .work-step-label').getBoundingClientRect();
    const highlight = sheen.querySelector('.work-step-label').getBoundingClientRect();
    return {
      sweepX: sheen.getBoundingClientRect().x,
      offsets: [highlight.x - base.x, highlight.y - base.y, highlight.width - base.width, highlight.height - base.height],
    };
  }, time);
  assert.ok(differences.offsets.every(offset => Math.abs(offset) < 0.05),
    `At ${time}ms the highlighted letters must fit exactly over the visible letters: ${differences.offsets.join(', ')}`);
  return differences.sweepX;
}

async function checkThinkingSheen(page, ui) {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('.work-group > div > button').click();
  const current = page.locator('[aria-current="step"]');
  const thought = current.locator('[data-message-client-id="replay-warmup"]');
  await thought.click();
  assert.equal(await thought.getAttribute('aria-expanded'), 'true');
  await page.mouse.move(0, 0);
  const firstSweepX = await checkSheenAlignment(current, 625);
  await ui.capture('expanded-thinking-625');
  const laterSweepX = await checkSheenAlignment(current, 900);
  assert.ok(laterSweepX > firstSweepX, 'The highlight moves while the letters stay put');
  await ui.capture('expanded-thinking-900');

  const advance = page.getByRole('button', { name: 'Advance work' });
  await advance.click();
  await thought.getByText('the previous run', { exact: true }).waitFor();
  await checkSheenAlignment(current, 625);
  await ui.capture('streamed-thinking');

  await advance.click();
  await current.getByText('echo Capturing the report', { exact: true }).waitFor();
  await checkSheenAlignment(current, 625);
  await ui.capture('running-command');

  await advance.click();
  await current.getByText('Inspecting diagnostic report', { exact: true }).waitFor();
  await checkSheenAlignment(current, 625);
  await ui.capture('next-thinking');
}

export default {
  name: 'work-fold', entry: './fold-fixture.tsx', viewport: { width: 760, height: 720 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
  },
  real: 'MessageStream and its message locator, shared work-run grouping and process fold, WorkGroupBlock summary, rhythm bar with phase cards, overview line and headless current group, Markdown, theme and i18n',
  notCovered: 'Full CCAgentSessionView, live transport, remote Host lines, #msg= navigation and the mobile renderer',
  cases: {
    default: { about: 'Running: finished phases fold under one working line; the current narration and live steps stay below' },
    completed: { about: 'Completed: one worked line with the rhythm bar, the answer directly below; a phase card on hover, the failed step on click, the overview line as legend' },
    stopped: { about: 'Stopped without an answer: the last narration and group stay out of the fold' },
    single: { about: 'One phase so far: no outer fold, the running group keeps its own header' },
    focus: { about: 'Locating folded narration in a running turn expands the summary and highlights the exact message' },
    'thinking-sheen': { about: 'Expanded live thinking stays aligned as thoughts and commands take turns', viewport: { width: 436, height: 620 } },
  },
  async check(page, ui) {
    if (ui.case === 'thinking-sheen') return checkThinkingSheen(page, ui);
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
