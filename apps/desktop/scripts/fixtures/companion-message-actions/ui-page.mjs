import assert from 'node:assert/strict';
import composer from '../companion-composer/ui-page.mjs';
const stubs = { ...composer.stubs };
delete stubs['src/renderer/components/new-chat/ExtraDirsButton'];
export default {
  name: 'companion-message-actions',
  entry: './fixture.tsx',
  viewport: { width: 1000, height: 650 },
  real: 'AssistantMessage, UserMessage, MessageActionBar, BotDmThreadPreview/Panel, BotChatQuoteComposerPreview, ChatInput, original menus and themes',
  notCovered:
    'Live model/server persistence and OS clipboard. The isolated host denies clipboard; a recorder verifies requested text and feedback. Topic panel uses real failed state with sample data; native mobile tested separately.',
  stubs: {
    ...stubs,
    'src/renderer/components/chat/GhostToolCard':
      'export const CARD_EXPAND_TOGGLE_EVENT="xdt-card-expand-toggle"; export const MailCardEditor=()=>null; export const GhostToolCard=()=>{throw new Error("No plugin cards in this fixture")};',

    'src/renderer/features/cc-agent/CCAgentSessionView':
      'export const CCAgentSessionView=()=>{throw new Error("No ready runtime in this fixture")};',
    'src/renderer/lib/makerChatStore': {
      partial:
        'export const makerChatStore={subscribe:()=>()=>{},getSnapshot:()=>window.__threadRoot,getAgentSwitchIntent:()=>null,getAgentSwitchIntentRev:()=>0,onAgentSwitchIntentPush:()=>()=>{}};',
    },
    'src/renderer/voice-input/workletUrl':
      'export const getVoiceInputWorkletUrl=()=>{throw new Error("not covered")};',
  },
  cases: {
    default: { about: 'No topic: copy, reply, create topic and More stay visible side by side' },
    narrow: { about: '320px column keeps every message action on one line inside the column', viewport: { width: 320, height: 650 } },
    'feishu-quote': { about: 'Feishu reply preview and accepted reply show the same readable excerpt' },
    read: { about: 'Original topic entry with count/time' },
    unread: { about: 'Original topic entry with unread indicator' },
  },
  async ready(page) {
    await page.locator('[contenteditable=true]').waitFor();
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__copiedText = text;
          },
        },
      }),
    );
  },
  async check(page, ui) {
    if (ui.case === 'feishu-quote') {
      const editor = page.locator('[contenteditable=true]');
      await editor.fill('收到，我会核对新版记录。');
      const reply = page.locator('[data-owner]').getByRole('button', { name: await ui.t('chat.messageActionBar.reply'), exact: true });
      await reply.click();
      const preview = page.getByTestId('bot-group-quote-preview');
      const excerpt = '演示记录 & 备注。 请保留已确认的条目。';
      const pendingText = await preview.textContent();
      assert.match(await editor.innerText(), /收到，我会核对新版记录。/);
      await ui.capture('reply-preview');
      await editor.press('Enter');
      const sent = page.getByTestId('bot-group-quote');
      await sent.waitFor();
      assert.equal(await sent.getAttribute('data-quote-state'), 'live');
      const sentText = await sent.textContent();
      assert.equal(await preview.count(), 0);
      await reply.click();
      await editor.fill('原始附件也会保留。');
      await ui.capture('reply-and-sent');
      assert.ok(pendingText.includes(excerpt));
      assert.ok(sentText.includes(excerpt));
      assert.ok((await preview.textContent()).includes(excerpt));
      await page.getByTestId('unload-quote-source').click();
      assert.equal(await sent.getAttribute('data-quote-state'), 'snapshot');
      assert.ok((await sent.textContent()).includes(excerpt));
      return;
    }
    await ui.capture('actions');
    const topicLabel = await ui.t(
      ui.case === 'default' || ui.case === 'narrow'
        ? 'bots.groupChat.server.startTopic'
        : 'bots.groupChat.server.openTopic',
      { count: 3 },
    );
    const topic = page.locator('[data-answer]').getByRole('button', { name: topicLabel, exact: true });
    assert.equal(await topic.locator('..').evaluate((bar) => getComputedStyle(bar).opacity), '1', 'message actions stay visible without hover');
    if (ui.case === 'narrow') {
      const [copyLabel, replyLabel, readAloudLabel, editLabel, moreLabel] = await Promise.all([
        'chat.messageActionBar.copy', 'chat.messageActionBar.reply', 'bots.voiceMode.readAloud',
        'chat.messageActionBar.edit', 'chat.messageActionBar.moreActions',
      ].map((key) => ui.t(key)));
      for (const [row, expected] of [
        ['[data-owner]', [copyLabel, replyLabel, topicLabel, editLabel, moreLabel]],
        ['[data-answer]', [copyLabel, replyLabel, topicLabel, readAloudLabel, moreLabel]],
      ]) {
        const bar = page.locator(row).getByRole('button', { name: copyLabel, exact: true }).locator('..');
        const buttons = await bar.locator('button').evaluateAll((nodes) => nodes.map((button) => {
          const { top, left, right } = button.getBoundingClientRect();
          return { label: button.getAttribute('aria-label'), top, left, right };
        }));
        assert.deepEqual(buttons.map(({ label }) => label), expected);
        assert.equal(new Set(buttons.map(({ top }) => top)).size, 1, 'message actions stay on one line');
        assert(Math.min(...buttons.map(({ left }) => left)) >= 16 && Math.max(...buttons.map(({ right }) => right)) <= 304);
      }
      return;
    }
    const reply = page
      .locator('[data-answer]')
      .getByRole('button', { name: await ui.t('chat.messageActionBar.reply'), exact: true });
    assert(await reply.isVisible());
    const before = await reply.boundingBox();
    assert.equal(before.width, 32);
    assert.equal(before.height, 32);
    const editor = page.locator('[contenteditable=true]');
    await editor.fill('Keep this draft');
    await reply.click();
    await page.getByTestId('bot-group-quote-preview').waitFor();
    assert((await editor.innerText()).includes('Keep this draft'));
    await ui.capture('quote');
    await page
      .getByRole('button', { name: await ui.t('bots.groupChat.quote.remove'), exact: true })
      .click();
    assert((await editor.innerText()).includes('Keep this draft'));
    assert.equal(await page.getByTestId('bot-group-quote-preview').count(), 0);
    const copy = page
      .locator('[data-answer]')
      .getByRole('button', { name: await ui.t('chat.messageActionBar.copy'), exact: true });
    await copy.hover();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await copy.click();
    await page.locator('[data-answer] .lucide-check').waitFor({ timeout: 3000 });
    assert.equal(
      await page.evaluate(() => window.__copiedText),
      '已沿用现有组件。正文可以直接选择，引用后也可以继续编辑草稿。',
    );
    const more = page
      .locator('[data-answer]')
      .getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true });
    await more.click();
    await page.getByRole('menu').waitFor();
    assert.equal(await page.getByRole('menuitem', { name: topicLabel, exact: true }).count(), 0);
    await ui.capture('more');
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'detached' });
    await topic.click();
    await page.locator('[data-dm-thread-panel="answer"]').waitFor();
    assert.equal(await page.getByRole('menu').count(), 0);
    await ui.capture('topic');
    await page.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
    await page.locator('[data-dm-thread-panel]').waitFor({ state: 'detached' });
    assert.equal(
      await page.locator('[data-dm-thread-preview]').count(),
      ui.case === 'default' ? 0 : 1,
    );
    const p = page.locator('[data-answer] [data-bot-reply-bubble] p').first();
    await p.evaluate((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    assert((await page.evaluate(() => getSelection().toString())).length > 5);
  },
};
