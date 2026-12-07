import { AgentStartupStoppedError, type Maker } from '@cindy/maker-core';

import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';

type CreateOpts = Parameters<Maker['createSession']>[0];
type CreateResult = ReturnType<Maker['createSession']>;

export type ScheduledSessionStarter = (
  options: CreateOpts,
  assertAccess: () => void,
) => Promise<{ session: Awaited<CreateResult> }>;

export type ScheduledSessionBootstrap = (
  options: CreateOpts,
  signal?: AbortSignal,
  assertOwner?: () => void,
) => CreateResult;

export function captureScheduledOwnerGuard(): () => void {
  const ownerScope = captureDataOwnerBroadcastScope();
  return () => {
    if (!isDataOwnerBroadcastScopeCurrent(ownerScope)) {
      throw new Error('Scheduled session owner changed');
    }
  };
}

export function createScheduledSessionBootstrap(
  bootstrapSession: ScheduledSessionStarter,
  prepareFreshAccount?: (options: CreateOpts, assertCurrent: () => void) => Promise<boolean>,
): ScheduledSessionBootstrap {
  return async (createOpts, signal, assertOwner = captureScheduledOwnerGuard()) => {
    const assertCurrent = () => {
      signal?.throwIfAborted();
      assertOwner();
    };
    assertCurrent();
    const prepared: CreateOpts = { ...createOpts,
      preserveStartupStoppedError: !!prepareFreshAccount && !createOpts.resumeSessionId };
    await prepareFreshAccount?.(prepared, assertCurrent);
    assertCurrent();
    let result: Awaited<ReturnType<ScheduledSessionStarter>>;
    try {
      result = await bootstrapSession(prepared, assertCurrent);
    } catch (error) {
      if (!(error instanceof AgentStartupStoppedError) || !prepareFreshAccount) throw error;
      assertCurrent();
      if (!await prepareFreshAccount(prepared, assertCurrent)) throw error.cause;
      assertCurrent();
      try {
        result = await bootstrapSession(prepared, assertCurrent);
      } catch (retryError) {
        throw retryError instanceof AgentStartupStoppedError ? retryError.cause : retryError;
      }
    }
    const { session } = result;
    createOpts.agentDeviceId = prepared.agentDeviceId;
    createOpts.providerId = prepared.providerId;
    return session;
  };
}
