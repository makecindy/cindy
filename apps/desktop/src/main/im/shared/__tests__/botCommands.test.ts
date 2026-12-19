import { describe, expect, it } from 'vitest';

import en from '../../../../renderer/i18n/locales/en/common.json';
import ja from '../../../../renderer/i18n/locales/ja/common.json';
import ko from '../../../../renderer/i18n/locales/ko/common.json';
import zhCN from '../../../../renderer/i18n/locales/zh-CN/common.json';
import zhTW from '../../../../renderer/i18n/locales/zh-TW/common.json';

import {
  BOT_COMMANDS,
  type BotCommandDefinition,
  buildPersonalBotCommandMenu,
  isBotCommandAvailableOnChannel,
  isCompanionManagedCommand,
  isExitControlCommand,
  OFFICIAL_BOT_COMMANDS,
  buildOfficialBotCommandMenus,
  parsePersonalBotCommand,
  PERSONAL_BOT_COMMAND_LOCALE_POLICY,
  PERSONAL_BOT_COMMANDS,
  tokenizeBotCommand,
} from '../botCommands';

const OFFICIAL_SERVER_COMMANDS = [
  'project',
  'ctr',
  'exctr',
  'workspace',
  'unbind',
  'session',
  'new',
  'stop',
  'model',
  'effort',
  'agent',
  'permission',
  'settings',
  'status',
  'unlink',
  'help',
] as const;

