import type { Delegation, DeviceView } from '@cindy/agent-net-protocol';

const LATE_WINDOW_MS = 3_000;
const LATE_PACKET_LIMIT = 64;
const HISTORY_LIMIT = 64;

export class GuestDatagrams {
  private readonly targets = new Map<string, { expiresAt: number; remaining: number }>();

  update(grant: Delegation | undefined, devices: readonly DeviceView[], now: number): void {
    const active = new Set(devices.map(view => view.certificate.deviceId));
    for (const [id, entry] of this.targets) {
      if (!active.has(id)) entry.expiresAt = Math.min(entry.expiresAt, now);
      if (entry.expiresAt + LATE_WINDOW_MS <= now) this.targets.delete(id);
    }
    for (const executor of grant?.executors ?? []) {
      const id = executor.certificate.deviceId;
      if (!active.has(id) || executor.expiresAt <= now) continue;
      this.targets.delete(id);
      this.targets.set(id, { expiresAt: executor.expiresAt, remaining: LATE_PACKET_LIMIT });
    }
    while (this.targets.size > HISTORY_LIMIT) this.targets.delete(this.targets.keys().next().value!);
  }

  consumeLate(target: string, count: number, now: number): boolean {
    const entry = this.targets.get(target);
    if (!entry) return false;
    entry.expiresAt = Math.min(entry.expiresAt, now);
    if (now >= entry.expiresAt + LATE_WINDOW_MS || count > entry.remaining) return false;
    entry.remaining -= count;
    return true;
  }
}
