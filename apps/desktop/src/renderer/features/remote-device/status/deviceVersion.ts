import { isAtLeastVersion } from '@/features/device-link/cloudHostUpdate';
import { isNonDevAppVersion, type PeerUpdateEntry } from '@/features/remote-connection-v2/peerAppUpdate';
import type { UpdateMovingStep, UpdatePlan, UpdateRow } from '@/features/remote-connection-v2/updateAll/updatePlan';
import type { UpdateQueueTarget } from '@/features/remote-connection-v2/updateAll/updateQueueState';
import type { CloudHostUpdateStatusResult } from '../../../../shared/cloudComputer';
import { isWithinReach, type StatusDevice } from './statusModel';

export type DeviceVersionState =
  | { kind: 'available'; target: UpdateQueueTarget; note: 'scheduled' | 'password' | null }
  | { kind: 'queued'; row: UpdateRow }
  | { kind: 'moving'; step: UpdateMovingStep; to: string | null }
  | { kind: 'failed'; row: UpdateRow }
  | {
      kind:
        | 'plain'
        | 'checking'
        | 'latest'
        | 'development'
        | 'service'
        | 'unsupported'
        | 'cloud-outdated'
        | 'unknown'
        | 'later';
    };

export interface DeviceVersionSources {
  plan: UpdatePlan;
  entries: ReadonlyMap<string, PeerUpdateEntry>;
  cloud: ReadonlyMap<string, CloudHostUpdateStatusResult | null>;
}

export const rowTarget = ({ id, cloudId, from, to }: UpdateRow): UpdateQueueTarget => ({
  id,
  ...(cloudId ? { cloudId } : {}),
  from,
  to,
});

function offered(row: UpdateRow, entry: PeerUpdateEntry | undefined): DeviceVersionState {
  const scheduled = entry?.kind === 'available' && entry.idleInstall !== undefined;
  return { kind: 'available', target: rowTarget(row), note: scheduled ? 'scheduled' : null };
}

function listedState(row: UpdateRow, on: boolean, entry: PeerUpdateEntry | undefined): DeviceVersionState {
  switch (row.state.kind) {
    case 'moving':
      return { kind: 'moving', step: row.state.step, to: row.to };
    case 'failed':
      return { kind: 'failed', row };
    case 'queued':
      return { kind: 'queued', row };
    case 'waiting':
      return on ? { kind: 'queued', row } : offered(row, entry);
    case 'done':
      return { kind: 'latest' };
    default:
      return offered(row, entry);
  }
}

function peerState(entry: PeerUpdateEntry | undefined): DeviceVersionState {
  switch (entry?.kind) {
    case 'up-to-date':
      return { kind: 'latest' };
    case 'unsupported':
      return { kind: entry.policy?.runtimeKind === 'host' ? 'service' : 'unsupported' };
    case 'unavailable':
      return { kind: 'unknown' };
    default:
      return { kind: 'checking' };
  }
}

function cloudState(version: string, status: CloudHostUpdateStatusResult | null | undefined): DeviceVersionState {
  if (!status) return { kind: status === null ? 'unknown' : 'checking' };
  if (status.reason === 'host_outdated') return { kind: 'cloud-outdated' };
  if (!status.latest) return { kind: 'plain' };
  return { kind: isAtLeastVersion(version, status.latest.version) ? 'latest' : 'unknown' };
}

export function deviceVersionState(
  device: StatusDevice,
  { plan, entries, cloud }: DeviceVersionSources,
  cloudId: string | null,
): DeviceVersionState {
  const { id } = device;
  const entry = entries.get(id);
  const listed = plan.rows.find((row) => row.id === id);
  if (listed) return listedState(listed, plan.on, entry);
  const skipped = plan.skipped.find((row) => row.id === id);
  if (skipped && device.online) return offered(skipped, entry);
  if (plan.away.some((row) => row.id === id)) {
    if (device.online) return { kind: 'unknown' };
    return { kind: plan.on ? 'later' : 'plain' };
  }
  if (!device.version || !isWithinReach(device) || !device.controllable || device.legacyCloud) return { kind: 'plain' };
  if (cloudId) return cloudState(device.version, cloud.get(cloudId));
  if (device.development || !isNonDevAppVersion(device.version)) {
    return { kind: device.managedCloud ? 'plain' : 'development' };
  }
  if (device.managedCloud || device.peerRevoked || !device.peerAllows || !device.iControl) return { kind: 'plain' };
  const block = plan.blocked.find((row) => row.id === id)?.block;
  if (block === 'service' || block === 'unsupported') return { kind: block };
  if (entry?.kind === 'available') {
    return {
      kind: 'available',
      target: { id, from: entry.currentVersion, to: entry.targetVersion },
      note: block === 'password' ? 'password' : null,
    };
  }
  return peerState(entry);
}
