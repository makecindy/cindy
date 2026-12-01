import assert from 'node:assert/strict';
import { chatActionsInContent, checkChatActionPlacement, checkHeaderIconStates, readHeaderIconStyle } from '../header-icon-states.mjs';
import { readFileSync } from 'node:fs';
// Personal media is provided only by the local test command, never committed.
const selfAvatar = process.env.CINDY_MASK_PREVIEW_AVATAR
  ? `data:image/jpeg;base64,${readFileSync(process.env.CINDY_MASK_PREVIEW_AVATAR).toString('base64')}` : null;
export default {
  name: 'group-mask', entry: './group-mask-fixture.tsx', viewport: { width: 1040, height: 800 },
  real: 'BotGroupChatView, BotGroupComposer, ChatThreadPanel, BotGroupSettingsDrawer, ChatGroupSettings, GroupMaskControls and GroupMaskSettings',
  notCovered: 'Audio capture, native voice shortcuts, server identity, real agent replies, persistence, private digest delivery and cross-device presence. All events are isolated fixture data.',
  stubs: { 'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";' },
  cases: Object.fromEntries(['default', 'thread', 'paused', 'scheduled', 'manual', 'off', 'offline', 'unbound', 'error', 'loading', 'mention-read-error', 'mention-history', 'header-icons', 'human-direct'].map(name => [name, { about: `Personal stand-in: ${name}`, data: { selfAvatar } }])),
  async ready(page) { await page.getByTestId('bot-group-content-header').waitFor(); },
  async check(page, ui) {
    // Regression: production group header had mixed titlebar-icon/text-tertiary
    // buttons. Existing history cases exercise clicks, but not computed colours
    // or keyboard/press feedback. Smallest input: one server group with history.
    // Tier: isolated UI (real Chromium styles; jsdom cannot observe this bug).
    if (ui.case === 'header-icons') {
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
    const inbox = page.getByTestId('group-attention-hint');
    if (ui.case === 'mention-history') {
      await inbox.click();
      await page.getByRole('button', { name: await ui.t('bots.groupChat.mask.catchup.markAll'), exact: true }).click();
      await page.keyboard.press('Escape');
      const title = await ui.t('bots.groupChat.mask.catchup.title');
      await page.getByRole('button', { name: title, exact: true }).click();
      const original = page.locator('[role=dialog] [data-mention-message=question]');
      await original.waitFor();
      await ui.capture('read-mention-history');
      await page.locator('[role=dialog] [data-mention-message=older-mention]').click();
      const old = page.locator('[data-mention-original=older-mention]');
      await old.waitFor();
      assert.match(await old.innerText(), /发布安排已确认/);
      await ui.capture('older-mention-original');
      await page.getByRole('dialog').getByRole('button', { name: title, exact: true }).click();
      await original.click();
      return;
    }
    if (ui.case === 'mention-read-error') {
      await inbox.click();
      await page.getByRole('button', { name: await ui.t('bots.groupChat.mask.catchup.markAll'), exact: true }).click();
      const alert = page.getByRole('alert', { name: '' }).filter({ hasText: await ui.t('bots.groupChat.mask.catchup.markReadFailed') });
      await alert.waitFor();
      assert.equal(await inbox.getAttribute('data-count'), '1');
      await ui.capture('mention-read-error');
      await alert.getByRole('button', { name: await ui.t('commonUi.retry'), exact: true }).click();
      await alert.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('[data-mention-message]').count(), 0);
      return;
    }
    assert.equal(await inbox.getAttribute('data-count'), '2');
    await inbox.click();
    assert.equal(await page.locator('[data-mention-message]').count(), 2);
    await page.locator('[data-mention-reply]').first().click();
    assert.equal(await inbox.getAttribute('data-count'), '2', 'expanding a historical reply keeps the original unread');
    await ui.capture('mention-history');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: await ui.t('bots.groupChat.settings.open'), exact: true }).click();
    await page.getByRole('dialog').waitFor();
    assert.equal(await page.getByTestId('group-mask-settings-entry').count(), 0);
    assert.equal(await page.getByTestId('group-mask-settings').count(), 0);
    await ui.capture('member-settings');
    await page.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
    await page.locator('[data-thread-preview=question]').click();
    const reply = page.getByRole('textbox', { name: await ui.t('bots.groupChat.server.replyPlaceholder'), exact: true });
    await reply.fill('话题回复仍然可以编辑。');
    assert.equal(await reply.inputValue(), '话题回复仍然可以编辑。');
    assert.equal(await page.getByTestId('group-mask-status').count(), 0);
    await inbox.click();
    await page.locator('[data-mention-message=reply-2]').click();
    await page.locator('[data-testid=group-attention-hint][data-count="1"]').waitFor();
    await inbox.click();
    await page.getByRole('button', { name: await ui.t('bots.groupChat.mask.catchup.markAll'), exact: true }).click();
    await page.locator('[data-testid=group-attention-hint][data-count="0"]').waitFor();
  },
};
