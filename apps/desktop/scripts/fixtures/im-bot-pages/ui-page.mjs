import assert from 'node:assert/strict';

const MEI = { id: 'bot-mei', name: '小美', status: 'active', avatar: '', avatarColor: '', enabled: true, skills: [], capabilities: {}, createdAt: 0, sessions: [], description: '' };
const DASH = { ...MEI, id: 'bot-dash', name: 'Dash' };
// 伙伴多的用户(主人反馈「有的用户伙伴十几个」): 14 位, 各带一句自我介绍。
const MANY = [
  ['Cindy', '什么都可以先问我'], ['ivy', '帮你盯日程和邮件'], ['小满', '写周报、整理会议纪要'], ['阿哲', '盯 PR 和 CI，坏了先告诉你'],
  ['Momo', '陪你练英语口语'], ['老周', '记账和报销'], ['Nova', '找资料、读论文，读完给你一页摘要和出处链接'], ['七七', '管家里的智能设备'],
  ['阿布', '帮你订行程'], ['Leo', '游戏数据日报'], ['木木', '整理照片和相册'], ['小鹿', '健身和饮食打卡'], ['Kai', '客服工单初筛'], ['栗子', '写小红书文案'],
].map(([name, description], index) => ({ ...MEI, id: `bot-many-${index}`, name, description }));
const BUDDIES = { few: [MEI, DASH], many: MANY, none: [] };

