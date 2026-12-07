import { useState } from 'react';
import { GripVertical, Puzzle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useGhostMainViews } from '@/cindy-brain/ghostMainViews';
import { useAuth } from '@/contexts/AuthContext';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';

import { MAIN_VIEW_ICONS } from './GhostMainViewNavEntries';
import {
  DEFAULT_SIDEBAR_NAVIGATION_VISIBLE,
  SIDEBAR_NAVIGATION_ITEMS,
  SIDEBAR_NAVIGATION_ITEM_ICONS,
  appEntryId,
  getSidebarNavigationPrefs,
  ghostIdOfEntry,
  isBuiltInEntry,
  mergeAbsentOrderEntries,
  resolveSidebarNavigationOrder,
  setSidebarNavigationPrefs,
  type SidebarNavigationAppEntryId,
  type SidebarNavigationEntryId,
  type SidebarNavigationItemId,
  type SidebarNavigationPrefs,
  useSidebarNavigationPrefs,
} from './sidebarNavigationPrefs';
import { SortableList } from './SortableList';
import { Checkbox } from '@/components/ui/checkbox';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

interface SidebarNavigationCustomizeProps {
  onDone: () => void;
}

interface CustomizeDraft {
  order: SidebarNavigationEntryId[] | null;
  toggled: ReadonlyMap<SidebarNavigationEntryId, boolean>;
  resetting: boolean;
}

const newDraft = (resetting = false): CustomizeDraft => ({
  order: null,
  toggled: new Map(),
  resetting,
});

/**
 * 管理一级入口(含带主视图的插件)的勾选与顺序；草稿在“完成”时一次性提交，
 * 取消离开不会改偏好。勾选只决定入口在最外层还是收进「更多」；插件是否进侧边栏
 * 由插件自己的「在侧边栏显示」开关决定，关掉的插件不会出现在这里。
 */
