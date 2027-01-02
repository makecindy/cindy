import { useRemoteProjectKeyScope } from '@/features/device-link/remoteProjectAliases';
import { MountedMenuContent } from './MountedMenuContent';
import { SectionCollapse } from './SectionCollapse';
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  AlignJustify,
  Archive,
  ArrowDownWideNarrow,
  CalendarPlus,
  createLucideIcon,
  EyeOff,
  GripVertical,
  Layers,
  LayoutList,
  List,
  ListChecks,
  ListOrdered,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  Monitor,
  MonitorSmartphone,
  Puzzle,
  RotateCcw,
  SquareTerminal,
  Type,
  Bot,
  Check,
  ChevronRight,
  Clock,
  Coins,
  CornerDownRight,
  Filter,
  Folder,
  Folders,
  GitBranch,
  GitPullRequest,
  Globe,
  Info,
  Lightbulb,
  PanelTop,
  SlidersHorizontal,
  Tags,
  Timer,
  Wallet,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { taskTagNameKey } from '@cindy/maker-shared';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { isSharedTaskPeer, providerSharePickerState } from '@cindy/device-link';

import { BotAvatar } from '@/features/bots/BotAvatar';
import { TaskTagDots } from '@/features/task-tags/TaskTags';
import { deviceDisplayName } from '@/lib/deviceName';
import { taskCreatorFilterKey } from '@/features/bots/cindyDeviceRoster';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { pluginEngineKeyFromProviderId } from '../../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId, providerShareIdOfAgentDeviceId } from '../../../../shared/providerShare';
import type { TaskListMode } from '@/hooks/useTaskListMode';
import { cn } from '@/lib/utils';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Tip } from '@/components/ui/tooltip';
import { useSidebarMainViewMode, type SidebarMainViewMode } from '@/hooks/useSidebarCardMode';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  projectOrderWriteLedger,
  resolveDisplayedProjectOrder,
} from '@cindy/maker-shared/project-order-sync';
import { useEffectiveSelectedMachineId } from '@/features/device-link/useMachineSwitcher';
import {
  controllerManualOrderForDevice,
  projectOrderWriteScopeForSelection,
  useLocalHostProjectOrder,
  useRemoteHostProjectOrders,
} from '../hooks/useRemoteHostProjectOrders';
import type { ProjectNode as ProjectNodeData } from '../lib/projectGrouping';
import { getRemoteProjectMachineIdentity } from '../lib/remoteProjectIdentity';
import { sidebarTagOptions, type TagChoice } from '../lib/sidebarTagFilter';
import type {
  FilterLastActivity,
  FilterProjectOrder,
  FilterSortBy,
  FilterStatus,
  UseSidebarFilterReturn,
} from '../hooks/useSidebarFilter';
import {
  BUILTIN_HARNESS_KEYS,
  canHideEmptyProjects,
  DEFAULT_TASK_INFO_FIELDS,
  DIALOGUE_FILTER_KEY,
  projectFilterIncludes,
  sidebarNarrowFilterCount,
} from '../hooks/helpers/sidebarFilterCore';
import { useTaskInfoFields, type TaskInfoField } from '../hooks/useTaskInfoFields';
import { ModeFolderListIcon } from '@/components/sidebar/TaskListModeToggle';
import { DeviceViewChoice } from './DeviceViewChoice';
import type { SidebarDeviceView } from './deviceViewPrefs';
import { HideProjectMenuItem } from './HideProjectMenuItem';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from './menuStyles';
import { useTaskListModeSwitch } from './TaskInboxIntro';

type Option<T extends string> = {
  value: T;
  labelKey: string;
  menuLabelKey?: string;
  Icon?: LucideIcon;
  hintKey?: string;
  tipKey?: string;
};

const STATUS_OPTIONS: ReadonlyArray<Option<FilterStatus>> = [
  { value: 'active', labelKey: 'ccAgent.sidebar.taskStatus.active' },
  { value: 'archived', labelKey: 'ccAgent.sidebar.taskStatus.archived' },
  { value: 'all', labelKey: 'ccAgent.sidebar.taskStatus.all' },
];

const LAST_ACTIVITY_OPTIONS: ReadonlyArray<Option<FilterLastActivity>> = [
  { value: '1d', labelKey: 'ccAgent.sidebar.filterLastActivity.1d' },
  { value: '3d', labelKey: 'ccAgent.sidebar.filterLastActivity.3d' },
  { value: '7d', labelKey: 'ccAgent.sidebar.filterLastActivity.7d' },
  { value: '30d', labelKey: 'ccAgent.sidebar.filterLastActivity.30d' },
  { value: 'all', labelKey: 'ccAgent.sidebar.filterLastActivity.all' },
];

const SORT_BY_OPTIONS: ReadonlyArray<Option<FilterSortBy>> = [
  {
    value: 'priority',
    labelKey: 'ccAgent.sidebar.filterSortBy.priority',
    hintKey: 'ccAgent.sidebar.filterSortByHint.priority',
    tipKey: 'ccAgent.sidebar.filterSortByTip.priority',
    menuLabelKey: 'ccAgent.sidebar.sortTaskBy.priority',
    Icon: ArrowDownWideNarrow,
  },
  {
    value: 'recency',
    labelKey: 'ccAgent.sidebar.filterSortBy.activity',
    hintKey: 'ccAgent.sidebar.filterSortByHint.activity',
    menuLabelKey: 'ccAgent.sidebar.sortTaskBy.activity',
    Icon: Clock,
  },
  {
    value: 'created',
    labelKey: 'ccAgent.sidebar.filterSortBy.created',
    hintKey: 'ccAgent.sidebar.filterSortByHint.created',
    menuLabelKey: 'ccAgent.sidebar.sortTaskBy.created',
    Icon: CalendarPlus,
  },
];

const PROJECT_ORDER_OPTIONS: ReadonlyArray<Option<FilterProjectOrder>> = [
  { value: 'activity', labelKey: 'ccAgent.sidebar.filterProjectOrder.activity', Icon: ListOrdered },
  {
    value: 'custom',
    labelKey: 'ccAgent.sidebar.filterProjectOrder.custom',
    hintKey: 'ccAgent.sidebar.filterProjectOrderHint.custom',
    tipKey: 'ccAgent.sidebar.filterProjectOrderTip.custom',
    Icon: GripVertical,
  },
];

