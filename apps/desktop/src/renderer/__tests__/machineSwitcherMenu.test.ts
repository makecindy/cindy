import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (...seg: string[]) => readFileSync(resolve(__dirname, '..', ...seg), 'utf8');

const sidebarUpperSource = read('features', 'cc-agent', 'CCAgentSidebarUpper.tsx');
const topNavSource = read('components', 'sidebar', 'SidebarTopNav.tsx');
const projectsSectionSource = read(
  'features',
  'cc-agent',
  'sidebar',
  'sections',
  'ProjectsSection.tsx',
);
const menuSource = read('features', 'cc-agent', 'sidebar', 'MachineSwitcherMenu.tsx');

describe('远程机器切换入口并入 SidebarTopNav(置顶段上方,固定不滚动)', () => {
  it('CCAgentSidebarUpper 不再渲染旧整行 MachineSwitcher', () => {
    expect(sidebarUpperSource).not.toMatch(/<MachineSwitcher\s*\/>/);
    expect(sidebarUpperSource).toContain('MainListScopeHeader');
  });

  it('深链回落「所有」走 Transient(不落盘),不冲掉用户持久化的机器多选集', () => {
    const focusSource = read('features', 'cc-agent', 'hooks', 'useSidebarProjectFocus.ts');
    expect(sidebarUpperSource).toContain('useSidebarProjectFocus(');
    expect(focusSource).toContain('setSelectedMachineIdTransient(MACHINE_ALL)');
    expect(sidebarUpperSource).not.toContain('setSelectedMachineId(MACHINE_ALL)');
    expect(focusSource).not.toContain('setSelectedMachineId(MACHINE_ALL)');
  });

  it('SidebarTopNav 不再渲染 MachineSwitcherMenu(2026-08-13 并入段头标题)', () => {
    expect(topNavSource).not.toContain("from '@/features/cc-agent/sidebar/MachineSwitcherMenu'");
    expect(topNavSource).not.toContain('<MachineSwitcherMenu />');
    expect(topNavSource).toContain('<SidebarInlineSearch');
  });

  it('顶部导航分两段：新建固定，搜索在任务列表滚动区吸顶', () => {
    const featureContextSource = read('features', 'feature-context.tsx');
    const sidebarShellSource = read('components', 'sidebar', 'Sidebar.tsx');

    expect(topNavSource).toContain(
      "export type SidebarTopNavSection = 'all' | 'pinned' | 'scrollable'",
    );
    expect(topNavSource).toContain("const showPinned = section !== 'scrollable'");
    expect(topNavSource).toContain("const showScrollable = section !== 'pinned'");

    expect(sidebarShellSource).toContain(
      "<SidebarTopNav section={ownsTopNavScrollableRows ? 'pinned' : 'all'} />",
    );
    expect(sidebarShellSource).toContain('useOwnsTopNavScrollableRows()');
    expect(sidebarShellSource).not.toMatch(/^import .*from 'react-router-dom'/m);

    expect(sidebarUpperSource).toContain('useOwnTopNavScrollableRows(true)');
    expect(sidebarUpperSource).toContain('<SidebarRailNavigation');
    expect(sidebarShellSource).toContain(
      '!ownsTopNavScrollableRows && <SidebarTopNav section="rail" />',
    );
    expect(sidebarUpperSource).toContain('<SidebarTopNav section="scrollable" />');
    const scrollRefIdx = sidebarUpperSource.indexOf('ref={sidebarScrollRef}');
    const scrollableRowsIdx = sidebarUpperSource.indexOf('<SidebarTopNav section="scrollable" />');
    expect(scrollRefIdx).toBeGreaterThanOrEqual(0);
    expect(scrollableRowsIdx).toBeGreaterThan(scrollRefIdx);
    expect(topNavSource).toContain("if (section === 'scrollable')");
    expect(sidebarUpperSource).toContain('lastListScrollTopRef.current = el.scrollTop');
    expect(sidebarUpperSource).toContain(
      'sidebarScrollRef.current?.scrollTo({ top: lastListScrollTopRef.current })',
    );
    expect(sidebarUpperSource).toContain('search.statusFilter');
    expect(sidebarUpperSource).toContain('searchProjectKey');
    expect(sidebarUpperSource).toContain('onContextMenu={(event) => event.stopPropagation()}');
    expect(sidebarUpperSource).toContain('{searchActive ? (');
    expect(sidebarUpperSource).toContain(
      '<div hidden={searchActive} className="flex flex-col gap-2">',
    );
    expect(sidebarUpperSource).toContain('freezeListScrollOnOpenRef.current = true');
    expect(sidebarUpperSource).toContain('const restoreListScroll = useStableCallback');
    expect(sidebarUpperSource).toContain('const restoreListScrollAfterPointer = useStableCallback');
    expect(sidebarUpperSource).toContain('restoreListScrollAfterPointer()');
    expect(sidebarUpperSource).toContain(
      "window.addEventListener('pointerup', onPointerEnd, true)",
    );
    expect(sidebarUpperSource).toContain("document.addEventListener('focusin', onFocusIn)");
    const inlineSearchSource = read('features', 'cc-agent', 'sidebar', 'SidebarInlineSearch.tsx');
    expect(inlineSearchSource).toContain('inputRef.current?.focus({ preventScroll: true })');
    expect(sidebarUpperSource).not.toContain('absolute inset-0 z-page-float');
    expect(sidebarUpperSource).not.toContain(
      "search.trimmed && 'sticky top-0 z-page-overlay bg-[var(--cmd-palette-bg)]'",
    );

    expect(featureContextSource).toContain('export function useOwnTopNavScrollableRows');
    expect(featureContextSource).toContain('export function useOwnsTopNavScrollableRows');
  });

  it('插件主视图与内置入口按保存顺序排列，「更多」收尾', () => {
    expect(topNavSource).toContain('<GhostMainViewNavEntry item={app} variant="row" />');
    const scrollRowsIdx = topNavSource.indexOf('{orderedNavigationRows}');
    const scrollMoreIdx = topNavSource.indexOf('{customizeRow}', scrollRowsIdx);
    expect(scrollRowsIdx).toBeGreaterThanOrEqual(0);
    expect(scrollMoreIdx).toBeGreaterThan(scrollRowsIdx);

    const persistentRowsIdx = topNavSource.lastIndexOf('orderedNavigationRows');
    const persistentMoreIdx = topNavSource.indexOf('!customizing && customizeRow', persistentRowsIdx);
    expect(persistentMoreIdx).toBeGreaterThan(persistentRowsIdx);

    const railStart = topNavSource.indexOf('export function SidebarRailNavigation');
    const railTilesIdx = topNavSource.indexOf('variant="rail" />', railStart);
    const railMoreIdx = topNavSource.indexOf('<SidebarNavigationMoreMenu', railTilesIdx);
    expect(railStart).toBeGreaterThanOrEqual(0);
    expect(railTilesIdx).toBeGreaterThan(railStart);
    expect(railMoreIdx).toBeGreaterThan(railTilesIdx);
  });

  it('滚动后顶部渐隐,未滚动时不加 mask(避免裁掉首行 hover 胶囊 / 焦点环)', () => {
    expect(sidebarUpperSource).toContain('const [topFade, setTopFade] = useState(false)');
    expect(sidebarUpperSource).toContain('const next = el.scrollTop > 1;');
    expect(sidebarUpperSource).toContain('...(topFade');
    expect(sidebarUpperSource).toContain(
      "maskImage: 'linear-gradient(to bottom, transparent 0, black 24px)'",
    );
    expect(sidebarUpperSource).toContain("maskPosition: '0 var(--sidebar-scroll-fade-start, 0px)'");
    expect(sidebarUpperSource).toContain("typeof ResizeObserver !== 'undefined'");
  });

  it('显示与任务信息选项带图标,显示模式与置顶段菜单同字形', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    const pinnedSectionSource = read(
      'features',
      'cc-agent',
      'sidebar',
      'sections',
      'PinnedSection.tsx',
    );

    expect(filterSource).toContain("labelKey: 'ccAgent.sidebar.viewStyleList', Icon: AlignJustify");
    expect(filterSource).toContain(
      "labelKey: 'ccAgent.sidebar.viewStyleListWide', Icon: LayoutList",
    );
    expect(pinnedSectionSource).toContain(
      "labelKey: 'ccAgent.sidebar.viewStyleList', Icon: AlignJustify",
    );
    expect(pinnedSectionSource).toContain(
      "labelKey: 'ccAgent.sidebar.viewStyleListWide', Icon: LayoutList",
    );

    expect(filterSource).toContain("labelKey: 'ccAgent.sidebar.taskInfo.time', Icon: Clock");
    expect(filterSource).toContain("labelKey: 'ccAgent.sidebar.taskInfo.pr', Icon: GitPullRequest");
    expect(filterSource).toContain("labelKey: 'ccAgent.sidebar.taskInfo.worktree', Icon: Folders");
    expect(filterSource).toContain("labelKey: 'ccAgent.sidebar.taskInfo.tokens', Icon: Coins");
    expect(filterSource).toContain("labelKey: 'ccAgent.sidebar.taskInfo.cost', Icon: Wallet");
    expect(filterSource).not.toMatch(/taskInfo\.time', Icon: Timer/);

    expect(filterSource).toContain('Icon={SidebarGroupsIcon}');
    expect(filterSource).toContain('Icon={ArrowDownWideNarrow}');
  });

  it('置顶段头显示样式 trigger 的图标跟随当前模式', () => {
    const pinnedSectionSource = read(
      'features',
      'cc-agent',
      'sidebar',
      'sections',
      'PinnedSection.tsx',
    );
    expect(pinnedSectionSource).toContain('const VIEW_STYLE_OPTIONS');
    expect(pinnedSectionSource).toContain('function viewStyleIcon(mode: SidebarViewMode)');
    expect(pinnedSectionSource).toContain('const ViewStyleTriggerIcon = viewStyleIcon(mode)');
    expect(pinnedSectionSource).toContain('<ViewStyleTriggerIcon size={13} strokeWidth={2} />');
    expect(pinnedSectionSource).not.toContain('<LayoutGrid size={13} strokeWidth={2} />');
  });

  it('侧栏空白处右键打开整理菜单(行级右键仍归各自的菜单)', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    expect(filterSource).toContain('const isContextMode = contextMenuPos !== undefined');
    expect(filterSource).toContain("position: 'fixed'");
    expect(filterSource).toContain('left: contextMenuPos?.x ?? 0');
    expect(filterSource).toContain('top: contextMenuPos?.y ?? 0');

    expect(sidebarUpperSource).toContain('onContextMenu={handleSidebarBlankContextMenu}');
    expect(sidebarUpperSource).toContain(
      'setOrganizeMenuPos({ x: event.clientX, y: event.clientY })',
    );
    expect(sidebarUpperSource).toContain('contextMenuPos={organizeMenuPos}');
  });

  it('行级右键在编辑态阻止冒泡,不触发空白处整理菜单', () => {
    const files = [
      ['features', 'cc-agent', 'sidebar', 'SessionItem.tsx'],
      ['features', 'cc-agent', 'sidebar', 'SessionCard.tsx'],
      ['features', 'cc-agent', 'sidebar', 'sections', 'ProjectNode.tsx'],
    ] as const;
    for (const parts of files) {
      const source = read(...parts);
      expect(source).toMatch(
        /if \(isEditing(?:Name)?\) \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*e\.stopPropagation\(\);\s*\n\s*return;/,
      );
      expect(source).not.toMatch(
        /onContextMenu=\{\(e\) => \{\s*\n\s*if \(isEditing(?:Name)?\) return;/,
      );
    }
  });

  it('侧栏空白右键在统一入口放行输入框,不接管原生编辑菜单', () => {
    const helperSource = read('features', 'cc-agent', 'sidebar', 'sidebarBlankContextMenu.ts');
    expect(sidebarUpperSource).toContain('handleSidebarBlankContextMenuEvent(event, () => {');
    expect(helperSource).toContain('if (isEditableContextMenuTarget(event.target)) return;');
  });

  it('项目顺序与任务排序拆开,关分组不再改写 sortBy', () => {
    const hookSource = read('features', 'cc-agent', 'hooks', 'useSidebarFilter.ts');
    expect(hookSource).not.toContain('nextSortByAfterGroupByChange');
    expect(hookSource).toContain('setProjectOrder');
    expect(hookSource).toContain('migrateLegacyManualSort');
  });

  it('列表行也接收来源标签(平铺时项目会话不再丢项目名)', () => {
    const entryListSource = read('features', 'cc-agent', 'sidebar', 'SessionEntryList.tsx');
    expect(entryListSource).toContain('sourceLabel={sourceLabelMap?.get(entry.session.id)}');
    expect(
      entryListSource.match(/sourceLabel=\{sourceLabelMap\?\.get\(entry\.session\.id\)\}/g),
    ).toHaveLength(2);
    const automationGroupSource = read(
      'features',
      'cc-agent',
      'sidebar',
      'AutomationSessionGroupItem.tsx',
    );
    expect(automationGroupSource).toContain('sourceLabel: sourceLabelMap?.get(session.id)');
    const cardSource = read('features', 'cc-agent', 'sidebar', 'SessionCard.tsx');
    expect(cardSource).toContain('sourceLabel,');
    expect(cardSource).toContain('{showInlineProjectIcon || showInlineProjectName ? (');
    const itemSource = read('features', 'cc-agent', 'sidebar', 'SessionItem.tsx');
    expect(itemSource).toContain('{showInlineProjectIcon || showInlineProjectName ? (');
  });

  it('所有子菜单选择后保持打开,便于连续调整', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    const selectItem = filterSource.slice(
      filterSource.indexOf('function SelectMenuItem('),
      filterSource.indexOf('function CheckMenuItem('),
    );
    expect(selectItem).toMatch(/event\.preventDefault\(\);\s*onSelect\(\);/);
    expect(selectItem).not.toContain('keepOpen');
    expect(filterSource).toContain('checked: groupDevice');
    expect(filterSource).not.toContain("disabled={sortBy === 'manual'}");
  });

  it('排序的「优先级」有 hover 说明,自解释的档位不加', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    expect(filterSource).toMatch(
      /value: 'priority',\s*\n\s*labelKey: 'ccAgent\.sidebar\.filterSortBy\.priority',\s*\n\s*hintKey: 'ccAgent\.sidebar\.filterSortByHint\.priority',\s*\n\s*tipKey: 'ccAgent\.sidebar\.filterSortByTip\.priority',/,
    );
    expect(filterSource).not.toMatch(/filterSortBy\.recency',\s*\n?\s*tipKey/);
    expect(filterSource).not.toMatch(/filterSortBy\.manual',\s*\n?\s*tipKey/);
    expect(filterSource).toContain('<Tip text={tip} side="right">');
    expect(filterSource).toContain('tip={option.tipKey ? t(option.tipKey) : undefined}');
  });

  it('任务信息渲染顺序 = 勾选顺序,不再是固定的 pr → tokens → cost → time', () => {
    const infoMetaSource = read('features', 'cc-agent', 'sidebar', 'SessionInfoMeta.tsx');
    const filterCoreSource = read(
      'features',
      'cc-agent',
      'hooks',
      'helpers',
      'sidebarFilterCore.ts',
    );

    expect(filterCoreSource).toContain('return prev.concat(field);');
    expect(infoMetaSource).toContain('for (const field of fields)');
    expect(infoMetaSource).toContain("if (field === 'pr' && hasPrRef)");
    expect(infoMetaSource).toContain("pieces.push({ key: 'pr', text: '' })");
    expect(infoMetaSource).toContain("piece.key === 'pr' ?");
    expect(infoMetaSource).toContain("if (field === 'worktree' && hasWorktree)");
    expect(infoMetaSource).toContain("piece.key === 'worktree' ?");
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    expect(filterSource).toContain('{summaryFields.map((field) => {');
  });

  it('任务信息摘要用图标串,筛选各维度行也有图标', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    expect(filterSource).toContain('valueNode={');
    expect(filterSource).toContain('aria-label={valueNode ? value : undefined}');
    expect(filterSource).toContain('Icon={Filter}');
    expect(filterSource).toContain('toggleProject(DIALOGUE_FILTER_KEY)');
    expect(filterSource).toContain("t('ccAgent.sidebar.dialogues')");
    expect(filterSource).toContain('Icon={Archive}');
    expect(filterSource).toContain('Icon={Folder}');
    expect(filterSource).toContain('Icon={Bot}');
    expect(filterSource).toContain('Icon={Info}');
  });

  it('空态 / 远程任务 loading-error / 设备目录 loading / 连接中占位都挂范围标题', () => {
    const headerSource = read('features', 'cc-agent', 'sidebar', 'MainListScopeHeader.tsx');
    expect(headerSource).not.toContain('filterActiveBadge');
    expect(headerSource).toContain('<SidebarFilterPopover');
    expect(projectsSectionSource).toContain('<MainListScopeHeader');
    expect(projectsSectionSource).toContain('hasMainListContent');
    expect(projectsSectionSource).not.toMatch(/if \(\s*allProjectKeysForOrder\.length === 0/);
    const connectingIdx = sidebarUpperSource.indexOf('selectedMachinePlaceholder ?');
    expect(connectingIdx).toBeGreaterThanOrEqual(0);
    expect(sidebarUpperSource.slice(connectingIdx, connectingIdx + 900)).toContain(
      '<MainListScopeHeader',
    );
    expect(sidebarUpperSource).toContain('deviceGroupingAvailable');
    expect(sidebarUpperSource).not.toContain(
      "remoteDeviceDirectoryStatus === 'error' && !hasVisibleSidebarContent",
    );
    const placeholderMarkers = [
      'remoteSessionBootstrapFailures.length > 0 && !hasVisibleSidebarContent',
      "remoteDeviceDirectoryStatus === 'loading' && !hasVisibleSidebarContent",
      'remoteSessionBootstrapLoadingDevices.length > 0 && !hasVisibleSidebarContent',
      'selectedMachinePlaceholder ?',
    ];
    for (const marker of placeholderMarkers) {
      const idx = sidebarUpperSource.indexOf(marker);
      expect(idx, `缺占位分支 ${marker}`).toBeGreaterThanOrEqual(0);
      expect(sidebarUpperSource.slice(idx, idx + 700), marker).toContain('<MainListScopeHeader');
    }
    expect(projectsSectionSource).toContain('const hasMainListContent =');
    expect(projectsSectionSource).toContain("{taskListMode === 'tasks' && hasMainListContent ? (");
  });

  it('项目段头标题即范围下拉(2026-08-13 定稿,推翻 2026-07「不挂段头」)', () => {
    expect(projectsSectionSource).toContain("from '../MainListScopeHeader'");
    expect(projectsSectionSource).toContain('<MainListScopeHeader');
    expect(projectsSectionSource).not.toContain("t('ccAgent.sidebar.allSessions')");
    expect(projectsSectionSource).not.toContain('isSectionCollapsed');
  });

  it('项目视图:范围判定走 effective 选择 hook,不再有旧 hasRemoteMachines 结构', () => {
    expect(projectsSectionSource).toContain('useEffectiveSelectedMachineId');
    expect(projectsSectionSource).not.toContain('singleMachineScope');
    expect(projectsSectionSource).toContain('const deviceGroupingAvailable = hasRemoteDevices;');
    expect(sidebarUpperSource).toContain(
      'const deviceGroupingAvailable = (remoteDeviceIndex?.size ?? 0) > 0;',
    );
    expect(sidebarUpperSource).toContain('hasSettledOnlineDeviceSection(');
    expect(projectsSectionSource).toContain('hasRemoteDevices={deviceGroupingAvailable}');
    expect(projectsSectionSource).not.toContain('hasRemoteMachines');
    expect(sidebarUpperSource).toContain('buildSidebarDeviceIndex(switcherDevices)');
    expect(sidebarUpperSource).not.toContain('isRemoteDeviceMarkedDisconnected');
  });

  it('机器过滤激活时其它 action 仍按默认 hover 收起(不随选中设备常驻)', () => {
    expect(projectsSectionSource).not.toContain('useMachineFilterActive');
  });

  it('MachineSwitcherMenu 常驻显示,不再有 hoverGroup 浮现模式', () => {
    expect(menuSource).not.toContain('hoverGroup');
    expect(menuSource).not.toContain('opacity-0');
    expect(menuSource).not.toContain('group-hover/sidebar-header');
  });

  it('trigger 是段头标题形态(范围文字 + 小箭头),不再是导航 pill 行(2026-08-13 定稿)', () => {
    expect(menuSource).toContain('triggerText');
    expect(menuSource).toContain("t('ccAgent.sidebar.allSessions')");
    expect(menuSource).toContain("t('ccAgent.sidebar.scopeLocalSessions')");
    expect(menuSource).toMatch(/<DeviceInstanceLabel\s+name=\{triggerText\}/);
    expect(read('features', 'remote-device', 'DeviceInstanceLabel.tsx')).toContain(
      '<span className="truncate">{name}</span>',
    );
    expect(menuSource).toContain('<ChevronDown size={13}');
    expect(menuSource).toContain('SCOPE_TITLE_CLASS');
    expect(menuSource).not.toContain('h-8 w-full');
    expect(menuSource).not.toContain('hover:bg-sidebar-item-hover');
    expect(menuSource).not.toContain('filterActive');
    expect(menuSource).not.toContain('--chat-input-chip-bg');
  });

  it('allMachinesLabel 孤儿 key 已从全部语言包删除(规则 18)', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
      const json = JSON.parse(read('i18n', 'locales', locale, 'common.json')) as {
        ccAgent: { sidebar: { machineSwitcher: Record<string, string> } };
      };
      expect(
        'allMachinesLabel' in json.ccAgent.sidebar.machineSwitcher,
        `locale ${locale} 仍残留 allMachinesLabel`,
      ).toBe(false);
    }
  });

  it('MachineSwitcherMenu 展开菜单无标题行、无 trigger tooltip', () => {
    expect(menuSource).not.toContain('py-1.5 text-xs font-medium');
    expect(menuSource).toMatch(/<DropdownMenu\s[^>]*>\s*<DropdownMenuTrigger asChild>\s*<button\b/);
  });

  it('菜单项默认单选(整体替换选择),多选走行尾 hover 浮现的多选框', () => {
    expect(menuSource).toContain('onSelect={() => applySelect([MACHINE_LOCAL])}');
    expect(menuSource).toContain('applySelect([device.deviceId])');
    expect(menuSource).toContain('onToggle={() => applyToggle(MACHINE_LOCAL)}');
    expect(menuSource).toContain(
      'onToggle={rejected ? undefined : () => applyToggle(device.deviceId)}',
    );
    expect(menuSource).toContain('group-data-[highlighted]/machine-item:visible');
    expect(menuSource).toContain('onPointerDown');
    expect(menuSource).toMatch(/onPointerUp=\{\(event\) => \{[\s\S]*?onToggle\(\);/);
    expect(menuSource).toContain("t('ccAgent.sidebar.machineSwitcher.multiSelect')");
    expect(menuSource).toContain('{onToggle && !selected && (');
    expect(menuSource).toContain('{onToggle && selected && (');
    expect(menuSource).toContain("t('ccAgent.sidebar.machineSwitcher.deselect')");
    expect(menuSource).toContain('{selected && !onToggle && (');
    expect(menuSource).toContain('group-data-[highlighted]/machine-item:visible');
    expect(menuSource).not.toContain('group-data-[highlighted]/machine-item:flex');
    expect(menuSource).toMatch(/if \(rejected\) \{\s*event\.preventDefault\(\);/);
  });

  it('键盘 / 修饰键多选:Cmd\\/Ctrl + Enter 或点击整行 toggle(Greptile P2 键盘可达性)', () => {
    expect(menuSource).toContain('modifierHeldRef');
    expect(menuSource).toContain('event.isTrusted');
    expect(menuSource).toMatch(/event\.metaKey \|\| event\.ctrlKey/);
    expect(menuSource).toMatch(
      /if \(withModifier && onToggle\) \{\s*event\.preventDefault\(\);\s*onToggle\(\);/,
    );
    expect(menuSource).toContain('aria-hidden="true"');
    expect(menuSource).not.toContain('role="checkbox"');
  });

  it('multiSelect / deselect / menuTrigger 在全部语言包都存在,且不再叫远程机器', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
      const json = JSON.parse(read('i18n', 'locales', locale, 'common.json')) as {
        ccAgent: { sidebar: { machineSwitcher: Record<string, string> } };
      };
      for (const key of ['multiSelect', 'deselect', 'menuTrigger']) {
        const value = json.ccAgent.sidebar.machineSwitcher[key];
        expect(value, `locale ${locale} 缺 ${key}`).toBeTruthy();
      }
      expect(json.ccAgent.sidebar.machineSwitcher.menuTrigger).not.toMatch(
        /远程机器|遠端機器|Remote machines|リモートマシン|원격 기기/,
      );
    }
  });

  it('段头标题固定承载远程任务读取 loading(spinner 附在箭头后,不进会话列表)', () => {
    expect(menuSource).toContain('useRemoteSessionBootstrapLoading(selectedDeviceId)');
    expect(menuSource).toContain('aria-busy={remoteSessionBootstrapLoading}');
    expect(menuSource).toMatch(
      /<DeviceInstanceLabel\s+name=\{triggerText\}[^>]*\/>\s*<ChevronDown[\s\S]*?animate-spinner motion-reduce:animate-none/,
    );
    expect(menuSource).toContain('<Loader2 size={12} strokeWidth={1.8} />');
  });

  it('MachineSwitcherMenu 保留设备选择 / 远程设置入口;无远程时仍带箭头只留设置项', () => {
    expect(menuSource).not.toContain('if (!hasRemote) return null');
    expect(menuSource).not.toMatch(
      /if \(!hasRemote\) \{\s*\n\s*return <span className=\{SCOPE_TITLE_CLASS\}>/,
    );
    expect(menuSource).toContain('const showDeviceList = devices.length > 0');
    expect(menuSource).toContain('{showDeviceList ? (');
    expect(menuSource).toContain('{settingsItems}');
    expect(menuSource).toContain('MACHINE_ALL');
    expect(menuSource).toContain('MACHINE_LOCAL');
    expect(menuSource).toContain("openDeviceStatusModal({ tab: 'devices' })");
    expect(menuSource).not.toContain("navigate('/settings?tab=remote-control')");
    expect(menuSource).toContain('useMachineSwitcher');
    expect(menuSource).toContain('<MonitorCog size={14} strokeWidth={2}');
    expect(menuSource).not.toContain('EllipsisVertical');
    const settingsItemsIndex = menuSource.indexOf('{settingsItems}');
    const separatorIndex = menuSource.indexOf('<DropdownMenuSeparator');
    expect(settingsItemsIndex).toBeGreaterThan(separatorIndex);
  });

  it('非会话视图选机器时切回会话视图(与新建 / 搜索行同惯例,Codex P2)', () => {
    expect(menuSource).toContain('useActiveMainView');
    expect(menuSource).toMatch(/const applySelect = [\s\S]*?ensureConversationListVisible\(\);/);
    expect(menuSource).toMatch(/const applyToggle = [\s\S]*?ensureConversationListVisible\(\);/);
    expect(menuSource).toContain("useMatch('/cc-agent/files/:sessionId')");
    expect(menuSource).toMatch(/navigate\(`\/cc-agent\/\$\{docSessionId\}`\)/);
    expect(menuSource).toContain("navigateToView('cc-agent')");
    expect(menuSource).toContain('applySelect(MACHINE_ALL)');
    expect(menuSource).toContain('applySelect([MACHINE_LOCAL])');
    expect(menuSource).toContain('applySelect([device.deviceId])');
    expect(menuSource).toContain('applyToggle(MACHINE_LOCAL)');
    expect(menuSource).toContain('applyToggle(device.deviceId)');
  });

  it('MachineSwitcherMenu 点击展开(2026-08-13 定稿,推翻 2026-07-12 hover 展开)', () => {
    expect(menuSource).not.toContain('useHoverOpenMenu');
    expect(menuSource).not.toContain('triggerProps');
    expect(menuSource).toContain('modal={false}');
    expect(menuSource).toContain('side="bottom"');
    expect(menuSource).toContain('align="start"');
  });

  it('SidebarFilterPopover 点击展开(2026-08-12 用户裁决,推翻早前的 hover 自动展开)', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    expect(filterSource).not.toContain("from './useHoverOpenMenu'");
    expect(filterSource).not.toMatch(/useHoverOpenMenu\(/);
    expect(filterSource).not.toMatch(/useHoverMenuArea\(/);
    expect(filterSource).not.toContain('HoverMenuAreaContext.Provider');
    expect(filterSource).not.toContain('{...triggerProps}');
    expect(filterSource).not.toContain('{...contentProps}');
    expect(filterSource).toMatch(/<DropdownMenu\s+modal=\{false\}/);
    expect(filterSource).toContain("'text-[var(--sidebar-list-muted)]'");
    expect(filterSource).toContain("'transition-colors hover:text-[var(--sidebar-nav-text)]'");
    expect(filterSource).not.toContain("'text-[var(--text-tertiary)]'");
    expect(filterSource).toContain(
      '<Tip text={t(\'ccAgent.sidebar.organizeSidebar\')} side="bottom">',
    );
  });

  it('显示设置菜单无自身标题行,且高度按可用空间收口可滚动(2026-08-12 用户裁决)', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    const contentStart = filterSource.indexOf('<DropdownMenuContent');
    const firstSectionHeading = filterSource.indexOf('filterGroupByHeading');
    expect(contentStart).toBeGreaterThanOrEqual(0);
    expect(firstSectionHeading).toBeGreaterThan(contentStart);
    expect(filterSource.slice(contentStart, firstSectionHeading)).not.toContain('organizeSidebar');
    expect(filterSource).toContain(
      'max-h-[calc(var(--radix-dropdown-menu-content-available-height)-0.75rem)] overflow-x-hidden overflow-y-auto',
    );
    expect(filterSource).toContain('collisionPadding={8}');
  });

  it('项目顺序菜单勾选跟 resolveDisplayedProjectOrder,不回退查看端偏好', () => {
    const filterSource = read('features', 'cc-agent', 'sidebar', 'SidebarFilterPopover.tsx');
    expect(filterSource).toContain('resolveDisplayedProjectOrder(');
    expect(filterSource).toContain(
      'scopedProjectOrder: FilterProjectOrder = resolveDisplayedProjectOrder(',
    );
    expect(filterSource).not.toContain("hostCustom ? 'custom' : projectOrder");
  });

  it('远程 GET 用 fetch fence,本机播种只在成功后按 owner 锁定', () => {
    const hookSource = read('features', 'cc-agent', 'hooks', 'useRemoteHostProjectOrders.ts');
    expect(hookSource).toContain('createProjectOrderFetchFence');
    expect(hookSource).toContain('shouldApplyFetch');
    expect(hookSource).toContain('shouldSeedLocalHostProjectOrder');
    expect(hookSource).toContain('seededLocalHostOwners.add');
    expect(hookSource).not.toContain('localHostSeedStarted = true');
    expect(hookSource).toContain('void load(1)');
    expect(hookSource).toContain(
      "attempt < 3 && entries.some(([, result]) => result.kind === 'transient')",
    );
  });
});
