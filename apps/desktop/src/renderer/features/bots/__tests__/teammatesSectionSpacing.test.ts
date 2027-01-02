import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(__dirname, '..', 'TeammatesSection.tsx'), 'utf8').replace(
  /\r\n/g,
  '\n',
);

const code = source
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

const ROW_BUTTON_CLASS =
  'flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left';
const ROW_CONTAINER_CLASS = 'group relative flex w-full min-w-0 items-center rounded-lg transition-colors';
const ROW_CONTENT_GRID = 'grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5';
const ROW_TIMESTAMP_CLASS = 'min-h-4 justify-self-end whitespace-nowrap text-right text-11 tabular-nums';

describe('伙伴行的间距基线', () => {
  it('行容器不带内边距,也不再给行尾留占位列', () => {
    expect(source).toContain(`'${ROW_CONTAINER_CLASS}',`);
    expect(ROW_CONTAINER_CLASS).not.toMatch(/\bp[rxe]-/);
    expect(code).not.toMatch(/<span className="flex shrink-0 items-center gap-1/);
  });

  it('唯一的可点区域用对称的 10px 左右内边距,行高与任务列表模式的一条任务相同', () => {
    expect(source).toContain(ROW_BUTTON_CLASS);
    expect(ROW_BUTTON_CLASS).toContain('px-2.5');
    expect(source).toContain(`'${ROW_BUTTON_CLASS} outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', compact ? COMPACT_TEAMMATE_ROW_CLASS : SIDEBAR_LIST_ROW_HEIGHT_CLASS)`);
    expect(ROW_BUTTON_CLASS).not.toMatch(/\bp[lrxse]-(?!2\.5)/);
  });

  it('头像与正文之间 10px', () => {
    expect(ROW_BUTTON_CLASS).toContain('gap-2.5');
    expect(code.match(/<span className="relative flex shrink-0">\s*<TeammateAvatar\b/g)).toHaveLength(2);
    expect(code).not.toContain('<span className="relative shrink-0"><BotAvatar');
    expect(code).not.toContain('<span className="relative shrink-0"><TeammateAvatar');
  });

  it('两行之间 2px,行内元素之间 8px', () => {
    expect(code.split(`<span className="${ROW_CONTENT_GRID}">`)).toHaveLength(3);
    expect(code.split('<span className="flex min-w-0 items-baseline gap-2">')).toHaveLength(3);
  });

  it('五要素的字号与固定尺寸不漂', () => {
    expect(source).toContain("'min-w-0 flex-1 truncate text-14 leading-5',");
    expect(source).toContain("'min-w-0 truncate text-12 leading-4',");
    expect(code.match(/<TeammateAvatar\s+\{\.\.\.avatarPropsForBot\(bot, \{[\s\S]*?\}\)\}\s+size=\{compact \? 'strip' : 'row'\}\s*\/>/g)).toHaveLength(2);
    expect(source).toContain('<BotAvatar');
    expect(source).toMatch(/<RemoteCompanionAvatar\n\s+deviceId=\{deviceId\}/);
  });

  it.each([
    ['remote', 'remoteMutedClass', 'remoteKey'],
    ['local', 'mutedClass', 'localRowKey'],
  ])('%s 行时间靠右不折行，折叠按钮只在第二行预留空间', (kind, mutedClass, rowKey) => {
    const timestamp = `<span data-teammate-timestamp className={cn('${ROW_TIMESTAMP_CLASS}', ${mutedClass})}>`;
    expect(code).toContain(timestamp);
    const secondLine = code.slice(code.indexOf(timestamp), code.indexOf('</button>', code.indexOf(timestamp)));
    expect(secondLine).toContain(`'flex min-h-4 items-center justify-end gap-1', ${kind}HasNested && 'pr-5'`);
    expect(secondLine).toContain('<TeammateRowStatus');
    expect(code).toContain(`<span className={cn('absolute right-2 z-10 flex items-center', compact ? 'bottom-1' : 'bottom-2')}>{renderNestedToggle(${rowKey})}</span>`);
  });

  it('管理菜单不再占据消息行宽度', () => {
    expect(source).not.toContain('<MoreHorizontal');
    expect(source).toContain('onContextMenu={(event) => {');
    expect(source).toContain(
      'className="pointer-events-none fixed h-0 w-0"',
    );
  });

  it('归档行与小节头保持间距，空态复用紧凑创建入口', () => {
    expect(source).toContain(
      'group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
    );
    expect(source).toContain(
      '<div className="px-3 py-3">',
    );
    expect(source).toContain("<BotCreateMenu label={t('bots.add')} />");
    expect(source).toContain(
      'mb-1 flex items-center gap-2 px-2.5 text-10 font-medium text-[var(--sidebar-list-muted)]',
    );
    expect(source).toContain('<div className="flex flex-col pt-1 pr-0 pl-3">');
    expect(source).toContain('<div className="flex flex-col gap-0.5">\n            {displayedChats.map');
    expect(code).not.toContain('overflow-y-auto');
  });

  it('段头与置顶 / 全部任务段头同款,收起后的头像行与行内正文左缘对齐', () => {
    expect(source).toContain(
      '<div className="group/sidebar-header flex h-6 items-center justify-between pr-3 pl-6">',
    );
    expect(source).toContain('<BotCreateMenu variant="header" />');
    expect(source).not.toContain('ChatJoinButton');
  });
});

describe('群聊与伙伴行同一套几何', () => {
  const groupRow = readFileSync(
    resolve(__dirname, '..', 'BotGroupSidebarRow.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('群行沿用对称的 10px 内边距、任务行高度、44px 头像位、14/12/11 字号', () => {
    expect(groupRow).toContain('gap-2.5 rounded-lg px-2.5 py-2 text-left');
    expect(groupRow).toContain('SIDEBAR_LIST_ROW_HEIGHT_CLASS,');
    expect(groupRow).toContain('<span className="pointer-events-none relative flex shrink-0"><BotGroupSidebarAvatar');
    expect(groupRow).toContain('<span className="pointer-events-none relative flex min-w-0 flex-1 flex-col gap-0.5">');
    expect(groupRow).toContain('min-w-0 truncate text-14 leading-5');
    expect(groupRow).toContain("'min-w-0 flex-1 truncate text-12 leading-4'");
    expect(groupRow).toContain("'ml-auto min-w-10 shrink-0 whitespace-nowrap text-right text-11 leading-4 tabular-nums'");
  });
});

describe('折叠头像条与列表行同一套头像契约', () => {
  const stripBlock = () => {
    const start = code.indexOf('<div ref={setAvatarRowElement}');
    const end = code.indexOf('<BotIconStripActiveTasks', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return code.slice(start, end);
  };

  it('折叠头像条经 TeammateAvatar 渲染，头像 props 来自 avatarPropsForBot，尺寸为 strip', () => {
    const strip = stripBlock();
    expect(strip).toMatch(
      /<TeammateAvatar\n\s+\{\.\.\.avatarPropsForBot\(stripBot, \{[\s\S]*?\}\)\}\n\s+size="strip"\n\s+\/>/,
    );
  });

  it('折叠头像条不直接渲染 BotAvatar 或 RemoteCompanionAvatar，也不自行拼头像 props', () => {
    const strip = stripBlock();
    expect(strip).toContain('<TeammateAvatar');
    expect(strip).not.toContain('<BotAvatar');
    expect(strip).not.toContain('<RemoteCompanionAvatar');
    expect(strip).not.toMatch(/\b(deviceId|sessionId|ownerId|ownerKey|activity|avatarColor)=/);
  });

  it('三处头像位都经 avatarPropsForBot 取 props，折叠条为 strip、两条列表行按密度切换', () => {
    const avatarSites = code.split('<TeammateAvatar').slice(1);
    expect(avatarSites).toHaveLength(3);
    const sizes = avatarSites.map((site) => {
      const element = site.slice(0, site.indexOf('/>'));
      expect(element.trimStart()).toMatch(/^\{\.\.\.avatarPropsForBot\(/);
      expect(element).not.toContain('<BotAvatar');
      expect(element).not.toContain('<RemoteCompanionAvatar');
      return element.match(/size=(.*)/)?.[1];
    });
    expect(sizes.filter((size) => size === "{compact ? 'strip' : 'row'}")).toHaveLength(2);
    expect(sizes.filter((size) => size === '"strip"')).toHaveLength(1);
  });

  it('远端与本机两条列表行的头像槽只放按密度切换尺寸的 TeammateAvatar', () => {
    const slots = code.split('<span className="relative flex shrink-0">').slice(1);
    expect(slots).toHaveLength(2);
    for (const slot of slots) {
      const element = slot.slice(0, slot.indexOf('/>') + 2);
      expect(element.trimStart()).toMatch(/^<TeammateAvatar\s+\{\.\.\.avatarPropsForBot\(bot, \{[\s\S]*?\}\)\}\s+size=\{compact \? 'strip' : 'row'\}\s*\/>$/);
      expect(element).not.toContain('<BotAvatar');
    }
  });
});

describe('折叠态嵌套任务不增加伙伴行间距', () => {
  const nestedTasksSource = readFileSync(
    resolve(__dirname, '..', 'BotSidebarNestedTasks.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('SectionCollapse 的 clip 层不带上下内边距，避免 0fr 折叠态残留空白', () => {
    const collapseTags = nestedTasksSource.match(/<SectionCollapse\b[^>]*>/g) ?? [];
    expect(collapseTags.length).toBeGreaterThanOrEqual(2);
    for (const tag of collapseTags) {
      expect(tag).not.toContain('innerClassName=');
    }
    expect(nestedTasksSource).toContain('data-testid="bot-nested-tasks" className="flex flex-col gap-0.5 pt-1 pb-1"');
  });

  it('伙伴主行与嵌套任务共处同一容器，不在外层 gap-0.5 列表里多占一条空槽', () => {
    expect(code).not.toMatch(/<Fragment\b/);
    expect(code).toContain('<div key="cindy-devices" className="min-w-0">');
    expect(code).toContain('<div key={remoteKey} className="min-w-0">');
    expect(code).toContain('<div key={bot.id} className="min-w-0">');
  });
});
