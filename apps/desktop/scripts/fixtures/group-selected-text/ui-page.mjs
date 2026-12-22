import assert from 'node:assert/strict';
import group from '../group-control/ui-page.mjs';

const { data } = group.cases['long-thread'];

export default {
  ...group,
  name: 'group-selected-text',
  entry: '../group-control/group-control-fixture.tsx',
  viewport: { width: 1000, height: 720 },
  real: 'BotGroupChatView, native mouse selection, add-to-chat button, composer fragments and the sent message',
  notCovered: 'Real network sending and the native context menu; the fixture host returns the send receipt.',
  cases: {
    default: { about: 'Add selected text from two speakers, remove one fragment, send the rest with a typed reply',
      data: { ...data, sidebar: false, controlled: false, bubbles: true, sendStatus: true } },
  },
  async check(page, ui) {
    const add = page.getByRole('button', { name: await ui.t('chat.quote.addToChat'), exact: true });
    const chips = page.getByTestId('bot-group-selection-quote-chip');
    const input = page.locator('[data-chat-composer-stack] textarea').first();
    const row = id => page.locator(`[data-bot-group-message-id="${id}"]`);
    const point = (id, text, atEnd) => row(id).evaluate((el, { text, atEnd }) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent.indexOf(text);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, atEnd ? at + text.length - 1 : at);
        range.setEnd(node, atEnd ? at + text.length : at + 1);
        const rect = range.getBoundingClientRect();
        return [atEnd ? rect.right - 1 : rect.left + 1, rect.top + rect.height / 2];
      }
      throw new Error(`Missing text: ${text}`);
    }, { text, atEnd });
    const drag = async (from, to) => {
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(...to, { steps: 12 });
      await page.mouse.up();
      await add.waitFor();
    };
    await input.fill('这两条我来跟进');
    await row('a2').scrollIntoViewIfNeeded();
    await row('a1').scrollIntoViewIfNeeded();
    const fragment = 'review 已经处理完';
    await drag(await point('a1', fragment, false), await point('a1', fragment, true));
    await ui.capture('selected');
    await add.click();
    assert.equal(await chips.count(), 1);
    assert.match(await chips.first().innerText(), /^Aster: review 已经处理完/);
    assert.equal(await input.inputValue(), '这两条我来跟进', 'the typed draft stays');
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
    const later = '开了个后台任务去修';
    await row('b2').scrollIntoViewIfNeeded();
    await drag(await point('b2', later, false), await point('b2', later, true));
    await add.click();
    assert.equal(await chips.count(), 2);
    await ui.capture('fragments');
    await chips.first().getByRole('button').click();
    assert.equal(await chips.count(), 1);
    await input.press('Enter');
    await chips.first().waitFor({ state: 'detached' });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('fixture-send-receipt', { detail: 'sent' })));
    const sent = page.getByTestId('bot-group-selection-quote');
    await sent.waitFor();
    assert.match(await sent.innerText(), /^Nova: 开了个后台任务去修$/);
    await ui.capture('sent');
    await page.getByTestId('bot-group-timeline').getByText('这两条我来跟进', { exact: true }).click({ clickCount: 3 });
    await add.click();
    assert.match(await chips.innerText(), /这两条我来跟进$/, 'triple-clicking the last message selects just that message');
  },
};
