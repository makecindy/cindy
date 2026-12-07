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
import type { RsbPluginFileOpenerAuth } from '../../../../shared/rightSidebarWindow';
import type { SidebarTabPluginFilePreviewPayload } from '../../../../shared/sidebarTabWindow';
import {
  buildAuthorizedPluginFilePreviewInput,
  clearEphemeralPluginResourceInput,
  globalPluginResourceKey,
  matchesAuthorizedPluginFilePreviewInput,
  setEphemeralPluginResourceInput,
  taskPluginResourceKey,
  type AuthorizedPluginFilePreviewInput,
} from './ephemeralPluginResourceInput';
import { openPluginUiView } from './openPluginUiView';

export interface PluginFilePreviewRequest {
  filePath: string;
  sessionId?: string | null;
  workingDir?: string | null;
  origin: SessionFileOrigin;
  /** Must be positively confirmed local (`ChatSessionFileContextValue.localConfirmed === true`). */
  localConfirmed?: boolean;
  /**
   * Whether `sessionId`'s own right-sidebar bucket is reachable from this view
   * (`useSidebarPanelReachable(sessionId)`). Defaults to `true` when omitted so
   * direct callers with a reachable task session remain concise; embedded worker
   * streams pass `false` so task-scoped `fileOpener.view` falls back to native preview.
   */
  taskSidebarReachable?: boolean;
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

function canUseTaskSidebar(request: Pick<PluginFilePreviewRequest, 'sessionId' | 'taskSidebarReachable'>): boolean {
  return Boolean(request.sessionId) && request.taskSidebarReachable !== false;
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
  const hasTaskSidebar = canUseTaskSidebar(request);
  const results: PluginFilePreviewCandidate[] = [];
  for (const ghost of ghosts) {
    if (!ghost.enabled || ghost.approval.state !== 'approved') continue;
    if (ghost.manifest.node === undefined) continue;
    const viewId = ghost.approvedFileOpenerView;
    if (typeof viewId !== 'string' || viewId.length === 0 || ghost.manifest.fileOpener?.view !== viewId) continue;
    const approvedExts = ghost.approvedFileOpenerExtensions ?? [];
    if (!ghostFileOpenerMatches({ extensions: approvedExts }, request.filePath)) continue;
    const view = getApprovedGhostHostUi(ghost)?.views?.find((v) => v.id === viewId);
    if (!view) continue;
    const scope = view.scope === 'task' ? 'task' : 'global';
    if (scope === 'task' && !hasTaskSidebar) continue;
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
  if (ghost.approvedFileOpenerView !== expected.viewId || ghost.manifest.fileOpener?.view !== expected.viewId) return false;
  const approvedExts = ghost.approvedFileOpenerExtensions ?? [];
  if (!ghostFileOpenerMatches({ extensions: approvedExts }, resolvedFilePath)) return false;
  const view = getApprovedGhostHostUi(ghost)?.views?.find((v) => v.id === expected.viewId);
  if (!view) return false;
  const scope = view.scope === 'task' ? 'task' : 'global';
  if (scope !== expected.scope) return false;
  if (scope === 'task' && !hasSessionId) return false;
  return true;
}

async function revalidatePluginFilePreviewDetailed(params: {
  instanceId: string;
  resourceViewId: string;
  scope: 'global' | 'task';
  sessionId?: string | null;
  fileOpenerAuth: RsbPluginFileOpenerAuth;
  resourceInput?: Record<string, unknown>;
  workingDir?: string | null;
}): Promise<{ input: AuthorizedPluginFilePreviewInput; prefRevision?: number } | null> {
  const {
    instanceId,
    resourceViewId,
    scope,
    sessionId,
    fileOpenerAuth,
    resourceInput,
    workingDir,
  } = params;
  if (!fileOpenerAuth.filePath || !resourceViewId) return null;
  if (scope === 'task' && (!sessionId || isSessionRegisteredRemote(sessionId))) return null;
  const effectiveWorkingDir = fileOpenerAuth.workingDir ?? workingDir ?? null;
  // Reject mismatched parallel input immediately before invoking Main/Host.
  if (!matchesAuthorizedPluginFilePreviewInput(resourceInput, fileOpenerAuth.filePath, effectiveWorkingDir)) {
    return null;
  }
  if (!dataOwnerGenerationModule.isDataOwnerPushStampCurrent(fileOpenerAuth.ownerStamp)) {
    return null;
  }
  const ownerAtStart = dataOwnerGenerationModule.getDataOwnerGeneration();
  const hasSessionId = scope === 'task';
  const resolved = await resolveFileOpenerPreviewInMain(fileOpenerAuth.filePath, hasSessionId);
  if (!resolved || resolved.filePath !== fileOpenerAuth.filePath) return null;
  if (!dataOwnerGenerationModule.isDataOwnerGenerationCurrent(ownerAtStart)) return null;
  if (!dataOwnerGenerationModule.isDataOwnerPushStampCurrent(resolved.ownerStamp)) return null;
  if (
    resolved.ownerStamp.dataOwnerId !== fileOpenerAuth.ownerStamp.dataOwnerId ||
    resolved.ownerStamp.ownerGeneration !== fileOpenerAuth.ownerStamp.ownerGeneration
  ) {
    return null;
  }
  if (
    fileOpenerAuth.prefRevision !== undefined &&
    resolved.prefRevision !== undefined &&
    resolved.prefRevision < fileOpenerAuth.prefRevision
  ) {
    return null;
  }
  if (scope === 'task' && isSessionRegisteredRemote(sessionId)) return null;
  const matched = resolved.candidates.find(
    (candidate) =>
      candidate.instanceId === instanceId &&
      candidate.viewId === resourceViewId &&
      candidate.scope === scope &&
      candidate.approvalToken === fileOpenerAuth.approvalToken,
  );
  if (!matched) return null;
  const liveGhost = safeReadInstalledGhosts().find(
    (ghost) => installedGhostStoragePart(ghost) === instanceId,
  );
  if (!isLiveCandidateStillAuthorized(liveGhost, matched, resolved.filePath, hasSessionId)) {
    return null;
  }
  if (!matchesAuthorizedPluginFilePreviewInput(resourceInput, resolved.filePath, effectiveWorkingDir)) {
    return null;
  }
  return {
    input: buildAuthorizedPluginFilePreviewInput(resolved.filePath, effectiveWorkingDir),
    ...(resolved.prefRevision !== undefined ? { prefRevision: resolved.prefRevision } : {}),
  };
}

/**
 * Revalidate a queued/routed `fileOpener.view` sidebar command immediately before
 * delivery in the receiving renderer host (detached sidebar replay boundary).
 * Re-runs Main/Host path + `fileOpener` toggle + owner + approval checks, rejects any
 * `resourceInput` whose path diverges from the revalidated `filePath`, and returns a
 * freshly rebuilt `{ path, filePath }` derived solely from the revalidated path.
 */
export async function revalidateQueuedPluginFilePreviewCommand(params: {
  instanceId: string;
  resourceViewId: string;
  scope: 'global' | 'task';
  sessionId?: string | null;
  fileOpenerAuth: RsbPluginFileOpenerAuth;
  resourceInput?: Record<string, unknown>;
  workingDir?: string | null;
}): Promise<AuthorizedPluginFilePreviewInput | null> {
  const result = await revalidatePluginFilePreviewDetailed(params);
  return result?.input ?? null;
}

const poppedOutPreviewGen = new Map<string, number>();

/**
 * Revalidate and apply a cross-window `fileOpener.view` preview payload delivered to an
 * already-popped-out sidebar tab window (`SidebarTabWindowLayout`). Re-checks Main/Host
 * authorization, rejects mismatched paths, rebuilds the delivered input strictly from the
 * revalidated `filePath`, clears stale ephemeral input on failure, and drops superseded
 * completions for the same tab.
 */
export async function applyPoppedOutPluginFilePreview(params: {
  tabId: string;
  sessionId: string | null;
  payload: SidebarTabPluginFilePreviewPayload;
  isCancelled?: () => boolean;
}): Promise<boolean> {
  const { tabId, sessionId, payload, isCancelled } = params;
  if (payload.scope === 'task' ? !sessionId : sessionId !== null) return false;
  const ephemeralKey =
    payload.scope === 'task'
      ? taskPluginResourceKey(sessionId!, payload.instanceId, payload.resourceViewId)
      : globalPluginResourceKey(payload.instanceId, payload.resourceViewId);
  const gen = (poppedOutPreviewGen.get(tabId) ?? 0) + 1;
  poppedOutPreviewGen.set(tabId, gen);
  const revalidated = await revalidatePluginFilePreviewDetailed({
    instanceId: payload.instanceId,
    resourceViewId: payload.resourceViewId,
    scope: payload.scope,
    sessionId,
    fileOpenerAuth: payload.fileOpenerAuth,
    resourceInput: payload.resourceInput,
    workingDir: payload.fileOpenerAuth.workingDir,
  });
  if (isCancelled?.() || poppedOutPreviewGen.get(tabId) !== gen) {
    return false;
  }
  if (!revalidated) {
    clearEphemeralPluginResourceInput(ephemeralKey);
    return false;
  }
  setEphemeralPluginResourceInput(
    ephemeralKey,
    payload.instanceId,
    revalidated.input,
    payload.fileOpenerAuth.approvalToken,
    {
      ...payload.fileOpenerAuth,
      ...(revalidated.prefRevision !== undefined ? { prefRevision: revalidated.prefRevision } : {}),
    },
  );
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
  const hasTaskSidebar = canUseTaskSidebar(request);
  const resolved = await resolveFileOpenerPreviewInMain(request.filePath, hasTaskSidebar);
  if (!resolved || !resolved.filePath || resolved.candidates.length === 0) return false;

  const isStillCurrent = (): boolean =>
    !options?.isCancelled?.() &&
    !isSessionRegisteredRemote(request.sessionId) &&
    dataOwnerGenerationModule.isDataOwnerGenerationCurrent(ownerAtStart) &&
    dataOwnerGenerationModule.isDataOwnerPushStampCurrent(resolved.ownerStamp);

  if (!isStillCurrent()) return false;

  const workingDir = request.workingDir || '';
  const input = buildAuthorizedPluginFilePreviewInput(resolved.filePath, workingDir);

  for (const candidate of resolved.candidates) {
    if (!isStillCurrent()) return false;
    const liveGhost = safeReadInstalledGhosts().find(
      (ghost) => installedGhostStoragePart(ghost) === candidate.instanceId,
    );
    if (!isLiveCandidateStillAuthorized(liveGhost, candidate, resolved.filePath, hasTaskSidebar)) {
      continue;
    }
    const fileOpenerAuth: RsbPluginFileOpenerAuth = {
      filePath: resolved.filePath,
      ...(workingDir ? { workingDir } : {}),
      ownerStamp: resolved.ownerStamp,
      approvalToken: candidate.approvalToken,
      ...(resolved.prefRevision !== undefined ? { prefRevision: resolved.prefRevision } : {}),
    };
    const candidateSessionId = candidate.scope === 'task' ? (request.sessionId ?? null) : null;
    try {
      await openPluginUiView(
        candidate.instanceId,
        candidate.viewId,
        candidateSessionId,
        input,
        workingDir || undefined,
        {
          fileOpenerAuth,
          isCancelled: () => !isStillCurrent(),
          revalidateFileOpener: async () => {
            if (!isStillCurrent()) return false;
            const rechecked = await revalidateQueuedPluginFilePreviewCommand({
              instanceId: candidate.instanceId,
              resourceViewId: candidate.viewId,
              scope: candidate.scope,
              sessionId: candidateSessionId,
              fileOpenerAuth,
              resourceInput: input,
              workingDir: workingDir || null,
            });
            return rechecked !== null && isStillCurrent();
          },
        },
      );
      if (!isStillCurrent()) return false;
      return true;
    } catch {
      if (!isStillCurrent()) return false;
      // Try next candidate or fall back to Cindy's native file preview modal.
    }
  }
  return false;
}
