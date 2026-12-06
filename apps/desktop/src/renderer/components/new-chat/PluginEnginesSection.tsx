/**
 * PluginEnginesSection — task engines provided by plugins, inside the model picker
 * (docs/plans/acp-plugin-bridge.md).
 * ---------------------------------------------------------------------------
 * Engines are their own group (「插件引擎」), never mixed into provider catalogs or the built-in
 * Harness list. Each engine is listed by the name the plugin declared; under it come the models
 * the engine reported the last time a task ran, or a single 「默认模型」 entry until then.
 * An engine the plugin reports as unavailable stays visible but cannot be picked, with the
 * plugin's own hint (for example how to install the CLI) underneath. 'unknown' is selectable:
 * the plugin never published a status, and a failing start is reported by the task itself.
 *
 * Row styling follows the plugin-model rows: 18px icon box, 14/500 name, 12px secondary text,
 * the chosen row keeps the model menu's whole-row fill (DESIGN.md §4 composer dropdown rows).
 * A model that offers reasoning levels shows its level at the row's end like a built-in row, and
 * its configuration flyout (customize button, right-click or ←) holds the same level slider.
 * Nothing here calls the plugin: the list is the main process's last known state. Opening a picker
 * only asks main to have the engine plugins republish their models (with a per-plugin cooldown).
 */
import {
  pluginEngineHarnessIconDataUrl,
  pluginEngineHarnessName,
} from '@cindy/maker-shared/branding';
import {
  clampPluginQuotaPercent,
  effectivePluginWindowMinutes,
  matchPluginEngineQuotaPool,
  pickActivePluginEngineQuotaPool,
  pickPluginEngineQuotaPools,
  pickPluginEngineWeeklyQuota,
  selectPluginWindowsForModel,
  type PluginEngineQuotaOverview,
  type PluginEngineQuotaPool,
} from '@cindy/maker-shared/plugin-engine-quota';
import { buildPluginEngineUsagePresentation } from '@cindy/maker-shared/plugin-engine-usage';
import { subscriptionQuotaOverview } from '@cindy/maker-shared/subscription-selection';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { SlidersHorizontal, Star } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { MixedBalanceSummary, useMixedBalanceLookup } from './MixedBalance';
import { EffortQuickMenu, EffortQuickMenuPopover, RowQuickConfigButton } from './EffortQuickMenu';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { isSourceRouteProviderId } from '@/features/model-groups/sourceRouteProviders';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { readPluginEngineUsage } from '@/hooks/pluginEngineUsage';
import { ModelPickerAccountProvider, useAccountPoolPreview, usePluginAccountPreview } from './ModelPickerAccount';
import { requestPluginEnginesRefresh, retainActivePluginEnginePicker } from '@/hooks/usePluginEngines';
import { formatCompactTimeUntilReset } from '@/lib/compactQuotaCountdown';
import { toast } from '@/lib/toast';
import { LOCAL_MODEL_FAVORITE_STORE } from '@/state/agentDeviceFavorites';
import { useProviderShareFavoriteKeysByDevice } from '@/state/providerShareFavorites';
import { useRemoteModelFavorites } from '@/state/useRemoteModelFavorites';
import { QUOTA_SPARE_TEXT_CLASS, QUOTA_TEXT_COLOR_CLASSES, quotaSeverity } from '../status/QuotaBar';
import { RESET_PENDING_MAX_MS } from '../status/quotaResetRollup';
import {
  formatPluginUsageCardWindowTitle,
  formatPluginUsageWindowPeriodTitle,
  formatPluginWindowFallbackLabel,
  pluginEngineUsageBalances,
} from '../status/pluginEngineUsageAccount';
import { formatQuotaResetCountdown, formatQuotaResetDuration } from '../status/usageCardModel';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { useModelSourceNow } from './ModelSourceDetails';
import type { ProviderUsageScope } from './useProviderWeeklyQuota';

import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
} from '@/components/ui/menu-row';
import {
  isPluginEngineSelectable,
  isSamePluginEngineChoice,
  pluginEngineChoiceKey,
  pluginEngineModelRows,
  resolvePluginEngineEffort,
  type PluginEngineChoice,
  type PluginEngineModelRow,
  type PluginEngineSelection,
} from '@/lib/pluginEngineSelection';
import {
  pluginEngineFavoriteConfig,
  pluginEngineFavoriteProviderId,
  pluginEngineModelFlashKey,
  type ResolvedPluginEngineFavorite,
} from '@/lib/pluginEngineFavorites';
import { cn } from '@/lib/utils';

import { isPluginEngineEffort, type PluginEngineEffort } from '../../../shared/pluginEngines';
import { anchorKey, type UnifiedAnchor } from './unifiedModelSelection';
import { UnifiedFlyoutHost } from './UnifiedFlyoutHost';

/**
 * New-task drafts: every engine on this computer plus the ones other computers of the same account
 * opened for remote use (`deviceId`), the draft's current choice and how to change it.
 */
export interface PluginEnginesPickerProps {
  engines: readonly PluginEngineChoice[];
  /** Current engine choice (already resolved against the list); null = a built-in model is used. */
  active: PluginEngineSelection | null;
  /** The task's current engine and effort, even when the picker highlights a pending switch. */
  running?: PluginEngineSelection | null;
  /** Existing tasks wait for the host to accept the choice. False leaves the panel open. */
  onSelect(selection: PluginEngineSelection): void | boolean | Promise<boolean>;
  /**
   * Optional handler for reasoning-level adjustments (the panel stays open).
   * When omitted, falls back to `onSelect` (immediate apply for ordinary drafts/tasks).
   */
  onSelectEffort?(selection: PluginEngineSelection): void | boolean | Promise<boolean>;
  /** Device Link picker reloads its own computer's list when opened. */
  readCatalogue?(): void;
}

/** A task already running on a plugin engine: only that engine's models are offered. */
export interface PluginEngineSessionPickerProps {
  providerId: string;
  /** The task's stored execution device id (null / undefined = the task's own computer). */
  agentDeviceId?: string | null;
  /**
   * null when the plugin was turned off or removed; the task keeps its stored model. For a task
   * whose agent runs on another computer of this account the engine comes from that computer's
   * list and carries its `deviceId` / `deviceName`.
   */
  engine: PluginEngineChoice | null;
  /** Engine name, or the generic 「插件引擎」 label when the plugin is gone. */
  engineName: string;
  modelId: string;
  /** The task's stored reasoning level ('' / null = the engine's own). */
  effort?: string | null;
  readCatalogue?(): void;
  /** The remote computer has yet to answer with an authoritative catalogue. */
  catalogueUnknown?: boolean;
  /**
   * Applies a model of this engine (and a level it offers) to the task; false = not applied
   * (picker stays open). Without a level the engine keeps its own.
   */
  onSelectModel(modelId: string, effort?: PluginEngineEffort): void | boolean | Promise<void | boolean>;
  /**
   * Adjusts only the reasoning effort of the current model without changing model/provider or
   * detaching an active smart-route binding (marks taskEffort on the binding).
   */
  onSelectEffort?(effort: PluginEngineEffort): void | boolean | Promise<void | boolean>;
}

/** A plugin engine chosen for an existing task's next message; the switch applies when it is sent. */
export interface PluginEnginePendingSelection {
  providerId: string;
  /** null when the plugin was turned off or removed meanwhile. */
  engine: PluginEngineChoice | null;
  engineName: string;
  modelId: string;
  effort?: string | null;
}

/** Localized name of a reasoning level, the same strings the built-in rows use. */
export function usePluginEngineEffortLabel(): (effort: PluginEngineEffort) => string {
  const { t } = useTranslation();
  return (effort) => t(`effortLevels.${effort}`, { defaultValue: effort });
}

/** Localized label of a model row. */
export function usePluginEngineModelLabel(): (row: Pick<PluginEngineModelRow, 'isDefault' | 'name' | 'id'>) => string {
  const { t } = useTranslation();
  return (row) => (row.isDefault ? t('newChat.pluginEngines.defaultModel') : row.name ?? row.id);
}

/** The model the picker's current choice has on this engine, or null when another engine is chosen. */
export function activePluginEngineModelId(
  active: PluginEngineSelection | null | undefined,
  engine: PluginEngineChoice,
): string | null {
  return isSamePluginEngineChoice(active, engine) ? active!.modelId : null;
}

/**
 * Group label of an engine: its name, followed by the computer it is on when that is another one
 * (the same 「来源 · 电脑」 wording as a provider of another computer). The returned function is
 * stable per language, so callers may keep it in hook dependencies.
 */
