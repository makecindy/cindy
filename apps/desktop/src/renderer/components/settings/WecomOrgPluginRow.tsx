import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { pluginLoginSettingsPath } from '@/components/BoundByokEngineDetails';
import { Button } from '@/components/ui/button';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { InstalledGhost } from '../../../shared/ghost';
import type { PluginMarketSnapshot } from '../../../shared/pluginMarket';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';

export const OFFICIAL_WECOM_PLUGIN_GHOST_ID = 'wecom';

export function isOfficialWecomPlugin(ghost: InstalledGhost): boolean {
  return ghost.manifest.id === OFFICIAL_WECOM_PLUGIN_GHOST_ID && (ghost.namespace ?? null) === null &&
    (ghost.publishingSource?.kind === 'public-market' || ghost.trust?.level === 'cindy-official');
}

export function findOfficialWecomPlugin(ghosts: readonly InstalledGhost[]): InstalledGhost | null {
  const candidates = ghosts.filter(isOfficialWecomPlugin);
  return candidates.find((ghost) => ghost.enabled) ?? candidates[0] ?? null;
}

export function officialWecomPluginRoute(ghost: InstalledGhost): string {
  return pluginLoginSettingsPath(installedGhostStoragePart(ghost), Boolean(ghost.manifest.settingsHtml));
}

export async function officialWecomMarketRoute(
  lookup: (ghostIds: string[]) => Promise<PluginMarketSnapshot>,
): Promise<string> {
  try {
    const market = await lookup([OFFICIAL_WECOM_PLUGIN_GHOST_ID]);
    const item = market.items.find((candidate) =>
      candidate.ghostId === OFFICIAL_WECOM_PLUGIN_GHOST_ID && (candidate.namespace ?? null) === null &&
      candidate.scope === 'public' && candidate.sourceType === 'server');
    return item ? `/plugins?market=${encodeURIComponent(item.pluginId)}` : '/plugins';
  } catch {
    return '/plugins';
  }
}

export function WecomOrgPluginRow() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const plugin = findOfficialWecomPlugin(useInstalledGhosts());
  const [opening, setOpening] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const open = async () => {
    if (plugin) {
      navigate(officialWecomPluginRoute(plugin));
      return;
    }
    const owner = getDataOwnerGeneration();
    setOpening(true);
    try {
      const route = await officialWecomMarketRoute(window.electronAPI.pluginMarket.lookup);
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) navigate(route);
    } finally {
      if (mounted.current) setOpening(false);
    }
  };

  return (
    <div
      className="flex min-w-0 items-center justify-between gap-3 border-t border-[var(--border-default)] pt-3 text-12 leading-[1.45] text-[var(--text-secondary)]"
    >
      <span className="min-w-0 break-words">{t('settings.remoteControl.hook.wecom.pluginLabel')}</span>
      <Button
        data-settings-search-action="Open the official WeCom plugin for documents and calendar"
        variant="secondary"
        size="xs"
        compact
        type="button"
        className="shrink-0"
        disabled={opening}
        onClick={() => void open()}
      >
        {t('settings.remoteControl.hook.wecom.pluginOpen')}
      </Button>
    </div>
  );
}