const TASK_IDENTITY_OPTIONS: ReadonlyArray<Option<TaskInfoField>> = [
  { value: 'project', labelKey: 'ccAgent.sidebar.taskInfo.project', Icon: Folder },
  { value: 'projectName', labelKey: 'ccAgent.sidebar.taskInfo.projectName', Icon: Type },
  { value: 'harness', labelKey: 'ccAgent.sidebar.taskInfo.harness', Icon: SquareTerminal },
  { value: 'automation', labelKey: 'ccAgent.sidebar.taskInfo.automation', Icon: Timer },
  { value: 'teammate', labelKey: 'ccAgent.sidebar.taskInfo.teammate', Icon: Bot },
  { value: 'remote', labelKey: 'ccAgent.sidebar.taskInfo.remote', Icon: MonitorSmartphone },
];

const TASK_META_OPTIONS: ReadonlyArray<Option<TaskInfoField>> = [
  { value: 'unmerged', labelKey: 'ccAgent.sidebar.unmergedChanges.label', Icon: GitBranch },
  { value: 'time', labelKey: 'ccAgent.sidebar.taskInfo.time', Icon: Clock },
  { value: 'pr', labelKey: 'ccAgent.sidebar.taskInfo.pr', Icon: GitPullRequest },
  { value: 'worktree', labelKey: 'ccAgent.sidebar.taskInfo.worktree', Icon: Folders },
  { value: 'tokens', labelKey: 'ccAgent.sidebar.taskInfo.tokens', Icon: Coins },
  { value: 'cost', labelKey: 'ccAgent.sidebar.taskInfo.cost', Icon: Wallet },
];

const TASK_INFO_OPTIONS: ReadonlyArray<Option<TaskInfoField>> = [
  ...TASK_IDENTITY_OPTIONS,
  ...TASK_META_OPTIONS,
];

const MAIN_VIEW_OPTIONS: ReadonlyArray<Option<SidebarMainViewMode>> = [
  { value: 'text', labelKey: 'ccAgent.sidebar.viewStyleList', Icon: AlignJustify },
  { value: 'list', labelKey: 'ccAgent.sidebar.viewStyleListWide', Icon: LayoutList },
];

const DEVICE_VIEW_OPTIONS: ReadonlyArray<Option<SidebarDeviceView>> = [
  { value: 'list', labelKey: 'ccAgent.sidebar.deviceView.barHidden', Icon: List },
  { value: 'devices', labelKey: 'ccAgent.sidebar.deviceView.barShown', Icon: PanelTop },
];

const TASK_LIST_MODE_OPTIONS: ReadonlyArray<{ value: TaskListMode; Icon: LucideIcon }> = [
  { value: 'tasks', Icon: ModeFolderListIcon },
  { value: 'inbox', Icon: ListChecks },
];

const SidebarGroupsIcon = createLucideIcon('SidebarGroups', [
  ['path', { d: 'm3 4 2 2 2-2M11 5h10M10 10h8m-15 5 2 2 2-2M11 16h10M10 21h8', key: 'groups' }],
]);

export interface SidebarPluginHarness {
  key: string;
  providerId: string | null;
  deviceId?: string;
  agentDeviceId?: string;
  remoteHostId?: string | null;
  deviceConnected?: boolean;
}

