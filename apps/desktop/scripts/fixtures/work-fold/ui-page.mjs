import assert from 'node:assert/strict';

export default {
  name: 'work-fold', entry: './fold-fixture.tsx', viewport: { width: 760, height: 720 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
    'src/renderer/hooks/useRemoteMediaUrl': { partial: "export const useRemoteMediaUrl = (url) => /^xdt-image:\\/\\/fixture\\/chart-/.test(url) ? 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"320\" height=\"200\"><rect width=\"320\" height=\"200\" fill=\"#eef2f7\"/>' + [0, 1, 2, 3].map((bar) => { const h = 30 + ((bar * 37 + Number(url.match(/chart-(\\d)/)[1]) * 53) % 120); return '<rect x=\"' + (40 + bar * 64) + '\" y=\"' + (175 - h) + '\" width=\"40\" height=\"' + h + '\" fill=\"#5b8def\"/>'; }).join('') + '</svg>') : url === 'xdt-image://fixture/town-poster.png' ? \"data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22320%22 height=%22200%22%3E%3Crect width=%22320%22 height=%22200%22 fill=%22%23f4b8c5%22/%3E%3Ccircle cx=%22240%22 cy=%2260%22 r=%2228%22 fill=%22%23ffe08a%22/%3E%3Crect y=%22140%22 width=%22320%22 height=%2260%22 fill=%22%2386c5a4%22/%3E%3C/svg%3E\" : url;" },
  },
  real: 'MessageStream and its message locator, shared work-run grouping and process fold, WorkGroupBlock summary, rhythm bar with phase cards, Markdown, PinnedPlanPanel, CindyMakeTabBody, interaction feedback cards, and desktop turn event projection',
  notCovered: 'Full CCAgentSessionView, live model or Host sessions, #msg= navigation and the mobile renderer',
  cases: {
    'automation-repeat': { about: 'Back-to-back automation runs keep each request aligned with its own work' },
    'automation-long': { about: 'A narrow conversation with a long automation name keeps every stage visible', viewport: { width: 320, height: 720 } },
    automation: { about: 'Completed automation with independent request and work disclosures' },
    'automation-live': { about: 'Automation with a live timer and full-width work preview' },
    default: { about: 'Running: finished phases fold under one working line; the current narration and live steps stay below' },
    completed: { about: 'Completed: one worked line with the rhythm bar, the answer directly below; a phase card on hover, the failed step on click, the overview line as legend' },
    stopped: { about: 'Stopped without an answer: the last narration and group stay out of the fold' },
    single: { about: 'One phase so far: no outer fold, the running group keeps its own header' },
    focus: { about: 'Locating folded narration in a running turn expands the summary and highlights the exact message' },
    'delivery-video': { about: 'Delivered videos outside the worktree show their titles, formats and sizes without a filesystem probe', viewport: { width: 552, height: 420 } },
    delivery: { about: 'Five downloaded PDFs remain visible once after a folded delivery', viewport: { width: 760, height: 570 } },
    'generated-image': { about: 'A plugin engine generate_image picture sits beside the folded work like other generated images; the expanded step does not repeat it' },
    'command-images': { about: 'The newest four images a command wrote stay visible under the folded work; expanding moves them back to their step' },
    'todo-activity': { about: 'Conversation todo motion stops for actionable prompts and resumes while their terminal feedback is still visible' },
    'composer-todo-activity': { about: 'Composer plan flyout stays steady while waiting, then breathes again without dismissing the feedback' },
    'cindy-make-todo-activity': { about: 'Cindy Make follows foreground todo activity even when interaction feedback is retained' },
  },
  async check(page, ui) {
    if (ui.case === 'delivery-video') {
      for (const label of ['游戏预告片 · 完整版', '游戏预告片 · 预览版', 'MP4 · 71.1 MB', 'MP4 · 16.4 MB']) {
        await page.getByText(label, { exact: true }).waitFor({ state: 'visible' });
      }
      return;
    }
    if (ui.case === 'delivery') {
      const answer = page.getByText('5 份 PDF 都在这里。', { exact: false }).first();
      const first = page.getByText('项目概览.pdf', { exact: true });
      await first.first().waitFor({ state: 'visible' });
      for (const name of ['项目概览', '设计提案', '用户调研', '交互说明', '验收报告']) {
        assert.equal(await page.getByText(name + '.pdf', { exact: true }).count(), 1);
      }
      assert.ok((await first.boundingBox()).y > (await answer.boundingBox()).y);
      return;
    }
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
    if (ui.case === 'automation-repeat') {
      const sources = page.getByTestId('automation-request-pill');
      const timers = page.locator('.work-group-title');
      assert.equal(await sources.count(), 3);
      assert.equal(await timers.count(), 3);
      for (let i = 0; i < 3; i++) {
        const source = await sources.nth(i).boundingBox();
        const timer = await timers.nth(i).boundingBox();
        assert.ok(Math.abs(source.y + source.height / 2 - timer.y - timer.height / 2) < 1);
        assert.ok(source.x + source.width <= timer.x);
      }
      return;
    }
    if (ui.case === 'generated-image') {
      const picture = page.locator('img[src^="data:image/svg+xml"]');
      await picture.first().waitFor({ state: 'visible' });
      assert.equal(await picture.count(), 1);
      await page.locator('button[data-scroll-disclosure-header]').first().click();
      await page.locator('[data-message-client-id="poster-draw"]').waitFor({ state: 'visible' });
      await page.waitForTimeout(400);
      assert.equal(await page.locator('[data-tool-process-media]').count(), 0);
      assert.equal(await picture.count(), 1);
      await ui.capture('expanded');
      return;
    }
    if (ui.case === 'command-images') {
      const strip = page.locator('[data-work-fold-images]');
      const picture = strip.locator('img');
      await picture.first().waitFor({ state: 'visible' });
      assert.equal(await picture.count(), 4);
      const toggle = page.locator('button[data-scroll-disclosure-header]').first();
      await toggle.click();
      await strip.first().waitFor({ state: 'visible' });
      await ui.capture('phases');
      await page.locator('button[data-scroll-disclosure-header][aria-expanded="false"]').last().click();
      await strip.waitFor({ state: 'detached' });
      await page.locator('[data-tool-process-media] img').nth(4).waitFor({ state: 'attached' });
      await toggle.click();
      await picture.first().waitFor({ state: 'visible' });
      assert.equal(await picture.count(), 4);
      return;
    }
    if (ui.case === 'single') {
      assert.equal(await summary.count(), 0);
      return;
    }
    assert.equal(await summary.count(), 1);
    assert.ok(await summary.locator('.work-rhythm-beat').count() >= 2);
    assert.equal(await summary.locator('.work-rhythm-beat[data-error]').count(), 1);
    if (ui.case.startsWith('automation')) {
      const source = page.getByTestId('automation-request-pill');
      const status = summary.locator('button[data-scroll-disclosure-header]').first();
      const a = await source.boundingBox();
      const b = await status.boundingBox();
      assert.ok(Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 1 && a.x + a.width <= b.x);
      if (ui.case === 'automation-long') {
        const rhythm = summary.locator('[data-work-rhythm]');
        const failure = rhythm.locator('.work-rhythm-beat[data-error]');
        const bar = await rhythm.boundingBox();
        const beat = await failure.boundingBox();
        assert.ok(await rhythm.evaluate((el) => el.scrollWidth <= el.clientWidth));
        const statusLabel = status.locator('.work-group-title');
        assert.ok(bar.width >= beat.width && beat.x >= bar.x && beat.x + beat.width <= bar.x + bar.width);
        assert.ok(await statusLabel.evaluate((el) => el.scrollWidth <= el.clientWidth));
        await rhythm.locator('[data-failed]').click();
        await summary.locator('[data-located] [data-message-client-id="build-1"]').waitFor({ state: 'visible' });
        await ui.capture('failed-step');
        return;
      }
      const name = source.locator('.automation-name');
      assert.equal(await name.innerText(), 'PR #18522');
      assert.ok(await name.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await source.click();
      await page.getByTestId('automation-request-body').waitFor({ state: 'visible' });
      await source.click();
      await status.click();
      await summary.locator('[data-work-rhythm-overview]').waitFor({ state: 'visible' });
      assert.equal(await source.getAttribute('aria-expanded'), 'false');
      const overview = await summary.locator('[data-work-rhythm-overview]').boundingBox();
      const stream = await page.locator('.msg-stream-items').boundingBox();
      assert.ok(overview.x >= stream.x && overview.x - stream.x <= 14);
      assert.ok(Math.abs(overview.x + overview.width - stream.x - stream.width) < 1);
      await ui.capture('work');
      return;
    }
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
