import {
  ghostPublishedModelText,
  parseGhostPublishedModels,
  pluginHasToolUi,
} from '@cindy/plugin-protocol';

import {
  GHOST_CONTROL_POINTS,
  GHOST_CONTROL_POINT_IDS,
  declaredGhostControlPoints,
  ghostControlPointActive,
  ghostRemotePointActive,
  type GhostControlPointCandidate,
  type GhostControlPointId,
  type GhostControlPointInfo,
  type GhostEventSourceCandidate,
  type GhostPickerModel,
  type InstalledGhost,
} from '../../shared/ghost.js';
import {
  findInstalledGhostByInstanceId,
  installedGhostStoragePart,
} from '../../shared/pluginIdentity.js';

export interface GhostUiPromptSummary {
  id: string;
  name: string;
  version: string;
}

export function listGhostUiPrompts(
  ghosts: readonly InstalledGhost[],
  isSuppressed: (instanceId: string, version: string) => boolean,
): GhostUiPromptSummary[] {
  return ghosts
    .filter((ghost) => {
      if (!ghost.enabled || !pluginHasToolUi(ghost.manifest)) return false;
      if (ghost.approval.state !== 'approved' || ghost.uiCapabilityApproved === true) return false;
      return !isSuppressed(installedGhostStoragePart(ghost), ghost.manifest.version);
    })
    .map((ghost) => ({
      id: installedGhostStoragePart(ghost),
      name: ghost.manifest.name,
      version: ghost.manifest.version,
    }));
}

export function publishedRouteModelsForGhost(
  ghost: InstalledGhost,
  readPublishedModels: (instanceId: string) => unknown,
) {
  const needs = ghost.manifest.models;
  if (!needs || !ghostControlPointActive(ghost, 'will-start-task')) return [];
  const parsed = parseGhostPublishedModels(
    readPublishedModels(installedGhostStoragePart(ghost)),
    needs.types,
  );
  return parsed.ok ? parsed.models.filter((model) => model.target.type === 'route') : [];
}

export function listGhostPickerModels(
  ghosts: readonly InstalledGhost[],
  readPublishedModels: (instanceId: string) => unknown,
  uiLocale: string | null | undefined,
): GhostPickerModel[] {
  const effectiveLocale = uiLocale && uiLocale.trim().length > 0 ? uiLocale : 'en';
  return ghosts.flatMap((ghost) =>
    publishedRouteModelsForGhost(ghost, readPublishedModels).map((model) => ({
      pluginId: installedGhostStoragePart(ghost),
      pluginName: ghost.manifest.name,
      ...(ghost.iconDataUrl ? { pluginIcon: ghost.iconDataUrl } : {}),
      id: model.id,
      ...ghostPublishedModelText(model, effectiveLocale),
    })),
  );
}

export function getGhostControlPointInfo(
  ghosts: readonly InstalledGhost[],
  ghostId: string,
): GhostControlPointInfo[] {
  const ghost = findInstalledGhostByInstanceId(ghosts, ghostId);
  const declared = new Set(ghost ? declaredGhostControlPoints(ghost.manifest) : []);
  return GHOST_CONTROL_POINT_IDS.map((point) => ({
    id: point,
    actions: GHOST_CONTROL_POINTS[point].actions,
    timeoutMs: GHOST_CONTROL_POINTS[point].timeoutMs,
    declared: declared.has(point),
    active: ghost ? ghostControlPointActive(ghost, point) : false,
  }));
}

export function listGhostControlPointCandidates(
  ghosts: readonly InstalledGhost[],
  point: GhostControlPointId,
): GhostControlPointCandidate[] {
  return ghosts
    .filter((ghost) => ghostControlPointActive(ghost, point))
    .map((ghost) => ({
      pluginId: installedGhostStoragePart(ghost),
      name: ghost.manifest.name,
      ...(point === 'will-tool-call' && ghostRemotePointActive(ghost, 'tool-approval')
        ? { remoteToolApproval: true as const } : {}),
    }));
}

export function listGhostEventSourceCandidates(
  ghosts: readonly InstalledGhost[],
  readStatus: (pluginId: string) => GhostEventSourceCandidate['state'],
): GhostEventSourceCandidate[] {
  return ghosts
    .filter((ghost) => ghost.enabled && ghost.manifest.routineEvents)
    .map((ghost) => {
      const plugin = installedGhostStoragePart(ghost);
      return {
        plugin,
        name: ghost.manifest.name,
        state: readStatus(plugin),
        events: ghost.manifest.routineEvents!.events.map((event) => ({
          ...event,
          fields: [...event.fields],
        })),
      };
    });
}
