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
 * 5 台以内全部常驻；更多时常驻前 4 台，其余收进「+N」。
 * 选中的设备若落在「+N」里，顶到最后一个常驻位——当前在看的设备始终可见。
 */
export function splitDeviceChips<T extends { id: string }>(
  chips: readonly T[],
  selection: MachineSelection,
): { inline: T[]; overflow: T[] } {
  if (chips.length <= DEVICE_CHIP_INLINE_LIMIT) return { inline: [...chips], overflow: [] };
  const head = chips.slice(0, DEVICE_CHIP_INLINE_LIMIT - 1);
  const tail = chips.slice(DEVICE_CHIP_INLINE_LIMIT - 1);
  const promoted = tail.find((chip) => isMachineSelected(selection, chip.id));
  if (!promoted) return { inline: head, overflow: tail };
  const inline = [...head.slice(0, -1), promoted];
  return { inline, overflow: chips.filter((chip) => !inline.includes(chip)) };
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
