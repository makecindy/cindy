import type { Delegation, DeviceView } from '@cindy/agent-net-protocol';

const LATE_WINDOW_MS = 3_000;
const HISTORY_LIMIT = 64;

export class GuestDatagrams {
  private readonly deadlines = new Map<string, number>();

  update(grant: Delegation | undefined, devices: readonly DeviceView[], now: number): void {
    const active = new Set(devices.map(view => view.certificate.deviceId));
    for (const [id, expiry] of this.deadlines) {
      if (expiry + LATE_WINDOW_MS <= now) this.deadlines.delete(id);
      else if (!active.has(id) && expiry > now) this.deadlines.set(id, now);
    }
    for (const executor of grant?.executors ?? []) {
      const id = executor.certificate.deviceId;
      if (!active.has(id) || executor.expiresAt <= now) continue;
      this.deadlines.delete(id);
      this.deadlines.set(id, executor.expiresAt);
    }
    while (this.deadlines.size > HISTORY_LIMIT) this.deadlines.delete(this.deadlines.keys().next().value!);
  }

  recentlyExpired(target: string, now: number): boolean {
    const expiry = this.deadlines.get(target);
    return expiry !== undefined && now >= expiry && now < expiry + LATE_WINDOW_MS;
  }

  removed(target: string, now: number): boolean {
    const expiry = this.deadlines.get(target);
    if (expiry === undefined || now >= expiry + LATE_WINDOW_MS) return false;
    if (expiry > now) this.deadlines.set(target, now);
    return true;
  }
}
