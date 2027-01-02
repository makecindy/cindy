import { z } from 'zod';
import { action, type AppActionRisk } from './define.js';
import { IM_CHAT_SETTINGS_CHANNELS, IM_CHAT_MEMBER_BREAKER_LIMIT, IM_CHAT_MEMBER_LIMITS } from '../imChatSettings.js';
import type { ImDefaultPermissionMode } from '../imDefaultSettings.js';
import { SKILLHUB_CATALOG_SCOPES } from '../skillhubCatalog.js';

const none = z.strictObject({});
const text = (max = 512) => z.string().trim().min(1).max(max);
const changes = (value: Record<string, unknown>, ...target: string[]) =>
  Object.keys(value).some(key => !target.includes(key) && value[key] !== undefined);
const needsChange = '至少给出一个要修改的字段';
const some = <T extends z.ZodRawShape>(shape: T, ...target: string[]) => z.strictObject(shape)
  .refine(value => changes(value as Record<string, unknown>, ...target), needsChange);
const confirmIf = (...risky: boolean[]): AppActionRisk => risky.some(Boolean) ? 'confirm' : 'change';

const pluginId = text().describe('取 plugins.read 的 id。');
const skillId = text(2048).describe('取 skills.read 的 id。');
const serverId = text().describe('取 mcp.read 的 id。');
const workingDir = text(4096).describe('项目文件夹的绝对路径；不填则为全局设置。');
const permission = z.enum(['ask', 'default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);
const widens = (mode: ImDefaultPermissionMode | null | undefined) =>
  mode !== undefined && mode !== 'ask' && mode !== 'default' && mode !== 'plan';
const route = z.union([
  z.strictObject({ smartRoute: text().describe('智能路由 id。') }),
  z.strictObject({ agentKind: z.enum(['claude-code', 'codex', 'pi']), providerId: text(), model: text(),
    effort: z.string().max(40).optional().describe('推理强度；不填用模型默认值。') }),
]).describe('要用的模型：指定一条智能路由，或指定引擎、供应商和模型。');
const defaultsChannel = z.enum(['feishu', 'slack', 'discord', 'wechat', 'telegram', 'dingtalk', 'wecom', 'imessage'])
  .describe('单独修改这个聊天软件；不填则为全部机器人的共用默认。');
const personalBot = z.enum(['feishu', 'telegram', 'discord', 'dingtalk', 'wecom', 'wechat']);
const official = z.enum(['slack', 'telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap', 'x']);
const chatChannel = z.enum(IM_CHAT_SETTINGS_CHANNELS);
const chatTarget = { channel: chatChannel, chatId: text().describe('取 im-chats.read 的 chatId。'),
  connectionId: text().optional().describe('伙伴专属机器人的连接 id；个人机器人不填。') };
const activation = z.enum(['mention', 'always']).describe('mention 为被 @ 才回复；always 为群里每条消息都处理。');
const memberLimit = z.union(IM_CHAT_MEMBER_LIMITS.map(value => z.literal(value)) as unknown as
  [z.ZodLiteral<(typeof IM_CHAT_MEMBER_LIMITS)[number]>, z.ZodLiteral<(typeof IM_CHAT_MEMBER_LIMITS)[number]>]);
const bindingId = text().describe('取 official-bots.read 的 bindingId。');
const engine = z.enum(['claude-code', 'codex']);
const piSource = text(2048).describe('取 pi-extensions.read 的 source。');
const piTarget = text(128).optional().describe('同一来源有多份时，取 pi-extensions.read 的 mutationTarget。');

export const extensionsActions = {
  'plugins.read': action('读取已安装插件的开关、侧栏显示、默认打开文件、面板位置、待批准权限，以及某个项目里停用了哪些插件', 'read',
    z.strictObject({ id: pluginId.optional(), workingDir: workingDir.optional() })),
  'plugins.set-enabled': action('启用或停用一个插件；可以只在某个项目里停用', args => confirmIf(args.enabled),
    z.strictObject({ id: pluginId, enabled: z.boolean(), workingDir: workingDir.optional() })),
  'plugins.update-display': action('修改插件是否显示在侧栏、是否用它默认打开支持的文件', 'change',
    some({ id: pluginId, sidebarVisible: z.boolean().optional(), fileOpener: z.boolean().optional() }, 'id')),
  'plugins.reset-placement': action('把插件面板放回默认位置', 'change', z.strictObject({ id: pluginId })),
  'plugins.request-approval': action('打开插件的权限确认窗口，由用户决定是否同意；AI 不能代为同意', 'change', z.strictObject({
    id: pluginId, capability: z.enum(['ui', 'tasks', 'observe', 'companions', 'checks'])
      .describe('ui 界面，tasks 创建任务，observe 查看任务，companions 使用伙伴，checks 检查项。'),
  }), { timeoutMs: 600_000 }),
  'plugin-markets.read': action('列出已添加的自定义插件市场', 'read', none),
  'plugin-markets.add': action('添加一个自定义插件市场（Git 仓库）', 'confirm', z.strictObject({
    source: text(2048).describe('Git 地址或 owner/repo，不能带账号密码；本机文件夹请用 plugin-markets.choose-folder。'),
    ref: text().optional().describe('分支或标签。'), sparsePaths: z.array(text()).max(50).optional(),
  }), { timeoutMs: 600_000 }),
  'plugin-markets.choose-folder': action('打开系统选择窗口，由用户挑选本机文件夹作为插件市场', 'confirm', none,
    { timeoutMs: 600_000 }),
  'plugin-markets.refresh': action('刷新一个自定义插件市场的内容', 'change', z.strictObject({ name: text() }), { timeoutMs: 600_000 }),
  'plugin-markets.remove': action('移除一个自定义插件市场', 'confirm', z.strictObject({ name: text() })),

  'skills.read': action('列出这台电脑上的技能：开关、位置、版本、能否卸载', 'read',
    z.strictObject({ query: text().optional(), projectDir: text(4096).optional().describe('只看这个项目里的技能。') })),
  'skills.set-enabled': action('启用或停用一个本机技能', args => confirmIf(args.enabled),
    z.strictObject({ id: skillId, enabled: z.boolean() })),
  'skills.install': action('从技能市场安装一个技能，可装到全局或某个项目', 'confirm', z.strictObject({
    name: text(), version: text(64).optional(), catalogScope: z.enum(SKILLHUB_CATALOG_SCOPES).optional().describe('team 为团队技能，market 为公开市场；不填为默认。'),
    projectDir: text(4096).optional().describe('安装到这个项目；不填则全局安装。'),
    overwrite: z.boolean().optional().describe('同名技能是用户自己写的时，仅在用户同意覆盖后设为 true。'),
  }), { timeoutMs: 600_000 }),
  'skills.update': action('把从市场安装的技能更新到最新版，本地改动会先备份', 'confirm', z.strictObject({ id: skillId }),
    { timeoutMs: 600_000 }),
  'skills.delete': action('卸载一个本机技能，文件移入回收站', 'confirm', z.strictObject({ id: skillId, name: text().describe('取 skills.read 的 name，用于让用户确认；与实际不符会被拒绝。') }),
    { timeoutMs: 600_000 }),

  'mcp.read': action('列出自己添加的外部工具（MCP）、连接状态和疑似重复的连接；不含密钥', 'read', none),
  'mcp.edit': action('打开外部工具（MCP）的编辑窗口，由用户自己修改地址或填写密钥', 'change', z.strictObject({ id: serverId })),
  'mcp.refresh': action('让 Codex 重新加载外部工具（MCP）', 'change', none),
  'mcp.disconnect': action('断开外部工具（MCP）的账号授权', 'confirm', z.strictObject({ id: serverId })),
  'mcp.delete': action('删除一个外部工具（MCP）及其保存的密钥', 'confirm', z.strictObject({ id: serverId })),
  'mcp.choose-duplicate': action('两边都有同一个外部工具时，选择保留 Cindy 的、Claude 的还是都保留', 'change', z.strictObject({
    id: text().describe('取 mcp.read 的 duplicates[].id。'), choice: z.enum(['cindy', 'claude', 'both']).nullable().describe('null 为清除选择。'),
  })),

  'builtin-tools.read': action('读取内置工具开关：电脑操作、浏览器、Android、飞书、微信、Slack、定时任务、SSH、记忆、文档、协作等', 'read',
    z.strictObject({ workingDir: workingDir.optional() })),
  'builtin-tools.update': action('打开或关闭一个内置工具，包括让 AI 操作电脑、浏览器和 Android；可只对某个项目生效', args =>
    confirmIf(args.enabled !== false), z.strictObject({
    id: text(64).describe('取 builtin-tools.read 的 id。'), enabled: z.boolean().nullable().describe('null 为恢复默认。'),
    workingDir: workingDir.optional(),
  }), { timeoutMs: 600_000 }),
  'computer-control.read': action('读取操作电脑的驱动版本、系统权限是否齐全，以及有没有新版驱动', 'read', none, { timeoutMs: 60_000 }),
  'browser-control.read': action('读取 AI 使用哪个浏览器、是否使用用户的登录态、连接是否正常', 'read', none),
  'browser-control.update': action('切换 AI 使用的浏览器，或是否使用用户浏览器的登录态', args =>
    confirmIf(args.target === 'user-browser' || args.target === null, args.useMyLogin === true), some({
    target: z.enum(['external', 'rsb-webview', 'user-browser']).nullable().optional()
      .describe('external 独立浏览器，rsb-webview 侧边栏浏览器，user-browser 我的浏览器；null 恢复默认。'),
    useMyLogin: z.boolean().optional().describe('只在独立浏览器下可用。'),
  })),
  'browser-control.recover': action('浏览器连接出错时重新连接', 'change', none, { timeoutMs: 120_000 }),
  'android-control.read': action('读取已连接的 Android 设备、默认设备和 ADB 状态', 'read', none, { timeoutMs: 60_000 }),
  'android-control.update': action('修改默认 Android 设备或 ADB 程序路径', args => confirmIf(typeof args.adbPath === 'string'), some({
    defaultDevice: text(256).nullable().optional().describe('设备序列号；null 为自动选择。'),
    adbPath: text(4096).nullable().optional().describe('Cindy 会运行这个程序；null 恢复默认。'),
  }), { timeoutMs: 600_000 }),

  'pi-extensions.read': action('列出已安装的 Pi 扩展', 'read', none, { timeoutMs: 120_000 }),
  'pi-extensions.install': action('安装一个 Pi 扩展', 'confirm', z.strictObject({
    source: text(2048).describe('npm 包、Git 地址或本机绝对路径，不能带账号密码。'),
  }), { timeoutMs: 600_000 }),
  'pi-extensions.update': action('更新一个 Pi 扩展', 'confirm', z.strictObject({ source: piSource, mutationTarget: piTarget }),
    { timeoutMs: 600_000 }),
  'pi-extensions.set-enabled': action('启用或停用一个 Pi 扩展', args => confirmIf(args.enabled),
    z.strictObject({ source: piSource, mutationTarget: piTarget, enabled: z.boolean() }), { timeoutMs: 600_000 }),
  'pi-extensions.remove': action('卸载一个 Pi 扩展', 'confirm', z.strictObject({ source: piSource, mutationTarget: piTarget }),
    { timeoutMs: 600_000 }),

  'engines.read': action('读取 Claude Code 与 Codex 引擎的版本、是否已卸载，并检查新版本', 'read', none, { timeoutMs: 60_000 }),
  'engines.install': action('重新安装 Claude Code 或 Codex 引擎', 'confirm', z.strictObject({ kind: engine }),
    { timeoutMs: 600_000 }),
  'engines.update': action('更新 Claude Code 或 Codex 引擎；可能重启 Cindy，打断正在运行的任务', 'confirm', z.strictObject({ kind: engine }),
    { timeoutMs: 600_000 }),
  'engines.uninstall': action('从这台电脑卸载 Claude Code 或 Codex 引擎', 'confirm', z.strictObject({ kind: engine }),
    { timeoutMs: 600_000 }),

  'im-defaults.read': action('读取聊天软件机器人新建任务时的默认模型与权限', 'read', z.strictObject({ channel: defaultsChannel.optional() })),
  'im-defaults.update': action('修改聊天软件机器人新建任务时的默认模型与权限', args =>
    confirmIf(widens(args.permissionMode), widens(args.groupPermissionMode)), some({
    channel: defaultsChannel.optional(), route: route.optional(),
    permissionMode: permission.optional().describe('私聊新建任务的权限。'), groupPermissionMode: permission.optional().describe('群聊新建任务的权限。'),
  }, 'channel')),
  'im-defaults.reset': action('把聊天软件机器人的默认模型与权限恢复默认；默认权限为自动', 'confirm', z.strictObject({ channel: defaultsChannel.optional() })),
  'im-models.change-all': action('一次更换所有机器人、项目和已有聊天任务使用的模型', 'confirm', z.strictObject({ route }),
    { timeoutMs: 300_000 }),
  'im-tasks.read': action('列出聊天软件里已有的任务，以及它们是否跟随默认模型', 'read', none),
  'im-tasks.follow-default': action('让已有的聊天任务改为跟随默认模型', 'change', z.strictObject({
    sessionIds: z.array(text(200)).min(1).max(500).describe('取 im-tasks.read 的 sessionId。') })),

  'im-chats.read': action('列出某个聊天软件的群聊，以及每个群的项目、模型、权限和成员设置', 'read', z.strictObject({
    channel: chatChannel, connectionId: chatTarget.connectionId, refresh: z.boolean().optional().describe('从聊天软件重新读取群列表。'),
  }), { timeoutMs: 60_000 }),
  'im-chats.update': action('修改一个群聊的项目、模型、权限、能否让群成员使用、回复方式与成员上限', args => confirmIf(
    widens(args.permissionMode), args.members === true, args.memberPermission === 'all', typeof args.projectToken === 'string',
    args.groupActivation === 'always', args.memberLimit !== undefined && args.memberLimit !== IM_CHAT_MEMBER_BREAKER_LIMIT), some({
    ...chatTarget, projectToken: text(64).nullable().optional().describe('取 im-chats.read 的 projects[].token；null 跟随机器人。'),
    route: route.nullable().optional().describe('null 跟随项目或机器人。'),
    permissionMode: permission.nullable().optional().describe('null 跟随项目或机器人。'),
    members: z.boolean().optional().describe('是否让群成员使用。'), memberPermission: z.enum(['default', 'all']).optional().describe('all 为群成员与用户权限相同。'),
    memberLimit: memberLimit.optional().describe('群成员连续使用上限；0 为不限。'),
    groupActivation: activation.optional(), receiveTopicVideos: z.boolean().optional(),
  }, 'channel', 'chatId', 'connectionId')),
  'im-chats.resume-members': action('群成员使用达到上限暂停后，恢复让群成员使用', 'confirm', z.strictObject(chatTarget)),

  'personal-bots.read': action('读取用户自己的机器人（飞书、Telegram、Discord、钉钉、企业微信、微信）连接状态与设置；不含密钥', 'read', none),
  'personal-bots.connect': action('用已保存的设置重新连接机器人，让它在这台电脑上线', 'confirm', z.strictObject({ channel: personalBot.exclude(['wechat']) }),
    { timeoutMs: 120_000 }),
  'personal-bots.go-offline': action('让 Telegram 机器人在这台电脑下线，保留连接设置', 'change', none, { timeoutMs: 60_000 }),
  'personal-bots.disconnect': action('解绑一个机器人并删除它保存的连接信息', 'confirm', z.strictObject({ channel: personalBot }),
    { timeoutMs: 60_000 }),
  'personal-bots.update': action('修改机器人默认使用的项目、由哪个伙伴回复、上下线提示和微信同步设置', args =>
    confirmIf(args.syncDesktopReplies === true, typeof args.projectDir === 'string'), some({
    channel: personalBot, projectDir: text(4096).nullable().optional().describe('取 personal-bots.read 的 projects[].dir；null 为不选项目。'),
    companionId: text().nullable().optional().describe('伙伴 id；null 为由 Cindy 回复。微信请用 manage_teammate_channels。'),
    onlineNotice: z.boolean().optional().describe('上下线提示；支持飞书、Discord、企业微信。'),
    syncDesktopReplies: z.boolean().optional().describe('仅微信：把电脑上的回复同步到微信。'),
    longTaskNotice: z.boolean().optional().describe('仅微信：长任务处理中提示。'),
    resetWorkingDirectory: z.literal(true).optional().describe('仅微信：恢复默认工作目录。'),
  }, 'channel')),
  'telegram-bot.read': action('读取 Telegram 机器人的表情回应、引用回复、群聊参与方式与人设', 'read',
    z.strictObject({ bindingId: bindingId.optional().describe('官方机器人的 bindingId；不填为用户自己的机器人。') })),
  'telegram-bot.update': action('修改 Telegram 机器人的表情回应、引用回复、群聊参与方式、名字与人设', args =>
    confirmIf(args.group?.activation === 'always', args.botName !== undefined), some({
    bindingId: bindingId.optional().describe('官方机器人的 bindingId；不填为用户自己的机器人。'),
    emojiReactions: z.enum(['off', 'minimal', 'expressive']).optional(), replyQuoteGroup: z.enum(['off', 'first', 'all']).optional(),
    replyQuoteDm: z.enum(['off', 'first']).optional(), group: z.strictObject({ chatId: text(), activation }).optional(),
    botName: z.string().max(64).optional().describe('仅自己的机器人；会同步到 Telegram 公开资料。'), soul: z.string().max(4000).optional().describe('仅自己的机器人：人设。'),
  }, 'bindingId'), { timeoutMs: 60_000 }),
  'discord-bot.read-channels': action('读取 Discord 机器人所在的服务器、频道，以及哪些频道可以使用', 'read', none, { timeoutMs: 60_000 }),
  'discord-bot.update-access': action('修改 Discord 机器人可以在哪些服务器和频道工作、是否允许成员使用', args => confirmIf(args.allowed === true, args.members === true,
    args.allChannels === true), some({
    guildId: text(32), channelId: text(32).optional().describe('不填则修改整个服务器。'),
    allowed: z.boolean().optional(), members: z.boolean().optional().describe('是否允许服务器成员使用。'),
    allChannels: z.boolean().optional().describe('整个服务器开放，还是只开放选中的频道；只在修改服务器时使用。'),
  }, 'guildId', 'channelId'), { timeoutMs: 60_000 }),
  'wecom-notice.read': action('读取企业微信群通知是否已配置和打开；不含 Webhook 地址', 'read', none),
  'wecom-notice.set-enabled': action('打开或关闭企业微信群通知', args => confirmIf(args.enabled), z.strictObject({ enabled: z.boolean() })),
  'wecom-notice.test': action('向已配置的企业微信群发送一条测试消息', 'confirm', z.strictObject({ message: text(1000) })),
  'wecom-notice.clear': action('删除企业微信群通知的配置', 'confirm', none),

  'official-bots.read': action('读取 Cindy 官方机器人（Slack、Telegram、飞书、Discord、企业微信、钉钉、TapTap、X）的连接、账号关联、项目与模型；不含授权链接', 'read', none),
  'official-bots.set-enabled': action('打开或关闭一个 Cindy 官方机器人；首次打开还需要用户自己完成授权', args => confirmIf(args.enabled),
    z.strictObject({ provider: official, enabled: z.boolean() }), { timeoutMs: 60_000 }),
  'official-bots.update': action('修改官方机器人默认使用的项目和上下线提示，对所有官方机器人生效', args =>
    confirmIf(typeof args.defaultProject === 'string'), some({
    defaultProject: text(64).nullable().optional().describe('取 official-bots.read 的 projects[].name；null 为对话，不选项目。'),
    onlineNotice: z.boolean().optional(),
  })),
  'official-bots.set-companion': action('设置官方机器人由哪个伙伴回复', 'change', z.strictObject({
    provider: official.exclude(['taptap']), companionId: text().nullable().describe('伙伴 id；null 为由 Cindy 回复。') })),
  'official-bots.update-project': action('修改官方机器人在某个项目里使用的模型、权限与 Git worktree 方式', args => confirmIf(widens(args.permissionMode)), some({
    project: text(64).describe('取 official-bots.read 的 projects[].name；chat 为对话。'),
    route: route.optional(), permissionMode: permission.optional(),
    worktreeMode: z.enum(['on-demand', 'direct']).optional().describe('on-demand 按需新建 worktree，direct 直接在项目里运行；对话不支持。'),
  }, 'project')),
  'official-bots.slack-receive': action('设置这台电脑是否接收某个 Slack 工作区的消息', args => confirmIf(args.enabled), z.strictObject({
    teamId: text(64), enabled: z.boolean() })),
  'official-bots.use-this-device': action('把当前这台电脑设为处理飞书官方机器人消息的设备', 'confirm',
    z.strictObject({ bindingId: bindingId.optional() })),
  'official-bots.disconnect': action('解除官方机器人与账号的关联', 'confirm', z.strictObject({
    provider: official, bindingId: bindingId.optional().describe('有多个关联时必填；Slack 填 teamId。') })),
  'feishu-groups.read': action('读取飞书官方机器人的群聊与回复方式', 'read', z.strictObject({ appId: text(64).describe('取 official-bots.read 的 applications[].appId。') })),
  'feishu-groups.update': action('修改飞书官方机器人在群里是否要 @ 才回复、是否在话题里回复', args => confirmIf(args.requireMention === false), some({
    appId: text(64), requireMention: z.boolean().optional(), alwaysUseThread: z.boolean().optional(),
    group: z.strictObject({ chatId: text(128), replyIn: z.enum(['origin', 'thread']).nullable().describe('origin 原处，thread 话题；null 跟随总设置。') }).optional(),
  }, 'appId')),

  'privacy.read': action('读取使用统计、自动发送崩溃诊断的开关与发送状态', 'read', none),
  'privacy.set-usage-statistics': action('打开、关闭或恢复默认：发送使用统计', args => confirmIf(args.enabled !== false),
    z.strictObject({ enabled: z.boolean().nullable().describe('null 恢复默认。') })),
  'privacy.set-crash-diagnostics': action('打开、关闭或恢复默认：自动发送崩溃与异常诊断', args => confirmIf(args.enabled !== false),
    z.strictObject({ enabled: z.boolean().nullable().describe('null 恢复默认。') })),
  'privacy.send-snapshot': action('把当前诊断状态发送给 Cindy 团队', 'confirm', none,
    { timeoutMs: 120_000 }),
};
