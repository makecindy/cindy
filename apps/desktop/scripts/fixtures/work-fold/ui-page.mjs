import assert from 'node:assert/strict';

export default {
  name: 'work-fold', entry: './fold-fixture.tsx', viewport: { width: 760, height: 720 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
  },
  real: 'MessageStream and its message locator, shared work-run grouping and process fold, WorkGroupBlock summary, rhythm bar with phase cards, Markdown, PinnedPlanPanel, CindyMakeTabBody, interaction feedback cards, and desktop turn event projection',
  notCovered: 'Full CCAgentSessionView, live model or Host sessions, #msg= navigation and the mobile renderer',
  cases: {
    default: { about: 'Running: finished phases fold under one working line; the current narration and live steps stay below' },
    completed: { about: 'Completed: one worked line with the rhythm bar, the answer directly below; a phase card on hover, the failed step on click, the overview line as legend' },
    stopped: { about: 'Stopped without an answer: the last narration and group stay out of the fold' },
    single: { about: 'One phase so far: no outer fold, the running group keeps its own header' },
    focus: { about: 'Locating folded narration in a running turn expands the summary and highlights the exact message' },
    'todo-activity': { about: 'Conversation todo motion stops for actionable prompts and resumes while their terminal feedback is still visible' },
    'composer-todo-activity': { about: 'Composer plan flyout stays steady while waiting, then breathes again without dismissing the feedback' },
    'cindy-make-todo-activity': { about: 'Cindy Make follows foreground todo activity even when interaction feedback is retained' },
  },
  async check(page, ui) {
    if (ui.case.endsWith('todo-activity')) {
      const composer = ui.case === 'composer-todo-activity';
      const trigger = page.locator('[data-plan-pill-anchor="true"] button');
      const dot = page.locator(`${composer ? '[data-plan-step-active]' : '[data-inline-plan-step-active]'} [data-plan-step-light-dot]`);
      const click = (name) => page.getByRole('button', { name, exact: true }).click();
      const motion = async (playing, reason) => {
        if (composer) {
          if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
          await page.waitForFunction(() => {
            const flyout = document.querySelector('[data-plan-flyout-positioner="composer"] > [aria-hidden="false"]');
            return flyout && getComputedStyle(flyout).opacity === '1';
          });
        }
        await dot.waitFor({ state: 'visible' });
        const animations = await dot.evaluate((element) => element.getAnimations().map(({ playState }) => playState));
        assert.deepEqual(animations, playing ? ['running'] : [], reason);
      };
      await motion(false, 'reduced motion keeps the working dot steady');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await motion(true, 'foreground work animates');
      await ui.capture('working');

      await click('Wait for input');
      if (composer) await trigger.waitFor({ state: 'hidden' });
      else await motion(false, 'a blocking question pauses the dot');
      await click('Resume work');
      for (const question of ['Ask asynchronously', 'Ask without blocking']) {
        await click(question);
        await motion(true, `${question} does not pause the dot`);
        await click('Resume work');
      }

      const setupCard = page.getByRole('status', {
        name: await ui.t('newChat.pluginSetup.title', { name: 'Fixture Connector' }),
      });
      const cancelSetup = page.getByRole('button', { name: await ui.t('newChat.pluginSetup.cancel'), exact: true });
      const handoffCard = page.getByRole('region', { name: 'Enter the report reference' });
      const handoffFeedback = handoffCard.getByText(await ui.t('inputHandoff.terminal.succeeded'), { exact: true });
      for (const [name, waiting, terminal, label] of [
        ['plugin setup', cancelSetup, setupCard, 'plugin-setup'],
        ['input handoff', handoffCard, handoffFeedback, 'input-handoff'],
      ]) {
        await click(`Wait for ${name}`);
        await waiting.waitFor({ state: 'visible' });
        await motion(false, `${name} pauses the dot while it needs input`);
        await ui.capture(`${label}-waiting`);
        await click(`Complete ${name}`);
        await terminal.waitFor({ state: 'visible' });
        if (name === 'plugin setup') await cancelSetup.waitFor({ state: 'hidden' });
        await motion(true, `${name} resumes motion before feedback dismissal`);
        assert.ok(await terminal.isVisible(), `${name} feedback is still visible while the dot breathes`);
        await ui.capture(`${label}-resumed`);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await motion(false, `${name} feedback does not override reduced motion`);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await click('Resume work');
      }

      await click('Stop work');
      await motion(false, 'Stop keeps the dot visible and steady');
      await click('Resume work');
      await click('Complete turn');
      await motion(false, 'turn completion keeps the dot steady even with stream-only updates');
      await click('Run background task');
      await motion(false, 'background-only work cannot wake the old plan');
      await click('Resume work');
      await motion(true, 'foreground work can still animate before the plan is sealed');
      await click('Render sealed plan');
      if (composer) {
        await trigger.waitFor({ state: 'hidden' });
      } else {
        await motion(false, 'a sealed plan stays steady despite new work');
        await ui.capture('sealed');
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
