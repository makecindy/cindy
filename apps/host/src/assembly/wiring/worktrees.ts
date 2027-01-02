import fs from 'node:fs';
import path from 'node:path';
import { wireDeviceFileSource } from '../device-file-browser.js';
import { wireGitReviewSource } from '../device-git-review.js';
import { onAppSessionStable, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import type { createOwnerBoundaryStop } from '../../agent/owner-boundary.ts';
import type { createHostWriteAdmission, createProfileHoldNotifier } from '../../agent/profile-hold.js';
import type { HostWorktreeLifecycle } from '../../agent/worktree-lifecycle.ts';
import type { createPlatformClientBridge } from '../../platform/client-bridge.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import type { HostAssemblySources } from '../context.js';
import { wireDeviceMediaSource } from '../device-media.js';
import type { SharedWiringServices } from './services.js';

export interface WorktreesServices extends Pick<SharedWiringServices,
  'profileDir' | 'admission' | 'account' | 'agentGraph' | 'eventHub' | 'hostLog' | 'hostSsh'
  | 'inputQueue' | 'readSessionOwnerStamp' | 'serverApi' | 'sessionControlAdmission' | 'taskWriteAdmission'
> {
  readonly currentDeviceId: string | null;
  readonly getWorktreeLifecycle: () => HostWorktreeLifecycle;
  readonly hostWriteRefusal: ReturnType<typeof createHostWriteAdmission>['reason'];
  readonly ownerBoundary: ReturnType<typeof createOwnerBoundaryStop>;
  readonly platformClient: ReturnType<typeof createPlatformClientBridge> | null;
  readonly plugins: Awaited<ReturnType<typeof createHostPluginRuntime>> | null;
  readonly profileHolds: ReturnType<typeof createProfileHoldNotifier>;
  readonly profileWritableListeners: Set<() => void>;
}

function normalizeHostWorktreePath(rawPath: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(rawPath);
  } catch {
    resolved = path.resolve(rawPath);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isHostWorktreePathOverlap(worktreePath: string, candidatePath: string): boolean {
  const rel = path.relative(normalizeHostWorktreePath(worktreePath), normalizeHostWorktreePath(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isWorktreePathBusyInHost(
  ports: Pick<WorktreesServices, 'inputQueue' | 'agentGraph'>,
  sessionId: string,
  worktreePath: string,
): boolean {
  const targetSession = ports.agentGraph?.maker.getSession(sessionId);
  if (
    ports.inputQueue.isTurnRunning(sessionId)
    || ports.inputQueue.hasPendingQueuedWork(sessionId)
    || targetSession?.isTurnRunning() === true
    || targetSession?.hasPendingHostOperation?.() === true
    || (targetSession?.listBackgroundTasks?.().length ?? 0) > 0
  ) {
    return true;
  }
  const sessions = ports.agentGraph?.maker.listActiveSessions() ?? [];
  for (const session of sessions) {
    if (session.remoteHostId || session.agentDeviceId || !session.workDir) continue;
    const busy =
      session.isTurnRunning()
      || session.hasPendingHostOperation?.() === true
      || session.listBackgroundTasks().length > 0
      || ports.inputQueue.isTurnRunning(session.id)
      || ports.inputQueue.hasPendingQueuedWork(session.id);
    if (!busy) continue;
    if (isHostWorktreePathOverlap(worktreePath, session.workDir)) return true;
  }
  return false;
}

export function wireWorktrees(ports: WorktreesServices) {
  wireDeviceFileSource(ports);
  return {
    reviewStart: {
      queue: {
        withReviewTurn: (...args) => ports.inputQueue.withReviewTurn(...args),
        readAutoReviewHistory: id => ports.inputQueue.readAutoReviewHistory(id),
        drainHistories: () => ports.inputQueue.drainHistories(),
      },
      session: id => ports.agentGraph?.maker.getSession(id),
      send: (...args) => ports.inputQueue.sendPrivateReviewer(...args),
      warn: ports.hostLog.warn.bind(ports.hostLog),
      window: async (peer, request, signal) => ports.platformClient?.callReviewWindow(peer, request, signal),
    },
    github: {
      owner: ports.taskWriteAdmission.readOwnerStamp, isBoundaryPending: ports.taskWriteAdmission.isOwnerBoundaryPending,
      profileHoldGeneration: ports.taskWriteAdmission.profileHoldGeneration, held: () => !!ports.hostWriteRefusal(),
      realm: () => ports.account.realm, deviceId: () => ports.currentDeviceId ?? 'local',
      captureGitlabCredentialReader: () => ports.plugins?.captureGitlabCredentialReader() ?? null,
      serverApi: ports.serverApi, onHold: ports.profileHolds.subscribe, onOwnerStop: ports.ownerBoundary.onStop,
    },
    gitReview: wireGitReviewSource(ports),
    ...wireDeviceMediaSource(ports),
    projectImports: { onOwnerStop: ports.ownerBoundary.onStop },
    worktreeAutomationMount: {
      sessionControl: ports.sessionControlAdmission,
      heldReason: ports.hostWriteRefusal,
      holdGeneration: ports.taskWriteAdmission.profileHoldGeneration,
      readOwner: ports.readSessionOwnerStamp,
      ownerRoot: () => ownerScopedUserDataPath(),
      isTurnRunning: sessionId => ports.inputQueue.isTurnRunning(sessionId),
      getWorktree: () => ports.getWorktreeLifecycle(),
    },
    worktreeWrites: {
      ...ports.taskWriteAdmission,
      getLifecycle: () => ports.getWorktreeLifecycle(),
      hasLiveSession: sessionId => Boolean(ports.agentGraph?.maker.getSession(sessionId)),
      onProfileWritable: listener => { ports.profileWritableListeners.add(listener); onAppSessionStable(listener); },
      publishProgress: (payload, ownerStamp) =>
        ports.eventHub.publish({ type: 'plugin_push', channel: 'worktree:create-progress', payload, ownerStamp }),
      isWorktreePathBusy: (sessionId, worktreePath) => isWorktreePathBusyInHost(ports, sessionId, worktreePath),
      publishWorktreeChanged: (sessionId, ownerStamp) => {
        ports.eventHub.publish({
          type: 'plugin_push',
          channel: 'worktree:changed',
          payload: { sessionId },
          ownerStamp,
        });
      },
    },
  } satisfies Partial<HostAssemblySources>;
}
