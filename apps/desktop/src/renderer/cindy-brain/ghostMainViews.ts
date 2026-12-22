import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';

import type { GhostManifest, InstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { mainViewIconName, type MainViewIconName } from './mainViewIcons';
import { useInstalledGhosts } from './useInstalledGhosts';
import {
  readMainViewSidebarVisible,
  useMainViewVisibilityRevision,
} from './mainViewVisibilityStore';

export interface GhostMainViewItem {
  ghostId: string;
  instanceId: string;
  defaultAtTop: boolean;
  title: string;
  icon: MainViewIconName;
  navIconDataUrl?: string;
  navIconStaticDataUrl?: string;
  navIconPlaybackDurationMs?: number;
  manifest: GhostManifest;
  installedGhost: InstalledGhost;
}

export interface GhostMainViewProjection {
  declared: GhostMainViewItem[];
  routeCapable: GhostMainViewItem[];
  sidebarVisible: GhostMainViewItem[];
}

function mainViewDeclared(ghost: InstalledGhost): boolean {
  return ghost.manifest.mainView !== undefined;
}

export function projectGhostMainViews(
  ghosts: readonly InstalledGhost[],
  {
    locale,
    isSidebarVisible,
  }: {
    locale: string | undefined;
    isSidebarVisible: (instanceId: string) => boolean;
  },
): GhostMainViewProjection {
  const declared = ghosts
    .filter(mainViewDeclared)
    .map((installedGhost): GhostMainViewItem => {
      const { manifest } = installedGhost;
      return {
        ghostId: manifest.id,
        defaultAtTop: installedGhost.defaultSidebarPlacement === 'top',
        instanceId: installedGhostStoragePart(installedGhost),
        title: manifest.mainView?.title ?? manifest.name,
        icon: mainViewIconName(manifest.mainView),
        ...(installedGhost.navIconDataUrl ? { navIconDataUrl: installedGhost.navIconDataUrl } : {}),
        ...(installedGhost.navIconStaticDataUrl ? { navIconStaticDataUrl: installedGhost.navIconStaticDataUrl } : {}),
        ...(installedGhost.navIconPlaybackDurationMs ? { navIconPlaybackDurationMs: installedGhost.navIconPlaybackDurationMs } : {}),
        manifest,
        installedGhost,
      };
    })
    .sort(
      (left, right) =>
        left.title.localeCompare(right.title, locale, { sensitivity: 'base' }) ||
        left.instanceId.localeCompare(right.instanceId),
    );
  const routeCapable = declared.filter(
    ({ installedGhost }) => installedGhost.enabled && installedGhost.approval.state === 'approved',
  );
  const sidebarVisible = routeCapable.filter(({ instanceId }) => isSidebarVisible(instanceId));
  return { declared, routeCapable, sidebarVisible };
}

export function useGhostMainViews(): GhostMainViewProjection {
  const ghosts = useInstalledGhosts();
  const { dataOwnerId } = useAuth();
  const { i18n } = useTranslation();
  const visibilityRevision = useMainViewVisibilityRevision();
  const locale = i18n.resolvedLanguage ?? i18n.language;

  return useMemo(
    () =>
      projectGhostMainViews(ghosts, {
        locale,
        isSidebarVisible: (instanceId) => readMainViewSidebarVisible(dataOwnerId, instanceId),
      }),
    [dataOwnerId, ghosts, locale, visibilityRevision],
  );
}