export function usePluginEngineChoiceLabel(): (engine: Pick<PluginEngineChoice, 'name' | 'deviceId' | 'deviceName'>) => string {
  const { t } = useTranslation();
  return useCallback((engine) => (engine.deviceId
    ? t('newChat.modelSelector.unified.railRemoteProvider', { provider: engine.name, device: engine.deviceName || engine.deviceId })
    : engine.name), [t]);
}

function engineMatches(
  engine: PluginEngineChoice,
  rows: readonly PluginEngineModelRow[],
  needle: string,
  defaultLabel: string,
): PluginEngineModelRow[] {
  if (!needle) return [...rows];
  if (
    engine.name.toLowerCase().includes(needle)
    || pluginEngineHarnessName(engine).toLowerCase().includes(needle)
    || engine.deviceName?.toLowerCase().includes(needle)
  ) return [...rows];
  return rows.filter((row) =>
    [row.isDefault ? defaultLabel : row.name, row.description].some((text) => text?.toLowerCase().includes(needle)));
}

/** How many rows match the picker's search; the panel uses it to decide whether the search is empty. */
export function matchPluginEngineRows(
  engines: readonly PluginEngineChoice[],
  query: string,
  activeModelIdFor: (engine: PluginEngineChoice) => string | null,
  defaultLabel: string,
): number {
  const needle = query.trim().toLowerCase();
  return engines.reduce(
    (count, engine) =>
      count + engineMatches(engine, pluginEngineModelRows(engine, activeModelIdFor(engine)), needle, defaultLabel).length,
    0,
  );
}

/** Favorites actions injected by UnifiedModelPanel (or PluginEngineSessionPanel). */
export interface PluginEngineFavoritesController {
  canFavorite(engine: PluginEngineChoice, modelId?: string): boolean;
  addFavorite(
    engine: PluginEngineChoice,
    modelId: string,
    effort: PluginEngineEffort | null,
    flashKey: string,
  ): void;
  removeFavorite(uid: string): void;
  updateFavoriteEffort(resolved: ResolvedPluginEngineFavorite, effort: PluginEngineEffort): void | boolean | Promise<void | boolean>;
  justFavoritedKey: string | null;
  configurationEnabled: boolean;
  interactionDisabled: boolean;
}

interface EngineBlockProps {
  engine: PluginEngineChoice;
  rows: readonly PluginEngineModelRow[];
  activeModelId: string | null;
  onChoose(modelId: string): void;
  /** The level a row runs with if picked (null = none shown). */
  effortOf(row: PluginEngineModelRow): PluginEngineEffort | null;
  /** Picks the row's model with this level; the picker stays open. */
  onChooseEffort(modelId: string, effort: PluginEngineEffort): void | boolean | Promise<void | boolean>;
  favorites?: PluginEngineFavoritesController;
  panelElement?: HTMLElement | null;
  overlayClassName?: string;
  /** Whose account usage the picker may read; null disables reads (SSH / external catalog). */
  usageScope?: ProviderUsageScope | null;
  /** Combined views (All / Favorites) show source + tightest model quota like ModelSourceDetails. */
  showsSourceRow?: boolean;
  previewAccounts?: boolean;
  sharedAccount?: ReturnType<typeof usePluginAccountPreview>;
}

function pluginUsageClockKey(
  usage: GhostHarnessUsage,
  now: number,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  return (usage.windows ?? [])
    .filter((row) => !row.resetsAt || row.resetsAt > now)
    .map((row) => [
      row.label,
      Math.round(clampPluginQuotaPercent(row.remainingPercent)),
      row.resetsAt ? formatCompactTimeUntilReset(row.resetsAt / 1000, now, t, effectivePluginWindowMinutes(row)) : null,
      row.resetsAt ? formatQuotaResetDuration(row.resetsAt / 1000, now, t) : null,
    ])
    .map((parts) => parts.join(':'))
    .join('|');
}

/** Shared usage reader + clock for a plugin engine block or favorite row (1-minute cache). */
function usePluginEngineUsage(
  engine: PluginEngineChoice,
  usageScope: ProviderUsageScope | null | undefined,
  disabled = false,
): { usage: GhostHarnessUsage | null; now: number } {
  const { t } = useTranslation();
  const contextNow = useModelSourceNow();
  const selfDeviceId = useOptionalAuthDeviceId();
  const scopedDeviceId = engine.deviceId ?? usageScope?.deviceId ?? null;
  // This computer's own id reads locally, not through a device link to itself.
  const targetDeviceId = scopedDeviceId && scopedDeviceId === selfDeviceId ? null : scopedDeviceId;
  const enabled =
    !disabled &&
    isPluginEngineSelectable(engine) &&
    !!engine.reportsUsage &&
    usageScope !== null &&
    !isProviderShareAgentDeviceId(targetDeviceId);
  const targetKey = enabled ? `${targetDeviceId ?? ''}:${engine.key}` : '';
  const [reading, setReading] = useState<{ targetKey: string; usage: GhostHarnessUsage } | null>(null);
  const [localNow, setLocalNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const owner = getDataOwnerGeneration();
    let active = true;
    void readPluginEngineUsage(owner, targetDeviceId, engine.key).result.then((usage) => {
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      setReading(usage ? { targetKey, usage } : null);
      setLocalNow(Date.now());
    });
    return () => { active = false; };
  }, [enabled, engine.key, targetDeviceId, targetKey]);
  const usage = enabled && reading?.targetKey === targetKey ? reading.usage : null;
  const now = contextNow || localNow;
  const hasTimedWindow = !!usage?.windows?.some(
    (row) => typeof row.resetsAt === 'number' && row.resetsAt > now,
  );
  const clockSnapshot = useRef({ usage, now: localNow, t });
  clockSnapshot.current = { usage, now: localNow, t };
  useEffect(() => {
    // ModelSourceUsageProvider already ticks every second inside UnifiedModelPanel; only run a
    // local timer when rendered standalone (e.g. PluginEngineSessionPanel).
    if (!hasTimedWindow || contextNow > 0) return;
    const syncClock = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const { usage: currentUsage, now: prevNow, t: translate } = clockSnapshot.current;
      if (!currentUsage) return;
      const nextNow = Date.now();
      if (
        pluginUsageClockKey(currentUsage, prevNow, translate) !==
        pluginUsageClockKey(currentUsage, nextNow, translate)
      ) {
        setLocalNow(nextNow);
      }
    };
    const timer = window.setInterval(syncClock, 1000);
    const onVisibility = () => {
      if (!document.hidden) syncClock();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      window.clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [hasTimedWindow, contextNow]);
  return { usage, now };
}

/**
 * Calm neutral description of an exhausted quota window (e.g. "5 小时 · 已用完 · 1小时 32分钟后重置").
 * Waiting for an automatic reset is not actionable, so callers keep this text neutral gray rather
 * than red and omit unrelated remaining percentages (such as weekly quota when 5h is exhausted).
 */
function formatPluginQuotaExhaustedLine(
  overview: PluginEngineQuotaOverview,
  now: number,
  t: ReturnType<typeof useTranslation>['t'],
): string | null {
  if (!overview.limited) return null;
  const reset = overview.recoveryResetsAt !== null
    ? formatQuotaResetCountdown(overview.recoveryResetsAt / 1000, now, t)
    : null;
  const windowTitle = overview.exhaustedWindow
    ? formatPluginUsageWindowPeriodTitle(overview.exhaustedWindow, t)
    : null;
  if (windowTitle) {
    return [windowTitle, t('quotaCard.exhausted'), reset].filter(Boolean).join(' · ');
  }
  return [t('subscriptionAccounts.quotaExhausted'), reset].filter(Boolean).join(' · ');
}

