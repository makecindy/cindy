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

export function createShareTaskLease(ports: ShareTaskLeasePorts) {
  const release = (sessionId: string) => ports.handoff.leave(sessionId);
  const lease = {
    async acquire(route: ShareTaskRoute, scope: ShareTaskTurnScope): Promise<boolean> {
      const { sessionId, agentDeviceId, providerId, agentKind, model } = route;
      if (!isProviderShareAgentDeviceId(agentDeviceId)) throwIpcError('INVALID_PARAMS', 'A shared provider task is required');
      if (!providerId) throwIpcError('REMOTE_AGENT_SHARE_UNAVAILABLE', 'Select a model from this shared provider again');
      const assertAccess = await ports.prepareAccess(agentDeviceId);
      const signal = scope.signal ?? new AbortController().signal;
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
    },
    async start<T>(route: ShareTaskRoute, scope: ShareTaskTurnScope, open: () => Promise<T>): Promise<T> {
      await lease.acquire(route, scope);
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
