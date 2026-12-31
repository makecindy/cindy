import assert from 'node:assert/strict';
import composer from '../companion-composer/ui-page.mjs';

const stubs = { ...composer.stubs };
delete stubs['src/renderer/components/new-chat/ExtraDirsButton'];

const chatEditor = page => page.locator('[contenteditable]:not(aside *)').first();

export default {
  name: 'remote-companion-topics',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 680 },
  real: 'RemoteBotSessionView with the full task view, connection notice, topic list and panel, message actions, ChatInput, menus, themes and translations',
  notCovered: 'Real device link, task runtime, delivery and server persistence. The other computer answers with sample data.',
  stubs: {
    ...stubs,
    'src/renderer/components/chat/GhostToolCard':
      'export const CARD_EXPAND_TOGGLE_EVENT="xdt-card-expand-toggle"; export const MailCardEditor=()=>null; export const GhostToolCard=()=>null;',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth=()=>({ dataOwnerId:"fixture-user", dataOwnerGeneration:1, user:{ id:"fixture-user" } });' },
    'src/renderer/features/bots/useRemoteBots': { partial: 'export const useRemoteBots=()=>window.__useRemoteBots(); export const markRemoteBotRead=()=>{};' },
  },
  cases: {
    default: { about: 'List the topics kept on the other computer, open one, return, and list them again after a disconnect' },
    narrow: { about: 'Narrow window keeps the chat and the list usable', viewport: { width: 680, height: 680 } },
    empty: { about: 'A companion without topics says so and shows the first one as soon as it is started on the other computer', data: { empty: true } },
    unread: { about: 'Unread topics come first, follow the other computer and never move the rows being read', data: { unread: true } },
    'empty-narrow': { about: 'The empty list in a narrow window', viewport: { width: 680, height: 680 }, data: { empty: true } },
  },
  async ready(page) {
    await chatEditor(page).waitFor();
    await page.getByText('初稿写完了，需要的话可以单独讨论措辞。').waitFor();
  },
  async check(page, ui) {
    await ui.capture('chat');
    const list = page.getByRole('button', { name: await ui.t('bots.groupChat.server.thread.openIndex'), exact: true });
    const panel = page.locator('aside.thread-panel:not([data-dm-thread-panel])');
    if (ui.case.startsWith('empty')) {
      await list.click();
      await panel.getByText(await ui.t('bots.dmThread.empty'), { exact: true }).waitFor();
      await ui.capture('empty');
      await page.evaluate(() => window.__startTopic());
      await panel.getByRole('button', { name: /更新说明的初稿/ }).waitFor();
      await ui.capture('first-topic');
      return;
    }
    if (ui.case === 'unread') {
      const topics = page.getByRole('button', { name: new RegExp(`^${await ui.t('bots.groupChat.server.thread.openIndex')}`) });
      assert.equal((await topics.innerText()).trim(), '2');
      await topics.click();
      const row = id => panel.locator(`[data-topic-session="${id}"]`);
      await row('topic-2').locator('[data-topic-unread]').waitFor();
      assert.equal(await panel.locator('[data-topic-session]').first().getAttribute('data-topic-session'), 'topic-2', 'an unread topic comes first');
      assert.equal((await row('topic-2').locator('[data-topic-unread]').innerText()).trim(), '2');
      await ui.capture('unread');
      await row('topic-20').evaluate(element => { element.closest('.overflow-y-auto').scrollTop = element.offsetTop - 200; });
      const place = async () => Math.round((await row('topic-20').boundingBox()).y);
      const before = await place();
      await page.evaluate(() => window.__setTopicUnread('topic-2', 0));
      await row('topic-2').locator('[data-topic-unread]').waitFor({ state: 'detached' });
      assert.ok(Math.abs(await place() - before) <= 1, 'reading a topic elsewhere leaves the visible rows in place');
      await page.evaluate(() => window.__setTopicUnread('topic-40', 1));
      await row('topic-40').locator('[data-topic-unread]').waitFor({ state: 'attached' });
      assert.ok(Math.abs(await place() - before) <= 1, 'a new reply above leaves the visible rows in place');
      assert.equal((await topics.innerText()).trim(), '1');
      await ui.capture('steady');
      return;
    }
    await list.click();
    await panel.getByRole('button', { name: /更新说明的初稿/ }).waitFor();
    assert.equal(await panel.getByRole('button', { name: /周会/ }).count(), 59);
    assert.equal(await panel.locator('[data-topic-unread]').count(), 0, 'a computer that gives no topic counts shows none');
    assert.match(await panel.locator('[data-topic-session]').first().innerText(), /更新说明的初稿/, 'an unread topic does not move ahead of newer ones');
    const namedPanel = page.getByRole('complementary', { name: await ui.t('bots.groupChat.server.thread.indexTitle'), exact: true });
    assert.equal(await panel.and(namedPanel).count(), 1, 'the list panel is announced by its title');
    const [chatBox, panelBox] = [await chatEditor(page).boundingBox(), await panel.boundingBox()];
    const composerBox = await page.locator('[data-split-group-composer-drop-target]:not(aside *)').boundingBox();
    assert.ok(composerBox.y + composerBox.height <= await page.evaluate(() => innerHeight), 'the chat input stays inside the window beside a long list');
    assert.ok(panelBox.y + panelBox.height <= await page.evaluate(() => innerHeight) + 1, 'a long list stays inside the window');
    assert.ok(chatBox.width >= 240 && panelBox.width >= 280 && panelBox.x + panelBox.width <= await page.evaluate(() => innerWidth) + 1);
    await ui.capture('list');
    const third = panel.locator('[data-topic-session]').nth(2);
    const renamedId = await third.getAttribute('data-topic-session');
    await third.click({ button: 'right' });
    const rename = await ui.t('ccAgent.sidebar.sessionMenu.rename');
    await page.getByRole('menuitem', { name: rename, exact: true }).click();
    const editor = page.getByRole('dialog', { name: rename, exact: true });
    await editor.getByRole('textbox').fill('周会纪要');
    await ui.capture('rename');
    await editor.getByRole('button', { name: await ui.t('bots.save'), exact: true }).click();
    await editor.waitFor({ state: 'detached' });
    await panel.getByRole('button', { name: /周会纪要/ }).waitFor();
    assert.equal(await panel.locator('[data-topic-session]').nth(2).getAttribute('data-topic-session'), renamedId, 'a renamed topic keeps its place');
    await ui.capture('renamed');
    await panel.getByRole('button', { name: /更新说明的初稿/ }).click();
    const topic = page.locator('aside[data-dm-thread-panel="notes"]');
    await topic.getByText('已改短，只保留改了什么和怎么升级。').waitFor();
    assert.equal(await panel.count(), 0);
    await ui.capture('topic');
    await topic.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
    await topic.waitFor({ state: 'detached' });
    await list.click();
    await panel.getByRole('button', { name: /更新说明的初稿/ }).waitFor();
    await page.evaluate(() => window.__setCompanionOnline(false));
    await panel.waitFor({ state: 'detached' });
    await list.waitFor({ state: 'detached' });
    await ui.capture('offline');
    await page.evaluate(() => { window.__startTopic(); window.__renameTopic('topic-notes', '更新说明定稿'); window.__setCompanionOnline(true); });
    await list.waitFor();
    await panel.getByRole('button', { name: /更新说明定稿/ }).waitFor();
    assert.match(await panel.locator('[data-topic-session]').first().innerText(), /回滚步骤补充/, 'the list returns by itself with a topic started while disconnected');
    await ui.capture('reconnected');
  },
};
