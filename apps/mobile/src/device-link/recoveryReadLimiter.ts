import { SnapshotReadSupersededError } from './sessionSnapshotSingleFlight';

interface ReadLane {
  active: number;
  waiting: Set<() => void>;
}

export class RecoveryReadLimiter {
  private readonly lanes = new Map<string, ReadLane>();

  constructor(private readonly maxInFlight = 2) {}

  run<T>(deviceId: string, channel: string, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(new SnapshotReadSupersededError());
    const key = JSON.stringify([deviceId, channel]);
    const lane = this.lanes.get(key) ?? { active: 0, waiting: new Set() };
    this.lanes.set(key, lane);
    if (lane.active < this.maxInFlight) return this.start(key, lane, signal, read);
    return new Promise<T>((resolve, reject) => {
      const begin = () => {
        signal.removeEventListener('abort', leave);
        resolve(this.start(key, lane, signal, read));
      };
      const leave = () => {
        lane.waiting.delete(begin);
        reject(new SnapshotReadSupersededError());
      };
      lane.waiting.add(begin);
      signal.addEventListener('abort', leave, { once: true });
    });
  }

  private async start<T>(key: string, lane: ReadLane, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
    lane.active += 1;
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) throw new SnapshotReadSupersededError();
      throw error;
    } finally {
      lane.active -= 1;
      const [next] = lane.waiting;
      if (next) {
        lane.waiting.delete(next);
        next();
      } else if (lane.active === 0) this.lanes.delete(key);
    }
  }
}
