import { ghostFileOpenerMatches } from '@cindy/plugin-protocol';

import * as installedGhostsModule from '@/cindy-brain/useInstalledGhosts';
import * as dataOwnerGenerationModule from '@/contexts/dataOwnerGeneration';
import * as remoteProjectsStoreModule from '@/features/device-link/remoteProjectsStore';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import {
  getApprovedGhostHostUi,
  ghostInstallApprovalToken,
  type InstalledGhost,
  type PluginFileOpenerPreviewResolution,
} from '../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import { absoluteToWorkdirRelative } from './lastTurnChangedFiles';
import { openPluginUiView } from './openPluginUiView';

export interface PluginFilePreviewRequest {
  filePath: string;
  sessionId?: string | null;
  workingDir?: string | null;
  origin: SessionFileOrigin;
  /** Must be positively confirmed local (`ChatSessionFileContextValue.localConfirmed === true`). */
  localConfirmed?: boolean;
}

export interface PluginFilePreviewCandidate {
  ghost: InstalledGhost;
  instanceId: string;
  viewId: string;
  scope: 'global' | 'task';
  approvalToken: string;
}

function safeReadInstalledGhosts(): readonly InstalledGhost[] {
  try {
    const reader = installedGhostsModule.readInstalledGhostsSnapshot;
    return typeof reader === 'function' ? reader() : [];
  } catch {
    return [];
  }
}

function isSessionRegisteredRemote(sessionId?: string | null): boolean {
  if (!sessionId) return false;
  try {
    const reader = remoteProjectsStoreModule.getSessionDeviceId;
    return typeof reader === 'function' ? Boolean(reader(sessionId)) : false;
  } catch {
    return false;
  }
}

/**
 * Find eligible enabled, approved plugins that declare `fileOpener.view`
 * matching `filePath` (positively confirmed local files only; preserves installed list order).
 */
export function findPluginFilePreviewCandidates(
  request: PluginFilePreviewRequest,
  ghosts: readonly InstalledGhost[] = safeReadInstalledGhosts(),
): PluginFilePreviewCandidate[] {
  if (
    request.origin.kind !== 'local' ||
    request.localConfirmed !== true ||
    isSessionRegisteredRemote(request.sessionId) ||
    !request.filePath
  ) {
    return [];
  }
  const results: PluginFilePreviewCandidate[] = [];
  for (const ghost of ghosts) {
    if (!ghost.enabled || ghost.approval.state !== 'approved') continue;
    if (ghost.manifest.node === undefined) continue;
    const viewId = ghost.manifest.fileOpener?.view;
    if (typeof viewId !== 'string' || viewId.length === 0) continue;
    const approvedExts = ghost.approvedFileOpenerExtensions ?? [];
    if (!ghostFileOpenerMatches({ extensions: approvedExts }, request.filePath)) continue;
    const view = getApprovedGhostHostUi(ghost)?.views?.find((v) => v.id === viewId);
    if (!view) continue;
    const scope = view.scope === 'task' ? 'task' : 'global';
    if (scope === 'task' && !request.sessionId) continue;
    results.push({
      ghost,
      instanceId: installedGhostStoragePart(ghost),
      viewId,
      scope,
      approvalToken: ghostInstallApprovalToken(ghost.approval),
    });
  }
  return results;
}

async function resolveFileOpenerPreviewInMain(
  filePath: string,
  hasSessionId: boolean,
): Promise<PluginFileOpenerPreviewResolution | null> {
  const resolver = window.electronAPI?.ghosts?.resolveFileOpenerPreview;
  // Fail closed when the Main-side path guard IPC is unavailable: never hand
  // an unvalidated Renderer path directly to a plugin.
  if (typeof resolver !== 'function') return null;
  try {
    return await resolver(filePath, { hasSessionId });
  } catch {
    return null;
  }
}

function isLiveCandidateStillAuthorized(
  ghost: InstalledGhost | undefined,
  expected: { viewId: string; scope: 'global' | 'task'; approvalToken: string },
  resolvedFilePath: string,
  hasSessionId: boolean,
): boolean {
  if (!ghost || !ghost.enabled || ghost.approval.state !== 'approved') return false;
  if (ghost.manifest.node === undefined) return false;
  if (ghostInstallApprovalToken(ghost.approval) !== expected.approvalToken) return false;
  if (ghost.manifest.fileOpener?.view !== expected.viewId) return false;
  const approvedExts = ghost.approvedFileOpenerExtensions ?? [];
  if (!ghostFileOpenerMatches({ extensions: approvedExts }, resolvedFilePath)) return false;
  const view = getApprovedGhostHostUi(ghost)?.views?.find((v) => v.id === expected.viewId);
  if (!view) return false;
  const scope = view.scope === 'task' ? 'task' : 'global';
  if (scope !== expected.scope) return false;
  if (scope === 'task' && !hasSessionId) return false;
  return true;
}

/**
 * Attempt to open a clicked local file directly in an eligible plugin's
 * right-sidebar MCP App view. Validates the target path in Main (realpath,
 * allowlist, and cache-root exclusion) and revalidates the active owner,
 * approval revision, matching extension, and view after the IPC returns.
 * Returns `true` when handled; returns `false` on decline/error so callers
 * fall back seamlessly to the built-in preview.
 */
export async function tryOpenLocalFileInPluginSidebar(
  request: PluginFilePreviewRequest,
  options?: { isCancelled?: () => boolean },
): Promise<boolean> {
  if (findPluginFilePreviewCandidates(request).length === 0) return false;
  const ownerAtStart = dataOwnerGenerationModule.getDataOwnerGeneration();
  const hasSessionId = Boolean(request.sessionId);
  const resolved = await resolveFileOpenerPreviewInMain(request.filePath, hasSessionId);
  if (!resolved || !resolved.filePath || resolved.candidates.length === 0) return false;

  const isStillCurrent = (): boolean =>
    !options?.isCancelled?.() &&
    !isSessionRegisteredRemote(request.sessionId) &&
    dataOwnerGenerationModule.isDataOwnerGenerationCurrent(ownerAtStart) &&
    dataOwnerGenerationModule.isDataOwnerPushStampCurrent(resolved.ownerStamp);

  if (!isStillCurrent()) return false;

  const workingDir = request.workingDir || '';
  const relPath = workingDir ? absoluteToWorkdirRelative(resolved.filePath, workingDir) : null;
  const input: Record<string, unknown> = {
    path: relPath ?? resolved.filePath,
    filePath: resolved.filePath,
  };

  for (const candidate of resolved.candidates) {
    if (!isStillCurrent()) return false;
    const liveGhost = safeReadInstalledGhosts().find(
      (ghost) => installedGhostStoragePart(ghost) === candidate.instanceId,
    );
    if (!isLiveCandidateStillAuthorized(liveGhost, candidate, resolved.filePath, hasSessionId)) {
      continue;
    }
    try {
      await openPluginUiView(
        candidate.instanceId,
        candidate.viewId,
        candidate.scope === 'task' ? (request.sessionId ?? null) : null,
        input,
        workingDir || undefined,
      );
      return true;
    } catch {
      // Try next candidate or fall back to Cindy's native file preview modal.
    }
  }
  return false;
}