export interface SidebarFilterPopoverProps {
  filter: UseSidebarFilterReturn;
  allKnownProjects: ProjectNodeData[];
  dialogueCount?: number;
  pluginHarnesses?: readonly SidebarPluginHarness[];
  hasRemoteDevices?: boolean;
  contextMenuPos?: { x: number; y: number } | null;
  onContextMenuOpenChange?: (open: boolean) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

function optionLabel<T extends string>(
  options: ReadonlyArray<Option<T>>,
  value: T,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  return t(options.find((option) => option.value === value)?.labelKey ?? '');
}

function MenuSubRow({
  label,
  value,
  valueNode,
  valueEmphasized = false,
  Icon,
  contentClassName,
  children,
}: {
  label: string;
  value: string;
  Icon?: LucideIcon;
  valueNode?: ReactNode;
  valueEmphasized?: boolean;
  contentClassName?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>
        <MenuItemIcon Icon={Icon} />
        <span className="truncate" title={label}>{label}</span>
        <span
          className={cn(
            'ml-auto max-w-[148px] truncate text-right',
            valueEmphasized ? 'text-foreground' : 'text-[var(--cmd-palette-item-meta)]',
          )}
          aria-label={valueNode ? value : undefined}
          title={valueNode ? undefined : value}
        >
          {valueNode ?? value}
        </span>
        <ChevronRight size={14} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent sideOffset={8} className={cn('w-[220px]', contentClassName)}>
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function MenuItemIcon({ Icon }: { Icon?: LucideIcon }) {
  if (!Icon) return null;
  return (
    <Icon size={14} strokeWidth={1.8} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
  );
}

function IconSummary({ icons }: { icons: readonly LucideIcon[] }) {
  return (
    <span className="flex items-center justify-end gap-1.5">
      {icons.map((Icon, index) => (
        <Icon key={index} size={14} strokeWidth={1.8} className="shrink-0" aria-hidden />
      ))}
    </span>
  );
}

function RowHint({ text, keepVisible }: { text?: string; keepVisible?: boolean }) {
  if (!text) return null;
  return (
    <span className={cn(
      'ml-auto min-w-0 truncate pl-2 text-12 font-normal text-[var(--cmd-palette-item-meta)]',
      keepVisible ? 'max-w-[48%] shrink-0' : 'shrink-[100]',
    )} title={text}>
      {text}
    </span>
  );
}

function SelectMenuItem({
  label,
  selected,
  onSelect,
  Icon,
  hint,
  tip,
}: {
  label: string;
  selected: boolean;
  onSelect: () => void;
  Icon?: LucideIcon;
  hint?: string;
  tip?: string;
}) {
  return (
    <Tip text={tip} side="right">
      <DropdownMenuItem
        role="menuitemradio"
        aria-checked={selected}
        onSelect={(event) => {
          event.preventDefault();
          onSelect();
        }}
        className={MENU_ITEM_CLASS}
      >
        <MenuItemIcon Icon={Icon} />
        <span className="truncate" title={label}>{label}</span>
        <RowHint text={hint} />
        <span className={cn('flex w-[15px] shrink-0 justify-end', !hint && 'ml-auto')}>
          {selected && <Check size={15} className="text-[var(--msg-assistant-text)]" />}
        </span>
      </DropdownMenuItem>
    </Tip>
  );
}

function CheckMenuItem({
  label,
  deviceName,
  checked,
  onToggle,
  Icon,
  icon,
  hint,
  disabled = false,
  tip,
}: {
  label: string;
  deviceName?: string;
  checked: boolean;
  onToggle: () => void;
  Icon?: LucideIcon;
  icon?: ReactNode;
  hint?: string;
  disabled?: boolean;
  tip?: string;
}) {
  return (
    <Tip text={tip} side="right">
      <DropdownMenuCheckboxItem
        aria-label={deviceName ? [label, deviceName].join(' ') : undefined}
        checked={checked}
        disabled={disabled}
        onSelect={(event) => {
          event.preventDefault();
          if (disabled) return;
          onToggle();
        }}
        className={MENU_ITEM_CLASS}
      >
        {icon ? <span aria-hidden className="inline-flex shrink-0">{icon}</span> : <MenuItemIcon Icon={Icon} />}
        <span className="truncate" title={label}>{label}</span>
        <RowHint text={deviceName ?? hint} keepVisible={!!deviceName} />
      </DropdownMenuCheckboxItem>
    </Tip>
  );
}

const FILTER_MENU_VIEWPORT = cn(
  'data-[side=left]:left-[max(0px,100%_-_var(--radix-dropdown-menu-content-available-width)_+_8px)]',
  'data-[side=right]:right-[max(0px,100%_-_var(--radix-dropdown-menu-content-available-width)_+_8px)]',
);

function TagFilterMenu({ filter }: { filter: UseSidebarFilterReturn }) {
  const { t } = useTranslation();
  const { tags = 'all', tagSessions, setTags } = filter;
  const groups = useMemo(() => sidebarTagOptions(tagSessions ?? []), [tagSessions]);
  const devices = groups.flatMap(({ deviceId, name }) => deviceId ? [{ deviceId, name }] : []);
  const hasRemoteTags = groups.some(group => group.deviceId && group.tags.length);
  const selected = new Map((tags === 'all' ? [] : tags).map(choice => [JSON.stringify(choice), choice]));
  const options = new Map<string, { choice: TagChoice; label: string; icon?: ReactNode; deviceName?: string }>();
  options.set(JSON.stringify('untagged'), { choice: 'untagged', label: t('ccAgent.sidebar.filterUntagged') });
  for (const group of groups) {
    if (!group.tags.length) continue;
    const deviceName = group.deviceId
      ? filter.tagDeviceIndex?.get(group.deviceId)?.name ?? deviceDisplayName(group.deviceId, group.name, devices)
      : hasRemoteTags ? t('ccAgent.sidebar.deviceGroup.local') : undefined;
    for (const tag of group.tags) {
      const choice: TagChoice = [group.deviceId, tag.id];
      const key = taskTagNameKey(tag);
      options.set(JSON.stringify(choice), {
        choice, label: key ? t(key) : tag.name, deviceName, icon: <TaskTagDots tags={[tag]} />,
      });
    }
  }
  for (const [key, choice] of selected) {
    if (!options.has(key)) options.set(key, { choice, label: t('ccAgent.sidebar.filterTagUnavailable') });
  }
  const all = t('ccAgent.sidebar.filterAllTags');
  const single = tags !== 'all' && tags.length === 1 ? options.get(JSON.stringify(tags[0])) : undefined;
  const summary = tags === 'all' ? all : single
    ? [single.label, single.deviceName].filter(Boolean).join(' ')
    : t('ccAgent.sidebar.filterSelectedTags', { count: tags.length });
  return (
    <MenuSubRow label={t('taskTags.title')} value={summary} Icon={Tags} contentClassName={cn('w-[256px]', FILTER_MENU_VIEWPORT)}>
      <SelectMenuItem label={all} selected={tags === 'all'} onSelect={() => setTags('all')} Icon={Layers} />
      <DropdownMenuSeparator />
      <div className="max-h-[256px] overflow-y-auto">
        {[...options].map(([key, { choice, label, icon, deviceName }]) => (
          <CheckMenuItem key={key} label={label} icon={icon} deviceName={deviceName} checked={selected.has(key)}
            onToggle={() => {
              const next = new Map(selected);
              if (next.has(key)) next.delete(key);
              else next.set(key, choice);
              setTags(next.size ? [...next.values()] : 'all');
            }} />
        ))}
      </div>
    </MenuSubRow>
  );
}

type SegmentChoice<T extends string> = { value: T; label: string; Icon?: LucideIcon };

function SegmentedMenuRow<T extends string>({
  label,
  value,
  options,
  onChange,
  heading = false,
  density = 'xs',
}: {
  label: string;
  value: T;
  options: ReadonlyArray<SegmentChoice<T>>;
  onChange: (value: T) => void;
  heading?: boolean;
  density?: 'xs' | 'sm';
}) {
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const pointerFocus = useRef(false);
  const index = Math.max(0, options.findIndex((option) => option.value === value));
  const step = (delta: number) => {
    const next = options[(index + delta + options.length) % options.length];
    if (next && next.value !== value) onChange(next.value);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    setKeyboardFocus(true);
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    step(event.key === 'ArrowRight' ? 1 : -1);
  };
  return (
    <>
      {heading && <DropdownMenuLabel>{label}</DropdownMenuLabel>}
      <DropdownMenuItem
        aria-label={`${label} ${options[index]?.label ?? ''}`.trim()}
        onSelect={(event) => {
          event.preventDefault();
          step(1);
        }}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          if (event.target !== event.currentTarget) return;
          setKeyboardFocus(!pointerFocus.current);
          pointerFocus.current = false;
        }}
        onBlur={() => {
          pointerFocus.current = false;
          setKeyboardFocus(false);
        }}
        onPointerMove={() => {
          pointerFocus.current = true;
          setKeyboardFocus(false);
        }}
        data-keyboard-focus={keyboardFocus ? '' : undefined}
        className={cn(
          'h-auto cursor-default gap-2 px-1 py-1 data-[highlighted]:bg-transparent',
          '[&[data-keyboard-focus]_.cindy-segmented]:outline [&[data-keyboard-focus]_.cindy-segmented]:outline-2 [&[data-keyboard-focus]_.cindy-segmented]:outline-[var(--focus-ring)]',
        )}
      >
        <span className="min-w-0 flex-1" onClick={(event) => event.stopPropagation()}>
          <SegmentedControl
            aria-label={label}
            value={value}
            onValueChange={onChange}
            density={density}
            fullWidth
            preserveMouseFocus
            optionClassName="px-2"
            options={options.map((option) => ({
              value: option.value,
              label: option.Icon ? (
                <>
                  <option.Icon size={density === 'sm' ? 14 : 12} strokeWidth={1.8} aria-hidden />
                  {option.label}
                </>
              ) : (
                option.label
              ),
            }))}
          />
        </span>
      </DropdownMenuItem>
    </>
  );
}

const HARNESS_ICON_CLASS = 'text-[var(--cmd-palette-item-meta)]';

function PluginHarnessMenuItem({
  harness,
  checked,
  onToggle,
}: {
  harness: SidebarPluginHarness;
  checked: boolean;
  onToggle: () => void;
}) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const { received, loaded } = useProviderShareReceived();
  const taskDeviceId = harness.deviceId;
  const isSharedTask = isSharedTaskPeer(taskDeviceId);
  const agentDeviceId = harness.remoteHostId ? undefined : harness.agentDeviceId;
  const sharedPluginDeviceId = !isSharedTask && agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)
    ? agentDeviceId : undefined;
  const shareId = sharedPluginDeviceId ? providerShareIdOfAgentDeviceId(sharedPluginDeviceId) : null;
  const share = shareId ? received.find((entry) => entry.shareId === shareId) : undefined;
  const directReadable = Boolean(
    share && providerSharePickerState(share) === 'available' && share.hostCapable
    && pluginEngineKeyFromProviderId(share.providerId) !== null,
  );
  const routed = Boolean(sharedPluginDeviceId && taskDeviceId && loaded && !share);
  const resolvedDeviceId = sharedPluginDeviceId
    ? (routed ? modelCatalogKey(sharedPluginDeviceId, taskDeviceId) : sharedPluginDeviceId)
    : (isSharedTask ? taskDeviceId : (agentDeviceId ?? taskDeviceId));
  const deviceId = resolvedDeviceId === selfDeviceId ? undefined : resolvedDeviceId;
  const readRemote = sharedPluginDeviceId
    ? (routed ? harness.deviceConnected !== false : directReadable)
    : (isSharedTask ? false : (agentDeviceId ? true : harness.deviceConnected !== false));
  const { name, iconDataUrl } = usePluginEngineIdentity(harness.providerId, deviceId, { readRemote });
  return (
    <CheckMenuItem
      label={name}
      checked={checked}
      onToggle={onToggle}
      icon={<VendorIcon vendor="acp" size={14} colorClassName={HARNESS_ICON_CLASS} iconDataUrl={iconDataUrl} />}
    />
  );
}

