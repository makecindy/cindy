import { deviceDisplayName } from '@/lib/deviceName';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ExternalLink, Folder, MessageCircle, Timer, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';
import {
  addRecentFolder,
  FolderPickerPopover,
  type FolderPickerDeviceScope,
  type FolderPickerOption,
} from '@/components/new-chat/FolderPickerPopover';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDetectCwd } from '@/hooks/useWorktreeQueries';
import { useAgentCapabilities, type ModelDescriptor } from '@/hooks/useAgentCapabilities';
import { useProviders } from '@/hooks/useProviders';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import { VendorIcon, agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { ModelRouteSelectorContent } from '@/components/new-chat/ModelRouteSelector';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import type { PluginEnginesPickerProps } from '@/components/new-chat/PluginEnginesSection';
import { ModelGroupIcon, type ModelGroupsPickerProps } from '@/components/new-chat/ModelGroupsPickerSection';
import { isSamePluginEngineChoice, pluginEngineModelName, resolvePluginEngineEffort, resolvePluginEngineFastMode, PLUGIN_ENGINE_DEFAULT_MODEL } from '@/lib/pluginEngineSelection';
import { useModelDiscoveryPending } from '@/components/new-chat/useModelDiscoveryPending';
import {
  effectiveSourceIdForModel,
  getModel,
  isCodexGatewayWireModel,
} from '@cindy/model-providers';
import * as sessionService from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import {
  getProjectPickerDisplayName,
  getProjectPickerEmptyLabelKey,
} from '@/hooks/useProjectPickerOptions';
import {
  configToCron,
  cronExprToIntervalMs,
  cronToConfig,
  DEFAULT_SCHEDULE_INTERVAL_MS,
  resolveScheduleTimingPresentation,
  summarizeConfig,
  formatIntervalDuration,
  switchScheduleTimingMode,
  WEEKDAY_LABELS,
  DEFAULT_CONFIG,
  isSupportedIntervalMinutes,
  resolveIntervalMinutesPresetValue,
  SUPPORTED_INTERVAL_MINUTES,
  type CodexScheduleConfig,
} from '../lib/cronCodexPreset';
import type { EffortValue } from '../hooks/useScheduleForm';
import {
  isFollowingSessionSelection,
  PENDING_SESSION_ID,
  usesBoundSessionModel,
} from '../lib/scheduleFormLogic';
import type { SessionReference } from '../../../../shared/sessionReference';
import { isReviewSessionSource } from '../../../../shared/sessionSource';

export type Destination = 'local' | 'worktree' | 'thread';
export type AgentKind = 'claude-code' | 'codex' | 'pi';

interface ChipButtonProps {
  icon?: React.ReactNode;
  label?: string;
  disabled?: boolean;
  active?: boolean;
  variant?: 'toolbar' | 'pill';
  className?: string;
  title?: string;
  onClick?: () => void;
}

export const ChipButton = React.forwardRef<HTMLButtonElement, ChipButtonProps>(function ChipButton(
  { icon, label, disabled, active, variant = 'toolbar', className, onClick, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex h-[34px] shrink-0 items-center rounded-full text-13 leading-none transition-colors',
        'gap-1.5 px-3',
        variant === 'toolbar'
          ? cn(
              'border border-transparent bg-transparent',
              active
                ? 'text-[var(--msg-assistant-text)]'
                : 'text-[var(--settings-btn-secondary-text)] hover:bg-[var(--confirm-btn-secondary-hover)] hover:text-[var(--msg-assistant-text)] dark:text-[var(--settings-section-desc)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)] dark:hover:text-[var(--msg-assistant-text)]',
            )
          : active
            ? 'border border-[var(--settings-source-meta)] bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)] dark:border-[var(--settings-input-placeholder)] dark:bg-[var(--chat-input-chip-bg)] dark:text-[var(--msg-assistant-text)]'
            : 'border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] text-[var(--settings-btn-secondary-text)] hover:border-[var(--settings-source-meta)] hover:text-[var(--msg-assistant-text)] dark:border-[var(--cmd-palette-border)] dark:bg-[var(--cmd-palette-bg)] dark:text-[var(--settings-section-desc)] dark:hover:border-[var(--settings-input-placeholder)] dark:hover:text-[var(--msg-assistant-text)]',
        disabled && 'cursor-not-allowed opacity-50',
        className,
      )}
      {...rest}
    >
      {icon && <span className="shrink-0 -translate-y-px">{icon}</span>}
      {label && <span className="truncate text-center text-13 font-normal leading-[1.33]">{label}</span>}
      <ChevronDown size={13} className="shrink-0 opacity-60" />
    </button>
  );
});

const POPOVER_BASE = cn(
  'rounded-xl border p-2 shadow-[shadow:var(--shadow-menu)]',
  'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] dark:border-[var(--cmd-palette-border)] dark:bg-[var(--cmd-palette-bg)]',
);

function stopWheel(e: React.WheelEvent) {
  e.stopPropagation();
}

