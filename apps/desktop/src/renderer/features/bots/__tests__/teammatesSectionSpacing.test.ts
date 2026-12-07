/**
 * 伙伴列表行的**数值基线**。
 *
 * 为什么要有这么一份写死数字的静态扫描:这一行的左右间距已经被反复打回过
 * (行尾挂过齿轮 → 齿轮下线 → `pr-2` 占位残留 → 右边比左边窄一截)。截图目检
 * 抓不住 2px,jsdom 也量不出 Tailwind 类的真实像素,唯一能"再漂移就直接红"的
 * 办法就是把定稿数值本身钉在测试里。
 *
 * 数值来自定稿原型 `Cindy-伙伴原型/styles.css` 的行布局:
 *
 *   .row       { display:flex; align-items:center; border-radius:12px }   → rounded-lg(2026-11-06 随任务行改 8px),行容器**不带**内边距
 *   .row-open  { flex:1; padding:8px 10px; gap:10px }                     → px-2.5 gap-2.5(左右对称;
 *                                                                           行高见 2026-11-06)
 *   .row-l1    { display:flex; align-items:baseline; gap:8px }            → gap-2
 *   .row-l2    { display:flex; align-items:center; gap:8px; margin-top:2px } → gap-2 + 外层 flex-col gap-0.5
 *   .row-meta  { min-width:40px; align-items:flex-end }                   → min-w-10 items-end
 *   .row-name  { font-size:14px }                                        → text-14
 *   .row-time  { font-size:11px; flex:none }                             → text-11 shrink-0
 *   .row-prev  { font-size:12.5px }                                      → text-12(仓库字号阶梯里最近的一档)
 *   .badge     { min-width:16px; height:16px; padding:0 4px; radius:9999 } → h-4 min-w-4 px-1 rounded-full
 *   列表头像  { 44px }                                                   → BotAvatar size="row"
 *   .side-list { padding:0 12px 12px }                                    → 容器 pl-3(伙伴段并入任务侧栏后,
 *                                                                           右侧由侧栏滚动区统一留白)
 *
 * 未读角标依用户的侧栏细化反馈收小，数字采用等宽，预览不再随未读加粗。
 * 2026-10-13 伙伴从整栏切换改为任务侧栏里的「伙伴」段(TeammatesSection):行几何不变,
 * 段头改与置顶 / 全部任务段头同款。
 * 2026-10-29 头像几何按 DESIGN.md「Mobile task home teammate section」统一为
 * 列表 44px；2026-11-04 收起沿用 36px 头像、40px 点击区与 4px 间距。
 * 2026-11-06 用户要求展开后的伙伴行与任务列表模式的一条任务同高:两边共用
 * SIDEBAR_LIST_ROW_HEIGHT_CLASS(默认约 59px,随界面字号缩放),头像与文字垂直居中;
 * 头像外层用 flex,不再落在文字基线上把行撑到 66px。随后选中样式(SIDEBAR_LIST_ROW_ACTIVE_CLASS)
 * 与行间 2px 也统一为任务行的值,取代 10-29 的淡色选中。
 * 行高由共用常量固定,py-2 仍保留:时间列 self-start 靠它落在名称同一行(否则时间高于名称约 8px)。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(__dirname, '..', 'TeammatesSection.tsx'), 'utf8').replace(
  /\r\n/g,
  '\n',
);

/** 去掉注释后的代码。注释里可以复盘历史(「以前这里有 pr-2」),JSX 里不能再有。 */
const code = source
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

/** 可点行本体(头像 + 两行文字)的类名串。 */
const ROW_BUTTON_CLASS =
  'flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-left';
const ROW_CONTAINER_CLASS = 'group relative flex w-full items-center rounded-lg transition-colors';

