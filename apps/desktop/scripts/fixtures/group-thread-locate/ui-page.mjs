import assert from 'node:assert/strict';

const base = { replies: 160, readMs: 60, lateMs: 300 };
const viewport = 'aside [data-group-mention-viewport]';

const call = (page, name, ...args) => page.evaluate(([method, values]) => window.threadLocate[method](...values), [name, args]);

const located = (page, id) => page.waitForFunction(messageId => {
  const highlight = document.querySelector(`aside [data-bot-group-message-id="${messageId}"] [data-group-locate-highlight]`);
  return highlight && !highlight.hidden;
}, id);

const measure = (page, id) => page.locator(viewport).evaluate((scroller, messageId) => {
  const view = scroller.getBoundingClientRect();
  const rows = [...scroller.querySelectorAll('[data-bot-group-message-id]')];
  const row = rows.find(element => element.dataset.botGroupMessageId === messageId);
  const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  const firstVisible = rows.find(element => element.getBoundingClientRect().bottom > view.top)?.dataset.botGroupMessageId;
  if (!row) return { offset: null, remaining, firstVisible, scrollTop: scroller.scrollTop };
  const parts = [...row.querySelectorAll('[data-group-locate-part]')].map(part => part.getBoundingClientRect()).filter(part => part.height > 0);
  const top = Math.min(...parts.map(part => part.top));
  const bottom = Math.max(...parts.map(part => part.bottom));
  return { offset: Math.round((top + bottom) / 2 - (view.top + scroller.clientHeight / 2)), remaining, firstVisible, scrollTop: scroller.scrollTop };
}, id);

async function scrollUp(page, distance) {
  const box = await page.locator(viewport).boundingBox();
  await page.mouse.move(box.x + 60, box.y + 200);
  await page.mouse.wheel(0, -distance);
  await page.waitForTimeout(400);
}

async function expectCentered(page, id, reason) {
  const { offset, scrollTop } = await measure(page, id);
  assert.ok(offset !== null, `${reason}: ${id} left the topic viewport, scrollTop ${Math.round(scrollTop)}`);
  assert.ok(Math.abs(offset) <= 2, `${reason}: ${id} is ${offset}px away from the center`);
}

const checks = {
  async default(page, ui) {
    await call(page, 'open', 'r8');
    await located(page, 'r8');
    assert.equal(await page.locator('[data-thread-window="full"]').count(), 1, 'the cached topic starts below the window threshold');
    await ui.capture('located-from-cache');
    await page.locator('[data-thread-window="virtual"]').waitFor();
    await page.waitForTimeout(1500);
    await ui.capture('after-server-read');
    await expectCentered(page, 'r8', 'server replies joined the cached topic');
  },
  async 'new-replies'(page, ui) {
    await call(page, 'open', 'r5');
    await located(page, 'r5');
    assert.equal(await page.locator('[data-thread-window="full"]').count(), 1, 'the topic starts below the window threshold');
    await page.waitForTimeout(3000);
    for (let index = 0; index < 14; index += 1) {
      await call(page, 'arrive');
      await page.waitForTimeout(150);
    }
    await page.locator('[data-thread-window="virtual"]').waitFor();
    await page.waitForTimeout(600);
    await expectCentered(page, 'r5', 'new replies passed the window threshold');
    await ui.capture('after-new-replies');
  },
  async 'late-content'(page) {
    await call(page, 'open', 'r150');
    await located(page, 'r150');
    await page.waitForTimeout(600);
    await page.locator('[data-thread-window-row="r149"]').evaluate(row => { row.style.minHeight = `${row.offsetHeight + 500}px`; });
    await page.waitForTimeout(300);
    await expectCentered(page, 'r150', 'the row above grew while visible');
  },
  async 'newest-follow'(page) {
    await call(page, 'open', null);
    await page.waitForTimeout(1500);
    await call(page, 'open', 'r160');
    await located(page, 'r160');
    await page.waitForTimeout(300);
    for (let index = 0; index < 6; index += 1) {
      await call(page, 'arrive');
      await page.waitForTimeout(200);
    }
    await page.waitForTimeout(500);
    const { remaining } = await measure(page, 'r166');
    assert.ok(remaining <= 2, `newest reply alert keeps following, ${Math.round(remaining)}px left below`);
  },
  async 'missing-target'(page) {
    await call(page, 'open', null);
    await page.waitForTimeout(1500);
    const opened = await measure(page, 'missing');
    await scrollUp(page, 4000);
    const before = await measure(page, 'missing');
    assert.ok(before.scrollTop < opened.scrollTop, `the topic must scroll up before searching, ${Math.round(opened.scrollTop)} -> ${Math.round(before.scrollTop)}`);
    await call(page, 'open', 'missing');
    await page.waitForTimeout(3000);
    const after = await measure(page, 'missing');
    assert.equal(after.firstVisible, before.firstVisible, 'searching older pages keeps the reading position');
  },
  async 'user-scroll'(page) {
    await call(page, 'open', 'r70');
    await located(page, 'r70');
    const top = (await measure(page, 'r70')).scrollTop;
    await page.locator(viewport).evaluate(element => { element.tabIndex = 0; element.focus({ preventScroll: true }); });
    for (let index = 0; index < 3; index += 1) {
      await page.keyboard.press('PageUp');
      await page.waitForTimeout(60);
    }
    await page.waitForTimeout(1500);
    const after = await measure(page, 'r70');
    assert.ok(after.offset === null || after.offset > 300, `PageUp wins over locating, started at ${Math.round(top)}, target offset ${after.offset}px`);
  },
};

export default {
  name: 'group-thread-locate', entry: './fixture.tsx', viewport: { width: 960, height: 760 },
  real: 'ChatThreadPanel, ThreadMessageWindow, groupMessageLocate, BotGroupTimelineItem, Markdown and attachment images',
  notCovered: 'Real server reads, disk cache and attachment downloads are delayed fixture data; the alert itself is a direct focus request',
  stubs: { 'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";' },
  cases: {
    default: { about: 'An alert located in cached replies stays put when the server read passes the window threshold', data: { ...base, replies: 30, readMs: 500, cachedTo: 12 } },
    'new-replies': { about: 'A located older reply stays put while new replies pass the window threshold', data: { ...base, replies: 10 } },
    'late-content': { about: 'A located reply stays centered when a visible row above it grows', data: base },
    'newest-follow': { about: 'An alert for the newest visible reply keeps following later replies', data: { ...base, lateMs: 60_000 } },
    'missing-target': { about: 'Searching for an unavailable reply keeps the reading position', data: { ...base, replies: 600 } },
    'user-scroll': { about: 'Scrolling with the keyboard right after locating is not pulled back', data: base },
  },
  async ready(page) { await page.waitForFunction(() => window.threadLocate); },
  async check(page, ui) { await checks[ui.case](page, ui); },
};
