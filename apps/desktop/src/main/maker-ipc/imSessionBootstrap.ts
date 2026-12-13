import type { Maker } from '@cindy/maker-core';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';

import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import {
  captureImAccountGeneration,
  ImAccountScopeClosedError,
  isImAccountGenerationCurrent,
} from '../im/accountBoundary.js';
import {
  ProviderGroupMemberBlockedError,
  type ProviderGroupBeforeSendOptions,
  type ProviderGroupService,
} from '../provider-group/service.js';
import type { ScheduledSessionBootstrap } from './scheduledSessionBootstrap.js';

type CreateOpts = Parameters<Maker['createSession']>[0];
type CreateResult = ReturnType<Maker['createSession']>;
type LiveSession = Awaited<CreateResult>;

export type ImSessionBootstrap = (
  options: CreateOpts,
  signal?: AbortSignal,
  assertOwner?: () => void,
) => CreateResult;

export function captureImSessionOwnerGuard(): () => void {
  const accountGeneration = captureImAccountGeneration();
  const ownerScope = captureDataOwnerBroadcastScope();
  return () => {
    if (
      accountGeneration === null
      || !isImAccountGenerationCurrent(accountGeneration)
      || !isDataOwnerBroadcastScopeCurrent(ownerScope)
    ) {
      throw new ImAccountScopeClosedError();
    }
  };
}

export function createImSessionBootstrap(deps: {
  getLiveSession(sessionId: string): LiveSession | undefined;
  wireLiveSession(session: LiveSession): void;
  bootstrap: ScheduledSessionBootstrap;
}): ImSessionBootstrap {
  return async (createOpts, signal, assertOwner = captureImSessionOwnerGuard()) => {
    signal?.throwIfAborted();
    assertOwner();
    if (createOpts.id) {
      const existing = deps.getLiveSession(createOpts.id);
      if (existing && existing.getStatus() === 'active' && !existing.hasStartedClosing()) {
        deps.wireLiveSession(existing);
        return existing;
      }
    }
    return deps.bootstrap(createOpts, signal, assertOwner);
  };
}

export async function runProviderGroupBeforeSend(deps: {
  providerGroupService: Pick<ProviderGroupService, 'beforeSend'> | null;
  sessionId: string;
  signal?: AbortSignal;
  scheduled?: boolean;
  clientId?: string;
  progress?: ProviderGroupBeforeSendOptions['progress'];
  rejectProbeFailure?: boolean;
  log: { warn(message: string, context?: Record<string, unknown>): void };
}): Promise<boolean> {
  if (!deps.providerGroupService) return false;
  try {
    await deps.providerGroupService.beforeSend(deps.sessionId, {
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.scheduled ? { scheduled: true } : {}),
      ...(deps.clientId ? { clientId: deps.clientId } : {}),
      ...(deps.progress ? { progress: deps.progress } : {}),
    });
    return true;
  } catch (error) {
    deps.log.warn('provider group: pre-send check failed', {
      sessionId: deps.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    if (deps.rejectProbeFailure || deps.signal?.aborted || error instanceof ProviderGroupMemberBlockedError
      || (error instanceof Error && parseAgentErrorCode(error.message)?.code === 'MODEL_SELECTION_UNAVAILABLE')) {
      throw error;
    }
    return false;
  }
}