/** Group-header quota summary aligned with ModelPoolQuotaSummary (clickable tooltip + weekly % + calm status). */
function PluginEngineGroupQuota({
  engine,
  rows,
  activeModelId,
  usage,
  now,
}: {
  engine: PluginEngineChoice;
  rows: readonly PluginEngineModelRow[];
  activeModelId: string | null;
  usage: GhostHarnessUsage | null;
  now: number;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!usage) return null;
  const pools = pickPluginEngineQuotaPools(usage, now);
  if (pools) {
    const activePool = pickActivePluginEngineQuotaPool(
      usage,
      pools,
      rows.map((row) => ({ id: row.id, displayName: row.name })),
      activeModelId,
      now,
    );
    if (!activePool) return null;
    return (
      <PluginEngineFocusedPoolQuota
        engine={engine}
        pool={activePool}
        balances={pluginEngineUsageBalances(usage, i18n.language, t)}
        now={now}
        open={open}
        setOpen={setOpen}
      />
    );
  }
  const overview = pickPluginEngineWeeklyQuota(usage, now);
  const balances = pluginEngineUsageBalances(usage, i18n.language, t);
  if (!overview.primary && !balances.length) return null;
  const liveWindows = overview.liveWindows;
  const primaryResetsAtSec =
    overview.primary && typeof overview.primary.resetsAt === 'number' && overview.primary.resetsAt > 0
      ? overview.primary.resetsAt / 1000
      : null;
  const weeklyRemaining = overview.primary ? Math.round(overview.primary.remainingPercent) : null;
  const shortRemaining = overview.shortWindow ? Math.round(overview.shortWindow.remainingPercent) : null;
  const shortThrottled =
    weeklyRemaining !== null && shortRemaining !== null && shortRemaining < weeklyRemaining;
  const usableRemaining = shortThrottled ? shortRemaining : weeklyRemaining;
  const cycleRemainingNote =
    shortThrottled && weeklyRemaining !== null
      ? t('modelGroups.balance.cycleRemaining', { percent: weeklyRemaining })
      : null;
  const subOverview = weeklyRemaining !== null
    ? subscriptionQuotaOverview(
        [{ remaining: weeklyRemaining, resetsAt: primaryResetsAtSec }],
        now,
      )
    : null;
  const exhaustedLine = formatPluginQuotaExhaustedLine(overview, now, t);
  const shortLowLabel = !overview.limited && overview.shortLow && overview.shortWindow
    ? t('subscriptionAccounts.quotaFiveHourRemaining', { percent: Math.round(overview.shortWindow.remainingPercent) })
    : null;
  const resetParts = t('quotaCard.resetIn', { duration: '{time}' }).split('{time}');
  const weeklyResetCountdown = primaryResetsAtSec !== null
    ? formatQuotaResetCountdown(primaryResetsAtSec, now, t)
    : null;
  const resetDescription = subOverview?.reset && weeklyResetCountdown
    ? [weeklyResetCountdown, t('quotaCard.remainingPercent', { percent: subOverview.reset.remaining })].join(' · ')
    : null;
  const firstBalance = (usage.balances ?? []).find((row) => Number.isFinite(Number(row.amount)));
  const balanceDepleted = firstBalance !== undefined && Number(firstBalance.amount) <= 0;
  const primaryText = usableRemaining !== null ? `${usableRemaining}%` : balances[0]!;
  const details = (
    <div className="space-y-1.5">
      {liveWindows.map((row, index) => {
        const rowReset = row.resetsAt ? formatQuotaResetCountdown(row.resetsAt / 1000, now, t) : null;
        const exhausted = row.remainingPercent <= 0;
        return (
          <div key={index} className={exhausted ? 'opacity-70' : undefined}>
            {[
              formatPluginUsageCardWindowTitle(row, t),
              exhausted
                ? t('quotaCard.exhausted')
                : t('quotaCard.remainingPercent', { percent: Math.round(clampPluginQuotaPercent(row.remainingPercent)) }),
              rowReset,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        );
      })}
      {balances.map((line, index) => <div key={`b:${index}`}>{line}</div>)}
      {!!subOverview?.resetSoonCount && (
        <div className="text-11">{t('subscriptionAccounts.quotaResetHint')}</div>
      )}
    </div>
  );
  const group = buildPluginEngineUsagePresentation(usage, now).groups[0];
  const ariaLabel = exhaustedLine
    ? [exhaustedLine, cycleRemainingNote].filter(Boolean).join(' · ')
    : usableRemaining !== null
      ? [
          group?.rawName ? group.shortLabel || group.rawName : overview.primary?.label,
          `${usableRemaining}%`,
          cycleRemainingNote,
          shortLowLabel,
          subOverview?.resetSoonCount ? t('subscriptionAccounts.quotaResetSoon') : null,
          resetDescription,
        ]
          .filter(Boolean)
          .join(' · ')
      : primaryText;
  return (
    <Tip
      text={details}
      side="bottom"
      controlledOpen={open || undefined}
      onOpenChange={setOpen}
      contentClassName="max-w-[320px] break-words"
    >
      <button
        type="button"
        data-pool-quota-summary
        data-plugin-engine-quota={engine.providerId}
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((value) => !value)}
        className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-1 rounded-full text-12 font-normal text-[var(--text-secondary)]"
      >
        {exhaustedLine ? (
          <span data-quota-warning className="tabular-nums text-[var(--text-tertiary)]">
            {exhaustedLine}
          </span>
        ) : (
          <>
            <span className={cn('tabular-nums', usableRemaining === null && balanceDepleted && 'text-[var(--text-tertiary)]')}>
              {primaryText}
            </span>
            {cycleRemainingNote && (
              <span className="text-[var(--text-tertiary)]">
                · {cycleRemainingNote}
              </span>
            )}
            {shortLowLabel && (
              <span data-quota-warning className="text-[var(--quota-bar-warn)]">
                · {shortLowLabel}
              </span>
            )}
            {!shortLowLabel && subOverview?.reset && (
              <span className="inline-flex min-w-0 flex-wrap items-center gap-1 text-left tabular-nums">
                <span aria-hidden>·</span>
                <span>{subOverview.reset.remaining}%</span>
                {resetParts[0] && <span>{resetParts[0]}</span>}
                <span
                  data-pool-reset-time
                  className={
                    subOverview.reset.level === 'crit' || subOverview.reset.level === 'warn'
                      ? QUOTA_SPARE_TEXT_CLASS
                      : undefined
                  }
                >
                  {subOverview.reset.time}
                </span>
                {resetParts[1] && <span>{resetParts[1]}</span>}
              </span>
            )}
          </>
        )}
      </button>
    </Tip>
  );
}

/**
 * Header readout for an engine that meters separate model pools (e.g. Antigravity's Gemini vs
 * Claude & GPT): shows only the single pool matching the currently focused/visible model, so
 * viewing Gemini never surfaces unrelated Claude & GPT balances or exhaustion. Exhausted pools
 * and reset countdowns stay neutral gray (never red) and details list only this pool's windows.
 */
function PluginEngineFocusedPoolQuota({
  engine,
  pool,
  balances,
  now,
  open,
  setOpen,
}: {
  engine: PluginEngineChoice;
  pool: PluginEngineQuotaPool;
  balances: string[];
  now: number;
  open: boolean;
  setOpen: (next: boolean | ((current: boolean) => boolean)) => void;
}) {
  const { t } = useTranslation();
  const exhaustedLine = formatPluginQuotaExhaustedLine(pool.overview, now, t);
  const shortRemaining = pool.overview.shortWindow ? Math.round(pool.overview.shortWindow.remainingPercent) : null;
  const shortThrottled = shortRemaining !== null && shortRemaining < pool.remaining;
  const usableRemaining = shortThrottled ? shortRemaining : pool.remaining;
  const cycleRemainingNote = shortThrottled
    ? t('modelGroups.balance.cycleRemaining', { percent: pool.remaining })
    : null;
  const shortLowLabel = !pool.overview.limited && pool.overview.shortLow && pool.overview.shortWindow
    ? t('subscriptionAccounts.quotaFiveHourRemaining', { percent: Math.round(pool.overview.shortWindow.remainingPercent) })
    : null;
  const value = `${usableRemaining}%`;
  const resetsAt = pool.overview.primary?.resetsAt;
  const primaryResetsAtSec =
    typeof resetsAt === 'number' && resetsAt > 0 ? resetsAt / 1000 : null;
  const subOverview = subscriptionQuotaOverview(
    [{ remaining: pool.remaining, resetsAt: primaryResetsAtSec }],
    now,
  );
  const resetParts = t('quotaCard.resetIn', { duration: '{time}' }).split('{time}');
  const reset = primaryResetsAtSec !== null
    ? formatQuotaResetCountdown(primaryResetsAtSec, now, t)
    : null;
  const resetDescription = subOverview.reset && reset
    ? [reset, t('quotaCard.remainingPercent', { percent: subOverview.reset.remaining })].join(' · ')
    : null;
  const aria = exhaustedLine
    ? [pool.label, exhaustedLine, cycleRemainingNote].filter(Boolean).join(' · ')
    : [
        pool.label,
        value,
        cycleRemainingNote,
        shortLowLabel,
        subOverview.resetSoonCount ? t('subscriptionAccounts.quotaResetSoon') : null,
        resetDescription ?? reset,
      ]
        .filter(Boolean)
        .join(' · ');
  const details = (
    <div className="space-y-1.5">
      <div className="space-y-0.5" data-plugin-engine-quota-pool-details={pool.id}>
        <div className="font-medium">{pool.label}</div>
        {pool.overview.liveWindows.map((row, index) => {
          const rowReset = row.resetsAt ? formatQuotaResetCountdown(row.resetsAt / 1000, now, t) : null;
          const exhausted = row.remainingPercent <= 0;
          return (
            <div key={index} className={exhausted ? 'opacity-70' : undefined}>
              {[
                formatPluginUsageWindowPeriodTitle(row, t),
                exhausted
                  ? t('quotaCard.exhausted')
                  : t('quotaCard.remainingPercent', { percent: Math.round(clampPluginQuotaPercent(row.remainingPercent)) }),
                rowReset,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          );
        })}
      </div>
      {balances.map((line, index) => <div key={`b:${index}`}>{line}</div>)}
      {!!subOverview.resetSoonCount && (
        <div className="text-11">{t('subscriptionAccounts.quotaResetHint')}</div>
      )}
    </div>
  );
  return (
    <Tip
      text={details}
      side="bottom"
      controlledOpen={open || undefined}
      onOpenChange={setOpen}
      contentClassName="max-w-[320px] break-words"
    >
      <button
        type="button"
        data-pool-quota-summary
        data-plugin-engine-quota={engine.providerId}
        aria-expanded={open}
        aria-label={aria}
        onClick={() => setOpen((value) => !value)}
        className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-12 font-normal tabular-nums text-[var(--text-secondary)]"
      >
        <span
          data-plugin-engine-quota-group={pool.id}
          className="inline-flex min-w-0 flex-wrap items-center justify-end gap-x-1 gap-y-0.5 text-right"
        >
          <span className="text-[var(--text-tertiary)]">{pool.label}</span>
          {exhaustedLine ? (
            <>
              <span aria-hidden className="text-[var(--text-tertiary)]">·</span>
              <span data-quota-warning className="text-[var(--text-tertiary)]">
                {exhaustedLine}
              </span>
            </>
          ) : (
            <>
              <span className="text-[var(--text-secondary)]">{value}</span>
              {cycleRemainingNote && (
                <span className="text-[var(--text-tertiary)]">
                  · {cycleRemainingNote}
                </span>
              )}
              {shortLowLabel && (
                <span data-quota-warning className="text-[var(--quota-bar-warn)]">
                  · {shortLowLabel}
                </span>
              )}
              {!shortLowLabel && subOverview.reset && (
                <span className="inline-flex min-w-0 flex-wrap items-center gap-1 text-left tabular-nums">
                  <span aria-hidden>·</span>
                  <span>{subOverview.reset.remaining}%</span>
                  {resetParts[0] && <span>{resetParts[0]}</span>}
                  <span
                    data-pool-reset-time
                    className={
                      subOverview.reset.level === 'crit' || subOverview.reset.level === 'warn'
                        ? QUOTA_SPARE_TEXT_CLASS
                        : undefined
                    }
                  >
                    {subOverview.reset.time}
                  </span>
                  {resetParts[1] && <span>{resetParts[1]}</span>}
                </span>
              )}
            </>
          )}
        </span>
      </button>
    </Tip>
  );
}

/** Second-line source + tightest live model quota aligned with ModelSourceDetails. */
function PluginEngineModelSourceDetails({
  engineLabel,
  usage,
  modelId,
  modelName,
  nowMs,
  className,
}: {
  engineLabel: string;
  usage: GhostHarnessUsage | null;
  modelId: string;
  modelName?: string;
  nowMs: number;
  className?: string;
}) {
  const { t } = useTranslation();
  const selected = selectPluginWindowsForModel(
    usage?.windows,
    { id: modelId, displayName: modelName },
    nowMs,
    { strictModelMatch: true, includeExpired: true },
  );
  const parts = selected.windows
    .filter((window) => Number.isFinite(window.remainingPercent))
    .map((window) => {
      const resetsAtSec = typeof window.resetsAt === 'number' && window.resetsAt > 0 ? window.resetsAt / 1000 : null;
      const windowMinutes = effectivePluginWindowMinutes(window);
      const countdown =
        formatCompactTimeUntilReset(resetsAtSec, nowMs, t, windowMinutes) ??
        formatPluginWindowFallbackLabel(window, t);
      const expired = resetsAtSec !== null && resetsAtSec * 1000 <= nowMs;
      const pending = expired && nowMs - resetsAtSec! * 1000 < RESET_PENDING_MAX_MS;
      const remaining = Math.round(clampPluginQuotaPercent(window.remainingPercent));
      const used = 100 - remaining;
      return {
        countdown: expired ? (pending ? t('quotaCard.resetPending') : '—') : (countdown ?? '—'),
        percentage: expired ? null : `${remaining}%`,
        title: expired
          ? pending
            ? t('quotaCard.resetPending')
            : '—'
          : [countdown, t('quotaCard.remainingPercent', { percent: remaining })]
              .filter(Boolean)
              .join(' · '),
        used: expired ? -1 : used,
      };
    });
  const tightest = parts.reduce<(typeof parts)[number] | undefined>(
    (best, part) => (!best || part.used >= best.used ? part : best),
    undefined,
  );
  return (
    <div
      data-model-source-details
      title={[engineLabel, ...parts.map((part) => part.title)].join(' · ')}
      className={cn(
        'flex w-0 min-w-full items-center gap-1 whitespace-nowrap pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]',
        className,
      )}
    >
      <span className="min-w-0 truncate">{engineLabel}</span>
      {tightest && (
        <span aria-hidden className="shrink-0">
          ·
        </span>
      )}
      {tightest && (
        <span className="min-w-0 max-w-[70%] truncate tabular-nums">
          <span>
            {tightest.countdown}
            {tightest.percentage !== null && (
              <>
                {' '}
                <span className={tightest.used >= 100 ? 'text-[var(--text-tertiary)]' : QUOTA_TEXT_COLOR_CLASSES[quotaSeverity(tightest.used)]}>
                  {tightest.percentage}
                </span>
              </>
            )}
          </span>
        </span>
      )}
    </div>
  );
}

/**
 * One engine, laid out like a provider in the built-in list: the engine name as the group label
 * (same shared menu group label as 「Anthropic」 etc.), its availability hint when it cannot run,
 * then one row per model with the engine's mark, the model name and a second line.
 */
function EngineBlock(props: EngineBlockProps) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const deviceId = props.engine.deviceId ?? props.usageScope?.deviceId ?? null;
  const target = deviceId === selfDeviceId ? null : deviceId;
  const preview = !!props.previewAccounts && !!props.engine.accounts && !!props.engine.reportsUsage &&
    isPluginEngineSelectable(props.engine) && props.usageScope !== null && !isProviderShareAgentDeviceId(target);
  const shared = usePluginAccountPreview(props.engine.providerId, target);
  if (!preview) return <EngineBlockContent {...props} previewAccounts={false} sharedAccount={undefined} />;
  if (shared !== undefined) return <EngineBlockContent {...props} previewAccounts sharedAccount={shared} />;
  return (
    <ModelPickerAccountProvider enabled deviceId={target} providerIds={[props.engine.providerId]}>
      <EngineBlockContent {...props} previewAccounts />
    </ModelPickerAccountProvider>
  );
}

function EngineBlockContent({
  engine,
  rows,
  activeModelId,
  onChoose,
  effortOf,
  onChooseEffort,
  favorites,
  panelElement = null,
  overlayClassName,
  usageScope,
  showsSourceRow = true,
  previewAccounts = false,
  sharedAccount,
}: EngineBlockProps) {
  const { t } = useTranslation();
  const labelOf = usePluginEngineModelLabel();
  const effortLabel = usePluginEngineEffortLabel();
  // An engine of another computer carries that computer's name, like a provider of another computer.
  const engineLabel = usePluginEngineChoiceLabel()(engine);
  const harnessName = pluginEngineHarnessName(engine);
  const harnessIconDataUrl = pluginEngineHarnessIconDataUrl(engine);
  const showHarness = harnessName !== engine.name;
  const mixed = useMixedBalanceLookup()(engine.providerId);
  const localAccount = useAccountPoolPreview(engine.providerId, engine.deviceId ?? usageScope?.deviceId);
  const account = sharedAccount === undefined ? localAccount : sharedAccount;
  const { usage: defaultUsage, now } = usePluginEngineUsage(engine, usageScope, previewAccounts && !!account);
  const members = account?.members;
  const usage = previewAccounts && account
    ? (members ? (members.length === 1 ? members[0].usage?.plugin ?? null : null) : account.usage?.plugin ?? null)
    : defaultUsage;
  // The configuration flyout of one row (reasoning level), placed like a built-in row's flyout.
  const [flyout, setFlyout] = useState<{ rowId: string; anchor: HTMLElement } | null>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const openFlyout = (rowId: string, anchor: HTMLElement, toggle = false) => {
    setQuickMenu(null);
    setFlyout((current) => (toggle && current?.rowId === rowId ? null : { rowId, anchor }));
  };
  const flyoutRow = flyout ? rows.find((row) => row.id === flyout.rowId) : undefined;
  // 行尾强度标点开的小浮层(与内置模型行同一份拉杆);与配置浮层互斥。
  const [quickMenu, setQuickMenu] = useState<{ rowId: string; element: HTMLElement } | null>(null);
  const quickMenuRow = quickMenu ? rows.find((row) => row.id === quickMenu.rowId) : undefined;
  const selectable = isPluginEngineSelectable(engine);
  const usesMixedBalance = !!mixed && !engine.deviceId;
  const quotaPools = selectable && engine.reportsUsage ? pickPluginEngineQuotaPools(usage, now) : null;
  const configurationEnabled = favorites?.configurationEnabled ?? true;
  const interactionDisabled = favorites?.interactionDisabled ?? false;
  const hint = selectable
    ? undefined
    : engine.availability.message?.trim() || t('newChat.pluginEngines.unavailable');
  return (
    <div
      role="group"
      aria-label={engineLabel}
      data-plugin-engine={engine.providerId}
      {...(engine.deviceId ? { 'data-plugin-engine-device': engine.deviceId } : {})}
    >
      {/* Shared menu group label (DESIGN §4 Menu text): 12px / 500 meta, like the provider headings. */}
      <div className="flex flex-wrap items-center gap-1.5 px-2.5 pb-1 pt-2 text-12 font-medium leading-[1.33] text-[var(--cmd-palette-item-meta,var(--text-tertiary))]">
        <span title={engineLabel} className="truncate">{engineLabel}</span>
        {selectable && (usesMixedBalance
          ? <MixedBalanceSummary balance={mixed} />
          : engine.reportsUsage && (
            <PluginEngineGroupQuota
              engine={engine}
              rows={rows}
              activeModelId={activeModelId}
              usage={usage}
              now={now}
            />
          ))}
      </div>
      {hint && (
        <div
          title={hint}
          data-plugin-engine-unavailable
          className="w-0 min-w-full px-2.5 pb-1 text-12 leading-[1.4] text-[var(--text-tertiary)] [overflow-wrap:anywhere] line-clamp-2"
        >
          {hint}
        </div>
      )}
      {rows.map((row) => {
        const selected = selectable && activeModelId === row.id;
        const label = labelOf(row);
        const singleViewDescription = row.isDefault
          ? t('newChat.pluginEngines.defaultModelHint')
          : row.description;
        const rowQuotaOverview = !showsSourceRow && !usesMixedBalance && selectable && engine.reportsUsage && usage
          ? quotaPools
            ? matchPluginEngineQuotaPool(usage, quotaPools, { id: row.id, displayName: row.name }, now)?.overview ?? null
            : pickPluginEngineWeeklyQuota(
                {
                  ...usage,
                  windows: selectPluginWindowsForModel(
                    usage.windows,
                    { id: row.id, displayName: row.name },
                    now,
                    { strictModelMatch: true },
                  ).windows,
                },
                now,
              )
          : null;
        const rowExhaustedLine = rowQuotaOverview?.limited
          ? formatPluginQuotaExhaustedLine(rowQuotaOverview, now, t)
          : null;
        const choose = () => {
          if (!selectable || interactionDisabled) return;
          onChoose(row.id);
        };
        const rowEffort = selectable ? effortOf(row) : null;
        const canFavoriteRow = selectable && !!favorites?.canFavorite(engine, row.id);
        // Like a built-in row: the slider only exists when the model really offers ≥2 levels.
        const adjustable = selectable && configurationEnabled && row.efforts.length > 1;
        const open = flyout?.rowId === row.id;
        const quickOpen = quickMenu?.rowId === row.id;
        const flashKey = pluginEngineModelFlashKey(engine, row.id);
        const flashed = favorites?.justFavoritedKey === flashKey;
        const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
          if (event.target !== event.currentTarget || interactionDisabled) return;
          if (event.key === 'ArrowLeft' && adjustable) {
            event.preventDefault();
            openFlyout(row.id, event.currentTarget);
            // Keyboard opening moves focus into the configuration, like a built-in row.
            requestAnimationFrame(() => flyoutRef.current?.querySelector<HTMLElement>('[role="slider"]')?.focus());
            return;
          }
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          choose();
        };
        return (
          <div
            key={row.id}
            role="option"
            aria-selected={selected}
            aria-disabled={selectable && !interactionDisabled ? undefined : true}
            aria-keyshortcuts={adjustable ? 'ArrowLeft' : undefined}
            tabIndex={selectable && !interactionDisabled ? 0 : -1}
            title={selectable ? undefined : hint}
            data-plugin-engine-model={`${engine.providerId}#${row.id}`}
            {...menuRowAttrs({ checked: selected, disabled: !selectable || interactionDisabled })}
            {...(open || quickOpen ? { 'data-state': 'open' } : {})}
            onClick={choose}
            onContextMenu={(event) => {
              if (!adjustable || interactionDisabled) return;
              event.preventDefault();
              openFlyout(row.id, event.currentTarget);
            }}
            onKeyDown={onKeyDown}
            className={cn(
              COMPOSER_MENU_ROW,
              // Same box as UnifiedModelRow: px-3 py-2, 4px between consecutive rows.
              '[&+[data-plugin-engine-model]]:mt-1 group/row flex w-full flex-col px-3 py-2',
              selectable && !interactionDisabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-50',
              selected && 'bg-sidebar-item-hover data-[menu-active]:bg-transparent',
            )}
          >
            <div className="flex items-center gap-2">
              {/* 18×18 mark box, so the second line's 26px indent lines up with the name. */}
              <span className={cn('flex h-[18px] w-[18px] shrink-0 items-center justify-center', rowExhaustedLine && 'opacity-60')}>
                {isSourceRouteProviderId(engine.providerId) ? (
                  <RouteSourceMark markSize={14} className="text-[var(--text-secondary)]">
                    <PluginEngineIcon size={14} iconDataUrl={engine.iconDataUrl} />
                  </RouteSourceMark>
                ) : (
                  <PluginEngineIcon size={15} iconDataUrl={engine.iconDataUrl} />
                )}
              </span>
              <span title={label} className={cn('min-w-0 truncate font-medium leading-5', rowExhaustedLine && 'opacity-60')}>{label}</span>
              {canFavoriteRow && favorites && (
                <button
                  type="button"
                  disabled={interactionDisabled}
                  onClick={(event) => {
                    event.stopPropagation();
                    favorites.addFavorite(engine, row.id, rowEffort, flashKey);
                  }}
                  onKeyDown={(event) => event.stopPropagation()}
                  title={t('newChat.modelSelector.unified.addFavorite')}
                  aria-label={t('newChat.modelSelector.unified.addFavorite')}
                  className={cn(
                    'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity',
                    flashed
                      ? 'text-[var(--favorite-star)] opacity-100'
                      : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--favorite-star)]',
                  )}
                >
                  <Star size={14} fill={flashed ? 'currentColor' : 'none'} />
                </button>
              )}
              {adjustable && (
                <button
                  type="button"
                  data-row-customize
                  aria-expanded={open}
                  aria-haspopup="dialog"
                  disabled={interactionDisabled}
                  onClick={(event) => {
                    event.stopPropagation();
                    const anchor = event.currentTarget.closest('[data-plugin-engine-model]');
                    if (anchor instanceof HTMLElement) openFlyout(row.id, anchor, true);
                  }}
                  title={t('newChat.modelSelector.unified.customize')}
                  aria-label={t('newChat.modelSelector.unified.customize')}
                  className={cn(
                    'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity',
                    open
                      ? 'text-[var(--text-secondary)] opacity-100'
                      : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-secondary)]',
                  )}
                >
                  <SlidersHorizontal size={14} />
                </button>
              )}
              {configurationEnabled && rowEffort && (
                // Same place and tone as a built-in row's level (UnifiedModelRow data-unified-triple).
                <span data-model-row-meta className="ml-auto flex shrink-0 items-center gap-2">
                  {adjustable ? (
                    <RowQuickConfigButton
                      open={quickOpen}
                      data-plugin-engine-effort={rowEffort}
                      title={effortLabel(rowEffort)}
                      aria-label={`${t('newChat.modelSelector.effortLabel')} · ${effortLabel(rowEffort)}`}
                      disabled={interactionDisabled}
                      onClick={(event) => {
                        event.stopPropagation();
                        const element = event.currentTarget;
                        setFlyout(null);
                        setQuickMenu((current) => (current?.rowId === row.id ? null : { rowId: row.id, element }));
                      }}
                    >
                      <span className="truncate">{effortLabel(rowEffort)}</span>
                    </RowQuickConfigButton>
                  ) : (
                    <span
                      data-plugin-engine-effort={rowEffort}
                      title={effortLabel(rowEffort)}
                      className="max-w-[118px] shrink-0 truncate text-12 font-normal text-[var(--text-tertiary)]"
                    >
                      {effortLabel(rowEffort)}
                    </span>
                  )}
                </span>
              )}
            </div>
            {showsSourceRow ? (
              row.isDefault && !usage?.windows?.length ? (
                <span
                  title={t('newChat.pluginEngines.defaultModelHint')}
                  className="min-w-0 max-w-[30ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]"
                >
                  {t('newChat.pluginEngines.defaultModelHint')}
                </span>
              ) : (
                <PluginEngineModelSourceDetails
                  engineLabel={engineLabel}
                  usage={usage}
                  modelId={row.id}
                  modelName={row.name}
                  nowMs={now}
                />
              )
            ) : rowExhaustedLine ? (
              <div
                data-plugin-model-exhausted
                title={singleViewDescription ? `${rowExhaustedLine} · ${singleViewDescription}` : rowExhaustedLine}
                className="min-w-0 truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] tabular-nums text-[var(--text-tertiary)]"
              >
                {rowExhaustedLine}
              </div>
            ) : singleViewDescription ? (
              <div
                title={singleViewDescription}
                className="min-w-0 max-w-[30ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]"
              >
                {singleViewDescription}
              </div>
            ) : null}
          </div>
        );
      })}
      {quickMenu && quickMenuRow && (
        <EffortQuickMenuPopover
          anchor={quickMenu.element}
          label={`${labelOf(quickMenuRow)} ${t('newChat.modelSelector.options')}`}
          className={overlayClassName}
          onClose={() => setQuickMenu(null)}
        >
          <EffortQuickMenu
            efforts={quickMenuRow.efforts}
            effort={effortOf(quickMenuRow)}
            recommended={quickMenuRow.defaultEffort ?? null}
            labelOf={(level) => (isPluginEngineEffort(level) ? effortLabel(level) : level)}
            onEffortChange={(level) => isPluginEngineEffort(level)
              ? onChooseEffort(quickMenuRow.id, level)
              : false}
            speed={null}
            disabled={interactionDisabled}
          />
        </EffortQuickMenuPopover>
      )}
      {flyout && flyoutRow && (
        <UnifiedFlyoutHost
          anchorEl={flyout.anchor}
          panelElement={panelElement}
          flyoutRef={flyoutRef}
          repositionKey={rows}
          {...(overlayClassName !== undefined ? { className: overlayClassName } : {})}
          onDismiss={() => setFlyout(null)}
        >
          {(() => {
            const currentEffort = effortOf(flyoutRow);
            const canFavoriteFlyout = selectable && !!favorites?.canFavorite(engine, flyoutRow.id);
            const customized =
              currentEffort !== null &&
              flyoutRow.defaultEffort != null &&
              currentEffort !== flyoutRow.defaultEffort;
            const flashKey = pluginEngineModelFlashKey(engine, flyoutRow.id);
            return (
              <PluginEngineModelConfig
                engine={engine}
                row={flyoutRow}
                label={labelOf(flyoutRow)}
                effort={currentEffort}
                effortLabel={effortLabel}
                state={customized ? 'customized' : 'recommended'}
                canFavorite={canFavoriteFlyout}
                justFavorited={favorites?.justFavoritedKey === flashKey}
                disabled={interactionDisabled}
                onChange={(effort) => onChooseEffort(flyoutRow.id, effort)}
                {...(canFavoriteFlyout && favorites
                  ? {
                      onAddFavorite: () =>
                        favorites.addFavorite(engine, flyoutRow.id, currentEffort, flashKey),
                    }
                  : {})}
                {...(customized && flyoutRow.defaultEffort
                  ? { onResetToRecommended: () => onChooseEffort(flyoutRow.id, flyoutRow.defaultEffort!) }
                  : {})}
              />
            );
          })()}
        </UnifiedFlyoutHost>
      )}
    </div>
  );
}

