import type { SettingsSearchContext, SettingsSearchEntry } from './settingsSearchTypes';
import type { ComponentType, ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import type { LucideProps } from 'lucide-react';
import {
  Boxes,
  ChartColumn,
  CircleDollarSign,
  CircleHelp,
  Database,
  FileUp,
  Info,
  Keyboard,
  MessageCircle,
  Mic,
  MonitorCog,
  MonitorSmartphone,
  Palette,
  Plug,
  Settings2,
  Sparkles,
  Wrench,
  Users,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { THEME_DECOR_PANE_PROPS, themeDecorRowProps } from '@/themes/decorationHooks';
import { TAB_LABEL_KEY, type SettingsTab, type VisibleSettingsTab } from '@/lib/tabLabels';
import { SettingsSearchBox } from './SettingsSearchBox';
import type { SettingsSearchDocument } from './settingsSearchCatalog';
import type { PluginSettingsPage } from './pluginSettingsNavigation';

const NAV_ITEM_CLASS = 'relative flex h-9 items-center gap-2.5 rounded-full px-3 text-sm transition-colors';
const NAV_ITEM_IDLE_CLASS =
  'border border-transparent text-[var(--settings-menu-text)] hover:bg-sidebar-item-hover';
const NAV_ITEM_ACTIVE_CLASS =
  'border border-[var(--sidebar-item-active-border)] bg-sidebar-item-active font-medium text-[var(--sidebar-item-active-foreground)]';

/** Screen + top capsule: the Dynamic Island silhouette, not a generic window. */
function AgentIslandNavIcon({
  size = 15,
  strokeWidth = 1.8,
  className,
  ...props
}: LucideProps): ReactElement {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...props}
    >
      <rect x="4.5" y="4.5" width="15" height="15" rx="3.75" />
      <rect x="7" y="6.25" width="10" height="3.6" rx="1.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

type SettingsNavIcon = ComponentType<LucideProps>;

const TAB_ICON: Record<VisibleSettingsTab, SettingsNavIcon> = {
  general: Settings2,
  appearance: Palette,
  billing: CircleDollarSign,
  usage: ChartColumn,
  personalization: Sparkles,
  providers: Boxes,
  'model-groups': Sparkles,
  'voice-input': Mic,
  shortcuts: Keyboard,
  'agent-island': AgentIslandNavIcon,
  import: FileUp,
  'remote-control': MonitorSmartphone,
  'shared-tasks': Users,
  ghosts: Plug,
  'builtin-tools': Wrench,
  'computer-use': MonitorCog,
  'im-bot': MessageCircle,
  help: CircleHelp,
  about: Info,
  storage: Database,
};

/** A category of the page that is not a settings tab. */
interface SettingsNavExtraTab {
  id: string;
  label: string;
  icon: SettingsNavIcon;
  selected: boolean;
  onSelect(): void;
}

interface SettingsSidebarNavProps {
  requestedQuery?: string;
  tabIds: readonly VisibleSettingsTab[];
  /** Categories search looks in; the listed tabs when not given. */
  searchTabIds?: readonly VisibleSettingsTab[];
  searchContext?: SettingsSearchContext;
  allowSearchEntry?: (entry: SettingsSearchEntry) => boolean;
  activeTab: SettingsTab | null;
  activePanelId?: string;
  leadingTab?: SettingsNavExtraTab;
  extraTabs?: readonly SettingsNavExtraTab[];
  /** `extraTabs` go just before the first listed of these tabs; after every tab when none is listed. */
  extraTabsBefore?: readonly VisibleSettingsTab[];
  trailingTab?: SettingsNavExtraTab;
  onSelectTab: (tab: SettingsTab) => void;
  onSelectSearchResult?: (result: { tab: SettingsTab; sectionId: string }) => void;
  pluginPages?: readonly PluginSettingsPage[];
  pluginSearchDocuments?: readonly SettingsSearchDocument[];
  selectedPluginPage?: string;
  onSelectPluginPage?: (page: PluginSettingsPage) => void;
}

/** Settings left nav. Every item is an in-panel tab with a matching lucide mark. */
export function SettingsSidebarNav({
  requestedQuery,
  tabIds,
  searchTabIds,
  searchContext,
  allowSearchEntry,
  activeTab,
  activePanelId,
  onSelectTab,
  onSelectSearchResult,
  pluginPages,
  pluginSearchDocuments,
  selectedPluginPage,
  onSelectPluginPage,
  leadingTab,
  extraTabs,
  extraTabsBefore,
  trailingTab,
}: SettingsSidebarNavProps) {
  const { t } = useTranslation();
  // 「智能路由」(model-groups) 并在模型供应商页里，是可路由的标签但不在左侧单独列出（2026-11-24 用户裁决）。
  const listed = tabIds.filter((tabId) => tabId !== 'model-groups').map((tabId) => ({
    id: tabId,
    label: t(TAB_LABEL_KEY[tabId]),
    icon: TAB_ICON[tabId],
    selected: activeTab === tabId && !selectedPluginPage,
    onSelect: () => onSelectTab(tabId),
  }));
  const before = extraTabsBefore
    ? listed.findIndex((item) => extraTabsBefore.includes(item.id))
    : -1;
  const at = before < 0 ? listed.length : before;
  const items = [
    ...(leadingTab ? [leadingTab] : []),
    ...listed.slice(0, at),
    ...(extraTabs ?? []),
    ...listed.slice(at),
    ...(trailingTab ? [trailingTab] : []),
  ];

  return (
    <>
      <SettingsSearchBox
        allowSearchEntry={allowSearchEntry}
        requestedQuery={requestedQuery}
        visibleTabIds={searchTabIds ?? tabIds}
        searchContext={searchContext}
        additionalDocuments={pluginSearchDocuments}
        onSelect={onSelectSearchResult}
      />
      <nav role="tablist" aria-label={t('settings.title')} className="flex flex-col gap-0.5" {...THEME_DECOR_PANE_PROPS}>
        {items.map(({ id: tabId, label, icon: Icon, selected, onSelect }) => {
          return (
            <button
              key={tabId}
              data-settings-search-action="Navigate to the selected settings category"
              id={`settings-tab-${tabId}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={selected && activePanelId ? activePanelId : `settings-panel-${tabId}`}
              onClick={onSelect}
              className={cn(NAV_ITEM_CLASS, selected ? NAV_ITEM_ACTIVE_CLASS : NAV_ITEM_IDLE_CLASS)}
              {...themeDecorRowProps(selected)}
            >
              <Icon
                size={15}
                strokeWidth={1.8}
                aria-hidden="true"
                className={cn(
                  'shrink-0',
                  selected
                    ? 'text-sidebar-item-active-foreground'
                    : 'text-[var(--settings-menu-text)]',
                )}
              />
              <span className="leading-none">{label}</span>
            </button>
          );
        })}
        {!!pluginPages?.length && <>
          <div className="px-3 pt-5 pb-1 text-12 text-[var(--text-secondary)]">{t('pluginUi.settings')}</div>
          {pluginPages.map(page => <button data-settings-search-action="Open plugin settings indexed from the approved manifest" key={page.id} type="button" role="tab"
            id={`settings-tab-${page.id}`} aria-selected={selectedPluginPage === page.id}
            aria-controls={page.id} onClick={() => onSelectPluginPage?.(page)}
            className={cn(NAV_ITEM_CLASS, selectedPluginPage === page.id ? NAV_ITEM_ACTIVE_CLASS : NAV_ITEM_IDLE_CLASS)}
            {...themeDecorRowProps(selectedPluginPage === page.id)}>
            <Plug size={15} strokeWidth={1.8} className="shrink-0" aria-hidden="true" />
            <span className="truncate leading-none" title={page.title}>{page.title}</span>
          </button>)}
        </>}
      </nav>
    </>
  );
}
