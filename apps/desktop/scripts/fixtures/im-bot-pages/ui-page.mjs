import assert from 'node:assert/strict';

const MEI = { id: 'bot-mei', name: '小美', status: 'active', avatar: '', avatarColor: '', enabled: true, skills: [], capabilities: {}, createdAt: 0, sessions: [], description: '' };
const DASH = { ...MEI, id: 'bot-dash', name: 'Dash' };
const MANY = [
  ['Cindy', '什么都可以先问我'], ['ivy', '帮你盯日程和邮件'], ['小满', '写周报、整理会议纪要'], ['阿哲', '盯 PR 和 CI，坏了先告诉你'],
  ['Momo', '陪你练英语口语'], ['老周', '记账和报销'], ['Nova', '找资料、读论文，读完给你一页摘要和出处链接'], ['七七', '管家里的智能设备'],
  ['阿布', '帮你订行程'], ['Leo', '游戏数据日报'], ['木木', '整理照片和相册'], ['小鹿', '健身和饮食打卡'], ['Kai', '客服工单初筛'], ['栗子', '写小红书文案'],
].map(([name, description], index) => ({ ...MEI, id: `bot-many-${index}`, name, description }));
const BUDDIES = { few: [MEI, DASH], many: MANY, none: [] };

const existingTask = (sessionId, title, extra = {}) => ({
  sessionId, title, channel: 'telegram', personal: true, workspace: null, followsDefault: false, ...extra,
});
const EXISTING_TASKS = [
  existingTask('t1', '周末徒步路线'),
  existingTask('t2', '整理发票'),
  existingTask('t3', '每日新闻', { followsDefault: true }),
  existingTask('t4', '改结账页文案', { personal: false, workspace: 'demo-shop' }),
];

const PROJECT_USES = [
  { workspace: 'demo-shop', channel: 'telegram', scope: 'chat', name: '产品讨论组' },
  { workspace: 'Buddy 小美', channel: 'feishu', scope: 'default', name: null },
];

const FEISHU_DEDICATED = [{
  id: 'a1b2c3d4e5f6',
  botId: 'bot-dash',
  channel: 'feishu',
  createdAt: 1,
  botContextId: 'cli_a9b8c7d6e5f4',
  status: { kind: 'connected' },
  identity: { username: null, ownerUserId: 'ou_1234' },
}];

