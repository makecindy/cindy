/**
 * 模型选择器里的模型组：用户在设置里建的模式。新任务里选中后，第一条消息发出前由 Cindy 按这个模式的规则选一个
 * 具体模型；进行中的任务里选它，当场按规则换一次(model-groups.md §5)。之后都不会自己再换；手动选普通模型即取消。
 * 出现在「模型组」一格、「全部」(不搜索时整段、搜索时只列命中的)和「收藏」(只列收藏的模式)。
 * 行样式与模型行一致：18px 图标盒、名字 14/500、说明 12 次级色，选中整行底色；行尾 ☆ 收藏。
 * 本机选择器「其他电脑」那几段各有一格列那台电脑自己的模式(model-groups.md §6.3)：选中后由那台选来源，
 * 这些行不带 ☆(收藏只记本机的模式)，也没有管理入口(那台的模式在那台上改)。
 */
import { useEffect, useRef, useState } from 'react';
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
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups';
import { EffortQuickMenu, EffortQuickMenuPopover, RowQuickConfigButton } from './EffortQuickMenu';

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
  /** 当前选中的模式；null = 用普通模型(进行中的任务在处于持续托管时也会带上当前托管的路由)。 */
  active: ModelGroupSelection | null;
  /**
   * 选中某条智能路由。支持异步解析（如插件卡片/弹窗先预检或解析路由再提交）；
   * 返回 `false` 或 reject 表示取消/失败，保持面板打开不触发 `onPicked`。
   */
  onSelect(selection: ModelGroupSelection): void | boolean | Promise<void | boolean>;
  /**
   * 进行中的任务在待切换自定义路由（pendingSwitch）上清除已写入的待切换推理强度覆盖（deferredEffort），
   * 恢复按路由默认或各来源独立设置生效。
   */
  onResetDeferredEffort?(): void | boolean | Promise<void | boolean>;
  /**
   * 进行中的任务处于智能路由持续托管时的元信息：按钮显示实际运行的模型 + 路由标记，
   * 选择器顶部显示当前托管路由并提供显式「解除托管」入口(2026-11-27)。
   */
  managedMeta?: ModelGroupSessionBindingView | null;
  /** 显式解除当前任务的智能路由持续托管，保留当前具体模型。 */
  onDetach?(): void | boolean;
  detachDisabled?: boolean;
  /**
   * 当前记着的选择是用户在某个供应商自己那一格里选的(「只用这一家」)：它已并进一条合并的供应商时，面板也不把它
   * 显示成那条路由下的一行。不带 = 升级前存下的选择，照旧算作交给路由。
   */
  memberPinned?: boolean;
  /**
   * 新任务草稿才传：选了供应商路由下的一个模型后，只记下「这次由这条路由决定用哪个成员」，不动刚选好的模型、
   * 思考深度与 Fast。传了它，面板就把供应商路由当成普通供应商列出来(sourceRouteProviders.ts)。
   */
  onAttach?(selection: ModelGroupSelection, taskEffort?: string): void;
  /**
   * 进行中的任务才传(与 onAttach 二选一)：面板同样把供应商路由当成普通供应商列出来，但选中其中一个模型时不先换到某个成员，
   * 而是交给这里——按路由在任务所在的位置挑成员再换，带上用户在那一行选的思考深度与 Fast。
   * 返回 false 表示取消 / 失败，不关闭面板也不记入「最近」。
   */
  onPickMerged?(
    selection: ModelGroupSelection,
    context: { effort?: string; taskEffort?: true; fastMode?: true | 'ultrafast' },
  ): void | boolean | Promise<void | boolean>;
  /**
   * 合并的供应商和它的成员都列出来(与 onPickMerged 一起用)：路由编辑器里选来源时，既能选整个合并的供应商的模型，
   * 也能钉死某一个成员。
   */
  listMembers?: boolean;
  /** 打开设置里的「智能路由」（可选传入 routeId 直达该路由详情）。组属于另一台电脑时不传：这台电脑的设置管不到那边的组。 */
  onManage?(routeId?: string): void;
  /** 另一台电脑自己的模式，每台一格；只列有模式的电脑。选中的 selection 带上那台的 deviceId。 */
  devices?: readonly ModelGroupsPickerDevice[];
  /**
   * 新任务草稿选中智能路由时，底栏拉杆只改这个任务的推理强度，不改路由本身(2026-11-29 用户裁决)。
   * value null 表示使用路由设置，草稿显示路由默认档。发出后由主进程把手动覆盖记在任务的托管绑定上。
   */
  taskEffort?: { value: string | null; onChange(effort: string | null): void };
}

