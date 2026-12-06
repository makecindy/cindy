/**
 * 「按设备查看」标签条的纯逻辑：哪些标签常驻、哪些收进「+N」，切换展示方式时
 * 停在哪台设备，以及每台设备的聚合灯语。
 */
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  isMachineSelected,
  type MachineSelection,
} from '@/features/device-link/selectedMachineStore';

import {
  aggregateSessionLamps,
  type SessionLampAggregate,
  type SessionLampContext,
} from '../lib/sessionLampAggregation';

/** 标签数（含本机）不超过这个数时全部直接显示，最多占两行。 */
export const DEVICE_CHIP_INLINE_LIMIT = 5;

/**
 * 5 台以内全部常驻；更多时常驻 4 个，其余收进「+N」。
 * 选中的设备全部留在常驻位（多选超过 4 个时常驻位随之变多），再按原顺序用未选中的
 * 设备补满——当前在看的设备始终可见，「+N」里只会是没选中的设备。
 */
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

/**
 * 切到「按设备查看」时停在哪台：当前打开的任务所在的设备；它不在可选设备里
 * （没有打开任务、任务在本机、设备已不可选）时停在本机。
 */
export function deviceViewEntrySelection(
  activeTaskDeviceId: string | null | undefined,
  selectableDeviceIds: readonly string[],
): MachineSelection {
  return activeTaskDeviceId && selectableDeviceIds.includes(activeTaskDeviceId)
    ? [activeTaskDeviceId]
    : [MACHINE_LOCAL];
}

/** 切回一个列表时回到全部设备。 */
export const DEVICE_VIEW_EXIT_SELECTION: MachineSelection = MACHINE_ALL;

/** 按设备聚合灯语；键为 MACHINE_LOCAL 或 deviceId，没有任务的设备不出现在结果里。 */
export function aggregateDeviceLamps(
  sessions: Iterable<{ id: string; deviceLinkDeviceId?: string | null }>,
  ctx: SessionLampContext,
): Map<string, SessionLampAggregate> {
  const byDevice = new Map<string, { id: string; deviceLinkDeviceId?: string | null }[]>();
  for (const session of sessions) {
    const key = session.deviceLinkDeviceId || MACHINE_LOCAL;
    const rows = byDevice.get(key);
    if (rows) rows.push(session);
    else byDevice.set(key, [session]);
  }
  const lamps = new Map<string, SessionLampAggregate>();
  for (const [key, rows] of byDevice) lamps.set(key, aggregateSessionLamps(rows, ctx));
  return lamps;
}
