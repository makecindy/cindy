import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../../shared/ghost';
import {
  installedGhostStoragePart,
  resolvePluginInstanceQuery,
} from '../../../../shared/pluginIdentity';
import { uniquePluginInstallCandidate, type PluginMarketInstallEntry } from '../../../../shared/pluginMarket';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { ghostInstallErrorKey } from '@/cindy-brain/installErrorKey';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { installReviewedMarketRelease } from './installReviewedMarketRelease';
import { pluginMarketErrorKey } from './pluginMarketErrorKey';
import {
  marketItemForInstalledGhost,
  marketItemMatchesInstalledGhost,
  marketReviewTargetsInstalledGhost,
} from './pluginMarketPresentation';

export interface PluginInPlaceTarget {
  ghostId: string;
  installSource?: PluginMarketInstallEntry;
  namespace?: string | null;
  marketPluginId?: string;
  update?: boolean;
  requireRemoteTaskView?: boolean;
  workingDir?: string | null;
  projectPluginPolicy?: boolean;
}

export type PluginInPlaceResult =
  | { status: 'ready'; ghost: InstalledGhost; changed: 'installed' | 'enabled' | 'updated' | null }
  | { status: 'cancelled' }
  | { status: 'page'; route: string }
  | { status: 'unavailable' }
  | { status: 'failed'; messageKey: string };

const installedRoute = (ghost: InstalledGhost) =>
  `/plugins?ghost=${encodeURIComponent(installedGhostStoragePart(ghost))}`;
const marketRoute = (pluginId: string) => `/plugins?market=${encodeURIComponent(pluginId)}`;

function failure(error: unknown, market: boolean): PluginInPlaceResult {
  if (extractIpcError(error)?.code === 'MUTATION_CANCELLED') return { status: 'cancelled' };
  return {
    status: 'failed',
    messageKey: market ? pluginMarketErrorKey(error) : ghostInstallErrorKey(extractIpcError(error)?.code),
  };
}

async function turnOnInProject(ghost: InstalledGhost, { workingDir, projectPluginPolicy = true }: PluginInPlaceTarget): Promise<boolean> {
  if (!workingDir) return false;
  const id = installedGhostStoragePart(ghost);
  const api = window.electronAPI.ghosts;
  if (projectPluginPolicy && api.projectPrefs) {
    const state = await api.projectPrefs({ directory: workingDir, view: crypto.randomUUID() });
    if (!state.disabled.includes(id)) return false;
    await api.setProjectPrefs({ contextId: state.contextId, id, disabled: false });
    return true;
  }
  if (!api.workdirPrefsSync(workingDir).disabled.includes(id)) return false;
  await window.electronAPI.ghosts.setWorkdirDisabled(workingDir, id, false);
  return true;
}

function readInstalled(target: PluginInPlaceTarget) {
  return resolvePluginInstanceQuery(
    window.electronAPI.ghosts.listSync().ghosts,
    target.ghostId,
    target.namespace,
  );
}