export function ProjectChip({
  value,
  workspaceKind,
  onChange,
  onChangeWorkspaceKind,
  projectOptions,
  disabled,
  onChangeDestination,
  deviceScope,
  onRemoveRemoteProject,
}: {
  value: string;
  workspaceKind: 'project' | 'dialogue';
  onChange: (v: string) => void;
  onChangeWorkspaceKind: (v: 'project' | 'dialogue') => void;
  projectOptions: readonly FolderPickerOption[];
  disabled?: boolean;
  onChangeDestination?: (v: Destination) => void;
  deviceScope?: FolderPickerDeviceScope;
  onRemoveRemoteProject?: (option: FolderPickerOption) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const display = useMemo(() => {
    if (workspaceKind === 'dialogue') return t(getProjectPickerEmptyLabelKey('generic'));
    return (
      getProjectPickerDisplayName(value, projectOptions, deviceScope?.deviceId ?? null) ??
      t('newChat.folderPicker.selectProject')
    );
  }, [deviceScope?.deviceId, projectOptions, t, value, workspaceKind]);

  const handleSelect = (path: string, source: 'project' | 'recent' | 'browse' | 'dialogue') => {
    if (source === 'dialogue') {
      onChangeWorkspaceKind('dialogue');
      onChange('');
      onChangeDestination?.('local');
      return;
    }
    if (!deviceScope && source !== 'project') addRecentFolder(path);
    onChangeWorkspaceKind('project');
    onChange(path);
    onChangeDestination?.('local');
  };

  return (
    <FolderPickerPopover
      open={open}
      onOpenChange={(v) => !disabled && setOpen(v)}
      onSelect={handleSelect}
      projectOptions={projectOptions}
      deviceScope={deviceScope}
      onRemoveRemoteProject={onRemoveRemoteProject}
      align="start"
      sideOffset={6}
      collisionPadding={16}
    >
      <ChipButton
        icon={workspaceKind === 'dialogue' ? <MessageCircle size={14} /> : <Folder size={14} />}
        label={display}
        active={open}
        disabled={disabled}
        variant="pill"
        className="[&>span:nth-child(2)]:min-w-[94px] max-w-[220px] gap-1.5"
      />
    </FolderPickerPopover>
  );
}

export function ScheduleSettingsButton({
  cwd,
  enabled,
  onEnabledChange,
  lockEnabled = false,
}: {
  cwd: string | null;
  enabled: boolean;
  onEnabledChange: (v: boolean) => void;
  lockEnabled?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const detect = useDetectCwd(cwd);

  const cantUseReason = useMemo<string | null>(() => {
    if (detect.loading) return t('scheduler.chips.branchHints.detecting');
    if (!detect.data) return null;
    if (!detect.data.gitInstalled) return t('scheduler.chips.branchHints.gitMissing');
    if (!detect.data.isGitRepo) return t('scheduler.chips.branchHints.notRepo');
    if (detect.data.isInsideWorktree) return t('scheduler.chips.branchHints.insideWorktree');
    return null;
  }, [detect.data, detect.loading, t]);

  const switchDisabled = !!cantUseReason || detect.loading || !cwd;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full transition-colors',
            enabled
              ? 'text-[var(--msg-assistant-text)]'
              : 'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--confirm-btn-secondary-hover)] hover:text-[var(--msg-assistant-text)] dark:text-[var(--settings-section-desc)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)] dark:hover:text-[var(--msg-assistant-text)]',
          )}
          aria-label={t('scheduler.chips.advancedAria')}
          aria-pressed={enabled}
        >
          <SlidersHorizontal size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        collisionPadding={16}
        className={cn(POPOVER_BASE, 'w-[240px]')}
        onWheel={stopWheel}
      >
        <div className="px-2 pt-1.5 pb-1 text-13 font-medium text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
          {t('scheduler.chips.advanced')}
        </div>

        {enabled && (
          <p className="px-2 pb-1 text-11 leading-4 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
            {t('scheduler.chips.worktreeHint')}
          </p>
        )}

        {!lockEnabled && (
        <Tip text={switchDisabled && cantUseReason ? cantUseReason : null} side="top" contentClassName="z-modal-popover-nested">
          <label
            className={cn(
              'flex h-8 w-full items-center gap-2 rounded-lg px-2 text-13 transition-colors',
              switchDisabled
                ? 'cursor-not-allowed opacity-50'
                : 'cursor-pointer hover:bg-[var(--surface-hover)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)]',
              enabled ? 'text-[var(--msg-assistant-text)] dark:text-[var(--msg-assistant-text)]' : 'text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]',
            )}
          >
            <Checkbox
              checked={enabled}
              disabled={switchDisabled}
              onChange={() => onEnabledChange(!enabled)}
              aria-label={t('scheduler.chips.useWorktreeAria')}
              className="disabled:opacity-100"
            />
            <span>{t('scheduler.chips.worktree')}</span>
          </label>
        </Tip>
        )}
      </PopoverContent>
    </Popover>
  );
}

type EditableScheduleMenuMode =
  | 'intervalMinutes'
  | 'interval'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'custom';
type ScheduleMenuMode = EditableScheduleMenuMode | 'intervalDays' | 'exactInterval';

const DAY_MS = 24 * 60 * 60_000;

const SCHEDULE_MENU_MODES: ReadonlyArray<EditableScheduleMenuMode> = [
  'intervalMinutes',
  'interval',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'custom',
];

const INTERVAL_MENU_MODES: ReadonlyArray<ScheduleMenuMode> = [
  'intervalMinutes',
  'interval',
  'intervalDays',
];

const WEEKDAY_SHORT: Record<number, string> = {
  1: 'Mo',
  2: 'Tu',
  3: 'We',
  4: 'Th',
  5: 'Fr',
  6: 'Sa',
  0: 'Su',
};

