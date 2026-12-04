import {
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS,
  REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
  REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
  REMOTE_DESKTOP_THUMBNAIL_MIN_INTERVAL_MS,
  parseRemoteDesktopThumbnailResponse,
  type RemoteDesktopThumbnailAttention,
  type RemoteDesktopThumbnailFormat,
  type RemoteDesktopThumbnailRequest,
  type RemoteDesktopThumbnailStatus,
} from "./remoteDesktopThumbnail.js";

export type MonitorWallCardStatus =
  | "idle"
  | "loading"
  | RemoteDesktopThumbnailStatus
  | "upgrade-required"
  | "error";

export interface MonitorWallSnapshotImage {
  format: RemoteDesktopThumbnailFormat;
  dataBase64: string;
  width: number;
  height: number;
  capturedAt: string;
  displayId?: string;
  displayCount?: number;
}

export interface MonitorWallCardEntry {
  deviceId: string;
  status: MonitorWallCardStatus;
  image: MonitorWallSnapshotImage | null;
  attention: RemoteDesktopThumbnailAttention | null;
  updatedAt: number | null;
}

export interface MonitorWallContext {
  /** True only when the monitor wall screen/tab is mounted AND foreground visible. */
  visible: boolean;
  /** Signed-in account boundary; changing it wipes all cached snapshots immediately. */
  accountKey: string | null;
  /** Online desktop device IDs eligible for thumbnail polling. */
  deviceIds: readonly string[];
}

export type MonitorWallInvoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
) => Promise<unknown>;

export interface MonitorWallControllerOptions {
  invoke: MonitorWallInvoke;
  /** Polling cadence while visible; clamped to >= 6s (default 8s). */
  intervalMs?: number;
  /** Max concurrent thumbnail invokes; clamped to [1, 4] (default 4). */
  maxConcurrency?: number;
  /** Requested thumbnail width; clamped on host to <= 640px (default 640). */
  maxWidth?: number;
  format?: RemoteDesktopThumbnailFormat;
  now?: () => number;
  /**
   * Optional shared live concurrency slot pool. Defaults to the module-scoped shared pool
   * so unmounting and remounting monitor wall views (tab/page switches) never exceed the
   * global concurrency cap while prior requests are still unsettled on the wire.
   */
  concurrencyPool?: MonitorWallConcurrencyPool;
}

/**
 * Process-scoped live in-flight concurrency slot pool for monitor wall thumbnail requests.
 * Survives individual UI view unmounts (Desktop tab switches, Mobile list/wall toggles)
 * so remounting before previous network requests settle never breaks the <=4 concurrency cap.
 */
export class MonitorWallConcurrencyPool {
  private inFlight = 0;
  private waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrency = REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY) {}

  get activeCount(): number {
    return this.inFlight;
  }

  tryAcquire(limit: number): boolean {
    const cap = Math.min(this.maxConcurrency, limit);
    if (this.inFlight >= cap) return false;
    this.inFlight += 1;
    return true;
  }

  async acquire(limit: number, isStillValid: () => boolean): Promise<boolean> {
    const cap = Math.min(this.maxConcurrency, limit);
    while (this.inFlight >= cap) {
      if (!isStillValid()) return false;
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    if (!isStillValid()) return false;
    this.inFlight += 1;
    return true;
  }

  release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.wakeAll();
  }

  wakeAll(): void {
    const list = this.waiters.splice(0, this.waiters.length);
    for (const wake of list) wake();
  }
}

const sharedMonitorWallConcurrencyPool = new MonitorWallConcurrencyPool(
  REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
);

function isChannelNotAllowedError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return typeof error === "string" && error.includes("CHANNEL_NOT_ALLOWED");
  }
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message : "";
  return (
    code === "CHANNEL_NOT_ALLOWED" ||
    code === "DEVICE_LINK_CHANNEL_NOT_ALLOWED" ||
    message.includes("CHANNEL_NOT_ALLOWED")
  );
}

/**
 * Shared foreground-only thumbnail wall scheduler used by Desktop and Mobile.
 *
 * Guarantees (per engineering-conventions.md §8):
 *  - Zero background polling: leaving the page, switching tabs, backgrounding the app,
 *    or signing out immediately cancels pending timers, invalidates in-flight waves,
 *    and wipes all in-memory snapshot pixels.
 *  - Bounded concurrency (<= 4) and non-overlapping low-frequency waves (6-10s).
 *  - Old hosts returning CHANNEL_NOT_ALLOWED downgrade gracefully to `upgrade-required`
 *    without blocking or spamming other devices.
 */
export class RemoteDesktopThumbnailWallController {
  private readonly invoke: MonitorWallInvoke;
  private readonly intervalMs: number;
  private readonly maxConcurrency: number;
  private readonly maxWidth: number;
  private readonly format: RemoteDesktopThumbnailFormat;
  private readonly now: () => number;
  private readonly pool: MonitorWallConcurrencyPool;

  private visible = false;
  private accountKey: string | null = null;
  private deviceIds: string[] = [];
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private waveRunning = false;
  private currentWave: Promise<void> | null = null;
  private queuedManualRefresh = false;
  private disposed = false;