describe('bot command registry', () => {
  it('Telegram /new menu copy says it creates a session/task in every locale', () => {
    expect([
      en.settings.telegramBot.commandMenu.new,
      zhCN.settings.telegramBot.commandMenu.new,
      zhTW.settings.telegramBot.commandMenu.new,
      ja.settings.telegramBot.commandMenu.new,
      ko.settings.telegramBot.commandMenu.new,
    ]).toEqual([
      'Create a new session',
      '创建新任务',
      '建立新任務',
      '新しいタスクを作成',
      '새 작업 만들기',
    ]);
  });

  it('个人 bot 菜单顺序、文案 key 与别名逐字节不变', () => {
    expect(PERSONAL_BOT_COMMAND_LOCALE_POLICY).toBe('desktop-app');
    expect(
      PERSONAL_BOT_COMMANDS.map(({ command, requiresRichCards, aliases }) => [
        command,
        requiresRichCards,
        aliases ?? null,
      ]),
    ).toEqual([
      ['start', false, null],
      ['new', false, null],
      ['help', false, null],
      ['stop', false, null],
      ['session', true, null],
      ['project', true, ['workspace']],
      ['model', true, null],
      ['permission', true, null],
      ['settings', false, null],
      ['ctr', true, null],
      ['exctr', false, ['exitctr']],
    ]);

    expect(buildPersonalBotCommandMenu((key) => `translated:${key}`)).toEqual([
      { command: 'start', description: 'translated:settings.telegramBot.commandMenu.start' },
      { command: 'new', description: 'translated:settings.telegramBot.commandMenu.new' },
      { command: 'help', description: 'translated:settings.telegramBot.commandMenu.help' },
      { command: 'stop', description: 'translated:settings.telegramBot.commandMenu.stop' },
      { command: 'session', description: 'translated:settings.telegramBot.commandMenu.session' },
      { command: 'project', description: 'translated:settings.telegramBot.commandMenu.project' },
      { command: 'model', description: 'translated:settings.telegramBot.commandMenu.model' },
      {
        command: 'permission',
        description: 'translated:settings.telegramBot.commandMenu.permission',
      },
      { command: 'settings', description: 'translated:settings.telegramBot.commandMenu.settings' },
      { command: 'ctr', description: 'translated:settings.telegramBot.commandMenu.ctr' },
      { command: 'exctr', description: 'translated:settings.telegramBot.commandMenu.exctr' },
    ]);
  });

  it('伙伴自有连接的菜单去掉交给伙伴后会被拒的 /project /model /permission', () => {
    expect(
      buildPersonalBotCommandMenu((key) => `translated:${key}`, { surface: 'companion' }).map((e) => e.command),
    ).toEqual(['start', 'new', 'help', 'stop', 'session', 'settings', 'ctr', 'exctr']);
    expect(isCompanionManagedCommand('/model')).toBe(true);
    expect(isCompanionManagedCommand('permission')).toBe(true);
    expect(isCompanionManagedCommand('/new')).toBe(false);
  });

  it('归一化隐藏别名 /exitctr, 同时保留原始拼写与参数', () => {
    expect(parsePersonalBotCommand('/exitctr now')).toMatchObject({
      definition: { command: 'exctr', requiresRichCards: false },
      invocation: '/exitctr',
      args: ['now'],
    });
    expect(parsePersonalBotCommand('/HELP')).toBeNull();
    expect(parsePersonalBotCommand('/unknown')).toBeNull();
  });

  it('官方的 /workspace 拼写在个人 bot 上归一到 /project', () => {
    expect(parsePersonalBotCommand('/workspace')).toMatchObject({
      definition: { command: 'project' },
      invocation: '/workspace',
    });
  });

  it('分词唯一入口: 未登记命令也返回同一份分词结果', () => {
    expect(tokenizeBotCommand('/unknown  a   b')).toEqual({
      definition: null,
      invocation: '/unknown',
      args: ['a', 'b'],
    });
    const known = tokenizeBotCommand('  /model  gpt-5.6  ');
    expect(known.invocation).toBe('/model');
    expect(known.args).toEqual(['gpt-5.6']);
    expect(known.definition?.command).toBe('model');
  });

  it('单侧独有的命令必须写明为什么另一侧没有', () => {
    const undocumented = (BOT_COMMANDS as readonly BotCommandDefinition[])
      .filter(
        (definition) =>
          definition.surfaces.length === 1 && (definition.parityNote ?? '').trim().length === 0,
      )
      .map((definition) => definition.command);
    expect(undocumented).toEqual([]);
  });

  it('每条命令都有菜单文案 key(个人菜单与官方菜单都由 desktop 渲染)', () => {
    const missing = (BOT_COMMANDS as readonly BotCommandDefinition[])
      .filter((definition) => !definition.telegramMenuDescriptionKey)
      .map((definition) => definition.command);
    expect(missing).toEqual([]);
  });

  it('官方菜单: 默认英文 + zh / ja / ko 各一份, 命令集合即官方子集、顺序即表序', () => {
    const calls: Array<[string, string]> = [];
    const menus = buildOfficialBotCommandMenus((key, locale) => {
      calls.push([key, locale]);
      return `${locale}:${key.split('.').pop()}`;
    });
    expect(menus.map((m) => m.languageCode)).toEqual([null, 'zh', 'ja', 'ko']);
    for (const menu of menus) {
      expect(menu.commands.map((c) => c.command)).toEqual(
        OFFICIAL_BOT_COMMANDS.map((definition) => definition.command),
      );
    }
    expect(menus[1].commands.find((c) => c.command === 'effort')?.description).toBe('zh-CN:effort');
    expect(new Set(calls.map(([, locale]) => locale))).toEqual(new Set(['en', 'zh-CN', 'ja', 'ko']));
  });

  it('官方镜像与服务端 TELEGRAM_COMMANDS 一一对应', () => {
    expect([...OFFICIAL_BOT_COMMANDS.map((definition) => definition.command)].sort()).toEqual(
      [...OFFICIAL_SERVER_COMMANDS].sort(),
    );
  });

  it('登记了当前两个 bot 的全部能力缺口', () => {
    const personal = new Set(PERSONAL_BOT_COMMANDS.map((definition) => definition.command));
    const official = new Set(OFFICIAL_BOT_COMMANDS.map((definition) => definition.command));
    expect(BOT_COMMANDS.filter((d) => !personal.has(d.command)).map((d) => d.command)).toEqual([
      'workspace',
      'unbind',
      'effort',
      'agent',
      'status',
      'unlink',
    ]);
    expect(BOT_COMMANDS.filter((d) => !official.has(d.command)).map((d) => d.command)).toEqual([
      'start',
    ]);
  });

  it('渠道能力判据: 富卡命令在纯文本渠道不可用, 登记了降级的除外', () => {
    const permission = PERSONAL_BOT_COMMANDS.find((d) => d.command === 'permission')!;
    const model = PERSONAL_BOT_COMMANDS.find((d) => d.command === 'model')!;
    const help = PERSONAL_BOT_COMMANDS.find((d) => d.command === 'help')!;

    expect(isBotCommandAvailableOnChannel(permission, 'wecom', false)).toBe(true);
    expect(isBotCommandAvailableOnChannel(permission, 'wechat', false)).toBe(false);
    expect(isBotCommandAvailableOnChannel(model, 'wecom', false)).toBe(false);
    expect(isBotCommandAvailableOnChannel(help, 'wechat', false)).toBe(true);
    expect(isBotCommandAvailableOnChannel(model, 'telegram', true)).toBe(true);
  });

  // /exctr 是 /ctr 锁的自助出口: 消息门靠它放行, 判据必须与注册表同一份事实
  // (别名 /exitctr 在表里登记过, 不能另抄一份清单)。tier: unit。
  it('isExitControlCommand 只认 /exctr 与其登记别名, 大小写与历史行为一致', () => {
    expect(isExitControlCommand('/exctr')).toBe(true);
    expect(isExitControlCommand('/exitctr')).toBe(true);
    expect(isExitControlCommand('  /exctr  ')).toBe(true);
    expect(isExitControlCommand('/exctr now')).toBe(true);
    expect(isExitControlCommand('/EXCTR')).toBe(false);
    expect(isExitControlCommand('/ctr')).toBe(false);
    expect(isExitControlCommand('exctr')).toBe(false);
    expect(isExitControlCommand('')).toBe(false);
  });
});
