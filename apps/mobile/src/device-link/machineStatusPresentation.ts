import type { MachineStatus } from '@cindy/device-link';

export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const BYTES_PER_MB = 1024 ** 2;
const BYTES_PER_GB = 1024 ** 3;
const BYTES_PER_TB = 1024 ** 4;

/** High-load visual accent threshold (matches calm grayscale default below 85%). */
export const HIGH_LOAD_PERCENT_THRESHOLD = 85;
/** Disk alert threshold for list-level anomaly surfacing. */
export const HIGH_DISK_PERCENT_THRESHOLD = 90;

export function isDesktopDevicePlatform(platform: string | null | undefined): boolean {
  if (!platform) return true;
  const normalized = platform.toLowerCase();
  return normalized !== 'ios' && normalized !== 'android';
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatCompactDecimal(value: number): string {
  if (value >= 100) return String(Math.round(value));
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= BYTES_PER_TB) {
    const tb = bytes / BYTES_PER_TB;
    return `${tb >= 10 ? Math.round(tb) : formatCompactDecimal(tb)} TB`;
  }
  if (bytes >= BYTES_PER_GB) {
    return `${formatCompactDecimal(bytes / BYTES_PER_GB)} GB`;
  }
  if (bytes >= BYTES_PER_MB) {
    return `${Math.round(bytes / BYTES_PER_MB)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

export interface UsageMeterStats {
  usedPercent: number | null;
  availableLabel: string | null;
  totalLabel: string;
}

export function memoryUsageStats(memory: MachineStatus['memory']): UsageMeterStats {
  const totalLabel = formatBytesCompact(memory.totalBytes);
  if (memory.availableBytes === null || memory.totalBytes <= 0) {
    return { usedPercent: null, availableLabel: null, totalLabel };
  }
  const available = Math.min(memory.totalBytes, Math.max(0, memory.availableBytes));
  const usedPercent = clampPercent(((memory.totalBytes - available) / memory.totalBytes) * 100);
  return {
    usedPercent,
    availableLabel: formatBytesCompact(available),
    totalLabel,
  };
}

export function diskUsageStats(disk: MachineStatus['disk']): UsageMeterStats | null {
  if (!disk || disk.totalBytes <= 0) return null;
  const free = Math.min(disk.totalBytes, Math.max(0, disk.freeBytes));
  const usedPercent = clampPercent(((disk.totalBytes - free) / disk.totalBytes) * 100);
  return {
    usedPercent,
    availableLabel: formatBytesCompact(free),
    totalLabel: formatBytesCompact(disk.totalBytes),
  };
}

export function formatIdleStatus(idleSeconds: number | null, t: TranslateFn): string | null {
  if (idleSeconds === null || !Number.isFinite(idleSeconds) || idleSeconds < 0) return null;
  if (idleSeconds < 60) return t('devices.management.liveStatus.activeNow');
  const minutes = Math.floor(idleSeconds / 60);
  if (minutes < 60) {
    return t('devices.management.liveStatus.idleMinutes', { count: minutes });
  }
  const hours = Math.floor(minutes / 60);
  return t('devices.management.liveStatus.idleHours', { count: hours });
}

export function formatPowerStatus(onBattery: boolean | null, t: TranslateFn): string | null {
  if (onBattery === null) return null;
  return onBattery
    ? t('devices.management.liveStatus.onBattery')
    : t('devices.management.liveStatus.pluggedIn');
}

export function formatRunningTasksLabel(runningTasks: number | null, t: TranslateFn): string | null {
  if (runningTasks === null) return null;
  if (runningTasks <= 0) return t('devices.management.liveStatus.noRunningTasks');
  return t('devices.management.liveStatus.runningTasksCount', { count: runningTasks });
}

/**
 * Compact 1-line telemetry summary for the multi-computer management list.
 * Omits any null fields rather than fabricating placeholder values.
 */
export function formatDeviceListLiveMetrics(status: MachineStatus, t: TranslateFn): string {
  const parts: string[] = [];
  if (status.cpu.busyPercent !== null) {
    parts.push(t('devices.management.liveStatus.compactCpu', { percent: clampPercent(status.cpu.busyPercent) }));
  }
  const mem = memoryUsageStats(status.memory);
  if (mem.availableLabel) {
    parts.push(t('devices.management.liveStatus.compactMemoryFree', { size: mem.availableLabel }));
  }
  const disk = diskUsageStats(status.disk);
  if (disk?.availableLabel) {
    parts.push(t('devices.management.liveStatus.compactDiskFree', { size: disk.availableLabel }));
  }
  if (status.onBattery === true) {
    parts.push(t('devices.management.liveStatus.onBatteryShort'));
  }
  return parts.join(' · ');
}

/**
 * Concise status line for an online controllable computer when live status is available:
 * e.g. "2 个任务运行中 · 正在使用" or "空闲 · 12 分钟未操作".
 */
export function formatDeviceListLiveHeadline(status: MachineStatus, t: TranslateFn): string | null {
  const parts: string[] = [];
  const tasks = formatRunningTasksLabel(status.runningTasks, t);
  if (tasks) parts.push(tasks);
  const idle = formatIdleStatus(status.idleSeconds, t);
  if (idle) parts.push(idle);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function isHighLoadPercent(percent: number | null): boolean {
  return percent !== null && percent >= HIGH_LOAD_PERCENT_THRESHOLD;
}

/**
 * Surfaces a single subtle alert label on the multi-computer management list
 * ONLY when a machine is under high load (CPU >= 85%, memory >= 85%, or disk >= 90%).
 * Returns null for healthy devices so the list stays calm and uncluttered.
 */
export function formatDeviceListHighLoadAlert(
  status: MachineStatus,
  t: TranslateFn,
): string | null {
  const candidates: Array<{ label: string; percent: number; priority: number }> = [];

  const disk = diskUsageStats(status.disk);
  if (disk?.usedPercent !== null && disk?.usedPercent !== undefined && disk.usedPercent >= HIGH_DISK_PERCENT_THRESHOLD) {
    candidates.push({
      label: t('devices.management.liveStatus.diskLabel'),
      percent: disk.usedPercent,
      priority: 3,
    });
  }

  const memory = memoryUsageStats(status.memory);
  if (memory.usedPercent !== null && memory.usedPercent >= HIGH_LOAD_PERCENT_THRESHOLD) {
    candidates.push({
      label: t('devices.management.liveStatus.memoryLabel'),
      percent: memory.usedPercent,
      priority: 2,
    });
  }

  if (status.cpu.busyPercent !== null) {
    const cpuPercent = clampPercent(status.cpu.busyPercent);
    if (cpuPercent >= HIGH_LOAD_PERCENT_THRESHOLD) {
      candidates.push({
        label: t('devices.management.liveStatus.cpuLabel'),
        percent: cpuPercent,
        priority: 1,
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.percent - a.percent || b.priority - a.priority);
  const top = candidates[0];
  return `${top.label} ${top.percent}%`;
}

/**
 * 结合实时探测与列表已知态判断电脑是否忙碌:
 * 实时 runningTasks 为有效数字时以其为准;为 null(不可读)或尚未探测时保留列表已知态。
 */
export function resolveLiveDeviceBusy(
  liveStatus: Pick<MachineStatus, 'runningTasks'> | null | undefined,
  fallbackBusy: boolean,
): boolean {
  if (liveStatus && liveStatus.runningTasks !== null) {
    return liveStatus.runningTasks > 0;
  }
  return fallbackBusy;
}
