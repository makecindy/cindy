import type { EngineKind } from '@cindy/maker-core';

import { beginTurnChangeSet, finalizeTurnChangeSet, waitForTurnChangeSetSeal } from './store.js';

/** The session fields the dispatch boundary reads. */
export interface TurnChangeSetDispatchSession {
  id: string;
  agentKind: EngineKind;
  workDir: string;
  remoteHostId: string | null;
}

/** Starts exact turn capture at the accepted, durable user-message boundary. */
export async function beginTurnChangeSetAtDispatch(
  session: TurnChangeSetDispatchSession,
  anchorClientId: string,
  stage: <T>(name: 'seal_wait_before' | 'finalize_previous' | 'seal_wait_after' | 'snapshot_begin', work: () => Promise<T>) => Promise<T> = (_name, work) => work(),
): Promise<void> {
  await stage('seal_wait_before', () => waitForTurnChangeSetSeal(session.id));
  await stage('finalize_previous', () => finalizeTurnChangeSet(session.id, null, 'partial'));
  await stage('seal_wait_after', () => waitForTurnChangeSetSeal(session.id));
  await stage('snapshot_begin', () => beginTurnChangeSet({
    sessionId: session.id,
    anchorClientId,
    provider: session.agentKind,
    cwd: session.workDir,
    remote: session.remoteHostId !== null,
  }));
}
