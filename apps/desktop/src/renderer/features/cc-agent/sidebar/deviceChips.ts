import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  isMachineSelected,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';
import type { OrcaRemoteLead } from '../../../../shared/orcaRemoteWorker';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';

import {
  aggregateSessionLamps,
  type SessionLampAggregate,
  type SessionLampContext,
} from '../lib/sessionLampAggregation';

export const DEVICE_CHIP_INLINE_LIMIT = 5;

export function splitDeviceChips<T extends { id: string }>(
  chips: readonly T[],
  selection: MachineSelection,
): { inline: T[]; overflow: T[] } {
  if (chips.length <= DEVICE_CHIP_INLINE_LIMIT) return { inline: [...chips], overflow: [] };
  const slots = DEVICE_CHIP_INLINE_LIMIT - 1;
  const kept = new Set(chips.filter((chip) => isMachineSelected(selection, chip.id)));
  for (const chip of chips) {
    if (kept.size >= slots) break;
    kept.add(chip);
  }
  return {
    inline: chips.filter((chip) => kept.has(chip)),
    overflow: chips.filter((chip) => !kept.has(chip)),
  };
}

export function deviceViewEntrySelection(
  activeTaskDeviceId: string | null | undefined,
  selectableDeviceIds: readonly string[],
): MachineSelection {
  return activeTaskDeviceId && selectableDeviceIds.includes(activeTaskDeviceId)
    ? [activeTaskDeviceId]
    : [MACHINE_LOCAL];
}

export const DEVICE_VIEW_EXIT_SELECTION: MachineSelection = MACHINE_ALL;

export function aggregateDeviceLamps(
  sessions: Iterable<{
    id: string;
    deviceLinkDeviceId?: string | null;
    orcaRole?: 'lead' | 'worker' | null;
    orcaRemoteLead?: OrcaRemoteLead | null;
  }>,
  ctx: SessionLampContext,
): Map<string, SessionLampAggregate> {
  const byDevice = new Map<string, { id: string; deviceLinkDeviceId?: string | null }[]>();
  for (const session of sessions) {
    if (!isTaskListSession(session)) continue;
    const key = session.deviceLinkDeviceId || MACHINE_LOCAL;
    const rows = byDevice.get(key);
    if (rows) rows.push(session);
    else byDevice.set(key, [session]);
  }
  const lamps = new Map<string, SessionLampAggregate>();
  for (const [key, rows] of byDevice) lamps.set(key, aggregateSessionLamps(rows, ctx));
  return lamps;
}
