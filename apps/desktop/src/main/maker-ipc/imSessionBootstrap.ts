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
import {
  recordImStartupFailure,
  recordImStartupSuccess,
  runWithImStartupDiagnostics,
} from './imStartupDiagnostics.js';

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

export function startImSessionFromHolder(
  holder: ImSessionBootstrap | null,
  options: CreateOpts,
  signal?: AbortSignal,
  assertOwner?: () => void,
): CreateResult {
  if (!holder) {
    const error = new Error('IM session startup is not initialized');
    recordImStartupFailure(options.id, 'im.bootstrap.init', error, { reason: 'PRECONDITION_FAILED' });
    throw error;
  }
  recordImStartupSuccess(options.id, 'im.bootstrap.init');
  return holder(options, signal, assertOwner);
}

export function createImSessionBootstrap(deps: {
  getLiveSession(sessionId: string): LiveSession | undefined;
  wireLiveSession(session: LiveSession): void;
  bootstrap: ScheduledSessionBootstrap;
}): ImSessionBootstrap {
  return async (createOpts, signal, assertOwner = captureImSessionOwnerGuard()) => {
    try {
      signal?.throwIfAborted();
      assertOwner();
      recordImStartupSuccess(createOpts.id, 'im.bootstrap.guard');
    } catch (error) {
      recordImStartupFailure(createOpts.id, 'im.bootstrap.guard', error, { signal });
      throw error;
    }
    if (createOpts.id) {
      let existing: LiveSession | undefined;
      try {
        existing = deps.getLiveSession(createOpts.id);
      } catch (error) {
        recordImStartupFailure(createOpts.id, 'im.bootstrap.active-reuse', error, { signal });
        throw error;
      }
      if (existing && existing.getStatus() === 'active' && !existing.hasStartedClosing()) {
        try {
          deps.wireLiveSession(existing);
          recordImStartupSuccess(createOpts.id, 'im.bootstrap.active-reuse');
          return existing;
        } catch (error) {
          recordImStartupFailure(createOpts.id, 'im.bootstrap.active-reuse', error, { signal });
          throw error;
        }
      }
    }
    try {
      return await runWithImStartupDiagnostics(
        createOpts.id,
        () => deps.bootstrap(createOpts, signal, assertOwner),
      );
    } catch (error) {
      recordImStartupFailure(createOpts.id, 'im.bootstrap.scheduled', error, { signal });
      throw error;
    }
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
