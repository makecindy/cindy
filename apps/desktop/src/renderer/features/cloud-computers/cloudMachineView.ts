import {
  hasActiveReconnectWindow,
  isCloudComputerTransitioning,
  isLikelyLostAuth,
  type CloudComputerMachine,
  type CloudComputerPowerAction,
} from '../../../shared/cloudComputer';

export type CloudMachineKind =
  | 'running'
  | 'offline'
  | 'stopped'
  | 'starting'
  | 'stopping'
  | 'rebooting'
  | 'preparing'
  | 'reinstalling'
  | 'reconnecting'
  | 'deleting'
  | 'unknown'
  | 'blocked'
  | 'lost'
  | 'failed';

export interface CloudMachineView {
  kind: CloudMachineKind;
  powerFailed: boolean;
  submitting: boolean;
  price: string;
  renewal: string;
  specs: readonly string[];
  system: readonly string[];
  start?: () => void;
  stop?: () => void;
  reboot?: () => void;
  reconnect?: () => void;
  manage?: () => void;
  reinstall?: () => void;
  refresh: () => void;
}

const PREPARING: ReadonlySet<string> = new Set(['awaiting_delivery', 'queued', 'creating', 'awaiting_device']);
const PENDING_KIND: Record<CloudComputerPowerAction, CloudMachineKind> = {
  start: 'starting',
  stop: 'stopping',
  reboot: 'rebooting',
};

export function hasFailedPower(
  machine: CloudComputerMachine,
  pendingAction: CloudComputerPowerAction | undefined,
): boolean {
  return machine.power?.failed === true && !pendingAction && !isCloudComputerTransitioning(machine);
}

export function cloudMachineKind(
  machine: CloudComputerMachine,
  pendingAction: CloudComputerPowerAction | undefined,
  online: boolean,
): CloudMachineKind {
  if (machine.status === 'deleting' || machine.status === 'reinstalling' || machine.status === 'blocked') {
    return machine.status;
  }
  if (PREPARING.has(machine.status)) return 'preparing';
  if (pendingAction) return PENDING_KIND[pendingAction];
  const power = machine.power?.state;
  if (power === 'starting' || power === 'stopping' || power === 'rebooting') return power;
  if (!online && hasFailedPower(machine, pendingAction)) return 'failed';
  if (power === 'stopped') return 'stopped';
  if (hasActiveReconnectWindow(machine) && !online) return 'reconnecting';
  if (isLikelyLostAuth(machine, online)) return 'lost';
  if (power === 'running') return online ? 'running' : 'offline';
  return online ? 'running' : 'unknown';
}