export function SidebarNavigationCustomize({ onDone }: SidebarNavigationCustomizeProps) {
  const { t } = useTranslation();
  const { dataOwnerId } = useAuth();
  const { routeCapable, sidebarVisible } = useGhostMainViews();
  const defaultTopAppIds = [
    ...new Set(
      [...routeCapable, ...sidebarVisible]
        .filter((item) => item.defaultAtTop)
        .map((item) => appEntryId(item.instanceId)),
    ),
  ];
  const prefs = useSidebarNavigationPrefs(dataOwnerId, defaultTopAppIds);
  const appIds = sidebarVisible.map((item) => item.instanceId);
  const apps = new Map(sidebarVisible.map((item) => [item.instanceId, item]));
  const [draft, setDraft] = useState(() => newDraft());
  const reducedMotion = useReducedMotion();

  // Untouched rows follow the live policy or the latest saved preferences.
  const orderedItems = resolveSidebarNavigationOrder(
    draft.order ?? (draft.resetting ? SIDEBAR_NAVIGATION_ITEMS : prefs.order),
    appIds,
  );
  const isChecked = (id: SidebarNavigationEntryId, state = draft, saved: SidebarNavigationPrefs = prefs): boolean => {
    const baseline = isBuiltInEntry(id)
      ? (state.resetting ? DEFAULT_SIDEBAR_NAVIGATION_VISIBLE : saved.visible).includes(id)
      : (state.resetting ? defaultTopAppIds : saved.appsAtTop).includes(id as SidebarNavigationAppEntryId);
    return state.toggled.get(id) ?? baseline;
  };
  const labelFor = (id: SidebarNavigationEntryId) => {
    const ghostId = ghostIdOfEntry(id);
    return ghostId === null
      ? t('sidebar.navigation.items.' + id)
      : (apps.get(ghostId)?.title ?? ghostId);
  };
  // The same icon the entry shows in the sidebar, so each row is recognisable at a glance.
  const iconFor = (id: SidebarNavigationEntryId) => {
    const ghostId = ghostIdOfEntry(id);
    if (ghostId === null) return SIDEBAR_NAVIGATION_ITEM_ICONS[id as SidebarNavigationItemId];
    const app = apps.get(ghostId);
    return app ? MAIN_VIEW_ICONS[app.icon] : Puzzle;
  };
  const toggle = (id: SidebarNavigationEntryId) => {
    setDraft((current) => {
      const toggled = new Map(current.toggled);
      toggled.set(id, !isChecked(id, current));
      return { ...current, toggled };
    });
  };
  const move = (source: SidebarNavigationEntryId, target: SidebarNavigationEntryId) => {
    if (source === target) return;
    const sourceIndex = orderedItems.indexOf(source);
    const targetIndex = orderedItems.indexOf(target);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const next = orderedItems.filter((id) => id !== source);
    // Downward drops go after the target; upward drops go before it.
    next.splice(targetIndex, 0, source);
    setDraft((current) => ({ ...current, order: next }));
  };
  const moveBy = (id: SidebarNavigationEntryId, direction: -1 | 1) => {
    const index = orderedItems.indexOf(id);
    const target = orderedItems[index + direction];
    if (target) move(id, target);
  };
  const save = () => {
    const latest = getSidebarNavigationPrefs(dataOwnerId, defaultTopAppIds);
    const resolve = (id: SidebarNavigationEntryId) => isChecked(id, draft, latest);
    const toggledAppIds = [...draft.toggled.keys()].filter(
      (id): id is SidebarNavigationAppEntryId => !isBuiltInEntry(id),
    );
    const appEntries = [...new Set([...appIds.map(appEntryId), ...toggledAppIds])];
    let order = latest.order;
    if (draft.resetting) {
      // Keep a reorder made after Reset. Otherwise let future default order apply.
      const defaultOrder = resolveSidebarNavigationOrder(SIDEBAR_NAVIGATION_ITEMS, appIds);
      order = orderedItems.some((id, index) => id !== defaultOrder[index])
        ? orderedItems : [...SIDEBAR_NAVIGATION_ITEMS];
    } else if (draft.order) {
      // Plugins missing from the panel keep their saved place inside the new order.
      order = mergeAbsentOrderEntries(orderedItems, latest.order);
    }
    setSidebarNavigationPrefs(dataOwnerId, {
      order,
      visible: SIDEBAR_NAVIGATION_ITEMS.filter(resolve),
      appsAtTop: appEntries.filter(resolve),
    }, defaultTopAppIds, { editedAppIds: appEntries, reset: draft.resetting });
    onDone();
  };

  return (
    <div
      role="dialog"
      aria-label={t('sidebar.navigation.customize.title')}
      className="mx-2 mb-2 rounded-xl border border-sidebar-border bg-[var(--surface-elevated)] p-3 shadow-[shadow:var(--shadow-menu)]"
    >
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <h2 className="text-sm font-medium text-[var(--text-primary)]">
          {t('sidebar.navigation.customize.title')}
        </h2>
        <Button variant="primary" size="sm" compact onClick={save}>
          {t('sidebar.navigation.customize.done')}
        </Button>
      </div>
      {/* Pointer-driven sort shared with the sidebar lists: the whole row floats with
          the cursor and the others make room live, so the drop position is visible. */}
      <SortableList
        items={orderedItems}
        getId={(id) => id}
        onReorder={(ids) =>
          setDraft((current) => ({
            ...current,
            order: ids as SidebarNavigationEntryId[],
          }))
        }
        reducedMotion={reducedMotion}
        // Rows drag from their label or handle; only the checkbox stays a plain click.
        filter="input[type='checkbox']"
        className="flex flex-col gap-0.5"
        renderItem={(id) => {
          const visible = isChecked(id);
          const Icon = iconFor(id);
          return (
            // The whole row toggles; the shared Checkbox (DESIGN.md §4, B-10) stays the
            // focusable control and handles its own click and Space, so it stops the bubble.
            <div
              onClick={() => toggle(id)}
              className="group/nav-entry flex h-9 cursor-pointer items-center gap-2 rounded-lg px-1 hover:bg-sidebar-item-hover"
            >
              <span className="grid size-5 shrink-0 place-items-center">
                <Checkbox
                  checked={visible}
                  aria-label={labelFor(id)}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() => toggle(id)}
                />
              </span>
              <Icon
                aria-hidden="true"
                size={15}
                strokeWidth={1.8}
                className="shrink-0 text-[var(--sidebar-nav-text)]"
              />
              <span className="min-w-0 flex-1 truncate text-sm text-[var(--text-primary)]">
                {labelFor(id)}
              </span>
              <Tip
                text={t('sidebar.navigation.customize.reorder', { name: labelFor(id) })}
                side="right"
              >
                <button
                  type="button"
                  aria-label={t('sidebar.navigation.customize.reorder', { name: labelFor(id) })}
                  aria-keyshortcuts="ArrowUp ArrowDown"
                  // The handle is for dragging and arrow-key moves, not for toggling.
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                      event.preventDefault();
                      moveBy(id, event.key === 'ArrowUp' ? -1 : 1);
                    }
                  }}
                  className="grid size-7 shrink-0 cursor-grab place-items-center rounded-lg text-[var(--text-tertiary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <GripVertical aria-hidden="true" size={16} />
                </button>
              </Tip>
            </div>
          );
        }}
      />
      <ResetGroupButton
        className="mt-2"
        onClick={() => setDraft(newDraft(true))}
        label={t('sidebar.navigation.customize.reset')}
      />
    </div>
  );
}
