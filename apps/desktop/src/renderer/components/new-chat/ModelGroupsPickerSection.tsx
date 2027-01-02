import { useEffect, useRef, type RefObject } from 'react';
import { Settings2, Sparkles, Star } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { COMPOSER_MENU_ROW, menuRowAttrs } from '@/components/ui/menu-row';
import { toggleModelGroupFavorite, useModelGroupFavorites } from '@/features/model-groups/modelGroupFavorites';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';

import {
  MODEL_GROUP_EFFORTS,
  modelGroupRouteEffort,
  modelGroupUniformEffort,
  sanitizeModelGroupRouteEffort,
  type ModelGroupRoute,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups';
import { EffortQuickMenu, EffortQuickMenuPopover, RowQuickConfigButton } from './EffortQuickMenu';
import { useEffortQuickMenuState } from './useEffortScrubGesture';

export interface ModelGroupQuickEffortConfig {
  label: string;
  title: string;
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended: Effort | null;
  recommendedLabel?: string;
  unselectedLabel?: string | null;
  canCommitCurrent?: boolean;
  labelOf: (effort: Effort) => string;
  onEffortChange: (effort: Effort) => void | boolean | Promise<void | boolean>;
  hint?: string | null;
  resetAction?: { label: string; onClick: () => void } | null;
  action?: { label: string; onClick: () => void } | null;
  disabled?: boolean;
}

export interface ModelGroupsPickerProps {
  config: ModelGroupsConfig;
  active: ModelGroupSelection | null;
  onSelect(selection: ModelGroupSelection): void | boolean | Promise<void | boolean>;
  onResetDeferredEffort?(): void | boolean | Promise<void | boolean>;
  managedMeta?: ModelGroupSessionBindingView | null;
  onDetach?(): void | boolean | Promise<boolean>;
  detachDisabled?: boolean;
  memberPinned?: boolean;
  onAttach?(selection: ModelGroupSelection, taskEffort?: string): void;
  onAttachSourceModel?(selection: ModelGroupSelection, model: {
    providerId: string;
    modelId: string;
    effort?: string;
    favoriteUid?: string | null;
    effortChosen?: true;
    resetToRecommended?: true;
  }): void;
  onPickMerged?(
    selection: ModelGroupSelection,
    context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' },
  ): void | boolean | Promise<void | boolean>;
  listMembers?: boolean;
  onManage?(routeId?: string): void;
  devices?: readonly ModelGroupsPickerDevice[];
  rowTaskEffort?: {
    value?: string;
    onPick(selection: ModelGroupSelection, effort: string | null): Promise<boolean>;
  };
  taskEffort?: { value: string | null; onChange(effort: string | null): void };
}

export function draftModelGroupEffort(
  t: TFunction,
  route: ModelGroupRoute,
  value: string | null | undefined,
  onChange: (effort: string | null) => void | boolean | Promise<void | boolean>,
): ModelGroupQuickEffortConfig {
  const routeDefault = modelGroupRouteEffort(route) as Effort;
  const hasSourceOverrides = modelGroupUniformEffort(route) !== routeDefault;
  const override = sanitizeModelGroupRouteEffort(value);
  const effort = override ?? routeDefault;
  const labelOf = (level: Effort) => t(`effortLevels.${level}`, { defaultValue: level });
  return {
    label: labelOf(effort),
    title: t('newChat.modelSelector.unified.routeTaskEffort', { name: route.name }),
    efforts: MODEL_GROUP_EFFORTS,
    effort,
    recommended: routeDefault,
    recommendedLabel: t('modelGroups.picker.routeDefault'),
    canCommitCurrent: hasSourceOverrides && override === null,
    ...(hasSourceOverrides && override !== null ? {
      resetAction: {
        label: t('modelGroups.settings.sourceEffortFollow'),
        onClick: () => onChange(null),
      },
    } : {}),
    labelOf,
    onEffortChange: (level) => onChange(level === routeDefault && !hasSourceOverrides ? null : level),
    hint: t('modelGroups.picker.draftEffortHint'),
  };
}

export { MODEL_GROUP_EFFORTS };

export interface ModelGroupsPickerDevice {
  deviceId: string;
  name: string;
  config: ModelGroupsConfig;
}

export function isModelGroupSelected(active: ModelGroupSelection | null | undefined, row: ModelGroupSelection): boolean {
  return !!active && active.type === row.type && active.id === row.id && (active.deviceId ?? null) === (row.deviceId ?? null);
}

interface PickerRow {
  selection: ModelGroupSelection;
  name: string;
  note?: string;
  hint: string;
  hintWithoutEffort: string;
  effortLabel?: string;
  parent?: { id: string; name: string };
}

export function useModelGroupPickerRows(config: ModelGroupsConfig, deviceId?: string): PickerRow[] {
  const { t } = useTranslation();
  return buildModelGroupPickerRows(config, t, deviceId);
}

export function buildModelGroupPickerRows(config: ModelGroupsConfig, t: TFunction, deviceId?: string): PickerRow[] {
  return config.routes.filter((route) => !route.hidden).map((route) => {
    const effort = modelGroupRouteEffort(route);
    const effortLabel = effort ? t(`effortLevels.${effort}`, { defaultValue: effort }) : undefined;
    const baseParts = [
      t('modelGroups.sourceCount', { count: route.candidates.length }),
      t(`modelGroups.strategy.${route.strategy}.title`),
    ];
    const note = !route.parent && route.note ? route.note.replace(/\s+/g, ' ').trim() : undefined;
    return {
      selection: { type: 'route', id: route.id, ...(deviceId ? { deviceId } : {}) },
      name: route.name,
      ...(note ? { note } : {}),
      hint: [...baseParts, effortLabel].filter(Boolean).join(' · '),
      hintWithoutEffort: baseParts.filter(Boolean).join(' · '),
      ...(effortLabel ? { effortLabel } : {}),
      ...(route.parent ? { parent: route.parent } : {}),
    };
  });
}

function matches(rows: readonly PickerRow[], query: string): PickerRow[] {
  const needle = query.trim().toLowerCase();
  return needle ? rows.filter((row) => `${row.name} ${row.note ?? ''} ${row.hint}`.toLowerCase().includes(needle)) : [...rows];
}

export function matchModelGroupRows(rows: readonly PickerRow[], query: string): number {
  return matches(rows, query).length;
}

export interface ModelGroupFavoritesOverride {
  items: readonly string[];
  toggle(id: string): void;
}

export function useFavoriteModelGroupCount(
  config: ModelGroupsConfig,
  favoriteIds?: readonly string[],
): number {
  const storedFavorites = useModelGroupFavorites();
  const favorites = favoriteIds ?? storedFavorites;
  return config.routes.filter((route) => favorites.includes(route.id)).length;
}

export type ModelGroupsPickerVariant = 'rail' | 'all' | 'search' | 'favorites';

export function ModelGroupIcon({ size }: { size: number }) {
  return <Sparkles size={size} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
}

export function ModelGroupsPickerSection({
  picker,
  query,
  onPicked,
  detachGeneration,
  variant = 'rail',
  deviceId,
  hideSectionTitle = false,
  activeEffort: selectedEffort = null,
  overlayClassName,
  favoritesOverride,
}: {
  picker: ModelGroupsPickerProps;
  query: string;
  onPicked(): void;
  detachGeneration?: RefObject<number>;
  variant?: ModelGroupsPickerVariant;
  deviceId?: string;
  hideSectionTitle?: boolean;
  activeEffort?: ModelGroupQuickEffortConfig | null;
  overlayClassName?: string;
  favoritesOverride?: ModelGroupFavoritesOverride;
}) {
  const { t } = useTranslation();
  const selectionInFlight = useRef(false);
  const mountedRef = useRef(true);
  const quickEffort = useEffortQuickMenuState<string>((a, b) => a === b);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const device = deviceId ? picker.devices?.find((item) => item.deviceId === deviceId) : undefined;
  const rows = useModelGroupPickerRows(device?.config ?? picker.config, device?.deviceId);
  const starEnabled = !device;
  const storedFavorites = useModelGroupFavorites();
  const favorites = favoritesOverride?.items ?? storedFavorites;
  const shown = variant === 'favorites'
    ? favorites.flatMap((id) => rows.filter((row) => row.selection.id === id))
    : matches(rows, query);
  const split = variant !== 'favorites';
  const title = device ? t('modelGroups.picker.deviceTitle', { device: device.name }) : t('modelGroups.title');
  const parents = split ? [...new Map(shown.flatMap((row) => (row.parent ? [[row.parent.id, row.parent] as const] : []))).values()] : [];
  const groups = [
    { key: 'modes', label: title, rows: split ? shown.filter((row) => !row.parent) : shown },
    ...parents.map((parent) => ({
      key: `source:${parent.id}`,
      label: device ? `${parent.name} · ${device.name}` : parent.name,
      rows: shown.filter((row) => row.parent?.id === parent.id),
    })),
  ].filter((group) => group.rows.length > 0);
  const searchOnly = variant !== 'rail';
  const manage = () => {
    picker.onManage?.();
    onPicked();
  };
  const applyChoice = async (
    run: () => void | boolean | Promise<void | boolean>,
    pickerGeneration?: RefObject<number>,
  ) => {
    if (selectionInFlight.current) return;
    selectionInFlight.current = true;
    const generation = pickerGeneration?.current;
    try {
      const result = run();
      const applied = result && typeof result === 'object' ? await result : result;
      const current = pickerGeneration ? pickerGeneration.current === generation : mountedRef.current;
      if (applied !== false && current) onPicked();
    } catch {
      return;
    } finally {
      selectionInFlight.current = false;
    }
  };
  const detach = () => {
    if (!picker.detachDisabled && picker.onDetach) void applyChoice(picker.onDetach, detachGeneration);
  };
  const showManagedBanner = !device && (variant === 'rail' || variant === 'all') && !!picker.managedMeta && !!picker.onDetach;
  const control = !deviceId && picker.rowTaskEffort;
  const rowEfforts = new Map<string, ModelGroupQuickEffortConfig>();
  if (control) {
    for (const route of picker.config.routes) {
      if (route.hidden || route.parent) continue;
      const selection = { type: 'route' as const, id: route.id };
      const value = isModelGroupSelected(picker.active, selection) ? control.value : undefined;
      rowEfforts.set(`:${route.id}`, draftModelGroupEffort(t, route, value, (level) => control.onPick(selection, level)));
    }
  }
  const activeEffort = quickEffort.active ? rowEfforts.get(quickEffort.active.key) ?? selectedEffort : selectedEffort;
  const activeEffortCanOpen = !!activeEffort && activeEffort.efforts.length >= 2;
  useEffect(() => {
    if (!activeEffortCanOpen) quickEffort.close();
  }, [activeEffortCanOpen, quickEffort.close]);
  if (searchOnly && groups.length === 0 && !showManagedBanner) return null;
  return (
    <>
      {showManagedBanner && picker.managedMeta && (
        <div
          data-model-group-managed-banner
          className="mx-2 mb-1 mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle,var(--bg-subtle))] px-2.5 py-1.5 text-12 text-[var(--text-secondary)]"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <ModelGroupIcon size={13} />
            <span className="min-w-0 truncate">
              {t('modelGroups.picker.managedBy', { name: picker.managedMeta.routeName })}
            </span>
          </span>
          <button
            type="button"
            data-model-group-detach
            disabled={picker.detachDisabled}
            onClick={detach}
            className="shrink-0 rounded px-1.5 py-0.5 text-11 font-medium text-[var(--text-primary)] enabled:hover:bg-[var(--bg-hover)] disabled:text-[var(--text-tertiary)]"
          >
            {t('modelGroups.picker.detach')}
          </button>
        </div>
      )}
      {groups.length === 0 && !showManagedBanner && (
        <div className="w-0 min-w-full px-3 py-6 text-center text-13 leading-[1.5] text-[var(--text-tertiary)]">
          {t('modelGroups.picker.empty')}
        </div>
      )}
      {groups.map((group) => {
        const omitHeader = hideSectionTitle && group.key === 'modes' && groups.length === 1;
        return (
        <div key={group.key} role="group" aria-label={group.label}>
          {!omitHeader && (
            <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta,var(--text-tertiary))]">
              <span title={group.label} className="truncate">{group.label}</span>
            </div>
          )}
          {group.rows.map((row) => {
            const rowKey = `${row.selection.deviceId ?? ''}:${row.selection.id}`;
            const selected = isModelGroupSelected(picker.active, row.selection);
            const rowEffort = rowEfforts.get(rowKey) ?? (selected ? selectedEffort : null);
            const showRowQuickEffort = !row.parent && !!rowEffort && rowEffort.efforts.length >= 2;
            const rowQuickOpen = showRowQuickEffort && quickEffort.isOpen(rowKey);
            const rowSubtitle = showRowQuickEffort ? row.hintWithoutEffort : row.hint;
            const favorite = starEnabled && favorites.includes(row.selection.id);
            const starLabel = favorite
              ? t('newChat.modelSelector.unified.removeFavorite')
              : t('newChat.modelSelector.unified.addFavorite');
            const choose = () => {
              if (selectionInFlight.current) return;
              quickEffort.close();
              void applyChoice(() => picker.onSelect(row.selection));
            };
            return (
              <div
                key={rowKey}
                role="option"
                aria-selected={selected}
                tabIndex={0}
                data-model-group={`${row.selection.type}:${row.selection.id}`}
                data-state={rowQuickOpen ? 'open' : selected ? 'checked' : undefined}
                {...menuRowAttrs()}
                onClick={choose}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  choose();
                }}
                className={cn(
                  COMPOSER_MENU_ROW,
                  'group/row flex w-full cursor-pointer flex-col px-3 py-2',
                  selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
                )}
              >
                <div className="flex items-center gap-2">
                  <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
                    <ModelGroupIcon size={16} />
                  </span>
                  <span title={row.name} className="min-w-0 truncate font-medium leading-5">{row.name}</span>
                  <span className="ml-auto flex shrink-0 items-center gap-1.5">
                    {starEnabled && <button
                      type="button"
                      data-model-group-favorite={row.selection.id}
                      aria-pressed={favorite}
                      title={starLabel}
                      aria-label={starLabel}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (favoritesOverride) favoritesOverride.toggle(row.selection.id);
                        else toggleModelGroupFavorite(row.selection.id);
                      }}
                      onKeyDown={(event) => event.stopPropagation()}
                      className={cn(
                        'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                        favorite
                          ? 'text-[var(--favorite-star)] opacity-100'
                          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--favorite-star)]',
                      )}
                    >
                      <Star size={14} fill={favorite ? 'currentColor' : 'none'} aria-hidden />
                    </button>}
                    {showRowQuickEffort && rowEffort && (
                      <RowQuickConfigButton
                        open={rowQuickOpen}
                        title={rowEffort.title}
                        aria-label={`${t('newChat.modelSelector.effortLabel')} · ${rowEffort.title}`}
                        data-model-group-row-effort
                        disabled={rowEffort.disabled}
                        effortScrub={{
                          efforts: rowEffort.efforts,
                          effort: rowEffort.effort,
                          recommended: rowEffort.recommended,
                          canCommitCurrent: rowEffort.canCommitCurrent,
                          onEffortChange: rowEffort.onEffortChange,
                          onScrubStart: (element, initialPos) => quickEffort.openForScrub(rowKey, element, initialPos),
                          onScrubMove: quickEffort.updateScrubPos,
                          onScrubEnd: (outcome) => quickEffort.endScrub(rowKey, outcome),
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          quickEffort.toggle(rowKey, event.currentTarget);
                        }}
                      >
                        {({ displayEffort }) => (
                          <span className="truncate">
                            {displayEffort !== null && displayEffort !== rowEffort.effort
                              ? rowEffort.labelOf(displayEffort)
                              : rowEffort.label}
                          </span>
                        )}
                      </RowQuickConfigButton>
                    )}
                  </span>
                </div>
                {rowSubtitle && (
                  <div title={rowSubtitle} className="min-w-0 max-w-[36ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]">
                    {rowSubtitle}
                  </div>
                )}
                {row.note && (
                  <div
                    data-model-group-note
                    title={row.note}
                    className="min-w-0 max-w-[36ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-tertiary)]"
                  >
                    {row.note}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        );
      })}
      {quickEffort.active && activeEffort && activeEffortCanOpen && (
        <EffortQuickMenuPopover
          anchor={quickEffort.active.element}
          label={`${t('newChat.modelSelector.effortLabel')} · ${activeEffort.title}`}
          className={overlayClassName}
          scrubbing={quickEffort.active.scrubbing}
          scrubbingRef={quickEffort.scrubbingRef}
          onClose={() => {
            if (quickEffort.active) quickEffort.closeIf(quickEffort.active.key);
          }}
        >
          <EffortQuickMenu
            efforts={activeEffort.efforts}
            effort={activeEffort.effort}
            recommended={activeEffort.recommended}
            recommendedLabel={activeEffort.recommendedLabel}
            unselectedLabel={activeEffort.unselectedLabel ?? null}
            labelOf={activeEffort.labelOf}
            onEffortChange={activeEffort.onEffortChange}
            speed={null}
            hint={activeEffort.hint}
            resetAction={activeEffort.resetAction ?? null}
            canCommitCurrent={activeEffort.canCommitCurrent}
            action={activeEffort.action ? {
              label: activeEffort.action.label,
              onClick: () => {
                quickEffort.close();
                onPicked();
                activeEffort.action?.onClick();
              },
            } : null}
            disabled={activeEffort.disabled}
            externalDragChannel={quickEffort.dragChannel}
          />
        </EffortQuickMenuPopover>
      )}
      {!searchOnly && !device && picker.onManage && (
        <div
          role="option"
          aria-selected={false}
          tabIndex={0}
          data-model-groups-manage
          {...menuRowAttrs()}
          onClick={manage}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            manage();
          }}
          className={cn(COMPOSER_MENU_ROW, 'mt-1 flex w-full cursor-pointer items-center gap-2 px-3 py-2')}
        >
          <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
            <Settings2 size={15} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
          </span>
          <span className="min-w-0 truncate leading-5">{t('modelGroups.picker.manage')}</span>
        </div>
      )}
    </>
  );
}
