import type {
  WatchedFsEvent,
  WatcherHostMessage,
  WatcherHostRequest,
} from './protocol';

export interface SubscriptionLike {
  unsubscribe(): Promise<void>;
}

export interface ParcelLike {
  subscribe(
    dir: string,
    cb: (err: Error | null, events: WatchedFsEvent[]) => void,
    opts: { ignore: string[]; backend?: string },
  ): Promise<SubscriptionLike>;
}

export interface WatcherHostCoreDeps {
  loadParcel: () => ParcelLike;
  post: (msg: WatcherHostMessage) => void;
  platform?: NodeJS.Platform;
}

export class WatcherHostCore {
  private readonly subs = new Map<number, SubscriptionLike>();
  private readonly deps: WatcherHostCoreDeps;

  constructor(deps: WatcherHostCoreDeps) {
    this.deps = deps;
  }

  async handleRequest(req: WatcherHostRequest): Promise<void> {
    try {
      if (req.op === 'subscribe') {
        await this.doSubscribe(req.subId, req.dir, req.ignore);
      } else {
        await this.doUnsubscribe(req.subId);
      }
      this.deps.post({ kind: 'response', id: req.id, ok: true });
    } catch (err) {
      this.deps.post({
        kind: 'response',
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  get size(): number {
    return this.subs.size;
  }

  private async doSubscribe(subId: number, dir: string, ignore: string[]): Promise<void> {
    if (this.subs.has(subId)) return;
    const parcel = this.deps.loadParcel();
    const platform = this.deps.platform ?? process.platform;
    const opts =
      platform === 'win32' ? { ignore, backend: 'windows' as const } : { ignore };
    const subscription = await parcel.subscribe(
      dir,
      (err, events) => {
        if (err) {
          this.deps.post({
            kind: 'push',
            event: 'watch-error',
            subId,
            message: err.message ?? String(err),
          });
          return;
        }
        if (events.length === 0) return;
        this.deps.post({ kind: 'push', event: 'fs-events', subId, events });
      },
      opts,
    );
    this.subs.set(subId, subscription);
  }

  private async doUnsubscribe(subId: number): Promise<void> {
    const sub = this.subs.get(subId);
    if (!sub) return;
    this.subs.delete(subId);
    await sub.unsubscribe();
  }
}
