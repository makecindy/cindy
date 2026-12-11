import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { GHOST_CONTROL_POINTS, type GhostControlPointCandidate } from '../../../../shared/ghost';
import type { PreRunPluginFailureAction } from '@cindy/maker-scheduler';

type PreRunPoint = 'will-schedule-run' | 'will-routine-run' | 'will-start-task';

export function usePreRunPluginCandidates(point: PreRunPoint, enabled = true): GhostControlPointCandidate[] | null {
  const [candidates, setCandidates] = useState<GhostControlPointCandidate[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const refresh = () => {
      window.electronAPI.ghosts
        .listControlPointCandidates(point)
        .then((list) => alive && setCandidates(list))
        .catch(() => alive && setCandidates([]));
    };
    refresh();
    const off = window.electronAPI.ghosts.onChanged(refresh);
    return () => {
      alive = false;
      off();
    };
  }, [point, enabled]);
  return candidates;
}

export function PreRunPluginFields({
  point,
  pluginId,
  onFailure,
  onPluginChange,
  onFailureChange,
  className,
}: {
  point: PreRunPoint;
  pluginId: string;
  onFailure: PreRunPluginFailureAction;
  onPluginChange(pluginId: string): void;
  onFailureChange(action: PreRunPluginFailureAction): void;
  className?: string;
}) {
  const { t } = useTranslation();
  const candidates = usePreRunPluginCandidates(point);

  useEffect(() => {
    if (!pluginId && candidates?.length === 1) onPluginChange(candidates[0].pluginId);
  }, [candidates, pluginId, onPluginChange]);

  if (candidates === null) return null;
  const saved = pluginId && !candidates.some((item) => item.pluginId === pluginId);
  if (candidates.length === 0 && !saved) {
    return (
      <p className={cn('text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]', className)}>
        {t('scheduler.editor.preRunPlugin.empty')}
      </p>
    );
  }

  const pluginOptions = [
    ...(saved ? [{ value: pluginId, label: t('scheduler.editor.preRunPlugin.unavailable') }] : []),
    ...candidates.map((item) => ({ value: item.pluginId, label: item.name })),
  ];
  const failureOptions = GHOST_CONTROL_POINTS[point].failureActions.map((action) => ({
    value: action,
    label: t(`scheduler.editor.preRunPlugin.onFailure.${action}`),
  }));

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <Select
          label={t('scheduler.editor.preRunPlugin.choose')}
          value={pluginId}
          options={pluginOptions}
          onValueChange={onPluginChange}
          truncateOptions
          className="min-w-[160px] max-w-[260px] flex-1"
        />
        <div className="flex shrink-0 items-center gap-2.5">
          <span className="text-xs leading-[1.33] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
            {t('scheduler.editor.preRunPlugin.onFailureLabel')}
          </span>
          <Select
            label={t('scheduler.editor.preRunPlugin.onFailureLabel')}
            value={onFailure}
            options={failureOptions}
            onValueChange={(value) => onFailureChange(value as PreRunPluginFailureAction)}
          />
        </div>
      </div>
      <p className="text-xs leading-[1.5] text-[var(--cmd-palette-item-meta)] dark:text-[var(--settings-section-desc)]">
        {saved ? t('scheduler.editor.preRunPlugin.unavailableHint') : t('scheduler.editor.preRunPlugin.hint')}
      </p>
    </div>
  );
}