/** 智能路由可选的推理强度档(设置页与底栏共用，定义见 shared/modelGroups.ts)。 */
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
  /** 用户写的用途说明（单行截断展示，也参与搜索匹配）。 */
  note?: string;
  hint: string;
  /** 不含静态推理强度的副标题（来源数 · 选法），行尾显示实时强度按钮时避免副标题与之冲突。 */
  hintWithoutEffort: string;
  /** 路由默认推理强度的显示名。 */
  effortLabel?: string;
  /** 供应商路由在这个模型上的展开：列在那条供应商路由的名字下面。 */
  parent?: { id: string; name: string };
}

export function useModelGroupPickerRows(config: ModelGroupsConfig, deviceId?: string): PickerRow[] {
  const { t } = useTranslation();
  return buildModelGroupPickerRows(config, t, deviceId);
}

/** 选择器里一个模式的一行：名字与「来源数 · 选法 · 推理强度」。 */
export function buildModelGroupPickerRows(config: ModelGroupsConfig, t: TFunction, deviceId?: string): PickerRow[] {
  // 隐藏了的供应商路由不列(设置页里能找回)；用户排的在前，供应商路由在后，与设置页同一顺序。
  return config.routes.filter((route) => !route.hidden).map((route) => {
    const effort = modelGroupRouteEffort(route);
    const effortLabel = effort ? t(`effortLevels.${effort}`, { defaultValue: effort }) : undefined;
    const baseParts = route.magpie ? [t('modelGroups.magpie.managed'), route.candidates[0]?.model] : [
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

/** 搜索命中了几行；面板用它判断搜索有没有结果。 */
export function matchModelGroupRows(rows: readonly PickerRow[], query: string): number {
  return matches(rows, query).length;
}

/** 临时偏好覆写（如插件表单 / 选模弹窗内点星标只留在当前草稿，不写全局 localStorage）。 */
export interface ModelGroupFavoritesOverride {
  items: readonly string[];
  toggle(id: string): void;
}

/** 「收藏」里有几个收藏的模式(已删除的模式不算)。 */
export function useFavoriteModelGroupCount(
  config: ModelGroupsConfig,
  favoriteIds?: readonly string[],
): number {
  const storedFavorites = useModelGroupFavorites();
  const favorites = favoriteIds ?? storedFavorites;
  return config.routes.filter((route) => favorites.includes(route.id)).length;
}

/**
 * 这一段放在哪里：rail = 「模型组」一格(含空态与管理入口)；all = 「全部」不搜索时整段列出；
 * search = 「全部」搜索时只列命中的；favorites = 「收藏」里只列收藏的模式。
 */
export type ModelGroupsPickerVariant = 'rail' | 'all' | 'search' | 'favorites';

export function ModelGroupIcon({ size }: { size: number }) {
  return <Sparkles size={size} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
}

export function ModelGroupsPickerSection({
  picker,
  query,
  onPicked,
  variant = 'rail',
  deviceId,
  hideSectionTitle = false,
  activeEffort = null,
  overlayClassName,
  favoritesOverride,
}: {
  picker: ModelGroupsPickerProps;
  query: string;
  onPicked(): void;
  variant?: ModelGroupsPickerVariant;
  /** 列另一台电脑的模式(picker.devices 里的那台)。 */
  deviceId?: string;
  /** 在「自动」二级标签内单列自定义路由时隐藏重复的「智能路由」分组标题。 */
  hideSectionTitle?: boolean;
  /** 当前选中自定义路由的行尾实时思考强度快捷菜单（草稿或进行中托管任务，交互与普通模型行一致）。 */
  activeEffort?: ModelGroupQuickEffortConfig | null;
  overlayClassName?: string;
  /** 可选临时收藏存储；传入时星标只改当前草稿，不写全局 localStorage。 */
  favoritesOverride?: ModelGroupFavoritesOverride;
}) {
  const { t } = useTranslation();
  const selectionInFlight = useRef(false);
  const mountedRef = useRef(true);
  const [quickEffortOpen, setQuickEffortOpen] = useState<{ rowKey: string; anchor: HTMLElement } | null>(null);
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
  // 收藏按收藏顺序整段列；其余位置每条供应商路由单独一段：段名是它的名字，下面是它能用的模型，像一个合并后的供应商。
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
  // 只有「模型组」一格显示空态与管理入口；其余位置没有可列的就不占地方。
  const searchOnly = variant !== 'rail';
  const manage = () => {
    picker.onManage?.();
    onPicked();
  };
  const detach = () => {
    if (selectionInFlight.current || picker.detachDisabled || picker.onDetach?.() === false) return;
    onPicked();
  };
  const showManagedBanner = !device && (variant === 'rail' || variant === 'all') && !!picker.managedMeta && !!picker.onDetach;
  const activeEffortCanOpen = !!activeEffort && activeEffort.efforts.length >= 2;
  useEffect(() => {
    if (!activeEffortCanOpen) setQuickEffortOpen(null);
  }, [activeEffortCanOpen]);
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
            const showRowQuickEffort = selected && !row.parent && activeEffortCanOpen;
            const rowQuickOpen = showRowQuickEffort && quickEffortOpen?.rowKey === rowKey;
            const rowSubtitle = showRowQuickEffort ? row.hintWithoutEffort : row.hint;
            const favorite = starEnabled && favorites.includes(row.selection.id);
            const starLabel = favorite
              ? t('newChat.modelSelector.unified.removeFavorite')
              : t('newChat.modelSelector.unified.addFavorite');
            const choose = () => {
              if (selectionInFlight.current) return;
              setQuickEffortOpen(null);
              const result = picker.onSelect(row.selection);
              if (result && typeof result === 'object' && 'then' in result) {
                selectionInFlight.current = true;
                void Promise.resolve(result)
                  .then(
                    (applied) => {
                      if (applied !== false && mountedRef.current) onPicked();
                    },
                    () => {},
                  )
                  .finally(() => {
                    selectionInFlight.current = false;
                  });
                return;
              }
              if (result !== false) onPicked();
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
                    {/* 与模型行的 ☆ 同一个样子：收藏后常亮，未收藏的悬停或键盘聚焦时出现。 */}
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
                    {showRowQuickEffort && activeEffort && (
                      <RowQuickConfigButton
                        open={rowQuickOpen}
                        title={activeEffort.title}
                        aria-label={`${t('newChat.modelSelector.effortLabel')} · ${activeEffort.title}`}
                        data-model-group-row-effort
                        disabled={activeEffort.disabled}
                        onClick={(event) => {
                          event.stopPropagation();
                          const target = event.currentTarget;
                          setQuickEffortOpen((current) =>
                            current?.rowKey === rowKey ? null : { rowKey, anchor: target },
                          );
                        }}
                      >
                        <span className="truncate">{activeEffort.label}</span>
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
      {quickEffortOpen && activeEffort && activeEffortCanOpen && (
        <EffortQuickMenuPopover
          anchor={quickEffortOpen.anchor}
          label={`${t('newChat.modelSelector.effortLabel')} · ${activeEffort.title}`}
          className={overlayClassName}
          onClose={() => setQuickEffortOpen(null)}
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
                setQuickEffortOpen(null);
                onPicked();
                activeEffort.action?.onClick();
              },
            } : null}
            disabled={activeEffort.disabled}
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
