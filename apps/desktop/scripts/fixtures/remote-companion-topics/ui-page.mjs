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
    default: { about: 'Create a topic on the other computer, keep the draft through a disconnect, list and reopen' },
    narrow: { about: 'Narrow window keeps the chat, the topic and every action usable', viewport: { width: 680, height: 680 } },
  },
  async ready(page) {
    await chatEditor(page).waitFor();
    await page.getByText('初稿写完了，需要的话可以单独讨论措辞。').waitFor();
  },
  async check(page, ui) {
    await ui.capture('chat');
    const start = await ui.t('bots.groupChat.server.startTopic');
    const offline = page.getByText(await ui.t('ccAgent.remoteSession.hostOffline'), { exact: true });
    const list = page.getByRole('button', { name: await ui.t('bots.groupChat.server.thread.openIndex'), exact: true });
    await list.waitFor({ timeout: 3000 });
    const entry = async () => {
      const direct = page.getByRole('button', { name: start, exact: true });
      if (await direct.count()) return direct.nth(1);
      await page.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true }).nth(1).click();
      return page.getByRole('menuitem', { name: start, exact: true });
    };
    await list.click();
    await page.getByRole('button', { name: /更新说明的初稿/ }).waitFor();
    await ui.capture('list');
    await page.getByRole('button', { name: /更新说明的初稿/ }).click();
    const notes = page.locator('aside[data-dm-thread-panel="notes"]');
    await notes.getByText('已改短，只保留改了什么和怎么升级。').waitFor();
    await ui.capture('topic');
    await notes.getByRole('button', { name: await ui.t('bots.close'), exact: true }).click();
    await notes.waitFor({ state: 'detached' });
    await (await entry()).click();
    const created = page.locator('aside[data-dm-thread-panel="plan"]');
    const editor = created.locator('[contenteditable=true]');
    await editor.waitFor();
    await editor.fill('回滚步骤再补一条验证方法');
    await ui.capture('created');
    assert.equal(await offline.count(), 0);
    await page.evaluate(() => window.__setCompanionOnline(false));
    await list.waitFor({ state: 'detached' });
    await offline.nth(1).waitFor();
    assert.equal(await offline.count(), 2, 'the chat and the topic each say that the computer is offline');
    assert.equal(await created.getByText(await offline.first().innerText(), { exact: true }).count(), 1);
    assert.match(await created.locator('[contenteditable]').innerText(), /回滚步骤再补一条验证方法/);
    assert.equal(await page.locator('[contenteditable=true]').count(), 0, 'both composers are read-only while the computer is offline');
    assert.equal(await page.getByRole('button', { name: start, exact: true }).count(), 0);
    await ui.capture('offline');
    await page.evaluate(() => window.__setCompanionOnline(true));
    await editor.waitFor();
    await offline.first().waitFor({ state: 'detached' });
    assert.match(await editor.innerText(), /回滚步骤再补一条验证方法/);
    await list.waitFor();
    const [chatBox, panelBox] = [await chatEditor(page).boundingBox(), await created.boundingBox()];
    assert.ok(chatBox.width >= 240 && panelBox.width >= 280 && panelBox.x + panelBox.width <= await page.evaluate(() => innerWidth) + 1);
    await editor.focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await created.getByText('好的，已补上：升级失败时先退回上一个安装包，再核对版本号。').waitFor();
    await ui.capture('answered');
  },
};
