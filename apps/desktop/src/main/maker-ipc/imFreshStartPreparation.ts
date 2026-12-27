import type { Maker } from '@cindy/maker-core';

import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import type { prepareSubscriptionAccountForSend as PrepareAccountForSend } from '../subscription-accounts/prepareSend.js';
import type { AccountFailoverDeps, prepareSubscriptionAccountFailover as PrepareAccountFailover } from '../subscription-accounts/failover.js';
import { traceImStartupContextStage } from './imStartupDiagnostics.js';

type CreateOpts = Parameters<Maker['createSession']>[0];
type RemoteInvoke = NonNullable<AccountFailoverDeps['invokeRemote']>;

export interface ImFreshStartPreparationDeps {
  hasLiveSession(sessionId: string): unknown;
  getSessionRowSnapshotStrict(sessionId: string): Promise<SessionRowSnapshot | null>;
  prepareUnhealthySessionForSend(sessionId: string): Promise<boolean>;
  remoteBackgroundInvoke: RemoteInvoke;
  prepareSubscriptionAccountForSend: typeof PrepareAccountForSend;
  prepareSubscriptionAccountFailover: typeof PrepareAccountFailover;
}

export async function prepareImFreshStart(
  options: CreateOpts,
  assertAccess: () => void,
  deps: ImFreshStartPreparationDeps,
): Promise<boolean> {
  if (!options.id || options.resumeSessionId || deps.hasLiveSession(options.id)) return false;
  const sessionId = options.id;
  assertAccess();
  const existing = await traceImStartupContextStage(
    'im.bootstrap.snapshot',
    () => deps.getSessionRowSnapshotStrict(sessionId),
  );
  assertAccess();
  if (existing) {
    const moved = await traceImStartupContextStage(
      'im.bootstrap.existing-recovery',
      () => deps.prepareUnhealthySessionForSend(sessionId),
    );
    if (moved) {
      const recovered = await traceImStartupContextStage(
        'im.bootstrap.snapshot',
        () => deps.getSessionRowSnapshotStrict(sessionId),
      );
      assertAccess();
      if (!recovered) throw new Error('The task route changed');
      options.providerId = recovered.providerId;
    }
    return moved;
  }
  return await traceImStartupContextStage('im.bootstrap.account-precheck', async () => {
    const row = {
      status: 'active',
      title: null,
      userSendAt: null,
      workingDir: options.workingDir ?? null,
      workspaceKind: null,
      providerId: options.providerId ?? null,
      agentKind: options.agentKind,
      model: options.model,
      sdkSessionId: null,
      agentDeviceId: options.agentDeviceId,
      remoteHostId: options.remoteHostId,
    };
    const accountDeps = {
      readSession: async () => row,
      isRunning: () => false,
      invokeRemote: deps.remoteBackgroundInvoke,
      rebuild: async (_id: string, assertCurrent: () => void) => {
        assertAccess();
        assertCurrent();
      },
      moveRoute: async (_id: string, providerId: string, assertCurrent: () => void) => {
        assertAccess();
        assertCurrent();
        row.providerId = providerId;
        options.providerId = providerId;
      },
    };
    return await deps.prepareSubscriptionAccountForSend(sessionId, accountDeps)
      || await deps.prepareSubscriptionAccountFailover(sessionId, accountDeps);
  });
}
