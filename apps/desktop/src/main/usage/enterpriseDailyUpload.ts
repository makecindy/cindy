import { createHash } from 'node:crypto';

const DAY_MS = 86_400_000;

export function dailyUploadSlot(installationKey: string): number {
  return createHash('sha256').update(installationKey).digest().readUInt32BE(0) % DAY_MS;
}

export function latestUploadableDay(nowMs: number, slotMs: number): string {
  const latestSlotDay = Math.floor((nowMs - slotMs) / DAY_MS);
  return new Date((latestSlotDay - 1) * DAY_MS).toISOString().slice(0, 10);
}
