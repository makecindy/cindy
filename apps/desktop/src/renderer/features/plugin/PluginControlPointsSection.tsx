import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsCard } from '@/components/ui/settings-rows';
import { GHOST_CONTROL_POINTS, type GhostControlPointInfo } from '../../../shared/ghost';
import { isRuntimePluginPoint } from '../../../shared/pluginRuntime';

const SECTION_CLASS = 'mt-10';
const HEADING_CLASS = 'text-18 font-medium leading-[1.444] text-[var(--text-primary)]';

export function PluginControlPointsSection({ ghostId, declared }: { ghostId: string; declared: boolean }) {
  if (!declared) return null;
  return <PluginControlPointsSectionInner ghostId={ghostId} />;
}

function PluginControlPointsSectionInner({ ghostId }: { ghostId: string }) {
  const { t } = useTranslation();
  const [points, setPoints] = useState<GhostControlPointInfo[]>([]);

  useEffect(() => {
    let alive = true;
    window.electronAPI.ghosts
      .getControlPoints(ghostId)
      .then((list) => alive && setPoints(list))
      .catch(() => alive && setPoints([]));
    return () => {
      alive = false;
    };
  }, [ghostId]);

  if (points.length === 0) return null;
  const withStartTask = points.some((point) => point.id === 'will-start-task');

  return (
    <section className={SECTION_CLASS} aria-labelledby="ghost-control-points-title">
      <h2 id="ghost-control-points-title" className={HEADING_CLASS}>
        {t(points.some(point => isRuntimePluginPoint(point.id)) ? 'runtimePlugins.title' : withStartTask ? 'settings.ghosts.controlPoints.titleWithStartTask' : 'settings.ghosts.controlPoints.title')}
      </h2>
      <SettingsCard className="mt-5">
        <p className="plugin-wallpaper-note px-5 pt-4 text-13 leading-5 text-[var(--text-secondary)]">
          {t(
            points.some(point => isRuntimePluginPoint(point.id)) ? 'runtimePlugins.description' : withStartTask
              ? 'settings.ghosts.controlPoints.descriptionWithStartTask'
              : 'settings.ghosts.controlPoints.description',
          )}
        </p>
        <ul className="divide-y divide-[var(--border-default)]">
          {points.map((point) => (
            <li key={point.id} className="px-5 py-3.5">
              <p className="text-14 font-medium leading-[1.571] text-[var(--text-primary)]">
                {t(isRuntimePluginPoint(point.id) ? `settings.ghosts.perm.${GHOST_CONTROL_POINTS[point.id].labelKey}` : `settings.ghosts.controlPoints.points.${point.id}`)}
              </p>
              <p className="mt-0.5 text-13 leading-5 text-[var(--text-secondary)]">
                {t(
                  !point.active
                    ? 'settings.ghosts.controlPoints.inactive'
                    : isRuntimePluginPoint(point.id) ? 'runtimePlugins.description'
                    : point.id === 'will-start-task'
                      ? 'settings.ghosts.controlPoints.usageStartTask'
                      : 'settings.ghosts.controlPoints.usage',
                )}
              </p>
            </li>
          ))}
        </ul>
      </SettingsCard>
    </section>
  );
}
