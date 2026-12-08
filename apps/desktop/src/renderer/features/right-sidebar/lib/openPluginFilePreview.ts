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
  localConfirmed?: boolean;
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
}): Promise<{
  input: AuthorizedPluginFilePreviewInput;
  prefRevision?: number;
  prefEpoch?: string;
} | null> {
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
  const sameEpoch =
    fileOpenerAuth.prefEpoch === undefined ||
    resolved.prefEpoch === undefined ||
    fileOpenerAuth.prefEpoch === resolved.prefEpoch;
  if (
    sameEpoch &&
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
    ...(resolved.prefEpoch !== undefined ? { prefEpoch: resolved.prefEpoch } : {}),
  };
}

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
const pendingHydrationCancels = new Map<string, () => void>();

function waitForDataOwnerHydrationForPreview(
  tabId: string,
  ownerStamp: RsbPluginFileOpenerAuth['ownerStamp'],
  shouldStop: () => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (
    dataOwnerGenerationModule.isDataOwnerGenerationHydrated() ||
    dataOwnerGenerationModule.isDataOwnerPushStampCurrent(ownerStamp)
  ) {
    return Promise.resolve(true);
  }
  if (shouldStop() || signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      if (pendingHydrationCancels.get(tabId) === cancel) {
        pendingHydrationCancels.delete(tabId);
      }
      resolve(ready);
    };
    const cancel = () => finish(false);
    const onAbort = () => finish(false);
    const unsubscribe = dataOwnerGenerationModule.subscribeDataOwnerGeneration(() => {
      if (shouldStop() || signal?.aborted) {
        finish(false);
        return;
      }
      if (
        dataOwnerGenerationModule.isDataOwnerGenerationHydrated() ||
        dataOwnerGenerationModule.isDataOwnerPushStampCurrent(ownerStamp)
      ) {
        finish(true);
      }
    });
    pendingHydrationCancels.set(tabId, cancel);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (shouldStop() || signal?.aborted) {
      finish(false);
    } else if (
      dataOwnerGenerationModule.isDataOwnerGenerationHydrated() ||
      dataOwnerGenerationModule.isDataOwnerPushStampCurrent(ownerStamp)
    ) {
      finish(true);
    }
  });
}

export async function applyPoppedOutPluginFilePreview(params: {
  tabId: string;
  sessionId: string | null;
  payload: SidebarTabPluginFilePreviewPayload;
  isCancelled?: () => boolean;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { tabId, sessionId, payload, isCancelled, signal } = params;
  if (payload.scope === 'task' ? !sessionId : sessionId !== null) return false;
  const ephemeralKey =
    payload.scope === 'task'
      ? taskPluginResourceKey(sessionId!, payload.instanceId, payload.resourceViewId)
      : globalPluginResourceKey(payload.instanceId, payload.resourceViewId);
  pendingHydrationCancels.get(tabId)?.();
  const gen = (poppedOutPreviewGen.get(tabId) ?? 0) + 1;
  poppedOutPreviewGen.set(tabId, gen);
  if (
    !dataOwnerGenerationModule.isDataOwnerGenerationHydrated() &&
    !dataOwnerGenerationModule.isDataOwnerPushStampCurrent(payload.fileOpenerAuth.ownerStamp)
  ) {
    const ready = await waitForDataOwnerHydrationForPreview(
      tabId,
      payload.fileOpenerAuth.ownerStamp,
      () => Boolean(isCancelled?.()) || poppedOutPreviewGen.get(tabId) !== gen,
      signal,
    );
    if (!ready || isCancelled?.() || signal?.aborted || poppedOutPreviewGen.get(tabId) !== gen) {
      return false;
    }
  }
  const revalidated = await revalidatePluginFilePreviewDetailed({
    instanceId: payload.instanceId,
    resourceViewId: payload.resourceViewId,
    scope: payload.scope,
    sessionId,
    fileOpenerAuth: payload.fileOpenerAuth,
    resourceInput: payload.resourceInput,
    workingDir: payload.fileOpenerAuth.workingDir,
  });
  if (isCancelled?.() || signal?.aborted || poppedOutPreviewGen.get(tabId) !== gen) {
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
      ...(revalidated.prefEpoch !== undefined ? { prefEpoch: revalidated.prefEpoch } : {}),
    },
  );
  return true;
}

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
      ...(resolved.prefEpoch !== undefined ? { prefEpoch: resolved.prefEpoch } : {}),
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
    }
  }
  return false;
}
