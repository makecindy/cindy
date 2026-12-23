import { PluginNavIcon } from '@/cindy-brain/PluginNavIcon';
import { useState } from 'react';
import { GripVertical, Pin, PinOff, Puzzle } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useGhostMainViews } from '@/cindy-brain/ghostMainViews';
import { useAuth } from '@/contexts/AuthContext';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';

import { MAIN_VIEW_ICONS } from './GhostMainViewNavEntries';
import {
  DEFAULT_SIDEBAR_NAVIGATION_VISIBLE,
  MAX_PINNED_SIDEBAR_APPS,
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
  onCancel?: () => void;
}

interface CustomizeDraft {
  order: SidebarNavigationEntryId[] | null;
  toggled: ReadonlyMap<SidebarNavigationEntryId, boolean>;
  resetting: boolean;
  pinnedApps: SidebarNavigationAppEntryId[] | null;
}

const newDraft = (resetting = false): CustomizeDraft => ({
  order: null,
  toggled: new Map(),
  resetting,
  pinnedApps: resetting ? [] : null,
});

export function SidebarNavigationCustomize({
  onDone,
  onCancel = onDone,
}: SidebarNavigationCustomizeProps) {
  const { t } = useTranslation();
  const { dataOwnerId } = useAuth();
  const { declared, sidebarVisible } = useGhostMainViews();
  const defaultTopAppIds = [
    ...new Set(
      [...declared, ...sidebarVisible]
        .filter((item) => item.defaultAtTop)
        .map((item) => appEntryId(item.instanceId)),
    ),
  ];
  const prefs = useSidebarNavigationPrefs(dataOwnerId, defaultTopAppIds);
  const appIds = sidebarVisible.map((item) => item.instanceId);
  const apps = new Map(sidebarVisible.map((item) => [item.instanceId, item]));
  const [draft, setDraft] = useState(() => newDraft());
  const reducedMotion = useReducedMotion();
  const pinnedApps = draft.pinnedApps ?? prefs.pinnedApps ?? [];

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
  const isActivePin = (
    id: SidebarNavigationAppEntryId,
    state: CustomizeDraft,
    saved: SidebarNavigationPrefs = prefs,
  ) => apps.has(ghostIdOfEntry(id) ?? '') && isChecked(id, state, saved);
  const pinLimitReached =
    pinnedApps.filter((id) => isActivePin(id, draft)).length >= MAX_PINNED_SIDEBAR_APPS;
  const labelFor = (id: SidebarNavigationEntryId) => {
    const ghostId = ghostIdOfEntry(id);
    return ghostId === null
      ? t('sidebar.navigation.items.' + id)
      : (apps.get(ghostId)?.title ?? ghostId);
  };
  const iconFor = (id: SidebarNavigationEntryId) => {
    const ghostId = ghostIdOfEntry(id);
    if (ghostId === null) return SIDEBAR_NAVIGATION_ITEM_ICONS[id as SidebarNavigationItemId];
    const app = apps.get(ghostId);
    return app ? MAIN_VIEW_ICONS[app.icon] : Puzzle;
  };
  const toggle = (id: SidebarNavigationEntryId) => {
    setDraft((current) => {
      const toggled = new Map(current.toggled);
      const checked = !isChecked(id, current);
      toggled.set(id, checked);
      const pinned = current.pinnedApps ?? prefs.pinnedApps;
      if (!checked && !isBuiltInEntry(id) && pinned?.includes(id)) {
        return { ...current, toggled, pinnedApps: pinned.filter((entry) => entry !== id) };
      }
      return { ...current, toggled };
    });
  };
  const togglePin = (id: SidebarNavigationAppEntryId) => {
    setDraft((current) => {
      if (!isActivePin(id, current)) return current;
      const pinned = current.pinnedApps ?? prefs.pinnedApps ?? [];
      if (pinned.includes(id)) {
        return { ...current, pinnedApps: pinned.filter((entry) => entry !== id) };
      }
      if (pinned.filter((entry) => isActivePin(entry, current)).length >= MAX_PINNED_SIDEBAR_APPS) {
        return current;
      }
      return { ...current, pinnedApps: [...pinned, id] };
    });
  };
  const move = (source: SidebarNavigationEntryId, target: SidebarNavigationEntryId) => {
    if (source === target) return;
    const sourceIndex = orderedItems.indexOf(source);
    const targetIndex = orderedItems.indexOf(target);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const next = orderedItems.filter((id) => id !== source);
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
      const defaultOrder = resolveSidebarNavigationOrder(SIDEBAR_NAVIGATION_ITEMS, appIds);
      order = orderedItems.some((id, index) => id !== defaultOrder[index])
        ? orderedItems : [...SIDEBAR_NAVIGATION_ITEMS];
    } else if (draft.order) {
      order = mergeAbsentOrderEntries(orderedItems, latest.order);
    }
    let pinsToSave = draft.pinnedApps;
    if (pinsToSave && pinsToSave.length > MAX_PINNED_SIDEBAR_APPS) {
      const active = pinsToSave.filter((id) => isActivePin(id, draft, latest));
      const dormant = pinsToSave.filter((id) => !active.includes(id));
      const kept = new Set([...active, ...dormant].slice(0, MAX_PINNED_SIDEBAR_APPS));
      pinsToSave = pinsToSave.filter((id) => kept.has(id));
    }
    setSidebarNavigationPrefs(
      dataOwnerId,
      {
        order,
        visible: SIDEBAR_NAVIGATION_ITEMS.filter(resolve),
        appsAtTop: appEntries.filter(resolve),
        ...(pinsToSave === null ? {} : { pinnedApps: pinsToSave }),
      },
      defaultTopAppIds,
      { editedAppIds: appEntries, reset: draft.resetting },
    );
    onDone();
  };

  return (
    <div
      role="dialog"
      aria-label={t('sidebar.navigation.customize.title')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        onCancel();
      }}
      className="mx-2 mb-2 rounded-xl border border-sidebar-border bg-[var(--surface-elevated)] p-3 shadow-[shadow:var(--shadow-menu)]"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
        <h2 className="text-sm font-medium text-[var(--text-primary)]">
          {t('sidebar.navigation.customize.title')}
        </h2>
        <div className="ml-auto flex items-center gap-1">
          <Button tone="quiet" size="sm" compact onClick={onCancel}>
            {t('sidebar.navigation.customize.cancel')}
          </Button>
          <Button variant="primary" size="sm" compact onClick={save}>
            {t('sidebar.navigation.customize.done')}
          </Button>
        </div>
      </div>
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
        filter="input[type='checkbox'], [data-sidebar-app-pin]"
        className="flex flex-col gap-0.5"
        renderItem={(id) => {
          const visible = isChecked(id);
          const Icon = iconFor(id);
          const isApp = !isBuiltInEntry(id);
          const pinned = isApp && pinnedApps.includes(id);
          const pinBlocked = !pinned && pinLimitReached;
          const pinAction = t(
            pinned ? 'sidebar.navigation.unpinFromTop' : 'sidebar.navigation.pinToTop',
            { name: labelFor(id) },
          );
          const pinLimit = pinBlocked
            ? t('sidebar.navigation.pinLimit', { count: MAX_PINNED_SIDEBAR_APPS })
            : undefined;
          return (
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
              <PluginNavIcon
                fallback={Icon}
                src={apps.get(ghostIdOfEntry(id) ?? '')?.navIconDataUrl}
                staticSrc={apps.get(ghostIdOfEntry(id) ?? '')?.navIconStaticDataUrl}
                size={15}
                strokeWidth={1.8}
                className="shrink-0 text-[var(--sidebar-nav-text)]"
              />
              <span className="min-w-0 flex-1 truncate text-sm text-[var(--text-primary)]">
                {labelFor(id)}
              </span>
              {isApp && visible && (
                <Tip text={pinLimit ?? pinAction} side="right">
                  <button
                    type="button"
                    data-sidebar-app-pin=""
                    aria-label={pinAction}
                    aria-pressed={pinned}
                    aria-disabled={pinBlocked || undefined}
                    aria-description={pinLimit}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!pinBlocked) togglePin(id);
                    }}
                    className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] aria-disabled:cursor-not-allowed aria-disabled:text-[var(--text-disabled)] aria-pressed:text-[var(--text-primary)]"
                  >
                    {pinned ? (
                      <PinOff aria-hidden="true" size={15} />
                    ) : (
                      <Pin aria-hidden="true" size={15} />
                    )}
                  </button>
                </Tip>
              )}
              <Tip
                text={t('sidebar.navigation.customize.reorder', { name: labelFor(id) })}
                side="right"
              >
                <button
                  type="button"
                  aria-label={t('sidebar.navigation.customize.reorder', { name: labelFor(id) })}
                  aria-keyshortcuts="ArrowUp ArrowDown"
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