/**
 * Configuration flyout of a plugin engine model: title (+ favorite star), the engine as its source,
 * level slider and status footer — matching ModelConfigFlyout (engines have no Fast or price).
 */
export function PluginEngineModelConfig({
  engine,
  row,
  label,
  effort,
  effortLabel,
  onChange,
  state = 'recommended',
  canFavorite = false,
  justFavorited = false,
  disabled = false,
  onAddFavorite,
  onRemoveFavorite,
  onResetToRecommended,
}: {
  engine: PluginEngineChoice;
  row: PluginEngineModelRow;
  label: string;
  effort: PluginEngineEffort | null;
  effortLabel: (effort: PluginEngineEffort) => string;
  onChange(effort: PluginEngineEffort): void | boolean | Promise<void | boolean>;
  state?: 'recommended' | 'customized' | 'favorite';
  canFavorite?: boolean;
  justFavorited?: boolean;
  disabled?: boolean;
  onAddFavorite?: () => void;
  onRemoveFavorite?: () => void;
  onResetToRecommended?: () => void;
}) {
  const { t } = useTranslation();
  const engineLabel = usePluginEngineChoiceLabel()(engine);
  const harnessName = pluginEngineHarnessName(engine);
  const harnessIconDataUrl = pluginEngineHarnessIconDataUrl(engine);
  const showHarness = harnessName !== engine.name;
  const starred = state === 'favorite' || justFavorited;
  const showStar = state === 'favorite' ? !!onRemoveFavorite : canFavorite && !!onAddFavorite;
  const showFooter = state === 'favorite' || canFavorite || !!onResetToRecommended;
  return (
    <div role="group" aria-label={`${label} ${t('newChat.modelSelector.options')}`} data-plugin-engine-config className="flex flex-col">
      <div className="flex items-start gap-2">
        <span title={label} className="line-clamp-2 min-w-0 flex-1 text-14 font-semibold leading-[1.35] text-[var(--model-item-text)]">
          {label}
        </span>
        {showStar && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => (state === 'favorite' ? onRemoveFavorite?.() : onAddFavorite?.())}
            title={
              state === 'favorite'
                ? t('newChat.modelSelector.unified.removeFavorite')
                : t('newChat.modelSelector.unified.addFavorite')
            }
            aria-label={
              state === 'favorite'
                ? t('newChat.modelSelector.unified.removeFavorite')
                : t('newChat.modelSelector.unified.addFavorite')
            }
            className={cn(
              'mt-[1px] flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-colors',
              starred
                ? 'text-[var(--favorite-star)]'
                : 'text-[var(--text-tertiary)] hover:text-[var(--favorite-star)]',
              disabled && 'cursor-not-allowed opacity-50',
            )}
          >
            <Star size={14} fill={starred ? 'currentColor' : 'none'} />
          </button>
        )}
      </div>
      <div className="flex items-center gap-1.5 border-b border-[var(--model-dropdown-border)] pb-2.5 pt-1 text-12 text-[var(--text-tertiary)]">
        <span className="min-w-0 truncate">{engineLabel}</span>
        {showHarness && (
          <>
            <span aria-hidden="true">·</span>
            <span
              data-plugin-engine-harness
              className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)]"
            >
              <PluginEngineIcon size={12} iconDataUrl={harnessIconDataUrl} className="text-current" />
              <span>{harnessName}</span>
            </span>
          </>
        )}
      </div>
      {row.efforts.length > 1 && (
        // 与行尾强度标、内置模型的配置浮层同一份拉杆(引擎没有速度档)。
        <EffortQuickMenu
          className="w-full pt-3.5"
          efforts={row.efforts}
          effort={effort}
          recommended={row.defaultEffort ?? null}
          labelOf={(level) => effortLabel(level as PluginEngineEffort)}
          onEffortChange={(next) => onChange(next as PluginEngineEffort)}
          speed={null}
          disabled={disabled}
        />
      )}
      {showFooter && (
        <div className="mt-2 flex min-h-[22px] items-center justify-between border-t border-[var(--model-dropdown-border)] pt-2 text-11">
          <span
            className={
              state === 'recommended' ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]'
            }
          >
            {state === 'favorite'
              ? t('newChat.modelSelector.unified.favoriteConfig')
              : state === 'customized'
                ? t('newChat.modelSelector.unified.customized')
                : t('newChat.modelSelector.unified.recommendedConfig')}
          </span>
          {state === 'favorite' && onRemoveFavorite ? (
            <button
              type="button"
              disabled={disabled}
              onClick={onRemoveFavorite}
              className="shrink-0 text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('newChat.modelSelector.unified.removeFavorite')}
            </button>
          ) : state === 'customized' && onResetToRecommended ? (
            <button
              type="button"
              disabled={disabled}
              onClick={onResetToRecommended}
              className="shrink-0 text-[var(--text-secondary)] underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('newChat.modelSelector.unified.reset')}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Favorite row for a plugin engine model inside UnifiedModelPanel's 「收藏」 section. */
export function PluginEngineFavoriteRow({
  resolved,
  anchor,
  active,
  configurationEnabled = true,
  interactionDisabled = false,
  measurementOnly = false,
  usageScope,
  tabIndex = 0,
  position,
  onSelect,
  onRemove,
  onReveal,
  onRevealForKeyboard,
  onQuickConfig,
  quickConfigOpen = false,
}: {
  resolved: ResolvedPluginEngineFavorite;
  anchor: UnifiedAnchor;
  active: boolean;
  configurationEnabled?: boolean;
  interactionDisabled?: boolean;
  measurementOnly?: boolean;
  usageScope?: ProviderUsageScope | null;
  tabIndex?: number | undefined;
  position?: { index: number; total: number } | undefined;
  onSelect(): void;
  onRemove?: () => void;
  onReveal(anchor: UnifiedAnchor, element: HTMLElement, toggle?: boolean): void;
  onRevealForKeyboard(anchor: UnifiedAnchor, element: HTMLElement): void;
  /** 行尾强度标可点:就地打开强度拉杆(不选中这一行)。不传 = 只是说明文字。 */
  onQuickConfig?: (anchor: UnifiedAnchor, element: HTMLElement) => void;
  quickConfigOpen?: boolean;
}) {
  const { t } = useTranslation();
  const labelOf = usePluginEngineModelLabel();
  const effortLabel = usePluginEngineEffortLabel();
  const engineLabel = usePluginEngineChoiceLabel()(resolved.engine);
  const selfDeviceId = useOptionalAuthDeviceId();
  const scopedDevice = resolved.engine.deviceId ?? usageScope?.deviceId ?? null;
  const targetDevice = scopedDevice === selfDeviceId ? null : scopedDevice;
  const account = usePluginAccountPreview(resolved.engine.providerId, targetDevice);
  const pooled = !!resolved.engine.accounts;
  const { usage: defaultUsage, now } = usePluginEngineUsage(resolved.engine, usageScope,
    measurementOnly || (pooled && account !== null));
  const members = account?.members;
  const usage = pooled && account
    ? (members ? (members.length === 1 ? members[0].usage?.plugin ?? null : null) : account.usage?.plugin ?? null)
    : defaultUsage;
  const label = labelOf(resolved.row);
  const adjustable = configurationEnabled && resolved.row.efforts.length > 1;
  const rootProps = measurementOnly
    ? {}
    : {
        role: 'option' as const,
        'aria-selected': false,
        'aria-disabled': interactionDisabled ? true : undefined,
        'aria-keyshortcuts': adjustable ? 'ArrowLeft' : undefined,
        tabIndex: interactionDisabled ? -1 : tabIndex,
        'aria-posinset': position?.index,
        'aria-setsize': position?.total,
        ...menuRowAttrs({ disabled: interactionDisabled }),
        'data-state': active || quickConfigOpen ? 'open' : undefined,
        'data-unified-anchor': anchorKey(anchor),
        'data-plugin-engine-favorite': resolved.favorite.uid,
        'data-plugin-engine-model': `${resolved.engine.providerId}#${resolved.row.id}`,
        onClick: () => {
          if (!interactionDisabled) onSelect();
        },
        onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => {
          if (interactionDisabled || !adjustable) return;
          event.preventDefault();
          onReveal(anchor, event.currentTarget);
        },
        onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
          if (event.target !== event.currentTarget || interactionDisabled) return;
          if (event.key === 'ArrowLeft' && adjustable) {
            event.preventDefault();
            onRevealForKeyboard(anchor, event.currentTarget);
            return;
          }
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          onSelect();
        },
      };
  return (
    <div
      {...rootProps}
      className={cn(
        COMPOSER_MENU_ROW,
        '[&+[data-unified-anchor]]:mt-1 group/row flex w-full cursor-pointer flex-col px-3 py-2',
        'min-w-0',
        interactionDisabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center">
          {!measurementOnly && (
            isSourceRouteProviderId(resolved.engine.providerId) ? (
              <RouteSourceMark markSize={14} className="text-[var(--text-secondary)]">
                <PluginEngineIcon size={14} iconDataUrl={resolved.engine.iconDataUrl} />
              </RouteSourceMark>
            ) : (
              <PluginEngineIcon size={15} iconDataUrl={resolved.engine.iconDataUrl} />
            )
          )}
        </span>
        <span
          title={label}
          className={cn(
            'min-w-0 font-medium leading-5',
            'truncate',
          )}
        >
          {label}
        </span>
        {onRemove && (
          measurementOnly ? (
            <span className="h-5 w-5 shrink-0" />
          ) : (
            <button
              type="button"
              tabIndex={tabIndex}
              disabled={interactionDisabled}
              onClick={(event) => {
                event.stopPropagation();
                onRemove();
              }}
              onKeyDown={(event) => event.stopPropagation()}
              title={t('newChat.modelSelector.unified.removeFavorite')}
              aria-label={t('newChat.modelSelector.unified.removeFavorite')}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-[var(--favorite-star)] opacity-100 transition-opacity"
            >
              <Star size={14} fill="currentColor" />
            </button>
          )
        )}
        {adjustable && (
          measurementOnly ? (
            <span className="h-5 w-5 shrink-0" />
          ) : (
            <button
              type="button"
              tabIndex={tabIndex}
              data-row-customize
              aria-expanded={active}
              aria-haspopup="dialog"
              disabled={interactionDisabled}
              onClick={(event) => {
                event.stopPropagation();
                const row = event.currentTarget.closest('[data-unified-anchor]');
                if (row instanceof HTMLElement) onReveal(anchor, row, true);
              }}
              title={t('newChat.modelSelector.unified.customize')}
              aria-label={t('newChat.modelSelector.unified.customize')}
              className={cn(
                'flex h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity',
                active
                  ? 'text-[var(--text-secondary)] opacity-100'
                  : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-secondary)]',
              )}
            >
              <SlidersHorizontal size={14} />
            </button>
          )
        )}
        {configurationEnabled && resolved.effort && (
          <span data-model-row-meta className="ml-auto flex shrink-0 items-center gap-2">
            {adjustable && onQuickConfig && !measurementOnly ? (
              <RowQuickConfigButton
                open={quickConfigOpen}
                tabIndex={tabIndex}
                data-plugin-engine-effort={resolved.effort}
                title={effortLabel(resolved.effort)}
                aria-label={`${t('newChat.modelSelector.effortLabel')} · ${effortLabel(resolved.effort)}`}
                disabled={interactionDisabled}
                onClick={(event) => {
                  event.stopPropagation();
                  onQuickConfig(anchor, event.currentTarget);
                }}
              >
                <span className="truncate">{effortLabel(resolved.effort)}</span>
              </RowQuickConfigButton>
            ) : (
              <span
                data-plugin-engine-effort={resolved.effort}
                title={effortLabel(resolved.effort)}
                className="max-w-[118px] shrink-0 truncate text-12 font-normal text-[var(--text-tertiary)]"
              >
                {effortLabel(resolved.effort)}
              </span>
            )}
          </span>
        )}
      </div>
      {measurementOnly ? (
        <span
          title={engineLabel}
          className="min-w-0 max-w-[36ch] truncate pl-[26px] pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)]"
        >
          {engineLabel}
        </span>
      ) : (
        <PluginEngineModelSourceDetails
          engineLabel={engineLabel}
          usage={usage}
          modelId={resolved.row.id}
          modelName={resolved.row.name}
          nowMs={now}
        />
      )}
    </div>
  );
}

/** The 「插件引擎」 group of a new-task picker; renders nothing when no engine (or no search hit) is left. */
export function PluginEnginesSection({
  picker,
  query,
  onPicked,
  favorites,
  panelElement,
  overlayClassName,
  usageScope,
  showsSourceRow = true,
}: {
  picker: PluginEnginesPickerProps;
  query: string;
  onPicked(): void;
  favorites?: PluginEngineFavoritesController;
  panelElement?: HTMLElement | null;
  overlayClassName?: string;
  usageScope?: ProviderUsageScope | null;
  showsSourceRow?: boolean;
}) {
  const { t } = useTranslation();
  const sectionRef = useRef<HTMLDivElement>(null);
  const selectionInFlight = useRef(false);
  const choose = async (selection: PluginEngineSelection, dismiss: boolean): Promise<boolean> => {
    if (selectionInFlight.current) return false;
    selectionInFlight.current = true;
    try {
      const handler = !dismiss && picker.onSelectEffort ? picker.onSelectEffort : picker.onSelect;
      const selectionResult = handler(selection);
      const applied = typeof selectionResult === 'object' ? await selectionResult : selectionResult;
      if (applied !== false && dismiss && sectionRef.current) onPicked();
      return applied !== false;
    } catch {
      // Selection failures leave the panel open. The task's selection handler reports the error.
      return false;
    } finally {
      selectionInFlight.current = false;
    }
  };
  const needle = query.trim().toLowerCase();
  const defaultLabel = t('newChat.pluginEngines.defaultModel').toLowerCase();
  const blocks = picker.engines
    .map((engine) => {
      const activeModelId = activePluginEngineModelId(picker.active, engine);
      const running = isSamePluginEngineChoice(picker.running, engine) ? picker.running : null;
      // active 反映已选/待生效意图（含刚调的思考强度），优先于仍在运行的旧档位。
      const effort = activeModelId !== null ? (picker.active?.effort ?? running?.effort) : running?.effort;
      const purpose = running ? 'session' as const : 'new-task' as const;
      return {
        engine,
        activeModelId,
        purpose,
        effort,
        rows: engineMatches(engine, pluginEngineModelRows(engine, activeModelId, purpose), needle, defaultLabel),
      };
    })
    .filter((block) => block.rows.length > 0);
  if (blocks.length === 0) return null;
  const label = t('newChat.pluginEngines.group');
  return (
    // Each engine carries its own group label (like a provider), so the section has no visible
    // heading of its own; the 「插件引擎」 name stays for assistive technology and the rail tab.
    <div ref={sectionRef} role="group" aria-label={label} data-plugin-engines-section>
      {blocks.map(({ engine, rows, activeModelId, purpose, effort }) => (
        <EngineBlock
          key={pluginEngineChoiceKey(engine)}
          engine={engine}
          rows={rows}
          activeModelId={activeModelId}
          onChoose={(modelId) => { void choose({
            providerId: engine.providerId, modelId, ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
          }, true); }}
          // A row shows the level it would run with: the chosen one where it is offered, else its own.
          effortOf={(row) => resolvePluginEngineEffort(
            engine, row.id, effort, purpose)}
          onChooseEffort={(modelId, effort) => choose({
            providerId: engine.providerId, modelId, effort, ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
          }, false)}
          {...(favorites ? { favorites } : {})}
          panelElement={panelElement ?? null}
          {...(overlayClassName !== undefined ? { overlayClassName } : {})}
          usageScope={usageScope}
          previewAccounts
          showsSourceRow={showsSourceRow}
        />
      ))}
    </div>
  );
}

/**
 * Picker panel of a task that runs on a plugin engine: that engine's models only, with the level
 * of each model in its configuration flyout. Engine switching and Fast do not exist for these
 * tasks, so none of the unified panel is shown.
 */
export function PluginEngineSessionPanel({
  picker,
  disabled,
  deviceId,
  usageScope,
  selectionPolicy = 'personalized',
  onPicked,
  widthClassName,
}: {
  picker: PluginEngineSessionPickerProps;
  disabled?: boolean;
  deviceId?: string;
  usageScope?: ProviderUsageScope | null;
  selectionPolicy?: 'personalized' | 'official';
  onPicked(): void;
  /**
   * 输入框入口:面板与统一面板同宽。档位从行尾强度标、行的配置浮层和胶囊右侧的强度按钮调,
   * 面板没有底栏。
   */
  widthClassName?: string;
}) {
  const { t } = useTranslation();
  // One glide highlight for the panel, like every composer menu (DESIGN.md §4).
  const listRef = useMenuPanel<HTMLDivElement>(undefined, { lockWidth: false });
  // A level change shows at once and stays until the task reports it (or the change fails).
  const [pending, setPending] = useState<{ modelId: string; effort: PluginEngineEffort } | null>(null);
  const [justFavoritedKey, setJustFavoritedKey] = useState<string | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remoteFavorites = useRemoteModelFavorites(deviceId);
  const shareFavoriteKeys = useProviderShareFavoriteKeysByDevice(undefined, !!deviceId);
  const favoriteStore = deviceId ? remoteFavorites.store : LOCAL_MODEL_FAVORITE_STORE;
  useEffect(() => () => {
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
  }, []);
  useEffect(() => setPending(null), [picker.modelId, picker.effort]);
  const listLabel = t('newChat.modelSelector.modelListAria');
  // Opening the task's model menu refreshes the engine's models like a provider's (cooldown in main).
  useEffect(() => retainActivePluginEnginePicker(picker.readCatalogue ?? requestPluginEnginesRefresh), [picker.readCatalogue]);
  if (!picker.engine) {
    return (
      <div role="status" data-plugin-engine-missing className="w-[280px] max-w-full px-3 py-3 text-13 leading-[1.5] text-[var(--text-secondary)]">
        <div className="flex items-center gap-2 pb-1 font-medium text-[var(--text-primary)]">
          <PluginEngineIcon size={15} />
          <span className="min-w-0 truncate">{picker.engineName}</span>
        </div>
        {t(picker.catalogueUnknown ? 'newChat.pluginEngines.unavailable' : 'newChat.pluginEngines.engineMissing')}
      </div>
    );
  }
  const engine = picker.engine;
  const encodeOpts = { shareFavoriteKeys, wireLimit: !!deviceId };
  const favoritesController: PluginEngineFavoritesController | undefined =
    selectionPolicy === 'personalized'
      ? {
          canFavorite: (target) => pluginEngineFavoriteProviderId(target, encodeOpts) !== null,
          addFavorite: (target, modelId, effort, flashKey) => {
            const config = pluginEngineFavoriteConfig(target, modelId, effort, encodeOpts);
            if (!config) return;
            void Promise.resolve(favoriteStore.add(config)).then(
              () => {
                setJustFavoritedKey(flashKey);
                if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
                flashTimerRef.current = setTimeout(() => {
                  flashTimerRef.current = null;
                  setJustFavoritedKey(null);
                }, 700);
              },
              () => {
                toast.error(t('newChat.modelSelector.unified.favoritesSaveFailed'));
              },
            );
          },
          removeFavorite: () => {},
          updateFavoriteEffort: () => {},
          justFavoritedKey,
          configurationEnabled: true,
          interactionDisabled: !!disabled,
        }
      : undefined;
  const chooseEffort = (modelId: string, effort: PluginEngineEffort) => {
    setPending({ modelId, effort });
    return Promise.resolve(picker.onSelectModel(modelId, effort)).then((applied) => {
      if (applied === false) setPending(null);
      return applied !== false;
    }, () => { setPending(null); return false; });
  };
  const list = (
    <div
      ref={listRef}
      role="listbox"
      aria-label={listLabel}
      aria-disabled={disabled || undefined}
      {...menuPanelAttrs}
      className={cn('relative overflow-y-auto p-1', widthClassName ? 'min-h-0 w-full flex-1' : 'w-[280px] max-w-full',
        'max-h-[min(420px,calc(100vh-120px))]',
        disabled && 'pointer-events-none opacity-50')}
    >
      <MenuHighlightLayer />
      <EngineBlock
        engine={engine}
        rows={pluginEngineModelRows(engine, pending?.modelId ?? picker.modelId, 'session')}
        activeModelId={pending?.modelId ?? picker.modelId}
        onChoose={(modelId) => {
          if (modelId === picker.modelId) {
            onPicked();
            return;
          }
          // Another model keeps the task's level where it offers it, else runs with its own default.
          const effort = resolvePluginEngineEffort(engine, modelId, picker.effort, 'session') ?? undefined;
          void Promise.resolve(effort ? picker.onSelectModel(modelId, effort) : picker.onSelectModel(modelId)).then((applied) => {
            if (applied !== false) onPicked();
          });
        }}
        effortOf={(row) => resolvePluginEngineEffort(engine, row.id, pending?.effort ?? picker.effort, 'session')}
        onChooseEffort={chooseEffort}
        usageScope={usageScope ?? { deviceId: deviceId ?? null }}
        showsSourceRow={false}
        {...(favoritesController ? { favorites: favoritesController } : {})}
      />
    </div>
  );
  if (!widthClassName) return list;
  return (
    <div data-plugin-engine-session-panel className={cn('flex min-h-0 max-w-full flex-col', widthClassName)}>
      {list}
    </div>
  );
}
