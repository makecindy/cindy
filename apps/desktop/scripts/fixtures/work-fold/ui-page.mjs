import assert from 'node:assert/strict';

export default {
  name: 'work-fold', entry: './fold-fixture.tsx', viewport: { width: 760, height: 720 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
    'src/renderer/hooks/useRemoteMediaUrl': { partial: "export const useRemoteMediaUrl = (url) => url === 'xdt-image://fixture/town-poster.png' ? \"data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22320%22 height=%22200%22%3E%3Crect width=%22320%22 height=%22200%22 fill=%22%23f4b8c5%22/%3E%3Ccircle cx=%22240%22 cy=%2260%22 r=%2228%22 fill=%22%23ffe08a%22/%3E%3Crect y=%22140%22 width=%22320%22 height=%2260%22 fill=%22%2386c5a4%22/%3E%3C/svg%3E\" : url;" },
  },
  real: 'MessageStream and its message locator, shared work-run grouping and process fold, WorkGroupBlock summary, rhythm bar with phase cards, overview line and headless current group, Markdown, theme and i18n',
  notCovered: 'Full CCAgentSessionView, live streaming updates, remote Host lines, #msg= navigation and the mobile renderer',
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
    'generated-image': { about: 'A plugin engine generate_image picture sits beside the folded work like other generated images; the expanded step does not repeat it' },
  },
  async check(page, ui) {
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