export async function makePluginUsableInPlace(target: PluginInPlaceTarget): Promise<PluginInPlaceResult> {
  const resolved = readInstalled(target);
  if (resolved.status === 'ambiguous') return { status: 'page', route: '/plugins' };
  if (resolved.status === 'unique') {
    let ghost = resolved.ghost;
    if (ghost.approval.state !== 'approved' || ghost.retirement) return { status: 'page', route: installedRoute(ghost) };
    let changed: 'enabled' | 'updated' | null = null;
    if (target.update && !(target.requireRemoteTaskView && ghost.manifest.taskView?.remote === true)) {
      try {
        const market = await window.electronAPI.pluginMarket.lookup([target.ghostId]);
        const item = marketItemForInstalledGhost(market.items, ghost);
        if (target.requireRemoteTaskView && !item && (
          market.unavailableReason || market.organizationAccessError || market.unavailableCustomSourceNames?.length
        )) return { status: 'page', route: installedRoute(ghost) };
        const detail = item?.installState === 'update-available'
          ? await window.electronAPI.pluginMarket.detail(item.pluginId)
          : null;
        if (!detail || !marketReviewTargetsInstalledGhost(detail, ghost.approval.state))
          return target.requireRemoteTaskView
            ? { status: 'unavailable' }
            : { status: 'page', route: installedRoute(ghost) };
        if (target.requireRemoteTaskView && (
          !marketItemMatchesInstalledGhost(detail, ghost) ||
          detail.manifest.taskView?.remote !== true
        )) return { status: 'unavailable' };
        ghost = (await installReviewedMarketRelease(detail, target.installSource, ghostInstallApprovalToken(ghost.approval))).ghost;
        changed = 'updated';
      } catch (error) {
        return failure(error, true);
      }
    }
    if (target.requireRemoteTaskView && ghost.manifest.taskView?.remote !== true)
      return { status: 'unavailable' };
    try {
      if (!ghost.enabled && target.workingDir) return { status: 'page', route: installedRoute(ghost) };
      if (!ghost.enabled) {
        await window.electronAPI.ghosts.setEnabled(
          installedGhostStoragePart(ghost),
          true,
          ghostInstallApprovalToken(ghost.approval),
        );
        changed ??= 'enabled';
      }
      if (await turnOnInProject(ghost, target)) changed ??= 'enabled';
    } catch (error) {
      return failure(error, false);
    }
    const fresh = readInstalled(target);
    return { status: 'ready', ghost: fresh.status === 'unique' ? fresh.ghost : ghost, changed };
  }

  try {
    const market = await window.electronAPI.pluginMarket.lookup([target.ghostId]);
    const candidate = uniquePluginInstallCandidate(market, target);
    if (!candidate) {
      if (market.unavailableReason || market.organizationAccessError || market.unavailableCustomSourceNames?.length)
        return { status: 'page', route: target.marketPluginId ? marketRoute(target.marketPluginId) : '/plugins' };
      return target.marketPluginId ? { status: 'page', route: marketRoute(target.marketPluginId) } : { status: 'unavailable' };
    }
    const detail = await window.electronAPI.pluginMarket.detail(candidate.pluginId);
    if (detail.ghostId !== candidate.ghostId || detail.namespace !== candidate.namespace ||
        (target.requireRemoteTaskView && detail.manifest.taskView?.remote !== true)) return { status: 'unavailable' };
    if (detail.installState !== 'not-installed') return { status: 'page', route: marketRoute(detail.pluginId) };
    const { ghost } = await installReviewedMarketRelease(detail, target.installSource);
    await turnOnInProject(ghost, target);
    return { status: 'ready', ghost, changed: 'installed' };
  } catch (error) {
    return failure(error, true);
  }
}

const inFlight = new Set<string>();

export function usePluginInPlace() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [busy, setBusy] = useState<string | null>(null);

  const run = useCallback(
    async (
      target: PluginInPlaceTarget,
      options: {
        onReady?: (ghost: InstalledGhost) => void | Promise<void>;
        onPage?: (route: string) => void;
        unavailableMessageKey?: string;
        isCurrent?: () => boolean;
      } = {},
    ): Promise<PluginInPlaceResult | null> => {
      const key = JSON.stringify([target.namespace, target.ghostId]);
      if (inFlight.has(key)) return null;
      inFlight.add(key);
      setBusy(key);
      const owner = getDataOwnerGeneration();
      try {
        const result = await makePluginUsableInPlace(target);
        if (!mounted.current) return result;
        const current = options.isCurrent?.() !== false;
        switch (result.status) {
          case 'ready':
            if (result.changed === 'installed')
              toast.success(t('settings.ghosts.toast.installed', { name: result.ghost.manifest.name }));
            else if (result.changed === 'updated')
              toast.success(t('settings.ghosts.toast.updated', {
                name: result.ghost.manifest.name,
                version: result.ghost.manifest.version,
              }));
            if (current) await options.onReady?.(result.ghost);
            break;
          case 'page':
            if (!current || !isDataOwnerGenerationCurrent(owner)) break;
            if (options.onPage) options.onPage(result.route);
            else {
              const pluginId = new URLSearchParams(result.route.split('?')[1]).get('market');
              if (target.installSource && (pluginId || result.route === '/plugins')) {
                navigate(result.route, {
                  state: { pluginInstallEntry: { pluginId, ghostId: target.ghostId, namespace: target.namespace, source: target.installSource,
                    dataOwnerId: owner.dataOwnerId, dataOwnerGeneration: owner.generation } },
                });
              } else navigate(result.route);
            }
            break;
          case 'unavailable':
            toast.info(t(options.unavailableMessageKey ?? 'newChat.pluginSuggestions.unavailable'));
            break;
          case 'failed':
            toast.error(t(result.messageKey));
            break;
          case 'cancelled':
            break;
        }
        return result;
      } finally {
        inFlight.delete(key);
        if (mounted.current) setBusy((current) => (current === key ? null : current));
      }
    },
    [navigate, t],
  );

  const isBusy = useCallback(
    (target: Pick<PluginInPlaceTarget, 'ghostId' | 'namespace'>) =>
      busy === JSON.stringify([target.namespace, target.ghostId]),
    [busy],
  );
  return { run, isBusy };
}
