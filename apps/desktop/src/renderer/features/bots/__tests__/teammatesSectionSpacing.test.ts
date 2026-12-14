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
    expect(source).toContain(`'${ROW_BUTTON_CLASS} outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', SIDEBAR_LIST_ROW_HEIGHT_CLASS)`);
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
    expect(code.match(/<TeammateAvatar\s+\{\.\.\.avatarPropsForBot\(bot, \{[\s\S]*?\}\)\}\s+size="row"\s*\/>/g)).toHaveLength(2);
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
    expect(code).toContain(`<span className="absolute right-2 bottom-2 z-10 flex items-center">{renderNestedToggle(${rowKey})}</span>`);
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
    expect(source).toContain('<div className="flex flex-col gap-0.5">\n            {buddyPartition ? buddyPartition.flat.map');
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

describe('伙伴集菜单在最小窗口内的可达性', () => {
  const buddySetGroupsSource = readFileSync(resolve(__dirname, '..', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const addToGroupSource = readFileSync(resolve(__dirname, '..', 'BotAddToGroupMenu.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const BOUNDED_SUBMENU = 'className="max-h-72 max-w-64 overflow-y-auto"';

  it('添加伙伴子菜单沿用加入群聊子菜单的有界可滚动面板', () => {
    expect(buddySetGroupsSource).toContain(`<DropdownMenuSubContent ${BOUNDED_SUBMENU}>`);
    expect(addToGroupSource).toContain(`<DropdownMenuSubContent ${BOUNDED_SUBMENU}>`);
  });

  it('集头动作图标带可见 Tip,折叠按钮与动作入口的可访问名称都保留集名', () => {
    expect(buddySetGroupsSource).toContain('const actionsLabel = `${set.name}, ${copy.actions}`;');
    expect(buddySetGroupsSource).toMatch(/<Tip text=\{actionsLabel\} side="bottom" ref=\{/);
    expect(buddySetGroupsSource).toContain('aria-label={actionsLabel}');
    expect(buddySetGroupsSource).not.toContain('aria-label={copy.actions}');
    expect(buddySetGroupsSource).toContain('aria-label={`${set.name}, ${collapsed ? copy.expand : copy.collapse}`}');
    expect(buddySetGroupsSource).not.toContain('aria-label={collapsed ? copy.expand : copy.collapse}');
    const mobileSource = readFileSync(resolve(__dirname, '..', '..', '..', '..', '..', '..', 'mobile', 'src', 'session', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
    expect(mobileSource).toContain('accessibilityLabel={`${set.name}, ${collapsed ? copy.expand : copy.collapse}`}');
  });
});

describe('伙伴集菜单的键盘检索文本', () => {
  const buddySetGroupsSource = readFileSync(resolve(__dirname, '..', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
  it('成员菜单项用姓名与来源作 textValue', () => {
    expect(buddySetGroupsSource).toContain("const label = [buddy.name, buddy.device].filter(Boolean).join(' · ');");
    expect(buddySetGroupsSource).toContain('textValue={label}');
    expect(buddySetGroupsSource).toContain('aria-label={label}');
    expect(buddySetGroupsSource).toContain('title={buddy.device}');
  });
});

describe('伙伴集集头的键盘焦点', () => {
  const buddySetGroupsSource = readFileSync(resolve(__dirname, '..', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]';

  it('折叠按钮与动作入口都使用可见的 focus-visible 焦点圈', () => {
    const buttonClasses = [...buddySetGroupsSource.matchAll(/<button\b[\s\S]*?className="([^"]+)"/g)]
      .map((match) => match[1]!);
    expect(buttonClasses).toHaveLength(2);
    for (const className of buttonClasses) expect(className).toContain(FOCUS_RING);
    expect(buddySetGroupsSource).toContain('rounded-lg');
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

describe('伙伴集分组成员行对齐', () => {
  const desktopSource = readFileSync(resolve(__dirname, '..', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const mobileSource = readFileSync(
    resolve(__dirname, '..', '..', '..', '..', '..', '..', 'mobile', 'src', 'session', 'BuddySetGroups.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('桌面与手机都不给分组行叠加左侧缩进', () => {
    expect(desktopSource).not.toContain('className="flex flex-col gap-0.5 pl-2"');
    expect(mobileSource).not.toContain('rows: { paddingLeft: spacing.md }');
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

  it('三处头像位都经 avatarPropsForBot 取 props，折叠条为 strip、两条列表行为 row', () => {
    const avatarSites = code.split('<TeammateAvatar').slice(1);
    expect(avatarSites).toHaveLength(3);
    const sizes = avatarSites.map((site) => {
      const element = site.slice(0, site.indexOf('/>'));
      expect(element.trimStart()).toMatch(/^\{\.\.\.avatarPropsForBot\(/);
      expect(element).not.toContain('<BotAvatar');
      expect(element).not.toContain('<RemoteCompanionAvatar');
      return /size="(row|strip)"/.exec(element)?.[1];
    });
    expect(sizes.filter((size) => size === 'row')).toHaveLength(2);
    expect(sizes.filter((size) => size === 'strip')).toHaveLength(1);
  });

  it('远端与本机两条列表行的头像槽只放带 row 尺寸的 TeammateAvatar', () => {
    const slots = code.split('<span className="relative flex shrink-0">').slice(1);
    expect(slots).toHaveLength(2);
    for (const slot of slots) {
      const element = slot.slice(0, slot.indexOf('/>') + 2);
      expect(element.trimStart()).toMatch(/^<TeammateAvatar\s+\{\.\.\.avatarPropsForBot\(bot, \{[\s\S]*?\}\)\}\s+size="row"\s*\/>$/);
      expect(element).not.toContain('<BotAvatar');
    }
  });
});
