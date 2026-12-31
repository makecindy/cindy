import type { EngineKind } from '@cindy/maker-core';

import { beginTurnChangeSet, finalizeTurnChangeSet, waitForTurnChangeSetSeal } from './store.js';

export interface TurnChangeSetDispatchSession {
  id: string;
  agentKind: EngineKind;
  workDir: string;
  remoteHostId: string | null;
}

export async function beginTurnChangeSetAtDispatch(
  session: TurnChangeSetDispatchSession,
  anchorClientId: string,
  signal?: AbortSignal,
): Promise<void> {
  await waitForTurnChangeSetSeal(session.id);
  signal?.throwIfAborted();
  await finalizeTurnChangeSet(session.id, null, 'partial');
  await waitForTurnChangeSetSeal(session.id);
  await beginTurnChangeSet({
    sessionId: session.id,
    anchorClientId,
    provider: session.agentKind,
    cwd: session.workDir,
    remote: session.remoteHostId !== null,
  }, signal);
}
