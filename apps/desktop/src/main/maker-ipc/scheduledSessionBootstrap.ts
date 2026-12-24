import { AgentStartupStoppedError, type Maker } from '@cindy/maker-core';

import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import { traceImStartupContextStage } from './imStartupDiagnostics.js';

type CreateOpts = Parameters<Maker['createSession']>[0];
type CreateResult = ReturnType<Maker['createSession']>;

export type ScheduledSessionStarter = (
  options: CreateOpts,
  assertAccess: () => void,
  inheritDesktopPrompt?: boolean,
) => Promise<{ session: Awaited<CreateResult> }>;

export type ScheduledSessionBootstrap = (
  options: CreateOpts,
  signal?: AbortSignal,
  assertOwner?: () => void,
  inheritDesktopPrompt?: boolean,
) => CreateResult;

export class ScheduledOwnerChangedError extends Error {
  constructor() {
    super('Scheduled session owner changed');
  }
}

export function captureScheduledOwnerGuard(): () => void {
  const ownerScope = captureDataOwnerBroadcastScope();
  return () => {
    if (!isDataOwnerBroadcastScopeCurrent(ownerScope)) {
      throw new ScheduledOwnerChangedError();
    }
  };
}

export function createScheduledSessionBootstrap(
  bootstrapSession: ScheduledSessionStarter,
  prepareFreshAccount?: (options: CreateOpts, assertCurrent: () => void) => Promise<boolean>,
): ScheduledSessionBootstrap {
  return async (createOpts, signal, assertOwner = captureScheduledOwnerGuard(), inheritDesktopPrompt) => {
    const assertCurrent = () => {
      signal?.throwIfAborted();
      assertOwner();
    };
    assertCurrent();
    const prepared: CreateOpts = { ...createOpts,
      preserveStartupStoppedError: !!prepareFreshAccount && !createOpts.resumeSessionId };
    await traceImStartupContextStage(
      'im.bootstrap.prepare',
      () => prepareFreshAccount?.(prepared, assertCurrent),
      signal,
    );
    assertCurrent();
    const start = () => inheritDesktopPrompt
      ? bootstrapSession(prepared, assertCurrent, true)
      : bootstrapSession(prepared, assertCurrent);
    let result: Awaited<ReturnType<ScheduledSessionStarter>>;
    try {
      result = await traceImStartupContextStage('im.bootstrap.start-session', start, signal);
    } catch (error) {
      if (!(error instanceof AgentStartupStoppedError) || !prepareFreshAccount) throw error;
      assertCurrent();
      if (!await traceImStartupContextStage(
        'im.bootstrap.prepare-retry',
        () => prepareFreshAccount(prepared, assertCurrent),
        signal,
      )) throw error.cause;
      assertCurrent();
      if (inheritDesktopPrompt) prepared.userPrompt = createOpts.userPrompt;
      try {
        result = await traceImStartupContextStage('im.bootstrap.start-session-retry', start, signal);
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
