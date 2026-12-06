/**
 * Pure, zero-Electron runtime queries over installed plugins shared by Desktop
 * (`cindy-brain/index.ts`) and Node Host (`apps/host/src/plugins/ghosts-ipc-service.ts`).
 */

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

/** Pending UI capability prompts for enabled approved plugins with tool UI. */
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

/** Published route models for one plugin; invalid persisted data yields an empty list. */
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

/** Picker models for the new-task model selector (read-only over persisted published models). */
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

/** Control-point catalog visible to one plugin (read-only; excludes other plugins). */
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

/** Enabled and approved plugins declaring a given control point. */
export function listGhostControlPointCandidates(
  ghosts: readonly InstalledGhost[],
  point: GhostControlPointId,
): GhostControlPointCandidate[] {
  return ghosts
    .filter((ghost) => ghostControlPointActive(ghost, point))
    .map((ghost) => ({
      pluginId: installedGhostStoragePart(ghost),
      name: ghost.manifest.name,
    }));
}

/** Enabled plugins declaring routine event triggers, with their live listener state. */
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