  private entries = new Map<string, MonitorWallCardEntry>();
  /** Devices known to reject the thumbnail channel during the active visible session. */
  private unsupportedDevices = new Set<string>();
  private snapshot: Readonly<Record<string, MonitorWallCardEntry>> = {};
  private listeners = new Set<() => void>();

  constructor(options: MonitorWallControllerOptions) {
    this.invoke = options.invoke;
    this.intervalMs = Math.max(
      REMOTE_DESKTOP_THUMBNAIL_MIN_INTERVAL_MS,
      Math.floor(
        options.intervalMs ?? REMOTE_DESKTOP_THUMBNAIL_DEFAULT_INTERVAL_MS,
      ),
    );
    this.maxConcurrency = Math.min(
      REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
      Math.max(
        1,
        Math.floor(
          options.maxConcurrency ?? REMOTE_DESKTOP_THUMBNAIL_MAX_CONCURRENCY,
        ),
      ),
    );
    this.maxWidth = Math.min(
      REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
      Math.max(160, Math.floor(options.maxWidth ?? REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH)),
    );
    this.format = options.format ?? "jpeg";
    this.now = options.now ?? Date.now;
    this.pool = options.concurrencyPool ?? sharedMonitorWallConcurrencyPool;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): Readonly<Record<string, MonitorWallCardEntry>> => {
    return this.snapshot;
  };

  setContext(next: MonitorWallContext): void {
    if (this.disposed) return;
    const normalizedDevices = [...new Set(next.deviceIds.filter((id) => Boolean(id)))];
    const accountChanged = next.accountKey !== this.accountKey;
    const becameHidden = !next.visible || !next.accountKey;
    const devicesChanged =
      normalizedDevices.length !== this.deviceIds.length ||
      normalizedDevices.some((id, idx) => id !== this.deviceIds[idx]);

    if (accountChanged || becameHidden) {
      this.accountKey = next.accountKey;
      this.visible = Boolean(next.visible && next.accountKey);
      this.deviceIds = normalizedDevices;
      this.stopAndWipe();
      if (!this.visible) return;
    }

    const becameVisible = !this.visible && next.visible && Boolean(next.accountKey);
    this.visible = Boolean(next.visible && next.accountKey);
    this.accountKey = next.accountKey;
    this.deviceIds = normalizedDevices;

    // Prune entries for devices no longer in the online list.
    const activeSet = new Set(normalizedDevices);
    let mutated = false;
    for (const id of [...this.entries.keys()]) {
      if (!activeSet.has(id)) {
        this.entries.delete(id);
        this.unsupportedDevices.delete(id);
        mutated = true;
      }
    }
    if (mutated) this.emit();

    if (!this.visible) return;
    if (normalizedDevices.length === 0) {
      this.clearTimer();
      return;
    }
    if (becameVisible || accountChanged || devicesChanged) {
      void this.runWave();
    }
  }

  /**
   * Explicit user-triggered refresh while visible.
   * Never spawns an overlapping wave on top of in-flight requests: if a wave is already
   * running, queues at most one coalesced follow-up wave so live concurrency stays <= maxConcurrency.
   */
  async refreshNow(): Promise<void> {
    if (this.disposed || !this.visible || !this.accountKey) return;
    this.unsupportedDevices.clear();
    if (this.waveRunning && this.currentWave) {
      this.queuedManualRefresh = true;
      await this.currentWave;
      if (this.currentWave) await this.currentWave;
      return;
    }
    await this.runWave();
  }

  /** Cancels timers, invalidates in-flight results, and clears all snapshots from memory. */
  dispose(): void {
    this.disposed = true;
    this.visible = false;
    this.accountKey = null;
    this.deviceIds = [];
    this.stopAndWipe();
    this.listeners.clear();
  }

  private stopAndWipe(): void {
    this.generation += 1;
    this.clearTimer();
    this.waveRunning = false;
    this.currentWave = null;
    this.queuedManualRefresh = false;
    this.unsupportedDevices.clear();
    // Wake any workers waiting for a slot so superseded generations exit immediately,
    // while keeping shared pool active count accurate for requests still on the wire.
    this.pool.wakeAll();
    if (this.entries.size > 0) {
      this.entries.clear();
      this.emit();
    }
  }

  private acquireSlot(generation: number): Promise<boolean> {
    return this.pool.acquire(
      this.maxConcurrency,
      () => !this.disposed && this.visible && generation === this.generation,
    );
  }

