import type { GhostManifest } from '../../shared/ghost.js';

export const PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS = 2 * 60 * 1000;
export const PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS = 2 * 60 * 1000;
export const PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS = 15 * 1000;
export const PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS = 2 * 60;
export const PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS = 60 * 1000;
export const PLUGIN_IDLE_UPDATE_POLL_INTERVAL_MS = 30 * 1000;

export type PluginIdleUpgradeTrigger =
  | 'owner-ready'
  | 'foreground'
  | 'resume'
  | 'periodic'
  | 'background'
  | 'catalog-query'
  | 'idle-drain';

export type PluginIdleSystemState = 'active' | 'idle' | 'locked' | 'unknown';

export type PluginIdleUpgradeBlockReason =
  | 'plugin-busy'
  | 'global-tasks-busy'
  | 'global-recent-busy'
  | 'recent-resume'
  | 'plugin-recently-used'
  | 'stateful-user-active';

export interface PluginIdleUpgradeReadinessInput {
  trigger: PluginIdleUpgradeTrigger;
  pluginBusy: boolean;
  globalTasksBusy: boolean;
  nowMs: number;
  lastGlobalBusyAtMs: number | null;
  lastResumeAtMs: number | null;
  lastPluginActivityAtMs: number | null;
  lastPluginAutonomousActivityAtMs?: number | null;
  statefulPlugin: boolean;
  idleState: PluginIdleSystemState;
  idleTimeSeconds: number;
  quietPeriodMs?: number;
  recentUseCooldownMs?: number;
  autonomousGraceMs?: number;
  resumeCooldownMs?: number;
  statefulSystemIdleSeconds?: number;
}

/**
 * Plugins that hold ongoing local/external connections, live screens, event hooks,
 * or non-harness resident processes whose restart is visibly disruptive while the
 * user is actively at the computer. Pure execution-engine (harness) plugins are
 * excluded because idle engine sessions transparently reconnect on the next turn.
 */
export function isStatefulPluginForIdleUpdate(
  manifest: Pick<
    GhostManifest,
    'launch' | 'node' | 'liveScreen' | 'browserExtension' | 'harnesses' | 'imEntrance' | 'subscribe'
  >,
): boolean {
  const hasVisibleResidentSurface = Boolean(
    manifest.liveScreen === true ||
    manifest.browserExtension ||
    manifest.imEntrance === true ||
    manifest.subscribe ||
    manifest.node?.lifecycle === 'resident',
  );
  if (hasVisibleResidentSurface) return true;
  if (manifest.harnesses && manifest.harnesses.length > 0) return false;
  return manifest.launch === 'resident';
}

/**
 * Pure idle-time upgrade gate. Returns `null` when it is safe to apply a
 * background plugin upgrade now, or a concrete block reason to defer it.
 */
export function getPluginIdleUpgradeBlockReason(
  input: PluginIdleUpgradeReadinessInput,
): PluginIdleUpgradeBlockReason | null {
  const quietPeriodMs = input.quietPeriodMs ?? PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS;
  const recentUseCooldownMs =
    input.recentUseCooldownMs ?? PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS;
  const autonomousGraceMs =
    input.autonomousGraceMs ?? PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS;
  const resumeCooldownMs = input.resumeCooldownMs ?? PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS;
  const statefulSystemIdleSeconds =
    input.statefulSystemIdleSeconds ?? PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS;

  if (input.pluginBusy) return 'plugin-busy';
  if (input.globalTasksBusy) return 'global-tasks-busy';
  // Cold owner-ready startup runs right after resident plugins boot; only live in-flight
  // work or an active account boundary should block it.
  if (input.trigger === 'owner-ready') {
    return null;
  }
  if (
    input.lastPluginActivityAtMs !== null &&
    input.nowMs - input.lastPluginActivityAtMs < recentUseCooldownMs
  ) {
    return 'plugin-recently-used';
  }
  if (
    input.lastPluginAutonomousActivityAtMs !== undefined &&
    input.lastPluginAutonomousActivityAtMs !== null &&
    input.nowMs - input.lastPluginAutonomousActivityAtMs < autonomousGraceMs
  ) {
    return 'plugin-recently-used';
  }
  if (
    input.lastGlobalBusyAtMs !== null &&
    input.nowMs - input.lastGlobalBusyAtMs < quietPeriodMs
  ) {
    return 'global-recent-busy';
  }
  if (
    input.lastResumeAtMs !== null &&
    input.nowMs - input.lastResumeAtMs < resumeCooldownMs
  ) {
    return 'recent-resume';
  }
  if (input.statefulPlugin) {
    // Explicit screen lock means the user stepped away: allow immediately before the
    // OS enters sleep and suspends timers.
    if (input.idleState === 'locked') {
      return null;
    }
    if (input.idleState !== 'idle' || input.idleTimeSeconds < statefulSystemIdleSeconds) {
      return 'stateful-user-active';
    }
  }
  return null;
}

