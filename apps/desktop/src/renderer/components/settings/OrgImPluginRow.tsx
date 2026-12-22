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

export type OrgImPluginProvider = 'wecom' | 'dingtalk';

export const OFFICIAL_ORG_IM_PLUGIN_GHOST_ID: Readonly<Record<OrgImPluginProvider, string>> = {
  wecom: 'wecom',
  dingtalk: 'dingtalk',
};

export function isOfficialOrgImPlugin(ghost: InstalledGhost, provider: OrgImPluginProvider): boolean {
  return ghost.manifest.id === OFFICIAL_ORG_IM_PLUGIN_GHOST_ID[provider] && (ghost.namespace ?? null) === null &&
    (ghost.publishingSource?.kind === 'public-market' || ghost.trust?.level === 'cindy-official');
}

export function findOfficialOrgImPlugin(
  ghosts: readonly InstalledGhost[],
  provider: OrgImPluginProvider,
): InstalledGhost | null {
  const candidates = ghosts.filter((ghost) => isOfficialOrgImPlugin(ghost, provider));
  return candidates.find((ghost) => ghost.enabled) ?? candidates[0] ?? null;
}

export function officialOrgImPluginRoute(ghost: InstalledGhost): string {
  return pluginLoginSettingsPath(installedGhostStoragePart(ghost), Boolean(ghost.manifest.settingsHtml));
}

export async function officialOrgImMarketRoute(
  lookup: (ghostIds: string[]) => Promise<PluginMarketSnapshot>,
  provider: OrgImPluginProvider,
): Promise<string> {
  const ghostId = OFFICIAL_ORG_IM_PLUGIN_GHOST_ID[provider];
  try {
    const market = await lookup([ghostId]);
    const item = market.items.find((candidate) =>
      candidate.ghostId === ghostId && (candidate.namespace ?? null) === null &&
      candidate.scope === 'public' && candidate.sourceType === 'server');
    return item ? `/plugins?market=${encodeURIComponent(item.pluginId)}` : '/plugins';
  } catch {
    return '/plugins';
  }
}

export function OrgImPluginRow({ provider }: { provider: OrgImPluginProvider }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const plugin = findOfficialOrgImPlugin(useInstalledGhosts(), provider);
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
      navigate(officialOrgImPluginRoute(plugin));
      return;
    }
    const owner = getDataOwnerGeneration();
    setOpening(true);
    try {
      const route = await officialOrgImMarketRoute(window.electronAPI.pluginMarket.lookup, provider);
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) {
        const pluginId = new URLSearchParams(route.split('?')[1]).get('market');
        if (!pluginId) navigate(route);
        else navigate(route, { state: { pluginInstallEntry: {
          pluginId, dataOwnerId: owner.dataOwnerId, dataOwnerGeneration: owner.generation,
          source: provider === 'wecom' ? 'org_wecom_settings' : 'org_dingtalk_settings',
        } } });
      }
    } finally {
      if (mounted.current) setOpening(false);
    }
  };

  return (
    <div
      className="flex min-w-0 items-center justify-between gap-3 border-t border-[var(--border-default)] pt-3 text-12 leading-[1.45] text-[var(--text-secondary)]"
    >
      <span className="min-w-0 break-words">{t(`settings.remoteControl.hook.${provider}.pluginLabel`)}</span>
      <Button
        data-settings-search-action="Open the official organization IM plugin for documents and calendar"
        variant="secondary"
        size="xs"
        compact
        type="button"
        className="shrink-0"
        disabled={opening}
        onClick={() => void open()}
      >
        {t(`settings.remoteControl.hook.${provider}.pluginOpen`)}
      </Button>
    </div>
  );
}