describe('伙伴行的间距基线', () => {
  it('行容器不带内边距,也不再给行尾留占位列', () => {
    // 容器只负责选中态背景与圆角;任何 padding / gap 落在这里都会变成
    // 「左边 12+x、右边 x」的不对称。
    expect(source).toContain(`'${ROW_CONTAINER_CLASS}',`);
    // 伙伴行容器不为行尾操作按钮预留 padding；其它控件可以按自身需要使用 pr-*。
    expect(ROW_CONTAINER_CLASS).not.toMatch(/\bp[rxe]-/);
    expect(code).not.toMatch(/<span className="flex shrink-0 items-center gap-1/);
  });

  it('唯一的可点区域用对称的 10px 左右内边距,行高与任务列表模式的一条任务相同', () => {
    expect(source).toContain(ROW_BUTTON_CLASS);
    // px-2.5 = 10px 两侧。出现 px-3 / pl-* / pr-* 都意味着又不对称了。
    expect(ROW_BUTTON_CLASS).toContain('px-2.5');
    expect(source).toContain(`'${ROW_BUTTON_CLASS} outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', SIDEBAR_LIST_ROW_HEIGHT_CLASS)`);
    expect(ROW_BUTTON_CLASS).not.toMatch(/\bp[lrxse]-(?!2\.5)/);
  });

  it('头像与正文之间 10px', () => {
    expect(ROW_BUTTON_CLASS).toContain('gap-2.5');
    expect(source).toContain('<span className="relative flex shrink-0"><BotAvatar bot={bot} size="row" /></span>');
    expect(code).not.toContain('<span className="relative shrink-0"><BotAvatar');
  });

  it('两行之间 2px,行内元素之间 8px', () => {
    expect(source).toContain('<span className="flex min-w-0 flex-1 flex-col gap-0.5">');
    expect(source).toContain('<span className="flex items-baseline gap-2">');
    expect(source).toContain('<span className="flex min-w-0 items-center gap-2">');
  });

  it('五要素的字号与固定尺寸不漂', () => {
    // 名字 14px / 时间 11px / 预览 12px。
    expect(source).toContain("'min-w-0 flex-1 truncate text-14 leading-5',");
    expect(source).toContain("cn('min-h-4 text-11 tabular-nums', mutedClass)");
    expect(source).toContain("'min-w-0 flex-1 truncate text-12 leading-4',");
    // 未读由行尾状态点表达，时间列占位仍与 main 一致。
    expect(source).toContain('<BotAvatar bot={bot} size="row" />');
  });

  it('时间保留 main 的右列布局，较长的相对时间不折行', () => {
    const start = source.indexOf(
      '<span className="flex min-w-10 shrink-0 self-stretch flex-col items-end justify-between whitespace-nowrap py-0.5">',
    );
    const metaColumn = source.slice(start, source.indexOf('</button>', start));
    expect(metaColumn).toContain('flex min-h-4 items-center justify-end');
    const subtitle = source.slice(source.indexOf('{showRunning ? <TeammateRunningPreview>{subtitleText}'), start);
    expect(subtitle).toContain('<TeammateRowStatus status={status} />');
    expect(metaColumn).toContain("cn('min-h-4 text-11 tabular-nums', mutedClass)");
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
    // 空态只留创建入口，外层间距固定，不恢复大卡片。
    expect(source).toContain(
      '<div className="px-3 py-3">',
    );
    expect(source).toContain("<BotCreateMenu label={t('bots.add')} />");
    expect(source).toContain(
      'mb-1 flex items-center gap-2 px-2.5 text-10 font-medium text-[var(--sidebar-list-muted)]',
    );
    // 列表容器:左 12px 与 `.side-list` 一致;不再自带滚动,随任务侧栏一起滚。
    expect(source).toContain('<div className="flex flex-col pt-1 pr-0 pl-3">');
    // 行间距与任务列表一致(2px)。
    expect(source).toContain('<div className="flex flex-col gap-0.5">\n            {displayedChats.map');
    expect(code).not.toContain('overflow-y-auto');
  });

  it('段头与置顶 / 全部任务段头同款,收起后的头像行与行内正文左缘对齐', () => {
    // 段头:高 24,左 24 / 右 12,与 PinnedSection 段头一致。
    expect(source).toContain(
      '<div className="group/sidebar-header flex h-6 items-center justify-between pr-3 pl-6">',
    );
    // 头像行的挂载、容量与 +N 由 teammatesSection.test.tsx 经过真实组件验证，
    // 换行与对齐由 teammates-section 单页场景验证，不再匹配旧 JSX 字面量。
    // 段头动作是 20px 图标钮,与其它段头动作同尺寸。
    expect(source).toContain('<BotCreateMenu variant="header" />');
    // 加入群聊收进「+」菜单的「输入邀请链接…」(#6013),段头不再有单独的加群按钮。
    expect(source).not.toContain('ChatJoinButton');
  });
});

/**
 * 「添加伙伴」子菜单的高度上限:跨文件几何契约(DESIGN.md §8 主窗口最小 800×600)。
 * 失效后果:成员上限 200 的子菜单不限高时,面板超过 600px 窗口高度,末尾伙伴
 * 既看不见也滚不到;必须与加入群聊子菜单保持同一有界可滚动面板。jsdom 量不出
 * Tailwind max-h 的真实像素,因此把这条契约钉在 guard tier(本文件已在
 * scripts/test-workspaces.config.mjs 的 guard allowlist 中,由 pnpm test:guard 跑)。
 * 评审依据:PR #11701 的 P2「为添加伙伴子菜单设置可滚动的高度上限」。
 */
describe('伙伴集菜单在最小窗口内的可达性', () => {
  const buddySetGroupsSource = readFileSync(resolve(__dirname, '..', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const addToGroupSource = readFileSync(resolve(__dirname, '..', 'BotAddToGroupMenu.tsx'), 'utf8').replace(/\r\n/g, '\n');
  const BOUNDED_SUBMENU = 'className="max-h-72 max-w-64 overflow-y-auto"';

  it('添加伙伴子菜单沿用加入群聊子菜单的有界可滚动面板', () => {
    expect(buddySetGroupsSource).toContain(`<DropdownMenuSubContent ${BOUNDED_SUBMENU}>`);
    expect(addToGroupSource).toContain(`<DropdownMenuSubContent ${BOUNDED_SUBMENU}>`);
  });

  // §2 checkpoint, family B (DESIGN.md §14.6): every control scoped to a named
  // set must carry the set name in its accessible name, and icon-only controls
  // also need a visible Tip. Failure consequence: with several sets, every pencil
  // is announced as the same "Buddy set actions", so a screen-reader user cannot
  // tell which set the action menu will rename or delete — the same ambiguity the
  // fold button had before the last round. jsdom cannot measure an accessible name
  // through Radix's Tip/DropdownMenuTrigger, so this cross-file contract stays in
  // guard tier (this file is in scripts/test-workspaces.config.mjs's allowlist).
  it('集头动作图标带可见 Tip,折叠按钮与动作入口的可访问名称都保留集名', () => {
    expect(buddySetGroupsSource).toContain('const actionsLabel = `${set.name}, ${copy.actions}`;');
    expect(buddySetGroupsSource).toMatch(/<Tip text=\{actionsLabel\} side="bottom" ref=\{/);
    expect(buddySetGroupsSource).toContain('aria-label={actionsLabel}');
    expect(buddySetGroupsSource).not.toContain('aria-label={copy.actions}');
    expect(buddySetGroupsSource).toContain('aria-label={`${set.name}, ${collapsed ? copy.expand : copy.collapse}`}');
    expect(buddySetGroupsSource).not.toContain('aria-label={collapsed ? copy.expand : copy.collapse}');
    // Symmetric half on mobile: the section header must name its set too.
    const mobileSource = readFileSync(resolve(__dirname, '..', '..', '..', '..', '..', '..', 'mobile', 'src', 'session', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
    expect(mobileSource).toContain('accessibilityLabel={`${set.name}, ${collapsed ? copy.expand : copy.collapse}`}');
  });
});

// DESIGN.md §14.6 键盘可达性:Radix 的 typeahead 用菜单项文本匹配。失效后果:
// 同名设备级伙伴的电脑名若不进入 textValue / aria-label,键盘与读屏用户仍无法
// 区分两条同名成员。textValue 把检索文本与装饰内容解耦,并显示消歧来源。
describe('伙伴集菜单的键盘检索文本', () => {
  const buddySetGroupsSource = readFileSync(resolve(__dirname, '..', 'BuddySetGroups.tsx'), 'utf8').replace(/\r\n/g, '\n');
  it('成员菜单项用姓名与来源作 textValue', () => {
    expect(buddySetGroupsSource).toContain("const label = [buddy.name, buddy.device].filter(Boolean).join(' · ');");
    expect(buddySetGroupsSource).toContain('textValue={label}');
    expect(buddySetGroupsSource).toContain('aria-label={label}');
    expect(buddySetGroupsSource).toContain('title={buddy.device}');
  });
});

/**
 * 测试价值(集头键盘焦点可见性 guard)
 * - 生产入口与可观察结果:BuddySetGroups 的两个原生集头按钮在 Tab 聚焦时显示
 *   `--focus-ring` 焦点圈,键盘用户能辨认即将折叠/操作哪个伙伴集。
 * - Bug／规则依据:PR #11701 的 P2 review thread r4766204664;DESIGN.md §14.2
 *   「Controls use ... focus-visible ring」;globals.css 用 !important 禁用 outline。
 * - 现有覆盖缺口:invisibleFocus guard 只拦截写错的 outline,不能发现完全没写焦点圈的按钮;
 *   jsdom 也无法量出 Tailwind `focus-visible` 的 box-shadow,因此保留为 guard tier 静态契约。
 * - 最小失败输入:集头任一原生 `<button>` 的 className 不含焦点圈;失效后果是键盘焦点不可见。
 * - tier:guard,本文件已在 scripts/test-workspaces.config.mjs 的 guard allowlist。
 * - 实测耗时:沿用本文件既有静态 guard,不另开文件。
 */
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

// DESIGN.md §8: set headers may have their own treatment, but grouped chat /
// session rows keep the pinned row margin. Extra child-row padding shifts the
// avatar and text relative to flat rows on both clients.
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