export interface PluginIdleUpgradeTarget {
  key: string;
  ownerKey: string;
  runtimeId: string;
  statefulPlugin: boolean;
}

export interface PluginIdleUpgradeCoordinatorDeps<TEntry extends PluginIdleUpgradeTarget> {
  readSyncGlobalBusy: () => boolean;
  readAsyncGlobalBusy: () => Promise<boolean>;
  readPluginBusy: (runtimeId: string) => boolean;
  readPluginLastActivityAt: (runtimeId: string) => number | null;
  readPluginLastAutonomousActivityAt?: (runtimeId: string) => number | null;
  readSystemIdle: (thresholdSeconds: number) => {
    idleState: PluginIdleSystemState;
    idleTimeSeconds: number;
  };
  currentOwnerKey: () => string | null;
  drainReady: (entries: TEntry[]) => Promise<void>;
  now?: () => number;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
  pollIntervalMs?: number;
  quietPeriodMs?: number;
  recentUseCooldownMs?: number;
  autonomousGraceMs?: number;
  resumeCooldownMs?: number;
  statefulSystemIdleSeconds?: number;
  log?: {
    debug?: (message: string, meta?: Record<string, unknown>) => void;
    info?: (message: string, meta?: Record<string, unknown>) => void;
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
}

/**
 * Coordinates deferred background plugin upgrades until an idle window opens.
 * Keeps zero timers running while the pending queue is empty and never polls
 * the remote catalog on local idle ticks.
 */
export class PluginIdleUpgradeCoordinator<TEntry extends PluginIdleUpgradeTarget> {
  private readonly pending = new Map<string, TEntry>();
  private readonly lastLoggedBlockReason = new Map<string, PluginIdleUpgradeBlockReason>();
  private readonly now: () => number;
  private readonly setIntervalFn: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (handle: ReturnType<typeof setInterval>) => void;
  private readonly pollIntervalMs: number;
  private readonly quietPeriodMs: number;
  private readonly recentUseCooldownMs: number;
  private readonly autonomousGraceMs: number;
  private readonly resumeCooldownMs: number;
  private readonly statefulSystemIdleSeconds: number;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastGlobalBusyAtMs: number | null = null;
  private lastResumeAtMs: number | null = null;
  private draining = false;
  private disposed = false;

  constructor(private readonly deps: PluginIdleUpgradeCoordinatorDeps<TEntry>) {
    this.now = deps.now ?? Date.now;
    this.setIntervalFn = deps.setIntervalFn ?? setInterval;
    this.clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
    this.pollIntervalMs = deps.pollIntervalMs ?? PLUGIN_IDLE_UPDATE_POLL_INTERVAL_MS;
    this.quietPeriodMs = deps.quietPeriodMs ?? PLUGIN_IDLE_UPDATE_QUIET_PERIOD_MS;
    this.recentUseCooldownMs =
      deps.recentUseCooldownMs ?? PLUGIN_IDLE_UPDATE_RECENT_USE_COOLDOWN_MS;
    this.autonomousGraceMs =
      deps.autonomousGraceMs ?? PLUGIN_IDLE_UPDATE_AUTONOMOUS_GRACE_MS;
    this.resumeCooldownMs = deps.resumeCooldownMs ?? PLUGIN_IDLE_UPDATE_RESUME_COOLDOWN_MS;
    this.statefulSystemIdleSeconds =
      deps.statefulSystemIdleSeconds ?? PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS;
  }

