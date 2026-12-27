import { join } from 'node:path';
import type { WebContents } from 'electron';
import { ghostInstallApprovalToken, ghostPartition, type GhostManifest } from '../../shared/ghost.js';
import {
  ghostPanelSlotScopeFromUrl,
  installedGhostStoragePart,
  stripGhostPanelSlotTokenFromUrl,
} from '../../shared/pluginIdentity.js';
import { getActiveAppSession } from '../appSessionState.js';
import type { resolveGhostWebviewAttach } from './index.js';
import type { resolveRemoteSettingsAttach } from './remotePluginSettingsController.js';

export type LocalPluginSurfaceKind = 'mainView' | 'panel' | 'taskView' | 'settingsLocal';

export function pluginSurfaceEntryPaths(manifest: GhostManifest, surfaceKind: LocalPluginSurfaceKind): string[] {
  let entry: string | undefined;
  switch (surfaceKind) {
    case 'mainView': entry = manifest.mainView?.html; break;
    case 'panel': entry = manifest.panel?.html; break;
    case 'taskView': entry = manifest.taskView?.html; break;
    case 'settingsLocal': entry = manifest.settingsHtml; break;
  }
  return entry ? [`/${entry}`] : [];
}

export function applyGhostWebviewHardening(
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
): void {
  delete params.disablewebsecurity;
  delete params.webpreferences;
  delete params.allowpopups;

  webPreferences.sandbox = true;
  webPreferences.devTools = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  webPreferences.plugins = false;
  delete webPreferences.preload;
}

type GhostWebviewAttachResolver = typeof resolveGhostWebviewAttach;

export function extractGhostPanelSlotAttachMeta(params: Record<string, string>): {
  scope: string | undefined;
  slotToken: string | undefined;
} {
  if (typeof params.src !== 'string') {
    return { scope: undefined, slotToken: undefined };
  }
  const { cleanUrl, token } = stripGhostPanelSlotTokenFromUrl(params.src);
  if (cleanUrl !== params.src) {
    params.src = cleanUrl;
  }
  return {
    scope: ghostPanelSlotScopeFromUrl(params.src),
    slotToken: token,
  };
}

export function authorizeGhostWebviewAttach(
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
  resolver: GhostWebviewAttachResolver,
  surface?: { surfaceKind: LocalPluginSurfaceKind },
) {
  let resolved: ReturnType<GhostWebviewAttachResolver> = null;
  try {
    resolved = surface
      ? resolver(params.partition, params.src, surface)
      : resolver(params.partition, params.src);
  } catch {
  }
  if (!resolved) return null;

  const partitionClaim = params.partition;
  const entryUrl = params.src;
  const generation = getActiveAppSession().generation;
  const instanceId = installedGhostStoragePart(resolved.ghost);
  const approval = ghostInstallApprovalToken(resolved.ghost.approval);
  const directory = resolved.ghost.dir;
  const version = resolved.ghost.manifest.version;
  const { owner, partition } = resolved;
  const multiple = resolved.ghost.manifest.mainView?.multiple === true;

  params.partition = partition;
  webPreferences.partition = partition;
  applyGhostWebviewHardening(webPreferences, params);
  webPreferences.preload = join(__dirname, 'ghostPagePreload.js');
  return {
    id: resolved.ghost.manifest.id,
    instanceId,
    owner: resolved.owner,
    ...(surface && {
      entryPath: pluginSurfaceEntryPaths(resolved.ghost.manifest, surface.surfaceKind)[0],
      multiple: surface.surfaceKind === 'mainView' && multiple,
    }),
    isCurrent: () => {
      const active = getActiveAppSession();
      if (active.generation !== generation || active.mode !== owner.mode || active.dataOwnerId !== owner.dataOwnerId) return false;
      try {
        const current = surface
          ? resolver(partitionClaim, entryUrl, surface)
          : resolver(partitionClaim, entryUrl);
        return current !== null && (!surface || current.partition === partition)
          && (surface?.surfaceKind !== 'mainView' || multiple === (current.ghost.manifest.mainView?.multiple === true))
          && current.owner.mode === owner.mode && current.owner.dataOwnerId === owner.dataOwnerId
          && installedGhostStoragePart(current.ghost) === instanceId && current.ghost.dir === directory
          && current.ghost.manifest.version === version && ghostInstallApprovalToken(current.ghost.approval) === approval;
      } catch {
        return false;
      }
    },
  };
}

export function authorizeRemotePluginSettingsAttach(
  host: WebContents,
  webPreferences: Record<string, unknown>,
  params: Record<string, string>,
  resolveRemote: typeof resolveRemoteSettingsAttach,
) {
  const view = resolveRemote(host, params.partition, params.src);
  if (!view) return null;
  params.partition = view.partition;
  webPreferences.partition = view.partition;
  applyGhostWebviewHardening(webPreferences, params);
  webPreferences.experimentalFeatures = false;
  webPreferences.navigateOnDragDrop = false;
  delete webPreferences.enableBlinkFeatures;
  return view;
}

export function attachRemotePluginSettings(
  view: NonNullable<ReturnType<typeof authorizeRemotePluginSettingsAttach>>,
  guest: WebContents,
  closeGuest?: () => void,
): boolean {
  try {
    view.current();
    return (closeGuest ? view.attach(guest, closeGuest) : view.attach(guest)) === true;
  } catch {
    if (closeGuest) closeGuest();
    else guest.close();
    return false;
  }
}

type PluginSurfaceRequest =
  | { surfaceKind: LocalPluginSurfaceKind; instanceId: string; src: string }
  | { surfaceKind: 'settingsRemote'; host: WebContents; partition: string; src: string };

export function resolvePluginSurfacePolicy(request: PluginSurfaceRequest, resolvers: {
  local: GhostWebviewAttachResolver;
  remote: typeof resolveRemoteSettingsAttach;
}) {
  const webPreferences: Record<string, unknown> = {};
  const { surfaceKind, src } = request;
  if (surfaceKind === 'settingsRemote') {
    const params = { src, partition: request.partition };
    const view = authorizeRemotePluginSettingsAttach(request.host, webPreferences, params, resolvers.remote);
    if (!view) return null;
    return {
      surfaceKind, src: params.src, partition: params.partition, webPreferences,
      isCurrent: () => {
        try {
          view.current();
          return true;
        } catch {
          return false;
        }
      },
      attach: (guest: WebContents, closeGuest?: () => void) => attachRemotePluginSettings(view, guest, closeGuest),
      closeAttachedGuest: (guest: WebContents) => view.closeAttachedGuest(guest),
    };
  }

  const params = { src, partition: ghostPartition(request.instanceId) };
  const slot = extractGhostPanelSlotAttachMeta(params);
  const receipt = authorizeGhostWebviewAttach(webPreferences, params, resolvers.local, { surfaceKind });
  if (!receipt?.entryPath) return null;
  return {
    surfaceKind, src: params.src, partition: params.partition, webPreferences, ...slot, ...receipt,
    entryPath: receipt.entryPath,
  };
}
