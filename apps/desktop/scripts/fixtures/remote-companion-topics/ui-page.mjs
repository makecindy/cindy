import assert from 'node:assert/strict';
import composer from '../companion-composer/ui-page.mjs';

const stubs = { ...composer.stubs };
delete stubs['src/renderer/components/new-chat/ExtraDirsButton'];

export default {
  name: 'remote-companion-topics',
  entry: './fixture.tsx',
  viewport: { width: 1180, height: 680 },
  real: 'RemoteBotSessionView, companion header, topic list and panel, message actions, ChatInput with its draft store, menus, themes and translations',
  notCovered: 'Real device link, task runtime, sending and server persistence. The other computer answers with sample data.',
  stubs: {
    ...stubs,
    'src/renderer/components/chat/GhostToolCard':
      'export const CARD_EXPAND_TOGGLE_EVENT="xdt-card-expand-toggle"; export const MailCardEditor=()=>null; export const GhostToolCard=()=>null;',
    'src/renderer/features/cc-agent/CCAgentSessionView': { partial: 'export const CCAgentSessionView=(props)=>{ const Task=window.__RemoteTask; return <Task {...props}/>; };' },
    'src/renderer/features/bots/useRemoteBots': { partial: 'export const useRemoteBots=()=>window.__useRemoteBots(); export const markRemoteBotRead=()=>{};' },
  },
  cases: {
    default: { about: 'Create a topic on the other computer, keep the draft through a disconnect, list and reopen' },
    narrow: { about: 'Narrow window keeps the chat, the topic and every action usable', viewport: { width: 680, height: 680 } },
  },
  async ready(page) {
    await page.locator('[data-task="chat"] [contenteditable=true]').waitFor();
  },
  async check(page, ui) {
    const chat = page.locator('[data-task="chat"]');
    await ui.capture('chat');
    const start = await ui.t('bots.groupChat.server.startTopic');
    const list = page.getByRole('button', { name: await ui.t('bots.groupChat.server.thread.openIndex'), exact: true });
    await list.waitFor({ timeout: 3000 });
    const entry = async () => {
      const direct = chat.getByRole('button', { name: start, exact: true });
      if (await direct.count()) return direct.first();
      await chat.getByRole('button', { name: await ui.t('chat.messageActionBar.moreActions'), exact: true }).nth(1).click();
      return page.getByRole('menuitem', { name: start, exact: true });
    };
    await list.click();
    await page.getByRole('button', { name: /更新说明的初稿/ }).waitFor();
    await ui.capture('list');
    await page.getByRole('button', { name: /更新说明的初稿/ }).click();
    await page.locator('[data-task="topic-notes"]').waitFor();
    await ui.capture('topic');
    await (await entry()).click();
    const created = page.locator('aside [data-task]:not([data-task="topic-notes"])');
    await created.waitFor();
    const editor = created.locator('[contenteditable=true]');
    await editor.fill('回滚步骤再补一条验证方法');
    await ui.capture('created');
    await page.evaluate(() => window.__setCompanionOnline(false));
    await list.waitFor({ state: 'detached' });
    assert.match(await created.locator('[data-task-composer]').innerText(), /回滚步骤再补一条验证方法/);
    assert.equal(await created.locator('[contenteditable=true]').count(), 0, 'the composer is read-only while the computer is offline');
    assert.equal(await page.getByRole('button', { name: start, exact: true }).count(), 0);
    await ui.capture('offline');
    await page.evaluate(() => window.__setCompanionOnline(true));
    await editor.waitFor();
    assert.match(await editor.innerText(), /回滚步骤再补一条验证方法/);
    await list.waitFor();
    const [chatBox, panelBox] = [await chat.boundingBox(), await page.locator('aside').boundingBox()];
    assert.ok(chatBox.width >= 280 && panelBox.width >= 280 && panelBox.x + panelBox.width <= await page.evaluate(() => innerWidth) + 1);
  },
};