  private safeSyncGlobalBusy(): boolean {
    try {
      const busy = this.deps.readSyncGlobalBusy();
      if (busy) this.lastGlobalBusyAtMs = this.now();
      return busy;
    } catch {
      this.lastGlobalBusyAtMs = this.now();
      return true;
    }
  }

  private async safeAsyncGlobalBusy(): Promise<boolean> {
    if (this.safeSyncGlobalBusy()) return true;
    try {
      if (await this.deps.readAsyncGlobalBusy()) {
        this.lastGlobalBusyAtMs = this.now();
        return true;
      }
    } catch {
      this.lastGlobalBusyAtMs = this.now();
      return true;
    }
    // Re-sample synchronous probes after awaiting SQLite/async checks to close
    // the event-loop race where a turn started while querying storage.
    return this.safeSyncGlobalBusy();
  }

  private safePluginBusy(runtimeId: string): boolean {
    try {
      return this.deps.readPluginBusy(runtimeId);
    } catch {
      return true;
    }
  }

  private safePluginLastActivityAt(runtimeId: string): number | null {
    try {
      return this.deps.readPluginLastActivityAt(runtimeId);
    } catch {
      return this.now();
    }
  }

  private safePluginLastAutonomousActivityAt(runtimeId: string): number | null {
    if (!this.deps.readPluginLastAutonomousActivityAt) return null;
    try {
      return this.deps.readPluginLastAutonomousActivityAt(runtimeId);
    } catch {
      return this.now();
    }
  }

  private safeSystemIdle(): { idleState: PluginIdleSystemState; idleTimeSeconds: number } {
    try {
      const state = this.deps.readSystemIdle(this.statefulSystemIdleSeconds);
      return {
        idleState: state.idleState,
        idleTimeSeconds:
          typeof state.idleTimeSeconds === 'number' && Number.isFinite(state.idleTimeSeconds)
            ? Math.max(0, state.idleTimeSeconds)
            : 0,
      };
    } catch {
      return { idleState: 'unknown', idleTimeSeconds: 0 };
    }
  }

  private evaluateWithGlobalBusy(
    target: { runtimeId: string; statefulPlugin: boolean },
    trigger: PluginIdleUpgradeTrigger,
    globalTasksBusy: boolean,
  ): PluginIdleUpgradeBlockReason | null {
    const nowMs = this.now();
    const systemIdle =
      target.statefulPlugin && trigger !== 'owner-ready'
        ? this.safeSystemIdle()
        : { idleState: 'idle' as const, idleTimeSeconds: this.statefulSystemIdleSeconds };
    return getPluginIdleUpgradeBlockReason({
      trigger,
      pluginBusy: this.safePluginBusy(target.runtimeId),
      globalTasksBusy,
      nowMs,
      lastGlobalBusyAtMs: this.lastGlobalBusyAtMs,
      lastResumeAtMs: this.lastResumeAtMs,
      lastPluginActivityAtMs: this.safePluginLastActivityAt(target.runtimeId),
      lastPluginAutonomousActivityAtMs: this.safePluginLastAutonomousActivityAt(target.runtimeId),
      statefulPlugin: target.statefulPlugin,
      idleState: systemIdle.idleState,
      idleTimeSeconds: systemIdle.idleTimeSeconds,
      quietPeriodMs: this.quietPeriodMs,
      recentUseCooldownMs: this.recentUseCooldownMs,
      autonomousGraceMs: this.autonomousGraceMs,
      resumeCooldownMs: this.resumeCooldownMs,
      statefulSystemIdleSeconds: this.statefulSystemIdleSeconds,
    });
  }

  private noteBlockReason(
    entry: PluginIdleUpgradeTarget,
    reason: PluginIdleUpgradeBlockReason,
  ): void {
    if (this.lastLoggedBlockReason.get(entry.key) === reason) return;
    this.lastLoggedBlockReason.set(entry.key, reason);
    this.deps.log?.info?.('idle plugin upgrade waiting', {
      key: entry.key,
      runtimeId: entry.runtimeId,
      statefulPlugin: entry.statefulPlugin,
      reason,
    });
  }