export function SidebarFilterPopover({
  filter,
  allKnownProjects,
  dialogueCount = 0,
  pluginHarnesses = [],
  hasRemoteDevices = false,
  contextMenuPos,
  onContextMenuOpenChange,
  open,
  onOpenChange,
}: SidebarFilterPopoverProps) {
  const { t } = useTranslation();
  const { mode: taskListMode, switchMode, showIntro: showInboxIntro, intro: inboxIntro } = useTaskListModeSwitch();
  const inboxMode = taskListMode === 'inbox';
  const projectKeyScope = useRemoteProjectKeyScope(window.electronAPI.platform);
  const selectedMachineForOrder = useEffectiveSelectedMachineId();
  const localHostProjectOrder = useLocalHostProjectOrder();
  const remoteHostProjectOrders = useRemoteHostProjectOrders(selectedMachineForOrder);
  const projectOrderScope = projectOrderWriteScopeForSelection(selectedMachineForOrder);
  const isContextMode = contextMenuPos !== undefined;
  const {
    status,
    projects,
    projectsAsSet,
    creators,
    creatorOptions,
    pluginSources = 'all',
    pluginSourceOptions = [],
    setPluginSources,
    toggleCreator,
    setCreatorsAll,
    setCreatorsNone,
    isFilterActive,
    vendor,
    lastActivity,
    groupBy,
    groupDialogue,
    groupAutomation,
    groupIm = false,
    groupPlugin,
    groupDevice,
    sortBy,
    projectOrder,
    manualProjectOrder,
    hideAutomations,
    hideIm = false,
    hideTaskCreated,
    hideGroupChat = false,
    hideEmptyProjects = false,
    setStatus,
    toggleProject,
    setProjectsAll,
    resetContentFilters,
    setVendor,
    toggleVendor,
    setLastActivity,
    setGroupBy,
    setGroupDialogue,
    setGroupAutomation,
    setGroupIm,
    setGroupPlugin,
    setGroupDevice,
    setSortBy,
    setHideAutomations,
    setHideIm,
    setHideTaskCreated,
    setHideGroupChat,
    setHideEmptyProjects,
    setProjectOrder: setViewerProjectOrder,
  } = filter;

  const { fields: taskInfoFields, toggleField: toggleTaskInfoField } = useTaskInfoFields();

  const { mode: mainViewMode, setMode: setMainViewMode } = useSidebarMainViewMode();

  const statusValue = optionLabel(STATUS_OPTIONS, status, t);
  const lastActivityValue = optionLabel(LAST_ACTIVITY_OPTIONS, lastActivity, t);
  const groupChoices = [
    ...(hasRemoteDevices
      ? [{
          key: 'device', Icon: Monitor, checked: groupDevice, onToggle: () => setGroupDevice(!groupDevice),
          hintKey: 'ccAgent.sidebar.filterGroupByHint.device',
        }]
      : []),
    {
      key: 'project', Icon: Folder, checked: groupBy !== 'flat',
      onToggle: () => setGroupBy(groupBy !== 'flat' ? 'flat' : 'project'),
      hintKey: undefined,
    },
    {
      key: 'worktree', Icon: GitBranch, checked: groupBy === 'worktree',
      onToggle: () => setGroupBy(groupBy === 'worktree' ? 'project' : 'worktree'),
      hintKey: 'ccAgent.sidebar.filterGroupByHint.worktree',
    },
    {
      key: 'dialogue', Icon: MessageSquare, checked: groupDialogue, onToggle: () => setGroupDialogue(!groupDialogue),
      hintKey: 'ccAgent.sidebar.filterGroupByHint.dialogue',
    },
    {
      key: 'automation', Icon: Timer, checked: groupAutomation, onToggle: () => setGroupAutomation(!groupAutomation),
      hintKey: 'ccAgent.sidebar.filterGroupByHint.automation',
    },
    ...(setGroupIm
      ? [{
          key: 'im', Icon: MessageCircle, checked: groupIm, onToggle: () => setGroupIm(!groupIm),
          hintKey: 'ccAgent.sidebar.filterGroupByHint.im',
        }]
      : []),
    {
      key: 'plugin', Icon: Puzzle, checked: groupPlugin, onToggle: () => setGroupPlugin(!groupPlugin),
      hintKey: undefined,
    },
  ];
  const activeGroups = groupChoices.filter((choice) => choice.checked);
  const groupByValue =
    activeGroups
      .map((choice) => t(choice.key === 'plugin' ? 'sidebar.tabs.plugins' : `ccAgent.sidebar.groupSummary.${choice.key}`))
      .join(t('ccAgent.sidebar.taskInfoSummarySeparator')) || t('ccAgent.sidebar.filterSummaryNone');
  const sortByValue = optionLabel(SORT_BY_OPTIONS, sortBy, t);
  const hostSnapshotForWrite =
    projectOrderScope.kind === 'host' && projectOrderScope.deviceId === null
      ? localHostProjectOrder.snapshot
      : projectOrderScope.kind === 'host' && projectOrderScope.deviceId
        ? remoteHostProjectOrders.orders.get(projectOrderScope.deviceId)
        : undefined;
  const scopedProjectOrder: FilterProjectOrder = resolveDisplayedProjectOrder(
    projectOrderScope,
    hostSnapshotForWrite,
    { manualProjectOrder, projectOrder },
    projectOrderScope.kind === 'host' && projectOrderScope.deviceId === null
      ? localHostProjectOrder.snapshot.manualProjectOrder
      : projectOrderScope.kind === 'host' && projectOrderScope.deviceId
        ? (controllerManualOrderForDevice(projectOrderScope.deviceId, hostSnapshotForWrite) ?? [])
        : [],
  ).projectOrder;
  const setProjectOrder = (next: FilterProjectOrder) => {
    if (
      projectOrderScope.kind === 'viewer' ||
      groupBy === 'flat' ||
      projectOrderWriteLedger(projectOrderScope, hostSnapshotForWrite) === 'viewer'
    ) {
      setViewerProjectOrder(next);
      return;
    }
    const hostKeys =
      projectOrderScope.deviceId === null
        ? allKnownProjects
            .map((project) => project.projectKey)
            .filter((key) => key.startsWith('local:'))
        : allKnownProjects
            .map((project) => project.projectKey)
            .filter((key) =>
              key.startsWith(`device:${encodeURIComponent(projectOrderScope.deviceId!)}:`),
            );
    if (next === 'custom') {
      if (projectOrderScope.deviceId === null) {
        void localHostProjectOrder
          .apply({
            manualProjectOrder:
              localHostProjectOrder.snapshot.manualProjectOrder.length > 0
                ? localHostProjectOrder.snapshot.manualProjectOrder
                : hostKeys,
            projectOrder: 'custom',
          })
          .then((result) => {
            if (result.kind === 'unavailable') setViewerProjectOrder('custom');
          });
        return;
      }
      void remoteHostProjectOrders
        .apply(projectOrderScope.deviceId, {
          initialManualProjectOrder: hostKeys,
          projectOrder: 'custom',
        })
        .then((result) => {
          if (result.kind === 'unavailable') setViewerProjectOrder('custom');
        });
      return;
    }
    if (projectOrderScope.deviceId === null) {
      void localHostProjectOrder.apply({
        manualProjectOrder: localHostProjectOrder.snapshot.manualProjectOrder,
        projectOrder: 'activity',
      });
      return;
    }
    void remoteHostProjectOrders.apply(projectOrderScope.deviceId, {
      projectOrder: 'activity',
    });
  };
  const projectValue =
    projects === 'all'
      ? t('ccAgent.sidebar.filterAllText')
      : t('ccAgent.sidebar.filterSelectedProjects', { count: projects.length });

  const creatorValue = creators === 'all' ? t('ccAgent.sidebar.filterCreatorsAny')
    : creators === 'none' ? t('ccAgent.sidebar.filterCreatorsNone')
    : creators.length === 1
      ? (creatorOptions.find(bot => taskCreatorFilterKey(bot) === creators[0])?.name
        ?? t('ccAgent.sidebar.filterSelectedCreators', { count: creators.length }))
      : t('ccAgent.sidebar.filterSelectedCreators', { count: creators.length });

  const builtinHarnessKeys: readonly string[] = BUILTIN_HARNESS_KEYS;
  const vendorValue =
    vendor === 'all'
      ? t('ccAgent.sidebar.filterVendor.all')
      : vendor.length === 1 && builtinHarnessKeys.includes(vendor[0])
        ? t(`ccAgent.sidebar.filterVendor.${vendor[0]}`)
        : t('ccAgent.sidebar.filterSelectedHarnesses', { count: vendor.length });
  const harnessChecked = (key: string) => vendor === 'all' || vendor.includes(key);

  const hideChoices = [
    {
      key: 'automations', Icon: Timer, checked: hideAutomations,
      onToggle: () => setHideAutomations(!hideAutomations),
    },
    ...(setHideIm
      ? [{
          key: 'im', Icon: MessageCircle, checked: hideIm,
          onToggle: () => setHideIm(!hideIm),
        }]
      : []),
    {
      key: 'taskCreated', Icon: CornerDownRight, checked: hideTaskCreated,
      onToggle: () => setHideTaskCreated(!hideTaskCreated),
    },
    {
      key: 'teammates', Icon: Users, checked: creators === 'none',
      onToggle: () => (creators === 'none' ? setCreatorsAll() : setCreatorsNone()),
    },
    ...(setHideGroupChat
      ? [{
          key: 'groupChat', Icon: MessagesSquare, checked: hideGroupChat,
          onToggle: () => setHideGroupChat(!hideGroupChat),
        }]
      : []),
    ...(canHideEmptyProjects(filter, taskListMode) && setHideEmptyProjects
      ? [{
          key: 'emptyProjects', Icon: Folder, checked: hideEmptyProjects,
          onToggle: () => setHideEmptyProjects(!hideEmptyProjects),
        }]
      : []),
  ];
  const activeHides = hideChoices.filter((choice) => choice.checked);
  const hideValue =
    activeHides
      .map((choice) => t(`ccAgent.sidebar.hideOptions.${choice.key}`))
      .join(t('ccAgent.sidebar.taskInfoSummarySeparator')) || t('ccAgent.sidebar.filterSummaryNone');

  const narrowFilterCount = sidebarNarrowFilterCount(filter);
  const filterSummary =
    narrowFilterCount > 0
      ? t('ccAgent.sidebar.filterSummaryActive', { count: narrowFilterCount })
      : t('ccAgent.sidebar.filterSummaryNone');

  const summaryFields = taskInfoFields.length > 5 ? taskInfoFields.slice(0, 4) : taskInfoFields;
  const taskInfoSummary =
    taskInfoFields.length > 0
      ? taskInfoFields
          .map((field) =>
            t(TASK_INFO_OPTIONS.find((option) => option.value === field)?.labelKey ?? ''),
          )
          .join(t('ccAgent.sidebar.taskInfoSummarySeparator'))
      : t('ccAgent.sidebar.taskInfoSummaryNone');
  const taskInfoIsDefault =
    taskInfoFields.length === DEFAULT_TASK_INFO_FIELDS.length &&
    DEFAULT_TASK_INFO_FIELDS.every((field) => taskInfoFields.includes(field));
  const orderedMetaFields = taskInfoFields.filter((field) =>
    TASK_META_OPTIONS.some((option) => option.value === field),
  );
  const metaOrderHint = (field: TaskInfoField) => {
    const position = orderedMetaFields.indexOf(field);
    return orderedMetaFields.length > 1 && position >= 0 ? String(position + 1) : undefined;
  };

  const baseAriaLabel = inboxMode ? [t('ccAgent.sidebar.organizeSidebar'), filterSummary].join(' · ') : t('ccAgent.sidebar.filterAria', {
    status: statusValue,
    vendor: vendorValue,
    lastActivity: lastActivityValue,
    groupBy: groupByValue,
    sortBy: sortByValue,
    projects: projectValue,
    creators: creatorValue,
  });
  const ariaLabel = Array.isArray(filter.tags)
    ? [baseAriaLabel, t('taskTags.title'), t('ccAgent.sidebar.filterSelectedTags', { count: filter.tags.length })].join(' · ')
    : baseAriaLabel;

  const closeMenu = () => {
    if (isContextMode) onContextMenuOpenChange?.(false);
    else onOpenChange?.(false);
  };

  return (
    <>
    <DropdownMenu
      modal={false}
      {...(isContextMode
        ? {
            open: contextMenuPos !== null,
            onOpenChange: (next: boolean) => onContextMenuOpenChange?.(next),
          }
        : open !== undefined
          ? { open, onOpenChange }
          : null)}
    >
      <DropdownMenuTrigger asChild>
        {isContextMode ? (
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: contextMenuPos?.x ?? 0,
              top: contextMenuPos?.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        ) : (
          <Tip text={t('ccAgent.sidebar.organizeSidebar')} side="bottom">
            <button
              type="button"
              aria-label={ariaLabel}
              aria-pressed={inboxMode ? narrowFilterCount + activeHides.length > 0 : isFilterActive}
              className={cn(
                'relative flex h-7 w-7 items-center justify-center rounded-lg',
                'text-[var(--sidebar-list-muted)]',
                'transition-colors hover:text-[var(--sidebar-nav-text)]',
              )}
            >
              <SlidersHorizontal size={14} strokeWidth={2} />
            </button>
          </Tip>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="start"
        sideOffset={isContextMode ? 2 : 8}
        collisionPadding={8}
        className="w-[288px]"
      >
        <MountedMenuContent>
          {() => (
            <div className="max-h-[calc(var(--radix-dropdown-menu-content-available-height)-0.75rem)] overflow-x-hidden overflow-y-auto">
              <SegmentedMenuRow
                label={t('ccAgent.sidebar.taskListMode.heading')}
                density="sm"
                value={taskListMode}
                options={TASK_LIST_MODE_OPTIONS.map(({ value, Icon }) => ({
                  value,
                  Icon,
                  label: t(`ccAgent.sidebar.taskListMode.${value}`),
                }))}
                onChange={(next) => {
                  if (switchMode(next)) closeMenu();
                }}
              />
              <DropdownMenuSeparator />
              <SectionCollapse collapsed={inboxMode}>
                <MenuSubRow
                  label={t('ccAgent.sidebar.filterGroupByHeading')}
                  value={groupByValue}
                  valueNode={
                    activeGroups.length > 0 ? (
                      <IconSummary icons={activeGroups.map((choice) => choice.Icon)} />
                    ) : undefined
                  }
                  Icon={SidebarGroupsIcon}
                  contentClassName="w-max min-w-[220px] max-w-[340px]"
                >
                  {groupChoices.map((choice) => (
                    <CheckMenuItem
                      key={choice.key}
                      label={t(choice.key === 'plugin' ? 'sidebar.tabs.plugins' : `ccAgent.sidebar.filterGroupBy.${choice.key}`)}
                      checked={choice.checked}
                      onToggle={choice.onToggle}
                      Icon={choice.Icon}
                      hint={choice.hintKey ? t(choice.hintKey) : undefined}
                    />
                  ))}
                </MenuSubRow>
                <MenuSubRow
                  label={t('ccAgent.sidebar.filterSortByHeading')}
                  value={sortByValue}
                  Icon={ArrowDownWideNarrow}
                  contentClassName="w-max min-w-[220px] max-w-[340px]"
                >
                  <DropdownMenuGroup aria-label={t('ccAgent.sidebar.filterTaskSortHeading')}>
                    <DropdownMenuLabel>{t('ccAgent.sidebar.filterTaskSortHeading')}</DropdownMenuLabel>
                    {SORT_BY_OPTIONS.map((option) => (
                      <SelectMenuItem
                        key={option.value}
                        label={t(option.menuLabelKey ?? option.labelKey)}
                        selected={sortBy === option.value}
                        Icon={option.Icon}
                        onSelect={() => setSortBy(option.value)}
                        hint={option.hintKey ? t(option.hintKey) : undefined}
                        tip={option.tipKey ? t(option.tipKey) : undefined}
                      />
                    ))}
                  </DropdownMenuGroup>
                  {groupBy !== 'flat' && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuGroup aria-label={t('ccAgent.sidebar.filterProjectOrderHeading')}>
                        <DropdownMenuLabel>{t('ccAgent.sidebar.filterProjectOrderHeading')}</DropdownMenuLabel>
                        {PROJECT_ORDER_OPTIONS.map((option) => (
                          <SelectMenuItem
                            key={option.value}
                            label={t(option.labelKey)}
                            selected={scopedProjectOrder === option.value}
                            Icon={option.Icon}
                            onSelect={() => setProjectOrder(option.value)}
                            hint={option.hintKey ? t(option.hintKey) : undefined}
                            tip={option.tipKey ? t(option.tipKey) : undefined}
                          />
                        ))}
                      </DropdownMenuGroup>
                    </>
                  )}
                </MenuSubRow>
                <DropdownMenuSeparator />
                <MenuSubRow
                  label={t('ccAgent.sidebar.taskStatusHeading')}
                  value={statusValue}
                  valueEmphasized={status !== 'active'}
                  Icon={Archive}
                >
                  {STATUS_OPTIONS.map((option) => (
                    <SelectMenuItem
                      key={option.value}
                      label={t(option.labelKey)}
                      selected={status === option.value}
                      onSelect={() => setStatus(option.value)}
                    />
                  ))}
                </MenuSubRow>
              </SectionCollapse>
              <MenuSubRow
                label={t('ccAgent.sidebar.filterHeading')}
                value={filterSummary}
                valueEmphasized={narrowFilterCount > 0}
                Icon={Filter}
                contentClassName={cn('w-[280px]', FILTER_MENU_VIEWPORT)}
              >
                {setPluginSources && (pluginSourceOptions.length > 0 || pluginSources !== 'all') && (
                  <MenuSubRow label={t('mcpApps.sessionSource')} Icon={Filter}
                    value={Array.isArray(pluginSources) ? pluginSources.map(item => item.name).join(' · ')
                      : t(`mcpApps.sessionSource_${pluginSources}`)}>
                    {(['all', 'ordinary', 'plugins'] as const).map(value => <SelectMenuItem
                      key={value} label={t(`mcpApps.sessionSource_${value}`)}
                      selected={pluginSources === value} onSelect={() => setPluginSources(value)} />)}
                    {[...new Map([...(Array.isArray(pluginSources) ? pluginSources : []), ...pluginSourceOptions]
                      .map(item => [item.instanceId, item])).values()].map(item => <CheckMenuItem
                      key={item.instanceId} label={item.name}
                      checked={Array.isArray(pluginSources) && pluginSources.some(source => source.instanceId === item.instanceId)}
                      onToggle={() => {
                        const current = Array.isArray(pluginSources) ? pluginSources : [];
                        const next = current.some(source => source.instanceId === item.instanceId)
                          ? current.filter(source => source.instanceId !== item.instanceId) : [...current, item];
                        setPluginSources(next.length ? next : 'all');
                      }} />)}
                  </MenuSubRow>
                )}
                <MenuSubRow
                  label={t('ccAgent.sidebar.filterProjectsHeading')}
                  value={projectValue}
                  Icon={Folder}
                >
                  <DropdownMenuItem
                    onSelect={(event) => {
                      event.preventDefault();
                      setProjectsAll();
                    }}
                    className={MENU_ITEM_CLASS}
                  >
                    <MenuItemIcon Icon={Folders} />
                    <span className="truncate">{t('ccAgent.sidebar.filterAllProjects')}</span>
                    {projects === 'all' && (
                      <Check
                        size={15}
                        className="ml-auto shrink-0 text-[var(--msg-assistant-text)]"
                      />
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <div className="max-h-[256px] overflow-y-auto">
                    <DropdownMenuItem
                      onSelect={(event) => {
                        event.preventDefault();
                        toggleProject(DIALOGUE_FILTER_KEY);
                      }}
                      className={MENU_ITEM_CLASS}
                    >
                      <MenuItemIcon Icon={MessageSquare} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{t('ccAgent.sidebar.dialogues')}</span>
                      </span>
                      <span className="shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">
                        {dialogueCount}
                      </span>
                      {(projects === 'all' ||
                        (projectsAsSet?.has(DIALOGUE_FILTER_KEY) ?? false)) && (
                        <Check size={15} className="shrink-0 text-[var(--msg-assistant-text)]" />
                      )}
                    </DropdownMenuItem>
                    {allKnownProjects.map((project) => {
                      if (isTeammateProjectPath(project.workingDir)) return null;
                      const selected =
                        projects === 'all' ||
                        (projectsAsSet != null &&
                          projectFilterIncludes(projectsAsSet, project.projectKey, projectKeyScope));
                      const remoteIdentity = getRemoteProjectMachineIdentity(project);
                      return (
                        <div key={project.projectKey} className="flex items-center">
                          <DropdownMenuItem
                            onSelect={(event) => {
                              event.preventDefault();
                              toggleProject(project.projectKey);
                            }}
                            className={cn(MENU_ITEM_CLASS, 'min-w-0 flex-1')}
                          >
                            {project.scope === 'remote' ? (
                              <Tip text={remoteIdentity?.displayLabel ?? project.remoteHostId ?? ''}>
                                <Globe
                                  size={14}
                                  strokeWidth={2}
                                  className="shrink-0 text-[var(--folder-item-icon)]"
                                />
                              </Tip>
                            ) : (
                              <MenuItemIcon Icon={Folder} />
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block truncate">{project.displayName}</span>
                              {remoteIdentity ? (
                                <span className="block truncate text-xs text-[var(--cmd-palette-item-meta)]">
                                  {remoteIdentity.displayLabel}
                                </span>
                              ) : null}
                            </span>
                            <span className="shrink-0 text-xs text-[var(--cmd-palette-item-meta)]">
                              {project.sessions.length}
                            </span>
                            {selected && (
                              <Check
                                size={15}
                                className="shrink-0 text-[var(--msg-assistant-text)]"
                              />
                            )}
                          </DropdownMenuItem>
                          <HideProjectMenuItem project={project} compact />
                        </div>
                      );
                    })}
                  </div>
                </MenuSubRow>

                <TagFilterMenu filter={filter} />
                <MenuSubRow label={t('ccAgent.sidebar.filterCreatorsHeading')} value={creatorValue} Icon={Users}>
                  <SelectMenuItem label={t('ccAgent.sidebar.filterCreatorsAny')} selected={creators === 'all'}
                    onSelect={setCreatorsAll} Icon={Users} />
                  {creatorOptions.length > 0 && <DropdownMenuSeparator />}
                  <div className="max-h-[256px] overflow-y-auto">
                    {creatorOptions.map(bot => {
                      const key = taskCreatorFilterKey(bot);
                      return (
                        <DropdownMenuItem key={key} className={cn(MENU_ITEM_CLASS, bot.deviceName && 'h-auto min-h-8 items-start')}
                          role="menuitemcheckbox" aria-label={[bot.name, bot.deviceName].filter(Boolean).join(' ')} aria-checked={Array.isArray(creators) && creators.includes(key)}
                          onSelect={event => { event.preventDefault(); toggleCreator(key); }}>
                          <BotAvatar bot={bot} size="xs" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate" title={bot.name}>{bot.name}</span>
                            {bot.deviceName && <span className="block truncate text-xs text-[var(--cmd-palette-item-meta)]" title={bot.deviceName}>{bot.deviceName}</span>}
                          </span>
                          {Array.isArray(creators) && creators.includes(key) &&
                            <Check size={15} className={cn('shrink-0 text-[var(--msg-assistant-text)]', bot.deviceName && 'mt-0.5')} />}
                        </DropdownMenuItem>
                      );
                    })}
                  </div>
                </MenuSubRow>

                <MenuSubRow
                  label={t('ccAgent.sidebar.filterAgentHeading')}
                  value={vendorValue}
                  Icon={Bot}
                  contentClassName="w-max min-w-[220px] max-w-[340px]"
                >
                  <SelectMenuItem
                    label={t('ccAgent.sidebar.filterVendor.all')}
                    selected={vendor === 'all'}
                    onSelect={() => setVendor('all')}
                    Icon={Layers}
                  />
                  <DropdownMenuSeparator />
                  <div className="max-h-[256px] overflow-y-auto">
                    {BUILTIN_HARNESS_KEYS.map((key) => (
                      <CheckMenuItem
                        key={key}
                        label={t(`ccAgent.sidebar.filterVendor.${key}`)}
                        checked={harnessChecked(key)}
                        onToggle={() => toggleVendor(key)}
                        icon={<VendorIcon vendor={key} size={14} colorClassName={HARNESS_ICON_CLASS} />}
                      />
                    ))}
                    {pluginHarnesses.length > 0 && (
                      <DropdownMenuLabel>{t('ccAgent.sidebar.filterVendorPluginHeading')}</DropdownMenuLabel>
                    )}
                    {pluginHarnesses.map((harness) => (
                      <PluginHarnessMenuItem
                        key={harness.key}
                        harness={harness}
                        checked={harnessChecked(harness.key)}
                        onToggle={() => toggleVendor(harness.key)}
                      />
                    ))}
                  </div>
                </MenuSubRow>

                <DropdownMenuSeparator />
                <SegmentedMenuRow
                  label={t('ccAgent.sidebar.filterLastActivityHeading')}
                  heading
                  value={lastActivity}
                  options={LAST_ACTIVITY_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
                  onChange={setLastActivity}
                />
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={(event) => {
                    event.preventDefault();
                    resetContentFilters();
                  }}
                  disabled={narrowFilterCount === 0}
                  className={MENU_ITEM_CLASS}
                >
                  <MenuItemIcon Icon={RotateCcw} />
                  <span className="truncate text-[var(--text-secondary)]">
                    {t('ccAgent.sidebar.filterReset')}
                  </span>
                </DropdownMenuItem>
              </MenuSubRow>
              <MenuSubRow
                label={t('ccAgent.sidebar.hideHeading')}
                value={hideValue}
                valueNode={
                  activeHides.length > 0 ? (
                    <IconSummary icons={activeHides.map((choice) => choice.Icon)} />
                  ) : undefined
                }
                valueEmphasized={activeHides.length > 0}
                Icon={EyeOff}
                contentClassName="w-max min-w-[220px] max-w-[340px]"
              >
                {hideChoices.map((choice) => (
                  <CheckMenuItem
                    key={choice.key}
                    label={t(`ccAgent.sidebar.hideOptions.${choice.key}`)}
                    checked={choice.checked}
                    onToggle={choice.onToggle}
                    Icon={choice.Icon}
                  />
                ))}
              </MenuSubRow>

              <DropdownMenuSeparator />

              <MenuSubRow
                label={t('ccAgent.sidebar.displayHeading')}
                value={optionLabel(MAIN_VIEW_OPTIONS, mainViewMode, t)}
                Icon={MAIN_VIEW_OPTIONS.find((option) => option.value === mainViewMode)?.Icon}
              >
                {MAIN_VIEW_OPTIONS.map((option) => (
                  <SelectMenuItem
                    key={option.value}
                    label={t(option.labelKey)}
                    selected={mainViewMode === option.value}
                    Icon={option.Icon}
                    onSelect={() => setMainViewMode(option.value)}
                  />
                ))}
              </MenuSubRow>
              <MenuSubRow
                label={t('ccAgent.sidebar.taskInfoHeading')}
                contentClassName="w-max min-w-[220px] max-w-[340px]"
                value={taskInfoSummary}
                Icon={Info}
                valueNode={
                  taskInfoFields.length > 0 ? (
                    <span className="flex items-center justify-end gap-1.5">
                      {summaryFields.map((field) => {
                        const Icon = TASK_INFO_OPTIONS.find(
                          (option) => option.value === field,
                        )?.Icon;
                        return Icon ? (
                          <Icon
                            key={field}
                            size={14}
                            strokeWidth={1.8}
                            className="shrink-0"
                            aria-hidden
                          />
                        ) : null;
                      })}
                      {summaryFields.length < taskInfoFields.length && (
                        <span aria-hidden>+{taskInfoFields.length - summaryFields.length}</span>
                      )}
                    </span>
                  ) : undefined
                }
                valueEmphasized={!taskInfoIsDefault}
              >
                <DropdownMenuLabel>{t('ccAgent.sidebar.taskInfoSection.identity')}</DropdownMenuLabel>
                {TASK_IDENTITY_OPTIONS.map((option) => (
                  <CheckMenuItem
                    key={option.value}
                    label={t(option.labelKey)}
                    checked={taskInfoFields.includes(option.value)}
                    onToggle={() => toggleTaskInfoField(option.value)}
                    Icon={option.Icon}
                    tip={option.value === 'project' ? t('ccAgent.sidebar.taskInfo.projectPinnedHint') : undefined}
                  />
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('ccAgent.sidebar.taskInfoSection.meta')}</DropdownMenuLabel>
                {TASK_META_OPTIONS.map((option) => (
                  <CheckMenuItem
                    key={option.value}
                    label={t(option.labelKey)}
                    checked={taskInfoFields.includes(option.value)}
                    onToggle={() => toggleTaskInfoField(option.value)}
                    Icon={option.Icon}
                    hint={metaOrderHint(option.value)}
                  />
                ))}
              </MenuSubRow>
              <DeviceViewChoice>
                {({ view, change }) => (
                  <MenuSubRow
                    label={t('ccAgent.sidebar.deviceView.deviceBar')}
                    value={optionLabel(DEVICE_VIEW_OPTIONS, view, t)}
                    valueEmphasized={view === 'devices'}
                    Icon={Monitor}
                  >
                    {DEVICE_VIEW_OPTIONS.map((option) => (
                      <SelectMenuItem
                        key={option.value}
                        label={t(option.labelKey)}
                        selected={view === option.value}
                        Icon={option.Icon}
                        onSelect={() => change(option.value)}
                      />
                    ))}
                  </MenuSubRow>
                )}
              </DeviceViewChoice>
              <SectionCollapse collapsed={!inboxMode}>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={showInboxIntro} className={MENU_ITEM_CLASS}>
                  <MenuItemIcon Icon={Lightbulb} />
                  <span className="truncate" title={t('ccAgent.sidebar.taskListMode.inboxTips')}>
                    {t('ccAgent.sidebar.taskListMode.inboxTips')}
                  </span>
                </DropdownMenuItem>
              </SectionCollapse>
            </div>
          )}
        </MountedMenuContent>
      </DropdownMenuContent>
    </DropdownMenu>
    {inboxIntro}
    </>
  );
}