export function ScheduleChip({
  cronExpr,
  intervalMs,
  onChangeSchedule,
  disabled,
}: {
  cronExpr: string;
  intervalMs?: number;
  onChangeSchedule: (value: { cronExpr: string; intervalMs?: number }) => void;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const timingMode = intervalMs === undefined ? 'cron' : 'interval';
  const timingPresentation = resolveScheduleTimingPresentation(cronExpr, intervalMs);
  const displayCronExpr = timingPresentation.kind === 'intervalExact'
    ? cronExpr
    : timingPresentation.displayCronExpr;
  const [config, setConfig] = useState<CodexScheduleConfig>(() => scheduleConfigFromCron(displayCronExpr));

  useEffect(() => {
    setConfig((prev) => {
      const previousCron = prev.mode === 'custom' ? prev.customCron : configToCron(prev);
      if (previousCron === displayCronExpr) return prev;
      return scheduleConfigFromCron(displayCronExpr);
    });
  }, [displayCronExpr]);

  const intervalDays = intervalMs && intervalMs > 0 && intervalMs % DAY_MS === 0
    ? intervalMs / DAY_MS
    : 0;
  const activeMode: ScheduleMenuMode = timingPresentation.kind === 'intervalExact'
    ? (intervalDays ? 'intervalDays' : 'exactInterval')
    : toMenuMode(config);
  const availableModes: ReadonlyArray<ScheduleMenuMode> = timingMode === 'interval'
    ? (activeMode === 'exactInterval'
      ? ['exactInterval', ...INTERVAL_MENU_MODES]
      : INTERVAL_MENU_MODES)
    : SCHEDULE_MENU_MODES;
  const scheduleUnset = intervalMs === undefined && cronExpr.trim() === '';
  const scheduleSummary = intervalMs === undefined
    ? summarizeConfig(normalizeScheduleConfig(config), t)
    : formatIntervalDuration(intervalMs, i18n.resolvedLanguage ?? i18n.language);
  const chipLabel = scheduleUnset
    ? t('scheduler.chips.chooseTime')
    : t(`scheduler.chips.timingMode.${timingMode}Chip`, { schedule: scheduleSummary });

  const update = (patch: Partial<CodexScheduleConfig>) => {
    const next = normalizeScheduleConfig({ ...config, ...patch });
    const nextCronExpr = next.mode === 'custom' ? next.customCron : configToCron(next);
    setConfig(next);
    onChangeSchedule({
      cronExpr: nextCronExpr,
      intervalMs: timingMode === 'interval'
        ? (cronExprToIntervalMs(nextCronExpr) ?? intervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS)
        : undefined,
    });
  };

  const setTimingMode = (nextMode: 'cron' | 'interval') => {
    if (nextMode === timingMode) return;
    const next = switchScheduleTimingMode(
      nextMode === 'cron' ? cronExpr : configToCron(config),
      intervalMs,
      nextMode,
    );
    setConfig(normalizeScheduleConfig(cronToConfig(next.cronExpr)));
    onChangeSchedule(next);
  };

  const setIntervalDays = (days: number) => {
    if (days !== intervalDays) onChangeSchedule({ cronExpr, intervalMs: days * DAY_MS });
  };

  const setMode = (mode: EditableScheduleMenuMode | 'intervalDays') => {
    if (mode === 'intervalDays') {
      if (activeMode !== mode) setIntervalDays(1);
      return;
    }
    if (mode === 'custom') {
      setConfig({ ...config, mode, customCron: cronExpr });
      return;
    }
    if (mode === 'intervalMinutes' && mode === activeMode) return;
    const presetConfig = timingPresentation.kind === 'intervalExact' ? DEFAULT_CONFIG : config;
    const patch: Partial<CodexScheduleConfig> = { mode };
    if (mode === 'interval') patch.intervalHours = presetConfig.mode === 'interval' ? presetConfig.intervalHours : 1;
    if (mode === 'intervalMinutes') {
      patch.intervalMinutes = resolveIntervalMinutesPresetValue(presetConfig);
    }
    update(patch);
  };

  const closeOnBlankPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={(v) => !disabled && setOpen(v)}>
      <PopoverTrigger asChild>
        <ChipButton icon={<Timer size={14} />} label={chipLabel} active={open} disabled={disabled} variant="pill" className="max-w-[300px] [&>span:nth-child(2)]:translate-y-[0.5px]" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        collisionPadding={16}
        className="w-[600px] rounded-xl bg-transparent p-0 shadow-none border-0"
        onWheel={stopWheel}
      >
        <div
          className="flex flex-col gap-2"
          onPointerDown={closeOnBlankPointerDown}
        >
          <div className="rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-2 shadow-[shadow:var(--shadow-menu)] dark:border-[var(--cmd-palette-border)] dark:bg-[var(--cmd-palette-bg)]">
            <SegmentedControl
              aria-label={t('scheduler.chips.timingMode.label')}
              value={timingMode}
              options={(['cron', 'interval'] as const).map((mode) => ({
                value: mode,
                label: t(`scheduler.chips.timingMode.${mode}`),
              }))}
              onValueChange={setTimingMode}
              fullWidth
            />
            <p className="px-1 pt-1.5 text-11 leading-4 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
              {t(
                activeMode === 'exactInterval'
                  ? 'scheduler.chips.timingMode.intervalUnsupportedHint'
                  : `scheduler.chips.timingMode.${timingMode}Hint`,
              )}
            </p>
          </div>
          <div
            className="flex items-start gap-2"
            onPointerDown={closeOnBlankPointerDown}
          >
            <div className="w-[260px] shrink-0 rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-2 shadow-[shadow:var(--shadow-menu)] dark:border-[var(--cmd-palette-border)] dark:bg-[var(--cmd-palette-bg)]">
              <div className="flex flex-col gap-0.5">
                {availableModes.map((mode) => {
                const active = activeMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => mode !== 'exactInterval' && setMode(mode)}
                    className={cn(
                      'flex h-[34px] w-full items-center rounded-lg px-3 text-left text-sm font-medium transition-colors',
                      active
                        ? 'bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)] dark:bg-[var(--chat-input-chip-bg)] dark:text-[var(--msg-assistant-text)]'
                        : 'text-[var(--msg-assistant-text)] hover:bg-[var(--confirm-btn-secondary-hover)] dark:text-[var(--msg-assistant-text)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)]',
                    )}
                  >
                    {mode === 'exactInterval'
                      ? t('scheduler.chips.timingMode.currentExact', { schedule: scheduleSummary })
                      : t(`scheduler.chips.scheduleMenu.${mode}`)}
                  </button>
                );
                })}
              </div>
            </div>
            {activeMode === 'exactInterval' ? (
              <ExactIntervalPanel summary={scheduleSummary} />
            ) : activeMode === 'intervalDays' ? (
              <IntervalDaysPanel days={intervalDays} summary={chipLabel} onChange={setIntervalDays} />
            ) : (
              <ScheduleConfigPanel
                mode={activeMode}
                config={config}
                onUpdate={update}
                onCommitMode={setMode}
              />
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ExactIntervalPanel({ summary }: { summary: string }) {
  const { t } = useTranslation();
  return (
    <div className="min-w-0 flex-1 rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-3 shadow-[shadow:var(--shadow-menu)] dark:border-[var(--cmd-palette-border)] dark:bg-[var(--cmd-palette-bg)]">
      <div className="text-13 font-medium text-[var(--msg-assistant-text)]">
        {t('scheduler.chips.timingMode.currentExact', { schedule: summary })}
      </div>
      <p className="pt-2 text-11 leading-4 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
        {t('scheduler.chips.timingMode.exactIntervalPanelHint')}
      </p>
    </div>
  );
}

const SCHEDULE_PANEL_CLASS = 'min-w-0 flex-1 rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-2 shadow-[shadow:var(--shadow-menu)] dark:border-[var(--cmd-palette-border)] dark:bg-[var(--cmd-palette-bg)]';

function IntervalDaysPanel({
  days,
  summary,
  onChange,
}: {
  days: number;
  summary: string;
  onChange: (days: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className={cn(SCHEDULE_PANEL_CLASS, 'flex flex-col gap-2')}>
      <FormField
        label={t('scheduler.chips.scheduleField.intervalDays')}
        error={draft ? t('scheduler.chips.scheduleField.invalidIntervalDays') : undefined}
      >
        {(control) => (
          <Input
            {...control}
            inputMode="numeric"
            value={draft ?? String(days)}
            onBlur={() => setDraft(null)}
            onChange={(text) => {
              const next = Number(text);
              const nextDate = new Date(Date.now() + next * DAY_MS);
              if (!/^\d+$/.test(text) || next < 1 || Number.isNaN(nextDate.getTime())) {
                setDraft(text);
                return;
              }
              setDraft(null);
              onChange(next);
            }}
          />
        )}
      </FormField>
      <PreviewPill text={summary} />
    </div>
  );
}

function ScheduleConfigPanel({
  mode,
  config,
  onUpdate,
  onCommitMode,
}: {
  mode: EditableScheduleMenuMode;
  config: CodexScheduleConfig;
  onUpdate: (patch: Partial<CodexScheduleConfig>) => void;
  onCommitMode: (mode: EditableScheduleMenuMode) => void;
}) {
  const { t } = useTranslation();
  const panelConfig = mode === toMenuMode(config) ? config : previewConfigFor(mode, config);
  const commit = () => {
    if (mode !== toMenuMode(config)) onCommitMode(mode);
  };

  return (
    <div className={SCHEDULE_PANEL_CLASS}>
      <div className="flex flex-col gap-2">
        {mode === 'custom' && (
          <FormField label={t('scheduler.chips.scheduleMenu.custom')}>
            {(control) => (
              <Input
                {...control}
                mono
                spellCheck={false}
                autoCapitalize="off"
                placeholder="0 9,18 * * *"
                value={panelConfig.customCron}
                onChange={(customCron) => onUpdate({ mode: 'custom', customCron })}
              />
            )}
          </FormField>
        )}
        {mode === 'intervalMinutes' && (
          <>
            <div className="flex min-h-[34px] w-full items-center gap-1.5">
              <IntervalMinutesInput
                value={panelConfig.intervalMinutes}
                label={t('scheduler.chips.scheduleField.intervalMinutesAria')}
                onFocus={commit}
                onChange={(intervalMinutes) => onUpdate({ mode: 'intervalMinutes', intervalMinutes })}
              />
              <span className="text-13 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">{t('scheduler.chips.scheduleField.minutesSuffix')}</span>
            </div>
            <p className="text-11 leading-4 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
              {t('scheduler.chips.scheduleField.minuteIntervalHint')}
            </p>
            {!isSupportedIntervalMinutes(panelConfig.intervalMinutes) && (
              <p className="text-11 leading-4 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
                {t('scheduler.chips.scheduleField.unsupportedMinuteInterval', { count: panelConfig.intervalMinutes })}
              </p>
            )}
            <PreviewPill
              text={
                panelConfig.intervalMinutes === 1
                  ? t('scheduler.chips.schedulePreview.everyMinute')
                  : t('scheduler.chips.schedulePreview.everyMinutes', { count: panelConfig.intervalMinutes })
              }
            />
          </>
        )}
        {mode === 'interval' && (
          <>
            <div className="flex min-h-[34px] w-full items-center gap-1.5">
              <IntervalHoursInput
                value={panelConfig.intervalHours}
                onFocus={commit}
                onChange={(intervalHours) => onUpdate({ mode: 'interval', intervalHours })}
              />
              <span className="text-13 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">{t('scheduler.chips.scheduleField.hoursSuffix')}</span>
            </div>
            <PreviewPill text={panelConfig.intervalHours === 1 ? t('scheduler.chips.schedulePreview.everyHour') : t('scheduler.chips.schedulePreview.everyHours', { count: panelConfig.intervalHours })} />
          </>
        )}
        {(mode === 'daily' || mode === 'weekdays') && (
          <>
            <TimeRow config={panelConfig} onFocus={commit} onUpdate={(patch) => onUpdate({ mode, ...patch })} />
            <PreviewPill text={summarizeConfig(panelConfig, t)} />
          </>
        )}
        {mode === 'weekly' && (
          <>
            <WeekdayRow value={panelConfig.weekday} onFocus={commit} onChange={(weekday) => onUpdate({ mode: 'weekly', weekday })} />
            <TimeRow config={panelConfig} onFocus={commit} onUpdate={(patch) => onUpdate({ mode: 'weekly', ...patch })} />
            <PreviewPill text={summarizeConfig(panelConfig, t)} />
          </>
        )}
        {mode === 'monthly' && (
          <>
            <MonthDayRow value={panelConfig.monthDay} onFocus={commit} onChange={(monthDay) => onUpdate({ mode: 'monthly', monthDay })} />
            <TimeRow config={panelConfig} onFocus={commit} onUpdate={(patch) => onUpdate({ mode: 'monthly', ...patch })} />
            <PreviewPill text={summarizeConfig(panelConfig, t)} />
          </>
        )}
      </div>
    </div>
  );
}

function IntervalHoursInput({
  value,
  onFocus,
  onChange,
}: {
  value: number;
  onFocus: () => void;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  return (
    <input
      type="text"
      inputMode="numeric"
      pattern="[0-9]*"
      maxLength={2}
      value={draft}
      onFocus={onFocus}
      onBlur={() => setDraft(String(value))}
      onChange={(e) => {
        const digits = e.target.value.replace(/\D/g, '').slice(0, 2);
        setDraft(digits);
        if (!digits) return;
        onChange(clamp(Number(digits), 1, 23));
      }}
      className={inputPillClass('w-[68px] text-center')}
    />
  );
}

function IntervalMinutesInput({
  value,
  label,
  onFocus,
  onChange,
}: {
  value: number;
  label: string;
  onFocus: () => void;
  onChange: (value: number) => void;
}) {
  const valueString = String(value);
  const isSupported = SUPPORTED_INTERVAL_MINUTES.includes(
    value as (typeof SUPPORTED_INTERVAL_MINUTES)[number],
  );
  const options = [
    ...(!isSupported
      ? [{ value: valueString, label: String(value) + '*', disabled: true }]
      : []),
    ...SUPPORTED_INTERVAL_MINUTES.map((minutes) => ({
      value: String(minutes),
      label: String(minutes),
    })),
  ];
  return (
    <Select
      label={label}
      value={valueString}
      options={options}
      onOpenChange={(open) => {
        if (open) onFocus();
      }}
      onValueChange={(next) => onChange(Number(next))}
      width="xs"
    />
  );
}

function TimeRow({
  config,
  onFocus,
  onUpdate,
}: {
  config: Pick<CodexScheduleConfig, 'hour' | 'minute'>;
  onFocus: () => void;
  onUpdate: (patch: Pick<CodexScheduleConfig, 'hour' | 'minute'>) => void;
}) {
  return (
    <div className="flex min-h-[34px] w-full items-center">
      <TimePicker
        hour={config.hour}
        minute={config.minute}
        onFocus={onFocus}
        onChange={(patch) => onUpdate({ hour: patch.hour, minute: patch.minute })}
      />
    </div>
  );
}

function TimePicker({
  hour,
  minute,
  onFocus,
  onChange,
}: {
  hour: number;
  minute: number;
  onFocus: () => void;
  onChange: (patch: Pick<CodexScheduleConfig, 'hour' | 'minute'>) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [hourDraft, setHourDraft] = useState(pad(hour));
  const [minuteDraft, setMinuteDraft] = useState(pad(minute));
  const hourInputRef = React.useRef<HTMLInputElement>(null);
  const minuteInputRef = React.useRef<HTMLInputElement>(null);
  const minuteOptions = useMemo(() => {
    const options = Array.from({ length: 12 }, (_, i) => i * 5);
    if (!options.includes(minute)) options.push(minute);
    return options.sort((a, b) => a - b);
  }, [minute]);

  useEffect(() => {
    setHourDraft(pad(hour));
    setMinuteDraft(pad(minute));
  }, [hour, minute]);

  const applyTime = (nextHour: number, nextMinute: number) => {
    const patch = { hour: clamp(nextHour, 0, 23), minute: clamp(nextMinute, 0, 59) };
    onChange(patch);
    setHourDraft(pad(patch.hour));
    setMinuteDraft(pad(patch.minute));
  };

  const commitDrafts = () => {
    applyTime(Number(hourDraft || hour), Number(minuteDraft || minute));
  };

  const updateDraftPart = (
    raw: string,
    max: number,
    setValue: (value: string) => void,
    onCommit: (value: number) => void,
  ) => {
    const digits = raw.replace(/\D/g, '').slice(-2);
    if (!digits) {
      setValue('');
      return;
    }
    const next = Math.min(Number(digits), max);
    setValue(pad(next));
    onCommit(next);
  };

  const pushDraftDigit = (
    digit: string,
    current: string,
    max: number,
    setValue: (value: string) => void,
    onCommit: (value: number) => void,
  ) => {
    const digits = `${current}${digit}`.replace(/\D/g, '').slice(-2);
    const next = Math.min(Number(digits), max);
    setValue(pad(next));
    onCommit(next);
  };

  const commitPart = (part: 'hour' | 'minute') => {
    if (part === 'hour') {
      applyTime(Number(hourDraft || hour), minute);
      return;
    }
    applyTime(hour, Number(minuteDraft || minute));
  };

  const focusInput = (input: HTMLInputElement | null) => {
    input?.focus();
    input?.select();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) onFocus();
        if (!next) commitDrafts();
        setOpen(next);
      }}
    >
      <div className="grid h-[34px] w-[112px] grid-cols-[1fr_24px] items-center rounded-lg border border-[var(--settings-input-border)] bg-background px-2 text-13 font-medium text-[var(--settings-input-text)] dark:border-[var(--settings-input-border)] dark:text-[var(--settings-input-text)]">
        <div className="flex items-center justify-center">
        <input
          ref={hourInputRef}
          type="text"
          inputMode="numeric"
          value={hourDraft}
          maxLength={2}
          onFocus={(e) => {
            onFocus();
            e.currentTarget.select();
          }}
          onChange={(e) => updateDraftPart(e.target.value, 23, setHourDraft, (nextHour) => onChange({ hour: nextHour, minute }))}
          onBlur={() => commitPart('hour')}
          onKeyDown={(e) => {
            if (/^\d$/.test(e.key) && e.currentTarget.selectionStart === e.currentTarget.selectionEnd) {
              e.preventDefault();
              pushDraftDigit(e.key, hourDraft, 23, setHourDraft, (nextHour) => onChange({ hour: nextHour, minute }));
            }
            if (e.key === 'Backspace' || e.key === 'Delete') {
              e.preventDefault();
              setHourDraft('00');
              onChange({ hour: 0, minute });
            }
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Tab') {
              e.preventDefault();
              commitPart('hour');
              focusInput(minuteInputRef.current);
            }
          }}
          aria-label={t('scheduler.chips.scheduleField.scheduleHourAria')}
          className="w-5 bg-transparent text-center text-13 font-medium outline-none"
        />
        <span className="select-none text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">:</span>
        <input
          ref={minuteInputRef}
          type="text"
          inputMode="numeric"
          value={minuteDraft}
          maxLength={2}
          onFocus={(e) => {
            onFocus();
            e.currentTarget.select();
          }}
          onChange={(e) => updateDraftPart(e.target.value, 59, setMinuteDraft, (nextMinute) => onChange({ hour, minute: nextMinute }))}
          onBlur={() => commitPart('minute')}
          onKeyDown={(e) => {
            if (/^\d$/.test(e.key) && e.currentTarget.selectionStart === e.currentTarget.selectionEnd) {
              e.preventDefault();
              pushDraftDigit(e.key, minuteDraft, 59, setMinuteDraft, (nextMinute) => onChange({ hour, minute: nextMinute }));
            }
            if (e.key === 'Backspace' || e.key === 'Delete') {
              e.preventDefault();
              setMinuteDraft('00');
              onChange({ hour, minute: 0 });
            }
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Tab') {
              e.preventDefault();
              commitPart('minute');
              focusInput(hourInputRef.current);
            }
          }}
          aria-label={t('scheduler.chips.scheduleField.scheduleMinuteAria')}
          className="w-5 bg-transparent text-center text-13 font-medium outline-none"
        />
        </div>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t('scheduler.chips.scheduleField.openTimePickerAria')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--cmd-palette-item-meta)] transition-colors hover:bg-[var(--chat-input-chip-bg)] hover:text-[var(--msg-assistant-text)] dark:text-[var(--settings-section-desc)] dark:hover:bg-[var(--chat-input-chip-bg)] dark:hover:text-[var(--msg-assistant-text)]"
          >
            <Timer size={14} />
          </button>
        </PopoverTrigger>
      </div>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={16}
        className={cn(POPOVER_BASE, 'z-modal-popover-nested w-[168px]')}
        onWheel={stopWheel}
      >
        <div className="grid grid-cols-2 gap-1.5">
          <TimeColumn
            label={t('scheduler.chips.scheduleField.hourLabel')}
            value={hour}
            options={Array.from({ length: 24 }, (_, i) => i)}
            onChange={(nextHour) => applyTime(nextHour, minute)}
          />
          <TimeColumn
            label={t('scheduler.chips.scheduleField.minuteLabel')}
            value={minute}
            options={minuteOptions}
            onChange={(nextMinute) => applyTime(hour, nextMinute)}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

