import type { SessionDraftPorts } from '../../../desktop/src/main/localDb/sessionDraftLifecycle.js';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  createHostProvisionalSessionDiscard, type HostTaskWriteAdmissionDeps,
} from '../agent/provisional-session-commit.js';
import {
  createHostBackgroundTasksStop, createHostSessionClose, createHostTaskBusy, type HostTaskBusyPorts,
} from '../agent/session-close.js';
import {
  MAKER_SESSION_STOP_RESULT_FIELDS, makerSessionStopIpcBindings, type MakerSessionStopDeps,
} from '../ipc-bindings/maker-session-stop.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly sessionStop: MakerSessionStopDeps; }
}

interface HostStopLiveSession {
  isTurnRunning(): boolean;
  listBackgroundTasks(): readonly unknown[];
  closeIfIdle(): Promise<boolean>;
}

export interface HostSessionStopPorts {
  readonly admission: HostTaskWriteAdmissionDeps;
  readonly maker: () => {
    getSession(sessionId: string): HostStopLiveSession | null | undefined;
    listActiveSessions(): readonly { isTurnRunning(): boolean }[];
    closeSession(sessionId: string): Promise<void>;
  } | null | undefined;
  readonly queue: HostTaskBusyPorts['queue'] & {
    abortSession(sessionId: unknown, assertAuthority?: () => void): Promise<void>;
    hasRunningTurns(): boolean;
    resetAutoResumeForExplicitStop(sessionId: string): void;
    pauseGoalForExplicitStop(sessionId: string): Promise<void> | undefined;
    withTaskInputSuspended<T>(sessionIds: string[], work: () => Promise<T>, admit?: () => boolean): Promise<T | undefined>;
  };
  readonly isProvisional: (sessionId: string) => boolean;
  readonly hasPendingInteraction: (sessionId: string) => boolean;
  readonly hasBackgroundActivity: (sessionId: string) => boolean;
  readonly clearBackgroundActivity: (sessionId: string) => void;
  readonly captureInteractionCleanup: (sessionId: string) => () => void;
  readonly captureCurrent: () => () => void;
  readonly drafts: SessionDraftPorts;
  readonly forgetRuntimeIntent: (sessionId: string) => void;
}

export function createHostSessionStop(ports: HostSessionStopPorts) {
  const busy = createHostTaskBusy({
    maker: ports.maker,
    queue: ports.queue,
    isProvisional: ports.isProvisional,
    hasPendingInteraction: ports.hasPendingInteraction,
    hasBackgroundActivity: ports.hasBackgroundActivity,
  });
  const close = createHostSessionClose({
    maker: ports.maker,
    captureCurrent: ports.captureCurrent,
    isBusyForIdleClose: busy.forIdleClose,
    captureInteractionCleanup: id => {
      const owner = ports.admission.readOwnerStamp();
      const cleanup = ports.captureInteractionCleanup(id);
      return () => {
        if (ports.admission.isOwnerBoundaryPending()
          || !matchesHostIpcOwnerStamp(owner, ports.admission.readOwnerStamp())) return;
        cleanup();
      };
    },
  });
  const anySessionInTurn = (): boolean => {
    const maker = ports.maker();
    if (!maker) return true;
    return ports.queue.hasRunningTurns() || maker.listActiveSessions().some(session => session.isTurnRunning());
  };
  const ipc: MakerSessionStopDeps = {
    ...ports.admission,
    abort: (sessionId, assertAuthority) => ports.queue.abortSession(sessionId, assertAuthority),
    close,
    stopBackgroundTasks: createHostBackgroundTasksStop({
      closeSession: (id, assertAuthority) => close(id, undefined, assertAuthority),
      resetAutoResume: sessionId => ports.queue.resetAutoResumeForExplicitStop(sessionId),
      pauseGoal: sessionId => ports.queue.pauseGoalForExplicitStop(sessionId),
      clearBackgroundActivity: ports.clearBackgroundActivity,
    }),
    discardProvisional: createHostProvisionalSessionDiscard({
      ...ports.admission,
      drafts: ports.drafts,
      isBusy: busy.forDraftDiscard,
      getLiveSession: sessionId => ports.maker()?.getSession(sessionId),
      forgetRuntimeIntent: ports.forgetRuntimeIntent,
      suspendInput: (sessionId, work, admit) => ports.queue.withTaskInputSuspended([sessionId], work, admit),
    }),
    anySessionInTurn,
  };
  return { busy, close, anySessionInTurn, ipc };
}

export const makerSessionStopAssembly = {
  ports: { sessionStop: 'eager' },
  family: 'maker-session-stop',
  resultFields: MAKER_SESSION_STOP_RESULT_FIELDS,
  replyChannels: [
    'maker:abort-session', 'maker:close-session', 'maker:session-background-tasks:stop', 'maker:session:discard-provisional',
  ],
  replyScope: ctx => captureReplyIdentity(() => ctx.profileHoldGeneration()),
  bind: ctx => makerSessionStopIpcBindings(ctx.sessionStop),
} satisfies HostFamilyAssembly;
