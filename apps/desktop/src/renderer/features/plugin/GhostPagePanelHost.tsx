import { Puzzle, X } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { GhostChipPanelBody, GhostPanelError } from '@/cindy-brain/ghostPanelBody';
import { useGhostRuntimeState } from '@/cindy-brain/runtimeStates';
import { acceptPluginViewIntent } from '@/cindy-brain/pluginViewUsage';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import type { InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';

export function GhostPagePanelHost({
  ghost,
  onClose,
  activation,
}: {
  ghost: InstalledGhost;
  onClose: () => void;
  activation?: Parameters<typeof acceptPluginViewIntent>[0];
}) {
  const { t } = useTranslation();
  const { manifest } = ghost;
  const runtimeState = useGhostRuntimeState(installedGhostStoragePart(ghost));
  const broken = runtimeState === 'crashed' || runtimeState === 'fused';
  useEffect(() => {
    acceptPluginViewIntent(activation, broken ? null : ghost);
  }, [activation, broken, ghost]);
  const width = Math.max(manifest.panel?.minWidth ?? 320, 320);
  return (
    <aside
      className="flex h-full min-h-0 shrink-0 flex-col overflow-hidden border-l-[0.5px] border-[var(--border-default)] bg-[var(--panel-bg)]"
      style={{ width }}
      aria-label={manifest.panel?.title ?? manifest.name}
    >
      <div
        className="flex h-11 shrink-0 items-center gap-2 border-b-[0.5px] border-[var(--border-default)] px-3"
        style={WINDOW_NO_DRAG_STYLE}
      >
        <Puzzle size={14} className="shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--text-primary)]">
          {manifest.panel?.title ?? manifest.name}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('settings.ghosts.panelHost.close')}
          className="grid size-7 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {broken ? (
          <GhostPanelError ghost={ghost} state={runtimeState} />
        ) : (
          <GhostChipPanelBody ghost={ghost} />
        )}
      </div>
    </aside>
  );
}