function TimeColumn({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: number;
  options: number[];
  onChange: (value: number) => void;
}) {
  return (
    <div className="min-w-0">
      <div className="px-2 pb-1 text-11 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">{label}</div>
      <div className="max-h-[180px] overflow-y-auto pr-1" onWheel={stopWheel}>
        {options.map((option) => {
          const active = option === value;
          return (
            <button
              key={option}
              type="button"
              onClick={() => onChange(option)}
              className={cn(
                'flex h-7 w-full items-center justify-center rounded-lg text-13 transition-colors',
                active
                  ? 'bg-[var(--chat-input-chip-bg)] font-medium text-[var(--msg-assistant-text)] dark:bg-[var(--chat-input-chip-bg)] dark:text-[var(--msg-assistant-text)]'
                  : 'text-[var(--cmd-palette-item-meta)] hover:bg-[var(--surface-hover)] dark:text-[var(--settings-section-desc)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)]',
              )}
            >
              {pad(option)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function WeekdayRow({
  value,
  onChange,
  onFocus,
  multi = false,
}: {
  value: number;
  onChange: (weekday: number) => void;
  onFocus: () => void;
  multi?: boolean;
}) {
  const { t } = useTranslation();
  const selected = multi ? [1, 2, 3, 4, 5] : [value];
  return (
    <div className="flex min-h-[34px] w-full items-center">
      <div className="flex h-8 items-center gap-1">
        {[1, 2, 3, 4, 5, 6, 0].map((day) => {
          const active = selected.includes(day);
          return (
            <button
              key={day}
              type="button"
              onFocus={onFocus}
              onClick={() => onChange(day)}
              className={cn(
                'flex h-8 w-[38px] items-center justify-center rounded-full border text-13 transition-colors',
                active
                  ? 'border-transparent bg-[var(--chat-input-chip-bg)] font-medium text-[var(--msg-assistant-text)] dark:bg-[var(--chat-input-chip-bg)] dark:text-[var(--msg-assistant-text)]'
                  : 'border-[var(--cmd-palette-border)] bg-transparent text-[var(--cmd-palette-item-meta)] hover:bg-[var(--confirm-btn-secondary-hover)] dark:border-[var(--cmd-palette-border)] dark:hover:bg-[var(--settings-btn-secondary-hover-bg)]',
              )}
              aria-label={t(`scheduler.presentation.weekday.full.${day}`)}
            >
              {t(`scheduler.presentation.weekday.short.${day}`, {
                defaultValue: WEEKDAY_SHORT[day],
              })}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function MonthDayRow({
  value,
  onChange,
  onFocus,
}: {
  value: number;
  onChange: (monthDay: number) => void;
  onFocus: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  return (
    <div className="flex min-h-[34px] w-full items-center gap-1.5">
      <span className="text-13 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">{t('scheduler.chips.scheduleField.daySuffix')}</span>
      <input
        type="text"
        inputMode="numeric"
        maxLength={2}
        value={draft}
        onFocus={onFocus}
        onBlur={() => setDraft(String(value))}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, '').slice(0, 2);
          if (!digits) {
            setDraft('');
            return;
          }
          const next = clamp(Number(digits), 1, 31);
          setDraft(String(next));
          onChange(next);
        }}
        className={inputPillClass('w-[56px] text-center')}
      />
    </div>
  );
}

function PreviewPill({ text }: { text: string }) {
  return (
    <div className="flex h-[34px] w-full items-center rounded-full bg-background px-3 text-13 text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
      {text}
    </div>
  );
}

function inputPillClass(className?: string) {
  return cn(
    'h-[34px] rounded-lg border px-3 text-13 outline-none',
    'border-[var(--settings-input-border)] bg-background text-[var(--settings-input-text)]',
    'dark:border-[var(--settings-input-border)] dark:text-[var(--settings-input-text)]',
    className,
  );
}

function normalizeScheduleConfig(config: CodexScheduleConfig): CodexScheduleConfig {
  if (config.mode === 'hourly') return { ...config, mode: 'interval', intervalHours: 1 };
  if (config.mode === 'minute') return { ...config, mode: 'intervalMinutes', intervalMinutes: 1 };
  if (config.mode === 'weekends') return { ...config, mode: 'custom', customCron: config.customCron || configToCron(config) };
  if (config.mode === 'interval') return { ...config, intervalHours: Math.max(1, config.intervalHours || 1) };
  if (config.mode === 'intervalMinutes') return { ...config, intervalMinutes: Math.max(1, Math.min(59, config.intervalMinutes || 5)) };
  return config;
}

function scheduleConfigFromCron(cronExpr: string): CodexScheduleConfig {
  const config = normalizeScheduleConfig(cronToConfig(cronExpr));
  if (!cronExpr.trim()) return { ...DEFAULT_CONFIG };
  return config.mode === 'custom' ? { ...config, customCron: cronExpr } : config;
}

function toMenuMode(config: CodexScheduleConfig): EditableScheduleMenuMode {
  if (config.mode === 'hourly' || config.mode === 'interval') return 'interval';
  if (config.mode === 'minute' || config.mode === 'intervalMinutes') return 'intervalMinutes';
  if (config.mode === 'custom' || config.mode === 'daily' || config.mode === 'weekdays' || config.mode === 'weekly' || config.mode === 'monthly') return config.mode;
  return 'daily';
}

function previewConfigFor(mode: EditableScheduleMenuMode, current: CodexScheduleConfig): CodexScheduleConfig {
  if (mode === 'interval') return { ...current, mode: 'interval', intervalHours: current.intervalHours || 1 };
  if (mode === 'intervalMinutes') return { ...current, mode: 'intervalMinutes', intervalMinutes: current.intervalMinutes || 5 };
  if (mode === 'monthly') return { ...current, mode: 'monthly', monthDay: current.monthDay || 1 };
  return { ...current, mode };
}

export function ModelEffortChip({
  onSelect,
  onFollowSession,
  hostOnly,
  hostDeviceId,
  agentKind,
  agentDeviceId,
  modelValue,
  onChangeModel,
  effortValue,
  onChangeEffort,
  disabled,
  followSession,
  followModel,
  providerId,
  onChangeProviderId,
  onNavigateToProviders,
  fastMode,
  onChangeFast,
  pluginEngines,
  modelGroups,
}: {
  onSelect: NonNullable<React.ComponentProps<typeof ModelRouteSelectorContent>['onUnifiedSelect']>;
  onFollowSession: () => void;
  hostOnly?: boolean;
  hostDeviceId?: string | null;
  agentKind: AgentKind;
  agentDeviceId?: string;
  modelValue: string;
  onChangeModel: (v: string) => void;
  effortValue: EffortValue | '';
  onChangeEffort: (v: EffortValue | '') => void;
  disabled?: boolean;
  followSession?: boolean;
  followModel?: { active: boolean; label: string; onFollow: () => void };
  providerId: string;
  onChangeProviderId: (providerId: string) => void;
  onNavigateToProviders?: () => void;
  fastMode?: boolean | 'ultrafast';
  onChangeFast?: (v: boolean | 'ultrafast') => void;
  pluginEngines?: PluginEnginesPickerProps;
  modelGroups?: ModelGroupsPickerProps;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const setOpenWithoutAutoRefresh = useCallback((next: boolean): void => {
    openRef.current = next;
    setOpen(next);
  }, []);
  const discovery = useModelDiscoveryPending();
  const readPluginEngineCatalogue = pluginEngines?.readCatalogue;
  const handleOpenChange = useCallback(
    (next: boolean): void => {
      const nextOpen = disabled ? false : next;
      const wasOpen = openRef.current;
      openRef.current = nextOpen;
      if (nextOpen && !wasOpen) {
        readPluginEngineCatalogue?.();
        if (!hostDeviceId) {
          discovery.begin(() =>
            window.electronAPI.maker.requestProviderModelsAutoRefresh('model-selector-open'),
          );
        }
      }
      if (!nextOpen) discovery.reset();
      setOpen(nextOpen);
    },
    [disabled, discovery, hostDeviceId, readPluginEngineCatalogue],
  );
  const followsSessionModel = followModel?.active || usesBoundSessionModel({ followSession, model: modelValue });
  const catalogDeviceId = modelCatalogKey(agentDeviceId || hostDeviceId || undefined, hostDeviceId ?? undefined);
  const skipClosedRemoteCatalog = !open && !!catalogDeviceId && followsSessionModel;
  const skipClosedRemoteProviders = skipClosedRemoteCatalog && (!!followModel?.active || !providerId.trim());
  const pickerAgents = useModelPickerAgents(agentKind, catalogDeviceId, open);
  const caps = useAgentCapabilities(skipClosedRemoteCatalog ? null : agentKind, catalogDeviceId);
  const localProviders = useProviders();
  const remoteProviders = useDeviceProviders(skipClosedRemoteProviders ? undefined : catalogDeviceId);
  const { providers } = catalogDeviceId ? remoteProviders : localProviders;
  const routeDevices = useModelRouteDevices({
    controlledDeviceId: hostOnly ? undefined : hostDeviceId ?? null,
    leadAgentDeviceId: agentDeviceId,
  });
  const agentDeviceName = agentDeviceId
    ? deviceDisplayName(agentDeviceId, undefined, routeDevices.devices ?? [])
    : null;
  const xdConnected = providers.some((p) => p.id === 'xd' && p.connected);
  const availableModels = caps.capabilities?.availableModels;
  const models = useMemo(
    () =>
      (availableModels ?? []).filter(
        (m) => agentKind !== 'codex' || xdConnected || !isCodexGatewayWireModel(m.id),
      ),
    [availableModels, agentKind, xdConnected],
  );
  const isFollowingSession = isFollowingSessionSelection({
    followSession,
    model: modelValue,
    providerId,
    effort: effortValue,
  });
  const effectiveId = followsSessionModel ? '' : modelValue;
  const effectiveProviderId = providerId || null;
  const current = models.find((m) => m.id === effectiveId);
  const sourceId = effectiveSourceIdForModel(providers, effectiveProviderId, effectiveId, agentKind);
  const source = providers.find((provider) => provider.id === sourceId);
  const catalogModel = source ? getModel(source, effectiveId, agentKind) : undefined;
  const effectiveEffort = effectiveId ? effortValue || catalogModel?.defaultEffort || current?.defaultEffort || '' : '';
  const modelLabel = catalogModel?.name || current?.displayName || effectiveId || t('scheduler.chips.model.default');
  const agentLabel = t(`newChat.modelSelector.trigger.agent.${agentKind === 'claude-code' ? 'claudeCode' : agentKind}`);
  const effortLabel = (e: EffortValue) => t(`effortLevels.${e}`);
  const display = followModel?.active ? followModel.label : followsSessionModel
    ? [
      t('scheduler.chips.model.followSession'),
      providerId.trim()
        ? (providers.find((provider) => provider.id === providerId)?.name ?? providerId)
        : null,
      effortValue ? effortLabel(effortValue) : null,
    ].filter(Boolean).join(' · ')
    : [modelLabel, effectiveEffort ? effortLabel(effectiveEffort as EffortValue) : null,
      effectiveId && fastMode ? '⚡' : null].filter(Boolean).join(' · ');
  const displayTitle = followModel?.active || followsSessionModel ? display : `${agentLabel} · ${display}`;

  const vendorKey = agentKind === 'claude-code' ? 'cc' : agentKind;
  const agentIcon = !followsSessionModel ? (
    <VendorIcon vendor={agentKindToVendor(agentKind)} size={14} colorClassName="text-current" />
  ) : undefined;

  const agentDeviceTitle = agentDeviceName
    ? t('newChat.modelSelector.trigger.agentDevice', { device: agentDeviceName })
    : null;
  const activeEngineSelection = pluginEngines?.active ?? null;
  const activeEngine = activeEngineSelection
    ? pluginEngines?.engines.find((engine) => isSamePluginEngineChoice(engine, activeEngineSelection)) ?? null
    : null;
  const activeEngineDeviceId = activeEngineSelection?.deviceId ?? null;
  const activeEngineDeviceName = activeEngine?.deviceName
    ?? (activeEngineDeviceId ? deviceDisplayName(activeEngineDeviceId, undefined, routeDevices.devices ?? []) : null);
  const engineDisplay = activeEngineSelection
    ? [
        activeEngine?.name ?? t('newChat.pluginEngines.genericName'),
        pluginEngineModelName(activeEngine, activeEngineSelection.modelId)
          ?? (activeEngineSelection.modelId === PLUGIN_ENGINE_DEFAULT_MODEL
            ? t('newChat.pluginEngines.defaultModel')
            : t('newChat.modelSelector.trigger.unresolved')),
        (() => {
          const level = resolvePluginEngineEffort(activeEngine, activeEngineSelection.modelId, activeEngineSelection.effort);
          return level ? effortLabel(level as EffortValue) : null;
        })(),
        pluginEngines?.speedConfigurable
          && resolvePluginEngineFastMode(activeEngine, activeEngineSelection.modelId, activeEngineSelection.fastMode) ? '⚡' : null,
      ].filter(Boolean).join(' · ')
    : null;
  const engineIcon = engineDisplay
    ? <PluginEngineIcon size={14} iconDataUrl={activeEngine?.iconDataUrl} className='text-current' />
    : undefined;
  const engineTitle = engineDisplay
    ? (activeEngineDeviceName
        ? `${engineDisplay} · ${t('newChat.modelSelector.trigger.agentDevice', { device: activeEngineDeviceName })}`
        : engineDisplay)
    : undefined;

  const activeModelGroup = modelGroups?.active
    ? modelGroups.config.routes.find((route) => route.id === modelGroups.active?.id && !(modelGroups.onAttach && route.parent)) ?? null
    : null;
  const activeModelGroupEffort = activeModelGroup?.effort
    ? t(`effortLevels.${activeModelGroup.effort}`, { defaultValue: activeModelGroup.effort })
    : '';
  const activeModelGroupLabel = activeModelGroup
    ? [activeModelGroup.name, activeModelGroupEffort].filter(Boolean).join(' · ')
    : null;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {activeModelGroup && activeModelGroupLabel ? (
          <ChipButton
            icon={<ModelGroupIcon size={14} />}
            label={activeModelGroupLabel}
            title={t('scheduler.chips.model.modelGroupTitle', { name: activeModelGroup.name })}
            active={open}
            disabled={disabled}
            className="max-w-[240px] px-2"
          />
        ) : (
        <ChipButton
          icon={engineIcon
            ? (activeEngineDeviceId ? <RemoteSourceMark markSize={14}>{engineIcon}</RemoteSourceMark> : engineIcon)
            : agentDeviceId && agentIcon ? <RemoteSourceMark markSize={14}>{agentIcon}</RemoteSourceMark> : agentIcon}
          label={engineDisplay ?? display}
          aria-label={engineDisplay ? undefined : displayTitle}
          title={engineTitle ?? (agentDeviceTitle ? `${displayTitle} · ${agentDeviceTitle}` : displayTitle)}
          active={open}
          disabled={disabled}
          className="[&>span:last-of-type]:min-w-[106px] max-w-[240px] px-2"
        />
        )}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        collisionPadding={16}
        className={cn(
          'overflow-hidden rounded-xl p-0 shadow-[shadow:var(--shadow-menu)]',
          'flex min-h-0 max-h-[var(--radix-popover-content-available-height)] flex-col',
          'bg-[var(--model-dropdown-bg)] border border-[var(--model-dropdown-border)]',
          'w-auto flex max-h-[var(--radix-popover-content-available-height)] flex-col',
        )}
        onWheel={stopWheel}
      >
        <ModelRouteSelectorContent
          purpose="task-config"
          allowHostOwnDevice
          deviceId={hostDeviceId || undefined}
          hostOnly={hostOnly || (!!hostDeviceId && !routeDevices.catalogHostDeviceId)}
          agentDeviceId={agentDeviceId || null}
          fastModeConfigurable={['codex', 'pi']}
          {...(modelGroups ? { modelGroups } : {})}
          unifiedAgents={pickerAgents}
          onUnifiedSelect={onSelect}
          vendorKey={vendorKey}
          modelId={effectiveId}
          effort={effectiveEffort}
          onModelChange={onChangeModel}
          onEffortChange={(e) => onChangeEffort(e as EffortValue)}
          fastMode={fastMode}
          onFastModeChange={onChangeFast}
          onDismiss={() => setOpenWithoutAutoRefresh(false)}
          currentProviderId={providerId || null}
          onProviderChange={(pid, reconciledModelId, reconciledEffort, reconciledFast) => {
            onChangeProviderId(pid ?? '');
            if (reconciledFast !== undefined) onChangeFast?.(reconciledFast);
            if (reconciledModelId) onChangeModel(reconciledModelId);
            if (reconciledEffort !== undefined) {
              onChangeEffort(reconciledEffort as EffortValue | '');
            }
          }}
          onNavigateToProviders={onNavigateToProviders}
          reselectEmitsChange
          overlayContentClassName="z-modal-popover-nested"
          discoveringModels={discovery.pending}
          {...(pluginEngines ? { pluginEngines } : {})}
          followSession={
            followModel ?? (followSession
              ? {
                  active: isFollowingSession,
                  label: t('scheduler.chips.model.followSession'),
                  onFollow: () => {
                    onFollowSession();
                  },
                }
              : undefined)
          }
        />
      </PopoverContent>
    </Popover>
  );
}

export function ThreadPickerInline({
  value,
  onSelect,
  onOpen,
  reference,
  deviceId = null,
}: {
  value: string;
  onSelect: (session: Session | null) => void;
  onOpen?: (sessionId: string) => void;
  reference?: SessionReference;
  deviceId?: string | null;
}) {
  const { t } = useTranslation();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (deviceId) {
      const sync = () => {
        const remote = remoteProjectsStore
          .getDeviceSessions(deviceId, 'active')
          .filter((session) => !isReviewSessionSource(session.source));
        setSessions(remote);
        setError(null);
        setLoading(false);
      };
      sync();
      return remoteProjectsStore.subscribe(sync);
    }
    let alive = true;
    setLoading(true);
    void sessionService
      .list(50, 'active')
      .then((list) => {
        if (!alive) return;
        setSessions(list.filter((session) => !isReviewSessionSource(session.source)));
        setError(null);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [deviceId]);

  const titlesById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session.title.trim()])),
    [sessions],
  );
  const hasRealValue = !!value && value !== PENDING_SESSION_ID;
  const referenceUnavailable =
    reference?.state === 'deleted' || reference?.state === 'missing';

  return (
    <div className="flex items-center gap-2">
      {loading ? (
        <p className="px-1 text-xs text-[var(--cmd-palette-item-meta)]">{t('scheduler.editor.thread.loading')}</p>
      ) : error ? (
        <p className="px-1 text-xs text-[var(--cmd-palette-item-meta)]">{t('scheduler.editor.thread.loadFailed', { error })}</p>
      ) : sessions.length === 0 && !hasRealValue ? (
        <p className="px-1 text-xs text-[var(--cmd-palette-item-meta)]">{t('scheduler.editor.thread.empty')}</p>
      ) : (
        <>
          <select
            aria-label={t('scheduler.editor.thread.label')}
            value={value === PENDING_SESSION_ID ? '' : value}
            onChange={(e) => {
              const picked = sessions.find((s) => s.id === e.target.value) ?? null;
              onSelect(picked);
            }}
            className={cn(selectClass, 'min-w-0 flex-1')}
          >
            <option value="">{t('scheduler.editor.thread.selectPlaceholder')}</option>
            {hasRealValue && !sessions.some((s) => s.id === value) && (
              <option value={value} disabled>
                {referenceUnavailable
                  ? t('scheduler.editor.thread.deletedBinding')
                  : reference?.title?.trim() ||
                    t('scheduler.editor.runSession.card.fallbackTitle', {
                      id: value.slice(0, 8),
                    })}
              </option>
            )}
            {sessions.map((s) => {
              const leadTitle = s.orcaLeadSessionId ? titlesById.get(s.orcaLeadSessionId) : undefined;
              const engine = s.agentKind === 'cc' ? 'Claude Code' : s.agentKind === 'pi' ? 'Pi' : 'Codex';
              return (
                <option key={s.id} value={s.id}>
                  {s.title} · {engine}{leadTitle && ` · ${leadTitle}`}
                </option>
              );
            })}
          </select>
          {onOpen && hasRealValue && !referenceUnavailable && (
            <Button
              variant="secondary"
              size="md"
              compact
              tone="quiet"
              type="button"
              onClick={() => onOpen(value)}
              title={t('scheduler.editor.runSession.card.open')}
            >
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
              {t('scheduler.editor.runSession.card.open')}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

const selectClass = cn(
  'w-full rounded-lg border px-2 py-1.5 text-sm',
  'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
  'dark:border-[var(--settings-input-border)] dark:bg-[var(--settings-input-bg)] dark:text-[var(--settings-input-text)]',
  'focus:outline-none focus:ring-2 focus:ring-[var(--focus-ring-soft)] focus:border-transparent',
);

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
function clamp(n: number, lo: number, hi: number): number {
  if (Number.isNaN(n)) return lo;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

export { DEFAULT_CONFIG as DEFAULT_SCHEDULE_CONFIG };
export type { ModelDescriptor };
