import assert from 'node:assert/strict';
import composer from '../companion-composer/ui-page.mjs';
import { companionHost, connectCompanionHost } from './bridge.mjs';

const stubs = { ...composer.stubs };
delete stubs['src/renderer/components/new-chat/ExtraDirsButton'];

const names = { writer: '写作伙伴', planner: '日程助手', reader: '阅读伙伴', proof: '校对伙伴', translate: '翻译伙伴' };
const row = (page, id) => page.locator('[data-sidebar-section="teammates"] button').filter({ has: page.getByTitle(names[id], { exact: true }) });
const topic = (page, id) => page.locator(`[data-topic-session="${id}"]`);
const editor = page => page.locator('[contenteditable=true]').first();

async function settle(read, expected, about) {
  const until = Date.now() + 5000;
  let actual;
  do {
    actual = await read();
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < until);
  assert.deepEqual(actual, expected, about);
}

export default {
  name: 'companion-topic-unread',
  entry: './fixture.tsx',
  viewport: { width: 1440, height: 900 },
  real: 'TeammatesSection, BotSessionView with the full chat, topic button, topic list, right sidebar with the topic tab, botStore, read state sync, unread statistics and topic list SQL, read position files, themes and translations',
  notCovered: 'Electron window, IPC, account, task runtime and model replies. New replies are written to an in-memory database by the page and pushed the way the main process does. The window frame around the real parts belongs to the page.',
  stubs: {
    ...stubs,
    'src/renderer/components/chat/GhostToolCard':
      'export const CARD_EXPAND_TOGGLE_EVENT="xdt-card-expand-toggle"; export const MailCardEditor=()=>null; export const GhostToolCard=()=>null;',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth=()=>({ dataOwnerId:"fixture-user", dataOwnerGeneration:1, user:{ id:"fixture-user" } });' },
    'src/renderer/features/bots/useRemoteBots': { partial: 'const none=[]; export const useRemoteBots=()=>none;' },
    'src/renderer/features/bots/companionCloudStore': { partial: 'const snapshot={enabled:false,actors:[],demotedBotIds:[]}; export const useCompanionCloud=()=>snapshot;' },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': { partial: 'export const useDeviceLinkDeviceList=()=>[]; export const useDeviceLinkDeviceListRequestState=()=>({status:"ready",error:null});' },
  },
  cases: {
    default: { about: 'Topic replies reach the companion row, the topic button and the topic list; reading one topic clears only that topic', timeout: 60000 },
    upgrade: { about: 'Old topics do not keep the avatar dot lit after reading the private chat. A new reply lights it until read.' },
    archive: { about: 'Archive a read topic, restore it, and bring it back automatically on a new reply', data: { route: '/bots/writer/session/writer-main' } },
    many: { about: 'More than 99 unread replies in one topic', data: { route: '/bots/writer/session/writer-main' } },
    'long-title': { about: 'A long topic title gives way to the unread count and the time', data: { route: '/bots/writer/session/writer-main' } },
    'narrow-sidebar': { about: 'Narrowest sidebar keeps the time and the unread count of the row', data: { sidebarWidth: 180 } },
  },
  async ready(page) {
    await connectCompanionHost(page);
    await row(page, 'writer').waitFor();
    await editor(page).waitFor();
  },
  async check(page, ui) {
    const topicsLabel = await ui.t('bots.groupChat.server.thread.openIndex');
    const button = page.getByRole('button', { name: new RegExp(`^${topicsLabel}`) });
    const count = async locator => (await locator.innerText()).match(/\n(\d+\+?)$/)?.[1] ?? '';
    const counts = async () => ({ row: await count(row(page, 'writer')), button: (await button.innerText()).trim() });
    const order = () => page.locator('[data-topic-session]').evaluateAll(rows => rows.map(node => node.dataset.topicSession));
    const unread = async () => Object.fromEntries(await page.locator('[data-topic-session]').evaluateAll(rows => rows
      .map(node => [node.dataset.topicSession, node.querySelector('[data-topic-unread]')?.textContent ?? '']).filter(([, value]) => value)));

    if (ui.case === 'upgrade') {
      assert.equal(await count(row(page, 'writer')), '1');
      await row(page, 'writer').click();
      await settle(counts, { row: '', button: '' }, 'reading the private chat clears the only unread reply');
      await page.getByRole('button', { name: await ui.t('bots.title'), exact: true }).hover();
      await page.getByRole('button', { name: await ui.t('ccAgent.sidebar.viewStyle') }).click();
      await page.getByRole('menuitemradio', { name: await ui.t('bots.list.viewIcons') }).click();
      const avatar = page.locator('[data-sidebar-section="teammates"] button[aria-current="page"]');
      await page.locator('[data-sidebar-section="teammates"] [data-teammate-timestamp]').first().waitFor({ state: 'detached' });
      await avatar.waitFor();
      const dot = () => avatar.evaluate(node => node.querySelector('[data-teammate-status]')?.dataset.teammateStatus ?? null);
      assert.equal(await dot(), null);
      await ui.capture('history');
      companionHost(page).reply('topic-report', '周报里增加了最新数字。');
      await settle(dot, 'done', 'a completed reply lights the avatar');
      await ui.capture('new-reply');
      await button.click();
      await topic(page, 'topic-report').waitFor();
      await settle(unread, { 'topic-report': '1' }, 'only the new reply is unread');
      await topic(page, 'topic-report').click();
      await settle(dot, null, 'reading the topic clears the avatar dot');
      await ui.capture('read');
      return;
    }

    if (ui.case === 'narrow-sidebar') {
      assert.equal(await count(row(page, 'writer')), '4');
      await page.evaluate(() => window.__uiPage.emit('session-activity', [
        { sessionId: 'translate-main', phase: 'needs-interaction', attention: true, compactDetail: '' },
      ]));
      await row(page, 'translate').getByText(await ui.t('bots.avatarStatus.awaiting')).waitFor();
      assert.equal(await count(row(page, 'translate')), '1', 'waiting for the user does not hide the unread count');
      await ui.capture('sidebar');
      return;
    }
    if (ui.case === 'archive') {
      await button.click();
      const ideas = topic(page, 'topic-ideas');
      const action = async key => page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.' + key), exact: true });
      await ideas.click({ button: 'right' });
      await (await action('rename')).waitFor();
      await ui.capture('menu');
      if (ui.role === 'before') return;
      await (await action('archived')).click();
      await ideas.waitFor({ state: 'hidden' });
      const summary = page.locator('summary').filter({ hasText: await ui.t('bots.archived') });
      await summary.click();
      await ideas.click({ button: 'right' });
      await (await action('unarchive')).waitFor();
      await ui.capture('restore');
      await (await action('unarchive')).click();
      await summary.waitFor({ state: 'detached' });
      await ideas.click({ button: 'right' });
      await (await action('archived')).click();
      await ideas.waitFor({ state: 'hidden' });
      await ui.capture('archived');
      companionHost(page).reply('topic-ideas', '又补了一个：把旧文章改成问答');
      await ideas.waitFor();
      await settle(() => ideas.locator('[data-topic-unread]').innerText(), '1', 'a new reply returns the archived topic');
      await summary.waitFor({ state: 'detached' });
      return;
    }
    if (ui.case !== 'default') {
      await button.click();
      await topic(page, 'topic-report').waitFor();
      await settle(unread, { 'topic-report': ui.case === 'many' ? '99+' : '2', 'topic-minutes': '1' }, 'each topic shows its own count');
      await ui.capture('topics');
      return;
    }

    assert.equal(await count(row(page, 'writer')), '4', 'one private chat reply plus three topic replies');
    assert.match(await row(page, 'writer').innerText(), /第二版改好了，标题短了一半/);
    assert.equal(await count(row(page, 'proof')), '2');
    assert.equal(await row(page, 'reader').count(), 0, 'a newer buddy without unread replies stays behind the show all button');
    await ui.capture('sidebar');

    await row(page, 'writer').click();
    await settle(counts, { row: '3', button: '3' }, 'reading the private chat leaves the topics unread');
    await ui.capture('private-chat');

    await button.click();
    await topic(page, 'topic-report').waitFor();
    assert.deepEqual(await order(), ['topic-report', 'topic-minutes', 'topic-ideas', 'topic-move', 'topic-cover']);
    await settle(unread, { 'topic-report': '2', 'topic-minutes': '1' }, 'each topic shows its own count');
    await ui.capture('topics');

    await topic(page, 'topic-report').click();
    await settle(counts, { row: '1', button: '1' }, 'reading one topic clears only that topic');
    await ui.capture('topic-read');

    await button.click();
    await topic(page, 'topic-minutes').waitFor();
    assert.deepEqual((await order()).slice(0, 2), ['topic-minutes', 'topic-report']);
    companionHost(page).reply('topic-ideas', '又补了一个：把旧文章改成问答');
    await settle(unread, { 'topic-ideas': '1', 'topic-minutes': '1' }, 'a new reply updates the open list');
    assert.equal((await order())[0], 'topic-ideas');
    assert.match(await topic(page, 'topic-ideas').innerText(), /又补了一个：把旧文章改成问答/);
    await settle(counts, { row: '2', button: '2' }, 'the button and the row follow the open list');
    await ui.capture('new-reply');

    await topic(page, 'topic-ideas').click();
    await settle(counts, { row: '1', button: '1' }, 'the topic is read');
    const focus = async focused => page.evaluate(value => {
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => value });
      window.dispatchEvent(new Event(value ? 'focus' : 'blur'));
    }, focused);
    await focus(false);
    companionHost(page).reply('topic-ideas', '标题也拟好了，叫「十个常见问题」');
    await page.locator('aside').getByText('标题也拟好了，叫「十个常见问题」').waitFor();
    await settle(counts, { row: '2', button: '2' }, 'a reply that arrives while the window is in the background stays unread');
    await page.waitForTimeout(600);
    assert.deepEqual(await counts(), { row: '2', button: '2' });
    await ui.capture('background');
    await focus(true);
    await settle(counts, { row: '1', button: '1' }, 'the reply is read once the window is back');
    await ui.capture('back');
    assert.ok(companionHost(page).readPositions()['thread:topic-ideas'] > 0);
    assert.equal(companionHost(page).readPositions()['thread:topic-minutes'], 1);
    assert.equal(companionHost(page).acknowledgedPositions()['thread:topic-minutes'], undefined);
  },
};