export default {
  name: 'im-bot-pages',
  entry: './fixture.tsx',
  viewport: { width: 800, height: 900 },
  real: 'ImBotSection list and app pages, personal bot pages (Telegram, WeChat), ImReplyTargetField, ImDefaultSettingsSection, Telegram persona page, settings rows, translations and themes',
  notCovered: 'Project permission confirmation dialog, Official Cindy bots (local mode here; covered in the real Desktop), main-process routing of the reply target, live transports',
  stubs: {
    // Local mode: no official group, so the official hook view is not needed here.
    'src/renderer/contexts/AuthContext': { partial: `export const useAuth = () => ({ mode: 'local', dataOwnerId: 'fixture-account', user: null });` },
    // Teammate roster comes from the main-process profile store; the page only reads it.
    // 每个场景的伙伴名单由 fixture 按 data.buddies 放到 globalThis.__imBotFixtureBuddies。
    'src/renderer/features/bots/botStore': { partial: `const fallback = ${JSON.stringify(BUDDIES.few)}; export const useBotProfiles = () => globalThis.__imBotFixtureBuddies ?? fallback;` },
    'src/renderer/components/settings/TelegramRemoteDevices': 'export const TelegramRemoteDevices = () => null;',
    'src/renderer/components/settings/ImPluginEntrances': `export const useImEntrancePlugins = () => []; export const ImPluginEntrancesCard = () => null; export const isImEntrancePlugin = () => false;`,
  },
  cases: {
    default: { about: 'List: connected apps first with who replies, the rest under 还可以连接', data: { telegramCompanion: 'bot-mei' } },
    'telegram-cindy': { about: 'Telegram page, Cindy replies: model and more rows shown', data: { telegramCompanion: null, open: 'telegram' } },
    'telegram-companion': { about: 'Telegram page handed to a teammate: Cindy-only rows fold away', data: { telegramCompanion: 'bot-mei', open: 'telegram' } },
    'telegram-project': { about: 'Telegram page with a project: project picker + direct jump row to Projects and models', data: { telegramCompanion: null, telegramProject: '/Users/me/Projects/demo-shop', open: 'telegram' } },
    'feishu-companion-bot': {
      about: 'Feishu page showing an existing buddy-specific bot preserved after upgrade',
      data: {
        telegramCompanion: null,
        open: 'feishu',
        companionConnections: [{
          id: 'a1b2c3d4e5f6',
          botId: 'bot-dash',
          channel: 'feishu',
          createdAt: 1,
          botContextId: 'cli_a9b8c7d6e5f4',
          status: { kind: 'connected' },
          identity: { username: null, ownerUserId: 'ou_1234' },
        }],
      },
    },
    'telegram-chats-collapsed': { about: 'Group chats card on the Telegram page, collapsed: counts and avatars', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats', collapsed: true } },
    'telegram-chats': { about: 'Group chats card expanded: one row per group with its status on the right; a paused group is marked', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats' }, viewport: { width: 800, height: 1100 } },
    'telegram-chats-narrow': { about: 'Group chats card at 320px with a group opened', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats', expand: '周末徒步群' }, viewport: { width: 320, height: 1500 } },
    'telegram-chats-open': { about: 'A paused group opened: project, model and permission side by side, then Members can ask too with Resume', data: { telegramCompanion: null, open: 'telegram', deeper: 'chats', expand: '周末徒步群' }, viewport: { width: 800, height: 1300 } },
    'telegram-persona': { about: 'One level deeper: name and personality page', data: { telegramCompanion: null, open: 'telegram', deeper: 'persona' } },
    'wechat-cindy': { about: 'WeChat page, connected', data: { telegramCompanion: null, open: 'wechat' } },
    'telegram-narrow': { about: 'Telegram page at 320px', data: { telegramCompanion: null, open: 'telegram' }, viewport: { width: 320, height: 900 } },
    'picker-few': { about: '「收到消息后」下拉: 开新任务 / 交给伙伴(头像 + 自我介绍) / 新建伙伴…; 两位伙伴时没有搜索框', data: { telegramCompanion: null, open: 'telegram', picker: 'open', buddies: BUDDIES.few } },
    'picker-many': { about: '14 位伙伴: 列表顶上出搜索框, 可以滚动', data: { telegramCompanion: 'bot-many-0', open: 'telegram', picker: 'open', buddies: BUDDIES.many }, viewport: { width: 800, height: 1000 } },
    'picker-search': { about: '14 位伙伴里搜「小」: 只剩名字或介绍里有「小」的伙伴', data: { telegramCompanion: null, open: 'telegram', picker: 'search', buddies: BUDDIES.many }, viewport: { width: 800, height: 1000 } },
    'picker-none': { about: '一个伙伴都没有: 下拉里仍有「交给伙伴」组与「新建伙伴…」, 不是只剩一项', data: { telegramCompanion: null, open: 'telegram', picker: 'open', buddies: BUDDIES.none } },
    'picker-handed': { about: '交给 Cindy 后: 触发器带头像「交给 Cindy」, 说明换成伙伴说明, 下面一行「Cindy 的记忆和设置」', data: { telegramCompanion: 'bot-many-0', open: 'telegram', buddies: BUDDIES.many } },
    'picker-narrow': { about: '320px 宽: 下拉换到标题下一行, 列表与触发器等宽', data: { telegramCompanion: null, open: 'telegram', picker: 'open', buddies: BUDDIES.many }, viewport: { width: 320, height: 1000 } },
  },
  async ready(page) {
    await page.locator('[data-im-bot-app]').first().waitFor();
  },
  async check(page, ui) {
    if (!ui.data.open) {
      assert.ok(await page.getByText(await ui.t('settings.imBot.list.connected'), { exact: true }).isVisible());
      return;
    }
    await page.locator(`[data-im-bot-app="${ui.data.open}"]`).click();
    const rootTitle = await ui.t('settings.sections.imBot');
    await page.getByRole('button', { name: await ui.t('settings.imBot.nav.backTo', { page: rootTitle }) }).first().waitFor();
    if (ui.data.deeper === 'chats') {
      const card = page.locator('[data-im-chat-card="telegram"]');
      // 收起时: 群数与单独设置数写在标题旁。
      await card.getByText(await ui.t('settings.imBot.chats.groupCount', { count: 3 }), { exact: false }).waitFor();
      if (ui.data.collapsed) return;
      await card.getByRole('button', { name: await ui.t('settings.imBot.chats.expand') }).click();
      await page.getByText('产品讨论组').waitFor();
      assert.ok(await page.getByText(await ui.t('settings.imBot.chats.members.pausedChip')).isVisible());
      if (ui.data.expand) {
        await page.getByRole('button', { name: await ui.t('settings.imBot.chats.expandAria', { name: ui.data.expand }) }).click();
        await page.getByRole('button', { name: await ui.t('settings.imBot.chats.members.resume') }).waitFor();
        await page.getByRole('checkbox').waitFor();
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
      const model = page.getByRole('button', { name: new RegExp('^' + await ui.t('settings.imBot.rows.model')) });
      const project = page.getByRole('combobox', { name: await ui.t('settings.imBot.rows.project') });
      if (ui.data.telegramCompanion) assert.equal(await project.count(), 0);
      else await project.waitFor();
      // 选了项目: 子页保留直达「项目与模型」的「模型与权限」行; 交给伙伴时收起。
      if (ui.data.telegramCompanion) {
        assert.equal(await model.count(), 0);
      } else if (ui.data.telegramProject) {
        await page.getByText(await ui.t('settings.imBot.rows.projectHint'), { exact: true }).waitFor();
        await page.getByRole('button', { name: new RegExp('^' + await ui.t('settings.imBot.rows.projectModel')) }).first().waitFor();
      } else {
        await model.first().waitFor();
      }
    }
  },
};
