import assert from 'node:assert/strict';

export default {
  name: 'turn-changes-corner',
  entry: './fixture.tsx',
  viewport: { width: 704, height: 420 },
  real: 'TaskActionBar, MessageStream, TurnChangesCard, openTurnReview, useProportionalWidth, TaskRemoteDesktopButton and RightSidebarToggle',
  notCovered: 'The fixture supplies non-macOS MainLayout geometry and intercepts host commands. No device connection or native window.',
  stubs: {
    'src/renderer/features/remote-desktop/useRemoteDesktopAvailability': 'export const useRemoteDesktopAvailability = () => ({ available: true, prepare: () => {} });',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
  },
  cases: {
    default: { about: 'File changes scroll below the full action bar' },
    left: { about: 'Left-docked controls clear the file icon', viewport: { width: 400, height: 420 } },
    wide: { about: 'Wide messages retain their usual alignment', viewport: { width: 1200, height: 420 } },
    syncing: { about: 'The sync indicator shares the action bar' },
    empty: { about: 'An unavailable shortcut leaves no empty strip' },
    embedded: { about: 'Embedded streams have no extra action bar' },
  },
  async check(page, ui) {
    const buttons = page.locator('[data-task-corner-actions] button');
    const hasActions = ui.case !== 'embedded' && ui.case !== 'empty';
    const scroll = page.locator('[data-scroll-container]').first();
    await scroll.waitFor();
    assert.equal(await buttons.count(), hasActions ? 2 : 0);
    const viewport = await scroll.boundingBox();
    assert.equal(viewport.y, hasActions ? 36 : 0);
    if (hasActions) {
      const bar = page.locator('[data-task-corner-actions] + div');
      const strip = await bar.boundingBox();
      assert.equal(strip.width, viewport.width);
      assert.equal(strip.height, viewport.y);
      assert.notEqual(await bar.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
      for (const button of await buttons.all()) {
        const rect = await button.boundingBox();
        assert.ok(rect.y >= 0 && rect.y + rect.height <= viewport.y);
        assert.ok(rect.width >= 28 && rect.height >= 28);
      }
      if (ui.case === 'syncing') {
        const label = await bar.locator('[role="status"] > span:last-child').boundingBox();
        assert.ok(label.x + label.width <= (await buttons.first().boundingBox()).x);
      }
    }
    for (const [file, id] of [['catalog.ts', 'short'], ['labels.ts', 'long']]) {
      const row = page.locator(`button[title$="/${file}"]`);
      const counts = row.locator('.tabular-nums');
      await counts.waitFor();
      const card = await page.locator('section[data-render-item-key="turnchanges-changes"]').boundingBox();
      const button = await row.boundingBox();
      assert.equal(button.x - card.x, card.x + card.width - button.x - button.width);
      for (const offset of hasActions ? [70, 18, 10, 0, -18, 10, 70] : [70, 18, 10, 70]) {
        const center = viewport.y + offset;
        const box = await counts.boundingBox();
        await scroll.evaluate((el, delta) => { el.scrollTop += delta; }, box.y + box.height / 2 - center);
        const rect = await counts.boundingBox();
        const y = rect.y + rect.height / 2;
        assert.ok(Math.abs(y - center) <= 1);
        if (offset === -18) {
          assert.ok(rect.y + rect.height <= viewport.y);
          const covered = await page.evaluate(({ width, y }) =>
            [4, width / 2, width - 64, width - 4].every(x =>
              !document.elementFromPoint(x, y)?.closest('[data-scroll-container]')), { width: viewport.width, y });
          assert.ok(covered);
          continue;
        }
        if (offset === 0) {
          const x = rect.x + rect.width / 2;
          assert.ok(await row.evaluate((el, { x, y }) =>
            !el.contains(document.elementFromPoint(x, y - 3)) && el.contains(document.elementFromPoint(x, y + 3)),
          { x, y: viewport.y }));
          continue;
        }
        assert.ok(rect.y >= viewport.y && rect.x >= button.x && rect.x + rect.width <= button.x + button.width);
        if (offset === 18) await ui.capture(id);
        await page.evaluate(() => { delete document.body.dataset.review; });
        await page.mouse.click(rect.x + rect.width / 2, y);
        assert.equal(await page.getAttribute('body', 'data-remote'), null);
        assert.equal(await page.getAttribute('body', 'data-review'), id);
      }
    }
    if (hasActions) {
      await buttons.first().click();
      assert.equal(await page.getAttribute('body', 'data-remote'), 'opened');
      await buttons.last().click();
      assert.equal(await buttons.last().getAttribute('aria-expanded'), 'true');
    }
  },
};