export default {
  name: 'im-bot-pages',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 900 },
  real: 'SettingsSidebar and SettingsSidebarNav in the combined Feishu case, ImBotSection list, per-app bot lists and bot pages (Feishu, Telegram, WeChat), ImPersonalBotLayout, ImReplyTargetField, ImBotDefaultsCard, ImDefaultSettingsSection fields, ImChatSettingsCard (groups and DMs), Telegram persona page, settings rows, translations and themes',
  notCovered: 'Navigation to other settings pages, project permission confirmation dialog, Official Cindy bots (local mode here; covered in the real Desktop), main-process routing of the reply target, live transports',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: `export const useAuth = () => ({ mode: 'local', dataOwnerId: 'fixture-account', user: null });` },
    'src/renderer/features/bots/botStore': { partial: `const fallback = ${JSON.stringify(BUDDIES.few)}; export const useBotProfiles = () => globalThis.__imBotFixtureBuddies ?? fallback;` },
    'src/renderer/components/settings/TelegramRemoteDevices': 'export const TelegramRemoteDevices = () => null;',
  },
  cases: {
    default: { about: 'List: connected apps first with who replies, the rest under 还可以连接', data: { telegramCompanion: 'bot-mei' } },
    'telegram-list': { about: 'Telegram app page: its bots, one row each, then 添加机器人', data: { telegramCompanion: null, open: 'telegram', listOnly: true } },
    'telegram-cindy': { about: 'Telegram bot page, new tasks: 新任务默认 (project / model / permissions side by side), 群聊和私聊, 更多设置, 连接', data: { telegramCompanion: null, open: 'telegram' }, viewport: { width: 800, height: 1500 } },
    'telegram-existing': { about: 'Telegram bot page: two existing sessions do not follow the model here, one click switches them', data: { telegramCompanion: null, open: 'telegram', existingTasks: EXISTING_TASKS }, viewport: { width: 800, height: 1500 } },
    'change-all': { about: 'Shared settings > Change all models: pick once, see what changes, apply to bots, projects and existing sessions', data: { telegramCompanion: null, changeAll: true, existingTasks: EXISTING_TASKS } },
    'change-all-narrow': { about: 'Change all models at 320px', data: { telegramCompanion: null, changeAll: true, existingTasks: EXISTING_TASKS }, viewport: { width: 320, height: 1000 } },
    projects: { about: 'Projects and models: remove a default project and a buddy folder after seeing what changes, then add one back', data: { projectsPage: true, telegramCompanion: null, existingTasks: EXISTING_TASKS, projectUses: PROJECT_USES } },
    'projects-narrow': { about: 'Projects and models at 320px', data: { projectsPage: true, telegramCompanion: null, existingTasks: EXISTING_TASKS, projectUses: PROJECT_USES }, viewport: { width: 320, height: 1300 } },
    'telegram-companion': { about: 'Telegram page handed to a teammate: Cindy-only rows fold away', data: { telegramCompanion: 'bot-mei', open: 'telegram' } },
    'telegram-fixed-model': { about: 'Telegram bot page whose default model is fixed: the first row of the model picker returns to automatic selection', data: { telegramCompanion: null, open: 'telegram', fixedModel: true } },
    'telegram-project': { about: 'Telegram page with a project: project picker + direct jump row to Projects and models', data: { telegramCompanion: null, telegramProject: '/Users/me/Projects/demo-shop', open: 'telegram' } },
    'feishu-member-access': {
      about: 'Confirm and revoke full access for members of one personal Feishu group',
      data: { open: 'feishu', feishuPersonal: true, memberAccess: true },
      viewport: { width: 820, height: 1300 },
    },
    'feishu-topic-video': {
      about: 'Opt in to quoted videos for one Feishu group',
      data: { open: 'feishu', feishuPersonal: true, topicVideo: true },
      viewport: { width: 800, height: 1450 },
    },
    'feishu-personal': {
      about: 'Personal Feishu bot, notifications and reply preference',
      data: { open: 'feishu', feishuPersonal: true },
      viewport: { width: 800, height: 1450 },
    },
    'feishu-personal-companion': {
      about: 'Personal Feishu bot handed to a companion keeps the same reply preference',
      data: { open: 'feishu', feishuPersonal: true, feishuCompanion: 'bot-mei', companionConnections: FEISHU_DEDICATED, sidebar: true },
      viewport: { width: 1120, height: 900 },
    },
    'feishu-companion-bot': {
      about: 'Feishu app page listing an existing buddy-specific bot preserved after upgrade',
      data: {
        telegramCompanion: null,
        open: 'feishu',
        feishuDedicated: true,
        companionConnections: FEISHU_DEDICATED,
      },
    },
    'telegram-chats': { about: 'Groups and DMs list: DM pinned first, one row per group with its status on the right; a paused group is marked', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats' }, viewport: { width: 800, height: 1500 } },
    'telegram-dm-open': { about: 'The DM row opened: project, model and permission side by side, no member option', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats', expand: 'dm' }, viewport: { width: 800, height: 1600 } },
    'telegram-chats-narrow': { about: 'Groups and DMs at 320px with a group opened', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats', expand: '周末徒步群' }, viewport: { width: 320, height: 2400 } },
    'telegram-chats-open': { about: 'A paused group opened: project, model and permission side by side, then Members can ask too with Resume', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats', expand: '周末徒步群' }, viewport: { width: 800, height: 1700 } },
    'telegram-persona': { about: 'One level deeper: name and personality page', data: { telegramCompanion: null, open: 'telegram', deeper: 'persona' } },
    'wechat-cindy': { about: 'Connected WeChat: check Add, then return to the existing bot to choose who replies', data: { telegramCompanion: null, open: 'wechat' } },
    'telegram-narrow': { about: 'Telegram bot page at 320px: the three defaults stack', data: { telegramCompanion: null, open: 'telegram' }, viewport: { width: 320, height: 2000 } },
    'picker-few': { about: '「收到消息后」下拉: 开新任务 / 交给伙伴(头像 + 自我介绍) / 新建伙伴…; 两位伙伴时没有搜索框', data: { telegramCompanion: null, open: 'telegram', picker: 'open', buddies: BUDDIES.few } },
    'picker-many': { about: '14 位伙伴: 列表顶上出搜索框, 可以滚动', data: { telegramCompanion: 'bot-many-0', open: 'telegram', picker: 'open', buddies: BUDDIES.many }, viewport: { width: 800, height: 1000 } },
    'picker-search': { about: '14 位伙伴里搜「小」: 只剩名字或介绍里有「小」的伙伴', data: { telegramCompanion: null, open: 'telegram', picker: 'search', buddies: BUDDIES.many }, viewport: { width: 800, height: 1000 } },
    'picker-none': { about: '一个伙伴都没有: 下拉里仍有「交给伙伴」组与「新建伙伴…」, 不是只剩一项', data: { telegramCompanion: null, open: 'telegram', picker: 'open', buddies: BUDDIES.none } },
    'picker-handed': { about: '交给 Cindy 后: 触发器带头像「交给 Cindy」, 说明换成伙伴说明, 下面一行「Cindy 的记忆和设置」', data: { telegramCompanion: 'bot-many-0', open: 'telegram', buddies: BUDDIES.many } },
    'picker-narrow': { about: '320px 宽: 下拉换到标题下一行, 列表与触发器等宽', data: { telegramCompanion: null, open: 'telegram', picker: 'open', buddies: BUDDIES.many }, viewport: { width: 320, height: 1000 } },
    'wecom-qr': { about: 'WeCom QR one-click bot creation & binding flow', data: { open: 'wecom', wecomAction: 'qr' }, viewport: { width: 800, height: 950 } },
    'wecom-manual': { about: 'WeCom manual Bot ID & Secret fallback form with console link', data: { open: 'wecom', wecomAction: 'manual' }, viewport: { width: 800, height: 950 } },
    'wecom-connected': {
      about: 'WeCom configured personal bot layout with notifications, group webhook, and reconnect card',
      data: {
        open: 'wecom',
        wecomState: {
          status: { kind: 'connected', appId: 'aib_1234567890abcd' },
          botId: 'aib_1234567890abcd',
          ownerUserId: 'zhangsan',
          lifecycleAnnouncement: true,
        },
      },
      viewport: { width: 800, height: 1400 },
    },
  },
  async ready(page) {
    await page.locator('[data-im-bot-app]').first().waitFor();
  },
  async check(page, ui) {
    if (ui.data.changeAll) {
      const entry = page.locator('[data-im-change-all]');
      await entry.scrollIntoViewIfNeeded();
      await ui.capture('entry');
      await entry.click();
      const confirm = page.getByRole('button', { name: await ui.t('settings.imBot.changeAll.confirm'), exact: true });
      await confirm.and(page.locator(':enabled')).waitFor();
      const picker = page.getByRole('main').getByRole('button', { name: await ui.t('settings.tina.prefs.modelLabel') });
      assert.match(await picker.innerText(), /GPT-6.1-Sol/);
      await page.getByText(await ui.t('settings.imBot.changeAll.projectsValue', { count: 1 }), { exact: true }).waitFor();
      await page.getByText(await ui.t('settings.imBot.changeAll.tasksValue', { count: 4 }), { exact: true }).waitFor();
      await ui.capture('current-default');
      await picker.click();
      await page.getByRole('option', { name: /GPT-6.1-Sol/ }).first().click();
      await page.keyboard.press('Escape');
      await ui.capture('picked');
      await confirm.click();
      await page.getByText(await ui.t('settings.imBot.changeAll.done', { count: 4 }), { exact: true }).waitFor();
      await entry.waitFor();
      return;
    }
    if (ui.data.projectsPage) {
      const text = (key, options) => ui.t(`settings.remoteControl.hook.removeProject.${key}`, options);
      await page.getByText(await ui.t('settings.imBot.list.projects'), { exact: true }).click();
      const removeButton = async (name) => page.getByRole('button', { name: await text('aria', { name }), exact: true });
      const confirm = page.getByRole('button', { name: await text('confirm'), exact: true }).last();
      await (await removeButton('demo-shop')).waitFor();
      assert.equal(await (await removeButton(await ui.t('settings.tina.chat.title'))).count(), 0);
      await ui.capture('list');
      for (const name of ['demo-shop', 'Buddy 小美']) {
        await (await removeButton(name)).click();
        await page.getByText(await text('title', { name }), { exact: true }).waitFor();
        await page.getByText(await text(name === 'demo-shop' ? 'description' : 'descriptionBuddy'), { exact: true }).waitFor();
        const isDefault = page.getByText(await text('effectDefault', { chat: await ui.t('settings.tina.chat.title') }), { exact: true });
        assert.equal(await isDefault.count(), name === 'demo-shop' ? 1 : 0);
        await ui.capture(name === 'demo-shop' ? 'confirm-default' : 'confirm-buddy');
        await confirm.click();
        await (await removeButton(name)).waitFor({ state: 'detached' });
      }
      await page.getByRole('button', { name: new RegExp(await text('removedTitle')) }).click();
      const restore = page.getByRole('button', { name: await text('restoreAria', { name: 'Buddy 小美' }), exact: true });
      await restore.waitFor();
      await ui.capture('removed');
      await restore.click();
      await (await removeButton('Buddy 小美')).waitFor();
      return;
    }
    if (!ui.data.open) {
      assert.ok(await page.getByText(await ui.t('settings.imBot.list.connected'), { exact: true }).isVisible());
      return;
    }
    if (ui.data.open === 'feishu') {
      assert.equal(await page.getByRole('switch', { name: await ui.t('bots.channels.feishuReply.progressCard') }).count(), 0);
      await ui.capture('apps');
    }
    await page.locator(`[data-im-bot-app="${ui.data.open}"]`).click();
    const rootTitle = await ui.t('settings.sections.imBot');
    await page.getByRole('button', { name: await ui.t('settings.imBot.nav.backTo', { page: rootTitle }) }).first().waitFor();
    if (ui.data.wecomAction) {
      await page.getByText(await ui.t('settings.imBot.ways.personalSetupTitle'), { exact: true }).click();
      const qrBegin = page.getByRole('button', { name: await ui.t('settings.wecomBot.qr.begin') });
      await qrBegin.waitFor();
      if (ui.data.wecomAction === 'qr') {
        await qrBegin.click();
        await page.getByAltText(await ui.t('settings.wecomBot.qr.qrAlt')).waitFor();
        await page.getByRole('button', { name: await ui.t('settings.wecomBot.qr.openLink') }).waitFor();
      } else if (ui.data.wecomAction === 'manual') {
        await page.getByRole('button', { name: await ui.t('settings.wecomBot.qr.switchToManual') }).click();
        await page.getByLabel(await ui.t('settings.wecomBot.botIdLabel')).waitFor();
      }
      return;
    }
    await page.locator('[data-im-bot-row="add"]').waitFor();
    if (ui.data.open === 'feishu') {
      const toggle = page.getByRole('switch', { name: await ui.t('bots.channels.feishuReply.progressCard') });
      const reactions = page.getByRole('switch', { name: await ui.t('bots.channels.feishuReply.reactions') });
      const check = async (emoji, progress) => {
        await toggle.and(page.locator(':enabled')).waitFor();
        assert.equal(await reactions.isChecked(), emoji);
        assert.equal(await toggle.isChecked(), progress);
      };
      const dedicated = page.getByRole('button', { name: /cli_a9b8••••e5f4/ });
      const personal = page.locator('[data-im-bot-row="personal"]');
      const notifications = page.getByText(await ui.t('settings.imBot.rows.notifications'), { exact: true });
      const trigger = ui.data.feishuDedicated ? dedicated : notifications;
      await (ui.data.feishuDedicated ? dedicated : personal).waitFor();
      assert.equal(await toggle.count(), 0);
      assert.equal(await reactions.count(), 0);
      await ui.capture('bots');
      if (ui.data.feishuPersonal && ui.data.companionConnections) {
        await dedicated.click();
        await check(true, true);
        await page.mouse.click(8, 8);
        await toggle.waitFor({ state: 'visible' });
        await toggle.click();
        await check(true, false);
        await ui.capture('dedicated');
        await page.keyboard.press('Escape');
        await toggle.waitFor({ state: 'hidden' });
      }
      if (ui.data.feishuPersonal) {
        await personal.click();
        await notifications.waitFor();
        if (ui.data.memberAccess) {
          await page.locator('[data-im-chat="oc_sample"] > button').click();
          const access = page.getByRole('checkbox', { name: new RegExp(await ui.t('settings.imBot.chats.memberAccess.label')) });
          const confirm = page.getByRole('button', { name: await ui.t('settings.imBot.chats.memberAccess.confirm'), exact: true });
          await access.scrollIntoViewIfNeeded();
          assert.equal(await access.isChecked(), false);
          await access.click();
          await confirm.waitFor();
          await ui.capture('confirmation');
          await page.keyboard.press('Escape');
          await confirm.waitFor({ state: 'hidden' });
          assert.equal(await access.isChecked(), false);
          await access.click();
          await confirm.click();
          await access.locator('xpath=self::*[not(@disabled)]').waitFor();
          assert.equal(await access.isChecked(), true);
          await access.click();
          assert.equal(await access.isChecked(), false);
          await ui.capture('revoked');
          await access.click();
          await confirm.click();
          await confirm.waitFor({ state: 'hidden' });
          assert.equal(await access.isChecked(), true);
          return;
        }
        if (ui.data.topicVideo) {
          await page.locator('[data-im-chat="oc_demo"] > button').click();
          const video = page.getByRole('checkbox', { name: new RegExp(await ui.t('settings.imBot.chats.topicVideos.label')) });
          assert.equal(await video.isChecked(), false);
          await video.check();
          assert.equal(await video.isChecked(), true);
          return;
        }
        await ui.capture('connection');
      }
      await trigger.click();
      await check(true, true);
      await reactions.click();
      await check(false, true);
      await toggle.click();
      await check(false, false);
      await reactions.click();
      await check(true, false);
      if (ui.data.feishuDedicated) await page.keyboard.press('Escape');
      else await page.getByRole('main').getByRole('button').first().click();
      await toggle.waitFor({ state: 'hidden' });
      await trigger.click();
      await check(true, false);
      return;
    }
    if (ui.data.listOnly) return;
    if (ui.data.open === 'wechat') {
      await page.locator('[data-im-bot-row="add"]').click();
      await page.getByText(await ui.t('settings.imBot.ways.added'), { exact: true }).waitFor();
      await ui.capture('add');
      const back = await ui.t('settings.imBot.nav.backTo', { page: await ui.t('settings.imBot.apps.wechat') });
      await page.getByRole('button', { name: back, exact: true }).click();
    }
    await page.locator('[data-im-bot-row="personal"]').click();
    await page.getByText(await ui.t('settings.imBot.sections.connection'), { exact: true }).waitFor();
    if (ui.data.open === 'wechat') {
      await page.getByRole('combobox', { name: await ui.t('settings.imBot.replyTarget.label') }).waitFor();
    }
    if (ui.data.open === 'wecom' && ui.data.wecomState) {
      const groups = page.locator('[data-im-chat-card="wecom"]');
      for (const tail of ['120456', '987654']) {
        const name = await ui.t('chat.userMessage.sourceIds.group', { id: `…${tail}` });
        const row = groups.getByRole('button', { name: await ui.t('settings.imBot.chats.expandAria', { name }) });
        await row.click();
        const members = groups.getByRole('checkbox');
        await members.check();
        await members.uncheck();
        await groups.locator(`[data-im-chat="wrk-fixture-${tail}"] button[aria-expanded="true"]`).click();
      }
    }
    if (ui.data.deeper === 'chats') {
      const card = page.locator('[data-im-chat-card="telegram"]');
      await card.getByText('产品讨论组').waitFor();
      await card.getByText(await ui.t('settings.imBot.chats.dm.name'), { exact: true }).waitFor();
      assert.ok(await page.getByText(await ui.t('settings.imBot.chats.members.pausedChip')).isVisible());
      if (ui.data.expand) {
        const name = ui.data.expand === 'dm' ? await ui.t('settings.imBot.chats.dm.name') : ui.data.expand;
        await page.getByRole('button', { name: await ui.t('settings.imBot.chats.expandAria', { name }) }).click();
        await page.locator('[data-im-chat-editor]').waitFor();
        if (ui.data.expand === 'dm') {
          assert.equal(await page.getByRole('checkbox').count(), 0);
        } else {
          await page.getByRole('button', { name: await ui.t('settings.imBot.chats.members.resume') }).waitFor();
          await page.getByRole('checkbox').waitFor();
        }
      }
      return;
    }
    if (ui.data.deeper === 'persona') {
      await page.getByRole('button', { name: await ui.t('settings.imBot.rows.persona') }).click();
      await page.getByRole('heading', { name: await ui.t('settings.imBot.rows.persona') }).waitFor();
      return;
    }
    if (ui.data.picker) {
      const label = await ui.t('settings.imBot.replyTarget.label');
      const trigger = page.getByRole('combobox', { name: label });
      await trigger.click();
      const list = page.getByRole('listbox');
      await list.waitFor();
      await list.getByText(await ui.t('settings.imBot.replyTarget.newBuddy'), { exact: true }).waitFor();
      await list.getByText(await ui.t('settings.imBot.replyTarget.group'), { exact: true }).waitFor();
      const buddies = ui.data.buddies ?? [];
      const search = page.getByRole('textbox', { name: await ui.t('settings.imBot.replyTarget.searchPlaceholder', { count: buddies.length }) });
      assert.equal(await search.count(), buddies.length > 8 ? 1 : 0);
      if (ui.data.picker === 'search') {
        await search.fill('小');
        await list.getByText('小满', { exact: true }).waitFor();
        assert.equal(await list.getByText('ivy', { exact: true }).count(), 0);
      }
      return;
    }
    if (ui.data.open === 'telegram') {
      const project = page.getByRole('combobox', { name: await ui.t('settings.imBot.rows.project') });
      const defaults = page.getByText(await ui.t('settings.imBot.sections.defaults'), { exact: true });
      if (ui.data.telegramCompanion) {
        assert.equal(await project.count(), 0);
        assert.equal(await defaults.count(), 0);
        return;
      }
      await project.waitFor();
      if (ui.data.telegramProject) {
        const follow = await ui.t('settings.imBot.rows.followProjectField', { field: await ui.t('settings.imBot.rows.model') });
        await page.getByText(follow, { exact: true }).waitFor();
        await page.getByText('GPT-6.1-Sol', { exact: true }).waitFor();
      } else {
        await page.getByText(await ui.t('settings.imBot.rows.defaultsDialogueHint'), { exact: true }).waitFor();
      }
      if (ui.data.existingTasks) {
        await page.getByText(await ui.t('settings.imBot.existing.notFollowing', { count: 2 }), { exact: true }).waitFor();
        await ui.capture('apart');
        await page.getByRole('button', { name: await ui.t('settings.imBot.existing.follow'), exact: true }).click();
        await page.locator('[data-im-existing-tasks]').waitFor({ state: 'hidden' });
        await page.getByText(await ui.t('settings.imBot.existing.followed', { count: 2 }), { exact: true }).waitFor();
      }
    }
  },
};
