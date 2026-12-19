import { imText } from './imText';
import type { TelegramCommandMenu } from '@cindy/slack-hook-protocol';
import type { SupportedLocale } from '../../../shared/locale';

import type { ImChannelName } from './types';

export const PERSONAL_BOT_COMMAND_LOCALE_POLICY = 'desktop-app' as const;

export type BotCommandSurface = 'personal' | 'official';

export interface BotCommandDefinition {
  command: string;
  surfaces: readonly BotCommandSurface[];
  parityNote?: string;
  telegramMenuDescriptionKey?: `settings.telegramBot.commandMenu.${string}`;
  requiresRichCards: boolean;
  textFallbackChannels?: readonly ImChannelName[];
  aliases?: readonly string[];
}

export const BOT_COMMANDS = [
  {
    command: 'start',
    surfaces: ['personal'],
    parityNote:
      'Telegram 私聊首次交互必发 /start(START 按钮); 官方 bot 的首次交互走服务端 deep-link 绑定流程, 不需要这条命令。',
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.start',
    requiresRichCards: false,
  },
  {
    command: 'new',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.new',
    requiresRichCards: false,
  },
  {
    command: 'help',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.help',
    requiresRichCards: false,
  },
  {
    command: 'stop',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.stop',
    requiresRichCards: false,
  },
  {
    command: 'session',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.session',
    requiresRichCards: true,
  },
  {
    command: 'project',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.project',
    requiresRichCards: true,
    aliases: ['workspace'],
  },
  {
    command: 'model',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.model',
    requiresRichCards: true,
  },
  {
    command: 'permission',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.permission',
    requiresRichCards: true,
    textFallbackChannels: ['wecom'],
  },
  {
    command: 'settings',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.settings',
    requiresRichCards: false,
  },
  {
    command: 'ctr',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.ctr',
    requiresRichCards: true,
  },
  {
    command: 'exctr',
    surfaces: ['personal', 'official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.exctr',
    requiresRichCards: false,
    aliases: ['exitctr'],
  },

  {
    command: 'workspace',
    surfaces: ['official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.workspace',
    parityNote:
      '/project 的同义命令(服务端两条菜单文案逐字相同)。个人 bot 用 aliases 表达同义拼写, 不重复占一个菜单位, 因此不登记为独立命令。',
    requiresRichCards: true,
  },
  {
    command: 'unbind',
    surfaces: ['official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.unbind',
    parityNote: '清除当前 chat 的项目映射。个人 bot 尚未实现 —— 目前只能在桌面设置页解绑。',
    requiresRichCards: false,
  },
  {
    command: 'effort',
    surfaces: ['official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.effort',
    parityNote: '选择思考强度。个人 bot 尚未实现 —— 只能在桌面端改。',
    requiresRichCards: true,
  },
  {
    command: 'agent',
    surfaces: ['official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.agent',
    parityNote: '切换 Agent(Claude Code / Codex / Pi)。个人 bot 尚未实现 —— 只能在桌面端改。',
    requiresRichCards: true,
  },
  {
    command: 'status',
    surfaces: ['official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.status',
    parityNote:
      '查看关联状态。官方 bot 经服务端中继, 链路可断; 个人 bot 由桌面端直连 Bot API, 没有等价的「关联状态」概念 —— 这是有意的产品差异, 不是缺口。',
    requiresRichCards: false,
  },
  {
    command: 'unlink',
    surfaces: ['official'],
    telegramMenuDescriptionKey: 'settings.telegramBot.commandMenu.unlink',
    parityNote:
      '解除 Telegram 关联。个人 bot 的 token 由用户自填, 解绑入口在桌面设置页 —— 有意的产品差异。',
    requiresRichCards: false,
  },
] as const satisfies readonly BotCommandDefinition[];

export type BotCommandName = (typeof BOT_COMMANDS)[number]['command'];

const withSurface = (surface: BotCommandSurface): readonly BotCommandDefinition[] =>
  BOT_COMMANDS.filter((definition) =>
    (definition.surfaces as readonly BotCommandSurface[]).includes(surface),
  );

export const PERSONAL_BOT_COMMANDS = withSurface('personal');

export const OFFICIAL_BOT_COMMANDS = withSurface('official');

const personalCommandByInvocation = new Map<string, BotCommandDefinition>();
for (const definition of PERSONAL_BOT_COMMANDS) {
  personalCommandByInvocation.set(`/${definition.command}`, definition);
  for (const alias of definition.aliases ?? []) {
    personalCommandByInvocation.set(`/${alias}`, definition);
  }
}

export interface TokenizedBotCommand {
  definition: BotCommandDefinition | null;
  invocation: string;
  args: readonly string[];
}

export function tokenizeBotCommand(text: string): TokenizedBotCommand {
  const [invocation, ...args] = text.trim().split(/\s+/);
  return { definition: personalCommandByInvocation.get(invocation) ?? null, invocation, args };
}

/**
 * `/exctr`(含别名 `/exitctr`)—— 退出接管态的自助入口。
 *
 * 消息门在 /ctr 流程进行期间会吞掉该身份的每一条输入, 唯独这一条必须放行:
 * 流程里的选择卡被收口或中途出错之后, 它就是用户唯一能把自己带回正常对话的
 * 命令(#13839)。判据走同一张注册表, 不另抄一份别名清单 —— 别名改了这里跟着改。
 */
export function isExitControlCommand(text: string): boolean {
  return tokenizeBotCommand(text).definition?.command === 'exctr';
}

export interface ParsedPersonalBotCommand {
  definition: BotCommandDefinition;
  invocation: string;
  args: readonly string[];
}

export function parsePersonalBotCommand(text: string): ParsedPersonalBotCommand | null {
  const { definition, invocation, args } = tokenizeBotCommand(text);
  return definition ? { definition, invocation, args } : null;
}

export function isBotCommandAvailableOnChannel(
  definition: Pick<BotCommandDefinition, 'requiresRichCards' | 'textFallbackChannels'>,
  channel: ImChannelName,
  channelSupportsRichCards: boolean,
): boolean {
  if (!definition.requiresRichCards || channelSupportsRichCards) return true;
  return (definition.textFallbackChannels ?? []).includes(channel);
}

export const OFFICIAL_BOT_COMMAND_MENU_LOCALES: ReadonlyArray<{
  languageCode: string | null;
  locale: SupportedLocale;
}> = [
  { languageCode: null, locale: 'en' },
  { languageCode: 'zh', locale: 'zh-CN' },
  { languageCode: 'ja', locale: 'ja' },
  { languageCode: 'ko', locale: 'ko' },
];

export function buildOfficialBotCommandMenus(
  translate: (
    key: NonNullable<BotCommandDefinition['telegramMenuDescriptionKey']>,
    locale: SupportedLocale,
  ) => string,
): TelegramCommandMenu[] {
  return OFFICIAL_BOT_COMMAND_MENU_LOCALES.map(({ languageCode, locale }) => ({
    languageCode,
    commands: OFFICIAL_BOT_COMMANDS.map(({ command, telegramMenuDescriptionKey }) => ({
      command,
      description: translate(telegramMenuDescriptionKey!, locale),
    })),
  }));
}

const COMPANION_MANAGED_COMMANDS: ReadonlySet<string> = new Set(['project', 'model', 'permission']);

export function companionManagedCommandFallback(): string {
  return imText('imBot.text.shared.slash.companionManaged');
}

export function isCompanionManagedCommand(cmd: string): boolean {
  return COMPANION_MANAGED_COMMANDS.has(cmd.replace(/^\//, '').toLowerCase());
}

export function buildPersonalBotCommandMenu(
  translate: (key: NonNullable<BotCommandDefinition['telegramMenuDescriptionKey']>) => string,
  options: { surface?: 'personal' | 'companion' } = {},
): ReadonlyArray<{ command: string; description: string }> {
  const definitions =
    options.surface === 'companion'
      ? PERSONAL_BOT_COMMANDS.filter((definition) => !isCompanionManagedCommand(definition.command))
      : PERSONAL_BOT_COMMANDS;
  return definitions.map(({ command, telegramMenuDescriptionKey }) => ({
    command,
    description: translate(telegramMenuDescriptionKey!),
  }));
}