  private releaseSlot(): void {
    this.pool.release();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(generation: number): void {
    this.clearTimer();
    if (
      this.disposed ||
      !this.visible ||
      !this.accountKey ||
      this.deviceIds.length === 0 ||
      generation !== this.generation
    ) {
      return;
    }
    const eligible = this.deviceIds.some((id) => !this.unsupportedDevices.has(id));
    if (!eligible) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (generation !== this.generation || !this.visible || !this.accountKey) return;
      void this.runWave();
    }, this.intervalMs);
  }

  private runWave(): Promise<void> {
    if (this.disposed || !this.visible || !this.accountKey) return Promise.resolve();
    if (this.waveRunning) return this.currentWave ?? Promise.resolve();

    this.clearTimer();
    const generation = this.generation;
    const targets = this.deviceIds.filter((id) => !this.unsupportedDevices.has(id));
    if (targets.length === 0) return Promise.resolve();

    this.waveRunning = true;
    let loadingChanged = false;
    for (const deviceId of targets) {
      if (!this.entries.has(deviceId)) {
        this.entries.set(deviceId, {
          deviceId,
          status: "loading",
          image: null,
          attention: null,
          updatedAt: null,
        });
        loadingChanged = true;
      }
    }
    if (loadingChanged) this.emit();

    const request: RemoteDesktopThumbnailRequest = {
      version: 1,
      maxWidth: this.maxWidth,
      format: this.format,
    };

    let cursor = 0;
    const worker = async () => {
      while (true) {
        if (this.disposed || !this.visible || generation !== this.generation) return;
        const idx = cursor++;
        if (idx >= targets.length) return;
        const deviceId = targets[idx]!;
        await this.fetchOne(deviceId, request, generation);
      }
    };

    const workerCount = Math.min(this.maxConcurrency, targets.length);
    let wavePromise!: Promise<void>;
    wavePromise = (async () => {
      try {
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } finally {
        if (this.currentWave === wavePromise) this.currentWave = null;
        if (generation === this.generation) {
          this.waveRunning = false;
          if (this.queuedManualRefresh && !this.disposed && this.visible && this.accountKey) {
            this.queuedManualRefresh = false;
            void this.runWave();
          } else {
            this.scheduleNext(generation);
          }
        }
      }
    })();
    this.currentWave = wavePromise;
    return wavePromise;
  }

  private async fetchOne(
    deviceId: string,
    request: RemoteDesktopThumbnailRequest,
    generation: number,
  ): Promise<void> {
    if (this.disposed || !this.visible || generation !== this.generation) return;
    if (!this.pool.tryAcquire(this.maxConcurrency)) {
      if (!(await this.acquireSlot(generation))) return;
    }
    try {
      const raw = await this.invoke(deviceId, REMOTE_DESKTOP_THUMBNAIL_CHANNEL, [
        request,
      ]);
      if (this.disposed || !this.visible || generation !== this.generation) return;

      // Support both direct results and InvokeResultPayload envelopes ({ ok, result } | { ok: false, error }).
      let payload = raw;
      if (
        raw &&
        typeof raw === "object" &&
        "ok" in raw &&
        typeof (raw as { ok: unknown }).ok === "boolean"
      ) {
        const env = raw as
          | { ok: true; result: unknown }
          | { ok: false; error?: { code?: string; message?: string } };
        if (!env.ok) {
          this.handleFailure(deviceId, env.error ?? new Error("ERROR"), generation);
          return;
        }
        payload = env.result;
      }

      const parsed = parseRemoteDesktopThumbnailResponse(payload);
      if (!parsed) {
        this.setEntry(deviceId, {
          deviceId,
          status: "error",
          image: null,
          attention: null,
          updatedAt: this.now(),
        });
        return;
      }

      if (parsed.status === "ok") {
        this.setEntry(deviceId, {
          deviceId,
          status: "ok",
          image: {
            format: parsed.format,
            dataBase64: parsed.dataBase64,
            width: parsed.width,
            height: parsed.height,
            capturedAt: parsed.capturedAt,
            ...(parsed.displayId ? { displayId: parsed.displayId } : {}),
            ...(parsed.displayCount !== undefined
              ? { displayCount: parsed.displayCount }
              : {}),
          },
          attention: parsed.attention ?? null,
          updatedAt: this.now(),
        });
        return;
      }

      // Blocked states (locked / disabled / privacy-covered / permission-required / unavailable)
      // must clear any previously shown pixel snapshot immediately.
      this.setEntry(deviceId, {
        deviceId,
        status: parsed.status,
        image: null,
        attention: parsed.attention ?? null,
        updatedAt: this.now(),
      });
    } catch (error) {
      this.handleFailure(deviceId, error, generation);
    } finally {
      this.releaseSlot();
    }
  }

  private handleFailure(
    deviceId: string,
    error: unknown,
    generation: number,
  ): void {
    if (this.disposed || !this.visible || generation !== this.generation) return;
    if (isChannelNotAllowedError(error)) {
      this.unsupportedDevices.add(deviceId);
      this.setEntry(deviceId, {
        deviceId,
        status: "upgrade-required",
        image: null,
        attention: null,
        updatedAt: this.now(),
      });
      return;
    }
    const prev = this.entries.get(deviceId);
    this.setEntry(deviceId, {
      deviceId,
      status: "error",
      image: null,
      attention: prev?.attention ?? null,
      updatedAt: this.now(),
    });
  }

  private setEntry(deviceId: string, entry: MonitorWallCardEntry): void {
    this.entries.set(deviceId, entry);
    this.emit();
  }

  private emit(): void {
    const next: Record<string, MonitorWallCardEntry> = {};
    for (const [id, entry] of this.entries) {
      next[id] = entry;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}
