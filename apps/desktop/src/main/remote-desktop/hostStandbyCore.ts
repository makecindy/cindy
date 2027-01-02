import type { ActiveRemoteDesktopSummary } from '../../../../remote-daemon/src/protocol.js';
import {
  matchesHostIpcOwnerStamp, REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';

export const HOST_STANDBY_NOTES = Object.freeze([
  'After the switch Host runs the remote desktop service. The window only shows what Host reports and forwards permission checks and stop requests.',
]);

export interface StandbyServiceView {
  readonly isConnected: boolean;
  readonly isDesktopStandby: boolean;
  readonly currentRemoteDesktop: ActiveRemoteDesktopSummary | null;
  desktopPermissions(): Promise<{ capture: boolean; control: boolean; macSupervisor?: boolean }>;
  stopRemoteDesktopLease(lease: string): Promise<unknown>;
}

export interface HostStandbyPorts {
  invoke(action: 'permissions' | 'stop'): Promise<unknown>;
  owner(): HostIpcOwnerStamp | null;
  changed(): void;
  permissionsNeeded(): void;
  turnOff(): Promise<unknown>;
}

type HostState = { attached: boolean; active: ActiveRemoteDesktopSummary | null; permissionsNeeded: boolean; stopRequested: boolean };

function readState(payload: unknown): HostState {
  const value = (payload && typeof payload === 'object' ? payload : {}) as Partial<HostState>;
  const active = value.active;
  return {
    attached: value.attached === true,
    active: value.attached === true && active && typeof active.lease === 'string' && typeof active.peer === 'string' ? active : null,
    permissionsNeeded: value.permissionsNeeded === true,
    stopRequested: value.stopRequested === true,
  };
}

export function createHostStandbyView(ports: HostStandbyPorts) {
  let received: { state: HostState; stamp: unknown } | null = null;
  let turningOff = false;
  const current = () => {
    const owner = received && ports.owner();
    return owner && matchesHostIpcOwnerStamp(received!.stamp, owner) ? received!.state : null;
  };
  const service: StandbyServiceView = {
    get isConnected() { return current()?.attached === true; },
    get isDesktopStandby() { return current()?.attached === true; },
    get currentRemoteDesktop() { return current()?.active ?? null; },
    async desktopPermissions() {
      const access = await ports.invoke('permissions') as Partial<Awaited<ReturnType<StandbyServiceView['desktopPermissions']>>> | null;
      if (!access) throw new Error('REMOTE_DAEMON_NOT_CONNECTED');
      return {
        capture: access.capture === true, control: access.control === true,
        ...(access.macSupervisor === true ? { macSupervisor: true } : {}),
      };
    },
    stopRemoteDesktopLease: () => ports.invoke('stop'),
  };
  return {
    service,
    receive(channel: string, payload: unknown, stamp: unknown): boolean {
      if (channel !== REMOTE_DESKTOP_SERVICE_CHANGED_CHANNEL) return false;
      received = { state: readState(payload), stamp };
      const state = current();
      ports.changed();
      if (state?.permissionsNeeded) ports.permissionsNeeded();
      if (state?.stopRequested && !turningOff) {
        turningOff = true;
        void ports.turnOff().catch(() => {}).finally(() => { turningOff = false; });
      }
      return true;
    },
    disconnected(): void {
      received = null;
      ports.changed();
    },
  };
}
