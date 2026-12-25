import assert from 'node:assert/strict';
import { chatActionsInContent, checkChatActionPlacement, checkHeaderIconStates, readHeaderIconStyle } from '../header-icon-states.mjs';
import { readFileSync } from 'node:fs';
const selfAvatar = process.env.CINDY_MASK_PREVIEW_AVATAR
  ? `data:image/jpeg;base64,${readFileSync(process.env.CINDY_MASK_PREVIEW_AVATAR).toString('base64')}` : null;
export default {
  name: 'group-mask', entry: './group-mask-fixture.tsx', viewport: { width: 1040, height: 800 },
  real: 'BotGroupChatView, BotGroupComposer, ChatThreadPanel, BotGroupSettingsDrawer, ChatGroupSettings, GroupMaskControls and GroupMaskSettings',
  notCovered: 'Audio capture, native voice shortcuts, server identity, real agent replies, persistence, private digest delivery and cross-device presence. All events are isolated fixture data.',
  stubs: { 'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";' },
  cases: Object.fromEntries(['default', 'thread', 'paused', 'scheduled', 'manual', 'off', 'offline', 'unbound', 'error', 'loading', 'mention-read-error', 'mention-history', 'mention-visibility', 'mention-tiers', 'header-icons', 'human-direct'].map(name => [name, { about: `Personal stand-in: ${name}`, data: { selfAvatar } }])),
  async ready(page) { await page.getByTestId('bot-group-content-header').waitFor(); },
  async check(page, ui) {
    if (ui.case === 'mention-tiers') {
      const row = page.locator('[data-bot-group-message-id="mention-mixed"]');
      const mentions = row.locator('[data-bot-group-mention]');
      await mentions.first().waitFor();
      assert.deepEqual(await mentions.allTextContents(), ['@所有人', '@Lin', '@林知远 · 星河团队', '@所有伙伴']);
      const tiers = await mentions.evaluateAll(nodes => nodes.map(node => {
        const style = getComputedStyle(node);
        return [node.getAttribute('data-bot-group-mention'), style.display, style.backgroundColor, style.borderRadius];
      }));
      assert.equal(tiers[0][0], 'all');
      assert.equal(tiers[0][1], 'inline-block');
      assert.equal(tiers[1][0], 'plain');
      assert.equal(tiers[1][2], 'rgba(0, 0, 0, 0)');
      assert.deepEqual(tiers[2], ['self', 'inline-block', 'rgb(52, 99, 177)', '4px']);
      assert.notEqual(tiers[0][2], tiers[1][2]);
      assert.notEqual(tiers[0][2], tiers[2][2]);
      assert.equal(tiers[3][0], 'plain');
      assert.equal(await page.locator('[data-bot-group-message-id="mention-own"] [data-bot-group-mention="self"]').count(), 0);
      const selfMention = mentions.nth(2);
      assert.equal(await selfMention.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.toString();
      }), '@林知远 · 星河团队');
      await ui.capture('mention-tiers');
      await selfMention.hover();
      await page.locator('[data-bot-group-mention-card]').waitFor({ state: 'visible' });
      return;
    }
    if (ui.case === 'header-icons') {
      await page.locator('[data-bot-group-composer] [contenteditable], [data-bot-group-composer] textarea').last().focus();
      const history = page.getByRole('button', { name: await ui.t('bots.groupChat.mask.catchup.title'), exact: true });
      const topics = page.getByTestId('bot-group-threads-button');
      const settings = page.getByRole('button', { name: await ui.t('bots.groupChat.settings.open'), exact: true });
      const invite = page.getByTestId('chat-group-invite');
      const controls = [invite, history, topics, settings];
      await checkChatActionPlacement(page, ui, controls);
      const header = page.getByTestId(chatActionsInContent(ui) ? 'bot-chat-content-actions' : 'bot-group-content-header');
      const states = await checkHeaderIconStates(page, ui, { controls, header, widths: [32, 28, 28, 28] });
      await invite.click();
      await page.getByTestId('chat-group-invite-menu').waitFor();
      await page.mouse.move(0, 0);
      const selected = await readHeaderIconStyle(invite);
      assert.equal(selected.color, states.hover[0].color, 'open invitation keeps the selected foreground after the pointer leaves');
      assert.equal(selected.background, states.hover[0].background, 'open invitation keeps the selected face');
      assert.notEqual(selected.background, states.default[0].background, 'selected invitation is visibly painted');
      await ui.capture('header-invite-open', { locator: header });
      await page.keyboard.press('Escape');
      await topics.click();
      assert.equal(await topics.getAttribute('aria-pressed'), 'true');
      await ui.capture('header-topic-selected', { locator: header });
      await topics.click();
      await page.locator('[data-testid="bot-group-threads-button"][aria-pressed="false"]').waitFor();
      await settings.click();
      await page.getByRole('dialog').waitFor();
      await page.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
      await history.click();
      await page.locator('[role=dialog] [data-mention-message=question]').waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await history.count(), 1, '@ history remains present after closing');
      return;
    }
    if (ui.case === 'human-direct') {
      const header = page.getByTestId('bot-group-content-header');
      assert.equal(await header.getByRole('button').count(), 1, 'human direct chat has only its identity lockup');
      assert.equal(await header.getByRole('button').isDisabled(), true);
      assert.equal(await header.getByRole('button', { name: await ui.t('bots.groupChat.settings.open') }).count(), 0);
      assert.equal(await page.getByTestId('bot-chat-content-actions').count(), 0);
      await ui.capture('human-direct-header', { locator: header });
      return;
    }
    assert.equal(await page.getByTestId('group-mask-status').count(), 0);
    const inbox = page.getByTestId('group-mention-hint');
    const mentionButton = page.getByTestId('bot-group-mentions-button');
    const topDot = page.getByTestId('bot-group-mentions-unread-dot');
    const intentionallyRead = async messageId => {
      const original = page.locator(`[data-bot-group-message-id="${messageId}"]`);
      await original.scrollIntoViewIfNeeded();
      await original.locator('[data-group-locate-part]').last().click();
    };
    if (ui.case === 'mention-visibility') {
      const unread = page.getByTestId('mention-unread-ids');
      const expectUnread = async ids => {
        if (ids) await unread.filter({ hasText: new RegExp(`^${ids}$`) }).waitFor();
        else await page.waitForFunction(() => document.querySelector('[data-testid=mention-unread-ids]')?.textContent === '');
        assert.equal(await unread.innerText(), ids);
        await page.waitForFunction(expected => document.querySelector('[data-testid=mention-unread-ids]')?.getAttribute('data-server-unread') === expected, ids);
      };
      const toggle = page.getByTestId('mention-group-toggle');
      await inbox.waitFor({ state: 'visible' });
      await expectUnread('question,reply-2');
      await ui.capture('initial-two-mentions');
      await mentionButton.click();
      await page.locator('[data-mention-reply=question]').click();
      await expectUnread('question,reply-2');
      await ui.capture('expanded-reply-no-read');
      await page.keyboard.press('Escape');
      await page.getByTestId('group-mention-dismiss').click();
      await inbox.waitFor({ state: 'hidden' });
      await toggle.click();
      await page.getByTestId('bot-group-content-header').waitFor({ state: 'detached' });
      await toggle.click();
      await page.getByTestId('bot-group-content-header').waitFor();
      await expectUnread('question,reply-2');
      await ui.capture('after-reenter');
      assert.equal(await inbox.count(), 0, 'dismissal survives leaving and reentering with both mentions still unread');
      assert.equal(await unread.getAttribute('data-read-batches'), '', 'dismissal does not send a read receipt');
      await page.getByTestId('mention-new').click();
      await inbox.waitFor({ state: 'visible' });
      await expectUnread('question,reply-2,new-reply');
      await ui.capture('new-mention');
      await page.evaluate(() => window.__uiPage.emit('mention-window-hidden', true));
      await intentionallyRead('question');
      await ui.capture('background-original-visible');
      assert.equal(await unread.innerText(), 'question,reply-2,new-reply', 'hidden window does not acknowledge the visible original');
      await page.evaluate(() => window.__uiPage.emit('mention-window-hidden', false));
      await expectUnread('reply-2,new-reply');
      await ui.capture('main-original-visible');
      await page.locator('[data-thread-preview=question]').click();
      await page.locator('[data-bot-group-message-id=reply-2]').waitFor();
      assert.equal(await unread.innerText(), 'reply-2,new-reply', 'offscreen reply and other topic are unchanged');
      await intentionallyRead('reply-2');
      await expectUnread('new-reply');
      await ui.capture('thread-original-visible');
      await page.getByTestId('bot-group-timeline').evaluate(element => { element.scrollTop = element.scrollHeight; });
      await mentionButton.click();
      await page.locator('[data-mention-message=new-reply]').click();
      await page.locator('[data-bot-group-message-id=new-reply]').waitFor();
      await expectUnread('');
      assert.equal(await unread.getAttribute('data-read-batches'), 'question;reply-2;new-reply', 'only the three originals that were seen are acknowledged individually');
      await ui.capture('located-other-topic');
      const title = await ui.t('bots.groupChat.mask.catchup.title');
      await page.getByRole('button', { name: title, exact: true }).click();
      assert.equal(await page.locator('[role=dialog] [data-mention-message]').count(), 0, 'the @ list only shows unread originals');
      assert.equal(await topDot.count(), 0);
      await ui.capture('read-mention-history');
      return;
    }
    if (ui.case === 'mention-history') {
      await page.locator('[data-bot-group-composer] [contenteditable], [data-bot-group-composer] textarea').last().focus();
      await mentionButton.click();
      const longMention = page.locator('[data-mention-message=older-mention]');
      await longMention.waitFor();
      const longMetrics = await longMention.evaluate(button => {
        const rect = button.getBoundingClientRect();
        return {
          height: rect.height,
          anyRowFocused: Boolean(document.activeElement?.closest('[data-mention-message]')),
          text: button.textContent ?? '',
        };
      });
      assert.equal(longMetrics.anyRowFocused, false, 'opening the @ popover must not auto-focus any mention row button');
      assert.ok(longMetrics.height <= 64, `long markdown mention preview must stay clamped to 2 lines (got ${longMetrics.height}px)`);
      assert.equal(longMetrics.text.includes('**'), false, 'mention preview should strip markdown bold markers');
      assert.equal(longMetrics.text.includes('file:///'), false, 'mention preview should strip markdown link URLs');
      await ui.capture('unread-mention-list');
      await page.locator('[data-mention-message=older-mention]').click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await mentionButton.click();
      assert.equal(await page.locator('[data-mention-message=older-mention]').count(), 1, 'failed locating preserves the unread entry');
      await ui.capture('failed-locate-unread-retained');
      await page.locator('[data-mention-message=question]').click();
      await page.waitForFunction(() => document.querySelector('[data-bot-group-message-id=question] [data-group-locate-highlight]')?.hidden === false);
      await ui.capture('original-located');
      return;
    }
    if (ui.case === 'mention-read-error') {
      await mentionButton.click();
      await page.locator('[data-mention-message=question]').click();
      await page.waitForFunction(() => document.querySelector('[data-bot-group-message-id=question] [data-group-locate-highlight]')?.hidden === false);
      await page.waitForFunction(() => document.querySelector('[data-testid=mention-read-attempt]')?.textContent === 'failed');
      await mentionButton.click();
      const alert = page.getByRole('alert', { name: '' }).filter({ hasText: await ui.t('bots.groupChat.mask.catchup.markReadFailed') });
      await alert.waitFor();
      assert.equal(await topDot.count(), 1);
      await ui.capture('mention-read-error');
      await alert.getByRole('button', { name: await ui.t('commonUi.retry'), exact: true }).click();
      await alert.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-mention-message]').count(), 0);
      return;
    }
    await intentionallyRead('question');
    await page.waitForFunction(() => document.querySelector('[data-testid=group-mention-hint]')?.getAttribute('data-count') === '1');
    await mentionButton.click();
    assert.equal(await page.locator('[data-mention-message]').count(), 1, 'the initially visible main original is already read');
    await ui.capture('mention-history');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: await ui.t('bots.groupChat.settings.open'), exact: true }).click();
    await page.getByRole('dialog').waitFor();
    assert.equal(await page.getByTestId('group-mask-settings-entry').count(), 0);
    assert.equal(await page.getByTestId('group-mask-settings').count(), 0);
    await ui.capture('member-settings');
    await page.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
    await mentionButton.click();
    await page.locator('[data-mention-message=reply-2]').click();
    await page.locator('[data-bot-group-message-id=reply-2] [data-group-locate-highlight]:not([hidden])').waitFor();
    const reply = page.getByRole('textbox', { name: await ui.t('bots.groupChat.server.replyPlaceholder'), exact: true });
    await reply.click();
    assert.equal(await reply.evaluate(input => input === document.activeElement), true, 'the topic composer keeps focus');
    await page.keyboard.insertText('话题回复仍然可以编辑。');
    assert.equal(await reply.inputValue(), '话题回复仍然可以编辑。', 'the first input after locating an @ is not discarded');
    await ui.capture('thread-draft-after-mention-locate');
    assert.equal(await page.getByTestId('group-mask-status').count(), 0);
    await inbox.waitFor({ state: 'hidden' });
  },
};
