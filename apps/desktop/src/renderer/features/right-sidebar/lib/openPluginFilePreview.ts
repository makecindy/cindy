import { ghostFileOpenerMatches } from '@cindy/plugin-protocol';

import * as installedGhostsModule from '@/cindy-brain/useInstalledGhosts';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import { absoluteToWorkdirRelative } from './lastTurnChangedFiles';
import { openPluginUiView } from './openPluginUiView';

export interface PluginFilePreviewRequest {
  filePath: string;
  sessionId?: string | null;
  workingDir?: string | null;
  origin: SessionFileOrigin;
}

export interface PluginFilePreviewCandidate {
  ghost: InstalledGhost;
  instanceId: string;
  viewId: string;
  scope: 'global' | 'task';
}

function safeReadInstalledGhosts(): readonly InstalledGhost[] {
  try {
    const reader = installedGhostsModule.readInstalledGhostsSnapshot;
    return typeof reader === 'function' ? reader() : [];
  } catch {
    return [];
  }
}

/**
 * Find eligible enabled, approved plugins that declare `fileOpener.view`
 * matching `filePath` (local files only; preserves installed list order).
 */
export function findPluginFilePreviewCandidates(
  request: PluginFilePreviewRequest,
  ghosts: readonly InstalledGhost[] = safeReadInstalledGhosts(),
): PluginFilePreviewCandidate[] {
  if (request.origin.kind !== 'local' || !request.filePath) return [];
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
    });
  }
  return results;
}

async function isPluginFileOpenerAllowed(instanceId: string): Promise<boolean> {
  const api = window.electronAPI?.ghosts;
  if (typeof api?.fileOpener !== 'function') return true;
  try {
    const status = await api.fileOpener(instanceId);
    return status.declared ? status.enabled : false;
  } catch {
    return false;
  }
}

/**
 * Attempt to open a clicked local file directly in an eligible plugin's
 * right-sidebar MCP App view. Returns `true` when handled; returns `false`
 * on decline/error so callers fall back seamlessly to the built-in preview.
 */
export async function tryOpenLocalFileInPluginSidebar(
  request: PluginFilePreviewRequest,
  options?: { isCancelled?: () => boolean },
): Promise<boolean> {
  const candidates = findPluginFilePreviewCandidates(request);
  if (candidates.length === 0) return false;
  const workingDir = request.workingDir || '';
  const relPath = workingDir ? absoluteToWorkdirRelative(request.filePath, workingDir) : null;
  const input: Record<string, unknown> = {
    path: relPath ?? request.filePath,
    filePath: request.filePath,
  };
  for (const candidate of candidates) {
    if (options?.isCancelled?.()) return false;
    if (!(await isPluginFileOpenerAllowed(candidate.instanceId))) continue;
    if (options?.isCancelled?.()) return false;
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
