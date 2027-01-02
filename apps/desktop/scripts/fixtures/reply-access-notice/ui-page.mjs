import assert from 'node:assert/strict';

export default {
  name: 'reply-access-notice', entry: './reply-access-notice-fixture.tsx', viewport: { width: 820, height: 560 },
  real: 'AssistantMessage footer with BotStartedTasksFooter and ReplyAccessNotice reading and changing the device-link control setting',
  notCovered: 'A real cross-computer send, the settings page and the device-link relay',
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle"; export const GhostToolCard = () => null; export const MailCardEditor = () => null;',
  },
  cases: {
    'embedded-task': { about: 'A task handed off in a sidebar thread opens separately with its original device', viewport: { width: 380, height: 320 } },
    default: { about: 'A one-way send and a send an older computer refused, both asking to allow control of this computer' },
    allowed: { about: 'After allowing control, both notices confirm without a button' },
    revoked: { about: 'This computer revoked the target computer, so the notice offers to restore it' },
    narrow: { about: 'Notice text wraps and the button stays reachable at 320px', viewport: { width: 320, height: 760 } },
  },
  async check(page, ui) {
    if (ui.case === 'embedded-task') {
      const footer = page.getByTestId('bot-started-tasks');
      await footer.waitFor();
      const task = footer.getByRole('button', { name: '发布检查' });
      assert.equal(await task.count(), 1);
      await task.press('Enter');
      await page.waitForFunction(() => window.__uiPage.ctx.data.openedTask);
      assert.deepEqual(await page.evaluate(() => window.__uiPage.ctx.data.openedTask), {
        sessionId: 'release-check', deviceId: 'studio',
      });
      assert.ok(await footer.isVisible());
      return;
    }
    const notices = page.locator('[data-testid="reply-access-notice"]');
    await notices.first().waitFor();
    if (ui.case === 'revoked') {
      assert.equal(await notices.count(), 1);
      assert.equal(await notices.first().getAttribute('data-block'), 'controller-revoked');
      await page.getByRole('button', { name: await ui.t('chat.botStartedTasks.replyAccess.restore') }).waitFor();
      return;
    }
    assert.equal(await notices.count(), 2, 'both replies show the notice');
    const allow = page.getByRole('button', { name: await ui.t('chat.botStartedTasks.replyAccess.allow') });
    assert.equal(await allow.count(), 2);
    if (ui.case === 'narrow') {
      const box = await allow.first().boundingBox();
      assert.ok(box && box.x + box.width <= 320, 'the button stays inside a 320px column');
    }
    if (ui.case === 'allowed') {
      await allow.first().click();
      await page.locator('[data-block="granted"]').first().waitFor();
      assert.equal(await notices.count(), 1, 'the other reply hides its notice once this computer accepts replies');
      assert.equal(await allow.count(), 0);
      await ui.capture('allowed');
    }
  },
};