  async evaluateAsync(
    target: { runtimeId: string; statefulPlugin: boolean },
    trigger: PluginIdleUpgradeTrigger,
  ): Promise<PluginIdleUpgradeBlockReason | null> {
    const globalTasksBusy = await this.safeAsyncGlobalBusy();
    return this.evaluateWithGlobalBusy(target, trigger, globalTasksBusy);
  }

  /**
   * Synchronous gate for inside the install lock immediately before stopping
   * the plugin runtime. Never awaits, preserving the zero-gap TOCTOU boundary.
   */
  evaluateSyncForCommit(
    target: { runtimeId: string; statefulPlugin: boolean },
    trigger: PluginIdleUpgradeTrigger,
  ): PluginIdleUpgradeBlockReason | null {
    const globalTasksBusy = this.safeSyncGlobalBusy();
    return this.evaluateWithGlobalBusy(target, trigger, globalTasksBusy);
  }

  defer(entry: TEntry, reason?: PluginIdleUpgradeBlockReason): void {
    if (this.disposed) return;
    this.pending.set(entry.key, entry);
    if (reason) this.noteBlockReason(entry, reason);
    this.ensureTimer();
  }

  resolve(key: string): void {
    this.pending.delete(key);
    this.lastLoggedBlockReason.delete(key);
    if (this.pending.size === 0) this.clearTimer();
  }

  resolveWhere(predicate: (entry: TEntry) => boolean): void {
    for (const [key, entry] of this.pending) {
      if (predicate(entry)) {
        this.pending.delete(key);
        this.lastLoggedBlockReason.delete(key);
      }
    }
    if (this.pending.size === 0) this.clearTimer();
  }

  pendingCount(): number {
    return this.pending.size;
  }

  hasPending(key: string): boolean {
    return this.pending.has(key);
  }

  notifyGlobalBusyActivity(): void {
    this.lastGlobalBusyAtMs = this.now();
  }

  notifySystemResume(): void {
    this.lastResumeAtMs = this.now();
  }

  notifyScreenLocked(): void {
    if (this.disposed || this.pending.size === 0) return;
    void this.tick();
  }

  notifyOwnerChanged(): void {
    this.pending.clear();
    this.lastLoggedBlockReason.clear();
    this.clearTimer();
  }

  async tick(): Promise<void> {
    if (this.disposed || this.draining || this.pending.size === 0) return;
    const activeOwnerKey = this.deps.currentOwnerKey();
    if (!activeOwnerKey) {
      this.pending.clear();
      this.lastLoggedBlockReason.clear();
      this.clearTimer();
      return;
    }
    for (const [key, entry] of this.pending) {
      if (entry.ownerKey !== activeOwnerKey) {
        this.pending.delete(key);
        this.lastLoggedBlockReason.delete(key);
      }
    }
    if (this.pending.size === 0) {
      this.clearTimer();
      return;
    }
    this.draining = true;
    try {
      if (await this.safeAsyncGlobalBusy()) {
        for (const entry of this.pending.values()) {
          if (entry.ownerKey === activeOwnerKey) this.noteBlockReason(entry, 'global-tasks-busy');
        }
        return;
      }
      const ready: TEntry[] = [];
      for (const entry of this.pending.values()) {
        if (entry.ownerKey !== activeOwnerKey) continue;
        const reason = this.evaluateWithGlobalBusy(entry, 'idle-drain', false);
        if (reason === null) {
          ready.push(entry);
        } else {
          this.noteBlockReason(entry, reason);
        }
      }
      if (ready.length === 0) return;
      this.deps.log?.info?.('draining deferred idle plugin upgrades', {
        readyCount: ready.length,
        pendingCount: this.pending.size,
      });
      await this.deps.drainReady(ready);
    } catch (error) {
      this.deps.log?.warn?.('idle plugin upgrade drain tick failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.draining = false;
      if (this.pending.size === 0) this.clearTimer();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.lastLoggedBlockReason.clear();
    this.clearTimer();
  }

  private ensureTimer(): void {
    if (this.pollTimer !== null || this.disposed) return;
    const timer = this.setIntervalFn(() => {
      void this.tick();
    }, this.pollIntervalMs);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.pollTimer = timer;
  }

  private clearTimer(): void {
    if (this.pollTimer === null) return;
    this.clearIntervalFn(this.pollTimer);
    this.pollTimer = null;
  }
}
