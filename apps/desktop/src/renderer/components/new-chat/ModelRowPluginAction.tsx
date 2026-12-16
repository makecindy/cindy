import { createContext, useContext, useState, type ReactNode } from 'react';
import { CheckCircle2, CircleAlert, Plug, RotateCw, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { MAIN_VIEW_ICONS } from '@/cindy-brain/mainViewIcons';
import { usePluginUiModelPickerRowActions, type PluginUiEntry } from '@/cindy-brain/PluginUiContributions';
import {
  cancelModelPickerRowAction,
  modelPickerRowActionKey,
  runModelPickerRowAction,
  useModelPickerRowActionState,
  type ModelPickerRowActionTarget,
} from '@/cindy-brain/pluginUiModelRowAction';

const RowActions = createContext<{ entries: readonly PluginUiEntry[]; excludeCodex?: boolean; overlayClassName?: string | undefined }>({ entries: [] });

export function SessionModelRowActions({ enabled, excludeCodex = false, overlayClassName, children }: {
  enabled: boolean;
  excludeCodex?: boolean;
  overlayClassName?: string | undefined;
  children: ReactNode;
}) {
  const entries = usePluginUiModelPickerRowActions();
  return <RowActions.Provider value={{ entries: enabled ? entries : [], excludeCodex, overlayClassName }}>{children}</RowActions.Provider>;
}

export function useSessionModelRowActions() {
  return useContext(RowActions);
}

function resolveRowActionIcon(name: string | undefined) {
  if (!name || name === 'plug') return Plug;
  return MAIN_VIEW_ICONS[name as keyof typeof MAIN_VIEW_ICONS] ?? Plug;
}

function formatLatency(latencyMs: number): string {
  return latencyMs >= 1000 ? `${(latencyMs / 1000).toFixed(1)} s` : `${latencyMs} ms`;
}

export function ModelRowPluginAction({
  entry,
  target,
  disabled,
  narrow = false,
  overlayClassName,
  tabIndex = 0,
}: {
  entry: PluginUiEntry;
  target: ModelPickerRowActionTarget;
  disabled: boolean;
  narrow?: boolean;
  overlayClassName?: string | undefined;
  tabIndex?: number | undefined;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const cacheKey = modelPickerRowActionKey(entry, target);
  const state = useModelPickerRowActionState(cacheKey);
  const IdleIcon = resolveRowActionIcon(entry.contribution.icon);
  const title = entry.contribution.title;
  const fallbackError = t('pluginUi.actionFailed');

  const isRunning = state?.status === 'running';
  const hasOutcome = !!state && state.status !== 'running';

  const visibilityClass = narrow
    ? isRunning || hasOutcome || open
      ? 'flex'
      : 'hidden group-hover/row:flex group-focus-within/row:flex'
    : 'flex';

  const statusTone = state?.status === 'ok'
    ? 'text-[var(--status-success)] opacity-100'
    : state?.status === 'error'
      ? 'text-[var(--error-fg)] opacity-100'
      : state?.status === 'unsupported'
        ? 'text-[var(--warning-fg)] opacity-100'
        : isRunning
          ? 'text-[var(--text-secondary)] opacity-100'
          : 'text-[var(--text-tertiary)] opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-[var(--text-secondary)]';

  const tooltip = isRunning
    ? `${title}…`
    : hasOutcome
      ? state.summary ?? (state.latencyMs !== undefined ? formatLatency(state.latencyMs) : title)
      : title;

  const triggerRun = () => {
    setOpen(false);
    void runModelPickerRowAction(entry, target, fallbackError);
  };

  const buttonNode = (
    <button
      type="button"
      tabIndex={tabIndex}
      data-row-plugin-action={`${entry.instanceId}:${entry.contribution.id}`}
      data-row-plugin-action-status={state?.status ?? 'idle'}
      disabled={disabled && !isRunning}
      title={tooltip}
      aria-label={tooltip}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (isRunning) {
          event.preventDefault();
          cancelModelPickerRowAction(cacheKey);
          return;
        }
        if (hasOutcome) return;
        event.preventDefault();
        triggerRun();
      }}
      className={cn(
        'h-5 w-5 shrink-0 items-center justify-center rounded-lg transition-opacity',
        visibilityClass,
        statusTone,
      )}
    >
      {isRunning ? (
        <Spinner size={14} />
      ) : state?.status === 'ok' ? (
        <CheckCircle2 size={14} aria-hidden="true" />
      ) : state?.status === 'error' || state?.status === 'unsupported' ? (
        <CircleAlert size={14} aria-hidden="true" />
      ) : (
        <IdleIcon size={14} aria-hidden="true" />
      )}
    </button>
  );

  return (
    <Popover
      open={hasOutcome && open}
      onOpenChange={(next) => {
        if (!hasOutcome) {
          setOpen(false);
          return;
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>{buttonNode}</PopoverTrigger>
      {hasOutcome && (
        <PopoverContent
          side="right"
          align="start"
          sideOffset={8}
          onClick={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          className={cn('w-64 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 text-12 shadow-[shadow:var(--shadow-menu)]', overlayClassName)}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-13 font-medium text-[var(--text-primary)]">
                {target.modelName ?? target.modelId}
              </div>
              {target.providerName && (
                <div className="truncate text-11 text-[var(--text-tertiary)]">
                  {target.providerName}
                </div>
              )}
            </div>
            <button
              type="button"
              aria-label={t('common.dismiss')}
              onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
              }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2">
            <span
              className={cn(
                'min-w-0 truncate font-medium tabular-nums',
                state.status === 'ok'
                  ? 'text-[var(--status-success)]'
                  : state.status === 'error'
                    ? 'text-[var(--error-fg)]'
                    : 'text-[var(--warning-fg)]',
              )}
            >
              {state.summary ?? (state.latencyMs !== undefined ? formatLatency(state.latencyMs) : title)}
            </span>
            {state.latencyMs !== undefined && state.summary && !/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/i.test(state.summary) && (
              <span className="shrink-0 text-11 text-[var(--text-tertiary)] tabular-nums">
                {formatLatency(state.latencyMs)}
              </span>
            )}
          </div>

          {state.detail && (
            <p className="mt-1.5 break-words text-12 leading-[1.45] text-[var(--text-secondary)]">
              {state.detail}
            </p>
          )}

          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="truncate font-mono text-11 text-[var(--text-tertiary)]">
              {target.modelId}
            </span>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                triggerRun();
              }}
              className="shrink-0 gap-1"
            >
              <RotateCw size={12} aria-hidden="true" />
              {t('commonUi.retry')}
            </Button>
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}
