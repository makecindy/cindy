import { AgentStartupResourcesReleasedError } from '@cindy/maker-core';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { providerGroupMemberKey, type ProviderGroupMember } from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupShareHandoff } from './wave4/providerGroup/shareHandoffCore.js';

export interface ShareTaskRoute {
  readonly sessionId: string;
  readonly agentDeviceId: string;
  readonly providerId: string | null | undefined;
  readonly agentKind: string;
  readonly model: string | null | undefined;
}

export interface ShareTaskSessionChange {
  readonly type?: string;
  readonly action?: string;
  readonly sessionId?: unknown;
  readonly patch?: { readonly status?: unknown; readonly agentDeviceId?: unknown };
}

export interface ShareTaskTurnScope {
  readonly signal?: AbortSignal;
  check(): void;
}

export interface ShareTaskLeasePorts {
  readonly handoff: Pick<ProviderGroupShareHandoff, 'admit' | 'handoff' | 'leave'>;
  prepareAccess(agentDeviceId: string): Promise<() => void>;
}

function shareMember(agentDeviceId: string, providerId: string): ProviderGroupMember {
  return {
    key: providerGroupMemberKey(agentDeviceId, providerId),
    kind: 'share', agentDeviceId, providerId, limit: 100, weight: 1, paused: false,
  };
}

export function sessionLeavingShare(event: ShareTaskSessionChange): string | null {
  if (event.type !== 'session_changed' || typeof event.sessionId !== 'string') return null;
  const { status, agentDeviceId } = event.patch ?? {};
  const ended = event.action === 'delete' || status === 'archived' || status === 'deleted';
  const moved = agentDeviceId === null || (typeof agentDeviceId === 'string' && !isProviderShareAgentDeviceId(agentDeviceId));
  return ended || moved ? event.sessionId : null;
}

function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export function createShareTaskLease(ports: ShareTaskLeasePorts) {
  const settling = new Map<string, Promise<void>>();
  const release = (sessionId: string) => ports.handoff.leave(sessionId);

  async function take(route: ShareTaskRoute, scope: ShareTaskTurnScope, signal: AbortSignal): Promise<boolean> {
    const { sessionId, agentDeviceId, providerId, agentKind, model } = route;
    if (!isProviderShareAgentDeviceId(agentDeviceId)) throwIpcError('INVALID_PARAMS', 'A shared provider task is required');
    if (!providerId) throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'Select a model from this shared provider again');
    await settling.get(sessionId);
    const assertAccess = await ports.prepareAccess(agentDeviceId);
    const check = () => {
      signal.throwIfAborted();
      scope.check();
      assertAccess();
    };
    check();
    const admission = ports.handoff.admit(
      { kind: 'member', member: shareMember(agentDeviceId, providerId), label: '', resolved: [] },
      { sessionId, agentKind, model, exclude: new Set(), controller: null },
    );
    if (admission.kind !== 'share') {
      throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'The shared computer cannot run this task right now');
    }
    return ports.handoff.handoff(sessionId, admission, check, signal);
  }

  function settle(sessionId: string, abandoned: Promise<boolean>) {
    const settled: Promise<void> = abandoned.then(taken => { if (taken) release(sessionId); }, () => undefined)
      .finally(() => { if (settling.get(sessionId) === settled) settling.delete(sessionId); });
    settling.set(sessionId, settled);
  }

  const lease = {
    async acquire(route: ShareTaskRoute, scope: ShareTaskTurnScope): Promise<boolean> {
      const signal = scope.signal ?? new AbortController().signal;
      signal.throwIfAborted();
      const taking = take(route, scope, signal);
      try {
        return await untilStopped(taking, signal);
      } catch (error) {
        if (signal.aborted) settle(route.sessionId, taking);
        throw error;
      }
    },
    async start<T>(route: ShareTaskRoute, scope: ShareTaskTurnScope, open: () => Promise<T>): Promise<T> {
      try {
        await lease.acquire(route, scope);
      } catch (error) {
        throw scope.signal?.aborted ? new AgentStartupResourcesReleasedError(scope.signal.reason) : error;
      }
      try {
        return await open();
      } catch (error) {
        release(route.sessionId);
        throw error;
      }
    },
    release,
  };
  return lease;
}

export type ShareTaskLease = ReturnType<typeof createShareTaskLease>;
