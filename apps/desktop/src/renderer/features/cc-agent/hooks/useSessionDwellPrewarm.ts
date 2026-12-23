import { useEffect } from 'react';

import { makerChatStore } from '@/lib/makerChatStore';
import type { Session } from '@/lib/ccAgent.types';
import {
  AGENT_PREWARM_DWELL_DELAY_MS,
  isAgentPrewarmEligible,
} from '../../../../shared/agentPrewarmPolicy';

export interface SessionDwellPrewarmParams {
  sessionId: string | undefined;
  session: Pick<
    Session,
    | 'id'
    | 'status'
    | 'source'
    | 'workingDir'
    | 'model'
    | 'effort'
    | 'permissionMode'
    | 'remoteHostId'
    | 'agentDeviceId'
    | 'deviceLinkDeviceId'
    | 'orcaRole'
  > | null;
  remoteDeviceId: string | undefined;
  viewVisible: boolean;
  paneFocused: boolean;
  readOnly: boolean;
  cindyMakeInputLocked: boolean;
  worktreePreparing: boolean;
  awaitingCreation: boolean;
  delayMs?: number;
  prewarm?: typeof makerChatStore.prewarmSession;
}

export function isSessionDwellPrewarmEligible(params: SessionDwellPrewarmParams): boolean {
  const {
    sessionId,
    session,
    remoteDeviceId,
    viewVisible,
    paneFocused,
    readOnly,
    cindyMakeInputLocked,
    worktreePreparing,
    awaitingCreation,
  } = params;
  if (
    !sessionId ||
    !session ||
    session.id !== sessionId ||
    !viewVisible ||
    !paneFocused ||
    readOnly ||
    cindyMakeInputLocked ||
    worktreePreparing ||
    awaitingCreation ||
    !!remoteDeviceId ||
    !!session.deviceLinkDeviceId
  ) {
    return false;
  }
  return isAgentPrewarmEligible({
    status: session.status ?? null,
    source: session.source ?? null,
    workingDir: session.workingDir ?? null,
    remoteHostId: session.remoteHostId ?? null,
    agentDeviceId: session.agentDeviceId ?? null,
    orcaRole: session.orcaRole ?? null,
  });
}

export function useSessionDwellPrewarm(params: SessionDwellPrewarmParams): void {
  const eligible = isSessionDwellPrewarmEligible(params);
  const sessionId = eligible ? params.sessionId : undefined;
  const workingDir = eligible ? (params.session?.workingDir ?? undefined) : undefined;
  const model = eligible ? params.session?.model : undefined;
  const effort = eligible ? params.session?.effort : undefined;
  const permissionMode = eligible ? params.session?.permissionMode : undefined;
  const delayMs = params.delayMs ?? AGENT_PREWARM_DWELL_DELAY_MS;
  const prewarm = params.prewarm ?? makerChatStore.prewarmSession;

  useEffect(() => {
    if (
      !eligible ||
      !sessionId ||
      !workingDir ||
      model === undefined ||
      effort === undefined ||
      permissionMode === undefined
    ) {
      return;
    }

    let rafId: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearPending = () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const isDocumentVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const startTimer = () => {
      if (!isDocumentVisible()) return;
      timer = setTimeout(() => {
        timer = null;
        if (!isDocumentVisible()) return;
        prewarm(sessionId, model, effort, permissionMode, workingDir);
      }, delayMs);
    };
    const arm = () => {
      clearPending();
      if (!isDocumentVisible()) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          startTimer();
        });
      } else {
        startTimer();
      }
    };
    const handleVisibilityChange = () => {
      if (isDocumentVisible()) {
        arm();
      } else {
        clearPending();
      }
    };

    arm();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      clearPending();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [delayMs, effort, eligible, model, permissionMode, prewarm, sessionId, workingDir]);
}
