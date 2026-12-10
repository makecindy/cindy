import assert from 'node:assert/strict';
import mask from '../group-mask/ui-page.mjs';

export default {
  ...mask,
  name: 'group-mention-scroll',
  entry: '../group-mask/group-mask-fixture.tsx',
  stubs: {
    ...mask.stubs,
    'src/renderer/features/cc-agent/workdir-browse/DrawioPreview': 'export const DrawioPreview = () => null;',
    'src/renderer/features/cc-agent/workdir-browse/PdfPreview': 'export const PdfPreview = () => null;',
  },
  cases: {
    default: { about: 'Two consecutive new mentions while drafting; locate the continued bubble from the bottom hint', data: { maskEnabled: false, history: 1, mentionOnly: true } },
    history: { about: 'Locate a new original using the unread list after scrolling away', data: { maskEnabled: false, history: 30, mentionOnly: true } },
    'history-first': { about: 'Locate the first original near the start of a long group without losing the vertical center', data: { maskEnabled: false, history: 32, mentionOnly: true, first: true } },
    single: { about: 'A short group with just one Nana message, highlighting author, avatar, time and body', data: { maskEnabled: false, history: 0, single: true } },
  },
  async check(page, ui) {
    const timeline = page.getByTestId('bot-group-timeline');
    const composer = page.locator('[data-chat-composer-stack]').first();
    const input = composer.locator('textarea,[contenteditable="true"]').last();
    await input.fill('保持正在编辑的草稿');
    const initialComposer = await composer.boundingBox();
    const initialTimeline = await timeline.boundingBox();
    const outerScroll = () => timeline.evaluate(element => {
      const positions = [];
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        positions.push({ top: parent.scrollTop, left: parent.scrollLeft });
      }
      return positions;
    });
    const initialScroll = await outerScroll();
    const sameGeometry = async () => {
      assert.deepEqual(await composer.boundingBox(), initialComposer, 'locating must not move or resize the composer');
      assert.deepEqual(await timeline.boundingBox(), initialTimeline, 'locating must not move or resize the timeline');
      assert.deepEqual(await outerScroll(), initialScroll, 'only the message list may scroll');
      assert.equal(await input.evaluate(el => el instanceof HTMLTextAreaElement ? el.value : el.innerText), '保持正在编辑的草稿');
    };
    const request = page.getByRole('button', { name: '模拟 @ 我', exact: true });
    if (!ui.data.single) for (let index = 0; index <= ui.data.history; index++) await request.click();
    const messageId = ui.data.single ? 'single-nana' : `incoming-${ui.data.first ? 11 : 11 + ui.data.history}`;
    const target = page.locator(`[data-bot-group-message-id="${messageId}"]`);
    if (ui.data.first) await timeline.evaluate(element => { element.scrollTop = 0; });
    await target.waitFor();
    await page.bringToFront();
    if (!ui.data.first) await timeline.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const before = await target.locator('[data-group-locate-part]').last().boundingBox();
    if (ui.data.first) await timeline.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const dot = page.getByTestId('bot-group-mentions-unread-dot');
    await dot.waitFor();
    if (ui.case === 'default') {
      assert.equal(await page.getByTestId('group-mention-hint').getAttribute('data-count'), '2');
      await ui.capture('two-unread-during-draft');
      await page.getByTestId('group-mention-hint').click();
    } else {
      if (ui.case === 'history') await timeline.evaluate(element => { element.scrollTop = 0; });
      await page.getByTestId('bot-group-mentions-button').click();
      await page.locator(`[data-mention-message="${messageId}"]`).click();
    }
    await target.locator('[data-group-locate-highlight]').waitFor({ state: 'visible' });
    await page.waitForFunction(id => {
      const row = [...document.querySelectorAll('[data-bot-group-message-id]')].find(element => element.getAttribute('data-bot-group-message-id') === id);
      const scroller = row?.closest('[data-testid="bot-group-timeline"]');
      if (!row || !scroller) return false;
      const parts = [...row.querySelectorAll('[data-group-locate-part]')].map(part => part.getBoundingClientRect()).filter(rect => rect.width > 0 && rect.height > 0);
      if (!parts.length) return false;
      const center = (Math.min(...parts.map(rect => rect.top)) + Math.max(...parts.map(rect => rect.bottom))) / 2;
      return Math.abs(center - (scroller.getBoundingClientRect().top + scroller.clientTop + scroller.clientHeight / 2)) <= 2;
    }, messageId, { timeout: 1000 });
    const measurement = await target.evaluate(element => {
      const parts = [...element.querySelectorAll('[data-group-locate-part]')].filter(part => part.getClientRects().length > 0)
        .map(part => part.getBoundingClientRect()).filter(rect => rect.width > 0 && rect.height > 0);
      const highlight = element.querySelector('[data-group-locate-highlight]').getBoundingClientRect();
      const scroller = element.closest('[data-testid="bot-group-timeline"]');
      const viewTop = scroller.getBoundingClientRect().top + scroller.clientTop;
      const top = Math.min(...parts.map(rect => rect.top));
      const bottom = Math.max(...parts.map(rect => rect.bottom));
      return { parts: parts.length, topPadding: top - highlight.top, bottomPadding: highlight.bottom - bottom,
        centerDelta: (top + bottom) / 2 - (viewTop + scroller.clientHeight / 2),
        x: parts.at(-1).x, width: parts.at(-1).width };
    });
    assert.ok(Math.abs(measurement.topPadding - 4) <= 1 && Math.abs(measurement.bottomPadding - 4) <= 1, JSON.stringify(measurement));
    assert.ok(Math.abs(measurement.centerDelta) <= 2, JSON.stringify(measurement));
    assert.equal(measurement.parts, ui.data.single || ui.data.first ? 3 : 1, 'the highlighted region must include the visible author header only when it exists');
    assert.ok(Math.abs(measurement.x - before.x) <= 1 && Math.abs(measurement.width - before.width) <= 1, JSON.stringify({ before, measurement }));
    await sameGeometry();
    await ui.capture(`centered-${measurement.parts}-parts`);
    if (!ui.data.single) {
      await timeline.evaluate(element => { element.scrollTop = 0; });
      const original = page.locator('[data-bot-group-message-id="question"]');
      await page.getByTestId('bot-group-quote').evaluate(element => element.click());
      await page.waitForFunction(() => document.querySelector('[data-bot-group-message-id=question]')?.className.includes('surface-hover'));
      await sameGeometry();
      await ui.capture('quoted-message-located');
    }
  },
};
