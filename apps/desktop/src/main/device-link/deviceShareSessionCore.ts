import { randomUUID } from 'node:crypto';
import type { CreateSessionOptions, InteractionRequest, Session } from '@cindy/maker-core';
import { readDeviceShareBinding } from './deviceShareBindingCore.js';
import { attachDeviceShareTools, createDeviceShareTunnel } from '../remote-agent/host/deviceShareTunnelCore.js';

type Permission = Extract<InteractionRequest, { kind: 'permission' }>;
export interface DeviceShareSessionPorts {
  profile: string;
  getSession(id: string): Session | undefined;
  invoke(shareId: string, request: unknown): Promise<unknown>;
  confirm(session: Session, request: Permission, signal: AbortSignal): Promise<boolean>;
}

export function createDeviceShareSessionPorts(ports: Omit<DeviceShareSessionPorts, 'confirm'> & {
  current(): boolean;
  request(session: Session, request: Permission, signal: AbortSignal, isCurrent: () => boolean): ReturnType<Session['runHostInteraction']>;
}): DeviceShareSessionPorts {
  return {
    profile: ports.profile,
    getSession: ports.getSession,
    async invoke(shareId, request) {
      if (!ports.current()) throw new Error('DEVICE_SHARE_UNAVAILABLE');
      const result = await ports.invoke(shareId, request);
      if (!ports.current()) throw new Error('DEVICE_SHARE_UNAVAILABLE');
      return result;
    },
    async confirm(session, request, signal) {
      const isCurrent = () => !signal.aborted && ports.current() && ports.getSession(session.id) === session;
      if (!isCurrent()) return false;
      const result = await session.runHostInteraction(request, () => ports.request(session, request, signal, isCurrent));
      return isCurrent() && result.kind === 'permission' && result.behavior === 'allow';
    },
  };
}

const leases = new WeakMap<object, AbortController>();
export function closeDeviceShareSession(options: object) {
  leases.get(options)?.abort();
  leases.delete(options);
}

export async function prepareDeviceShareSession(id: string, options: CreateSessionOptions, ports: DeviceShareSessionPorts) {
  const binding = readDeviceShareBinding(ports.profile, id, options.workingDir);
  if (!binding) return;
  if (options.agentDeviceId || options.remoteHostId || options.botRuntimeProfile || options.agentKind === 'acp' ||
    options.reviewMode || options.readOnlyTools || options.imProjectQuery || options.deviceHosted || leases.has(options))
    throw new Error('DEVICE_SHARE_CONFLICTING_EXECUTOR');
  const controller = new AbortController();
  const { signal } = controller;
  leases.set(options, controller);
  try {
    const tunnel = await createDeviceShareTunnel({
      binding, agentKind: options.agentKind, signal,
      async invoke(shareId, request) {
        if (shareId !== binding.shareId || signal.aborted && (request as { op?: string })?.op !== 'cancel')
          throw new Error('DEVICE_SHARE_CLOSED');
        return ports.invoke(shareId, request);
      },
      currentMode() {
        const session = ports.getSession(id);
        const mode = session?.stablePermissionModeState;
        const plan = session?.stablePlanModeState;
        return mode && plan && !plan.enabled ? mode.mode ?? undefined : undefined;
      },
      async authorize(action) {
        const session = ports.getSession(id);
        if (!session || signal.aborted || session.getStatus() !== 'active') return false;
        const mode = session.stablePermissionModeState;
        const plan = session.stablePlanModeState;
        if (!mode || !plan || plan.enabled) return false;
        const permissionGeneration = mode.generation;
        const planGeneration = plan.generation;
        const request: Permission = {
          kind: 'permission', requestId: randomUUID(), title: 'cindy_exec',
          description: binding.workingDir, toolName: 'mcp__cindy_exec__' + action.kind,
          input: { ...action, workingDir: binding.workingDir }, metadata: { hostOwnedConfirmation: 'task_action' },
        };
        const allowed = await ports.confirm(session, request, signal);
        return allowed && !signal.aborted && ports.getSession(id) === session && session.getStatus() === 'active' &&
          session.stablePermissionModeState?.generation === permissionGeneration && session.stablePlanModeState?.generation === planGeneration;
      },
    });
    signal.throwIfAborted();
    options.extraDirs = [];
    options.writableDirs = [];
    attachDeviceShareTools(options, tunnel);
  } catch (error) {
    closeDeviceShareSession(options);
    throw error;
  }
}
