interface WatchdogLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export interface GuestProcessMetric {
  pid: number;
  cpu: { percentCPUUsage: number };
  memory: { workingSetSize: number };
}

export interface GuestWebContentsLike {
  isDestroyed(): boolean;
  getOSProcessId(): number;
  isCurrentlyAudible(): boolean;
  forcefullyCrashRenderer(): void;
}

export interface ResourceWatchdogDeps {
  listTabs(): Array<{ tabId: string; webContentsId: number }>;
  isPinned(tabId: string): boolean;
  isRetained?(tabId: string): boolean;
  notifyRetentionPressure?(tabId: string): void;
  isForeground(tabId: string): boolean;
  lookupWebContents(id: number): GuestWebContentsLike | null;
  getMetrics(): GuestProcessMetric[];
  notifyEvict(tabId: string): void;
  notifyKillNotice(tabId: string, cause?: 'memory' | 'cpu'): void;
  notifyCpuAlert(tabId: string, cpuPercent: number): void;
  logger: WatchdogLogger;
}

export const RESOURCE_WATCHDOG_INTERVAL_MS = 30_000;

export const BG_MEMORY_EVICT_KB = 1024 * 1024;
export const BG_CPU_PERCENT = 50;
export const BG_CPU_EVICT_STRIKES = 4;

export const FG_MEMORY_KILL_KB = 2 * 1024 * 1024;
export const FG_CPU_PERCENT = 90;
export const FG_CPU_ALERT_STRIKES = 4;
export const FG_CPU_ALERT_COOLDOWN_TICKS = 10;

interface TabWatchState {
  webContentsId: number;
  pid: number;
  emergencyCpuStrikes: number;
  bgCpuStrikes: number;
  fgCpuStrikes: number;
  alertCooldownTicks: number;
}

export class BrowserGuestResourceWatchdog {
  private readonly states = new Map<string, TabWatchState>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: ResourceWatchdogDeps) {}

  start(intervalMs: number = RESOURCE_WATCHDOG_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.states.clear();
  }

  tick(): void {
    const tabs = this.deps.listTabs();
    if (tabs.length === 0) {
      this.states.clear();
      return;
    }

    let metricsByPid: Map<number, GuestProcessMetric>;
    try {
      metricsByPid = new Map(this.deps.getMetrics().map((m) => [m.pid, m]));
    } catch (err) {
      this.deps.logger.warn('resource watchdog metrics collection failed', err);
      return;
    }

    interface ResolvedTab {
      tabId: string;
      webContentsId: number;
      wc: GuestWebContentsLike;
      pid: number;
      metric: GuestProcessMetric;
    }
    const resolved: ResolvedTab[] = [];
    const pidPinned = new Set<number>();
    const pidForeground = new Set<number>();
    const pidRetained = new Set<number>();
    const pidTabs = new Map<number, string[]>();
    const liveTabIds = new Set<string>();
    for (const tab of tabs) {
      liveTabIds.add(tab.tabId);
      const wc = this.deps.lookupWebContents(tab.webContentsId);
      if (!wc || wc.isDestroyed()) {
        this.states.delete(tab.tabId);
        continue;
      }
      let pid: number;
      try {
        pid = wc.getOSProcessId();
      } catch {
        this.states.delete(tab.tabId);
        continue;
      }
      if (pid <= 0) {
        this.states.delete(tab.tabId);
        continue;
      }
      const metric = metricsByPid.get(pid);
      if (!metric) continue;
      if (this.deps.isRetained?.(tab.tabId)) pidRetained.add(pid);
      if (this.deps.isPinned(tab.tabId)) pidPinned.add(pid);
      if (this.deps.isForeground(tab.tabId)) pidForeground.add(pid);
      const siblings = pidTabs.get(pid);
      if (siblings) {
        siblings.push(tab.tabId);
      } else {
        pidTabs.set(pid, [tab.tabId]);
      }
      resolved.push({ tabId: tab.tabId, webContentsId: tab.webContentsId, wc, pid, metric });
    }

    const killedPids = new Set<number>();
    for (const tab of resolved) {
      if (pidPinned.has(tab.pid) && !pidRetained.has(tab.pid)) {
        this.states.delete(tab.tabId);
        continue;
      }

      const previousState = this.states.get(tab.tabId);
      const state = (previousState?.webContentsId === tab.webContentsId && previousState.pid === tab.pid ? previousState : null) ?? {
        webContentsId: tab.webContentsId,
        pid: tab.pid,
        emergencyCpuStrikes: 0,
        bgCpuStrikes: 0,
        fgCpuStrikes: 0,
        alertCooldownTicks: 0,
      };
      this.states.set(tab.tabId, state);
      if (state.alertCooldownTicks > 0) state.alertCooldownTicks -= 1;

      const cpu = tab.metric.cpu.percentCPUUsage;
      const memoryKB = tab.metric.memory.workingSetSize;
      const wc = tab.wc;

      const retained = pidRetained.has(tab.pid);
      if (retained && (memoryKB >= BG_MEMORY_EVICT_KB || cpu >= BG_CPU_PERCENT) && state.alertCooldownTicks === 0) {
        for (const sibling of pidTabs.get(tab.pid) ?? [tab.tabId]) this.deps.notifyRetentionPressure?.(sibling);
        state.alertCooldownTicks = FG_CPU_ALERT_COOLDOWN_TICKS;
      }
      if (!retained && cpu >= 200 && state.alertCooldownTicks === 0) {
        for (const sibling of pidTabs.get(tab.pid) ?? [tab.tabId]) this.deps.notifyCpuAlert(sibling, cpu);
        state.alertCooldownTicks = FG_CPU_ALERT_COOLDOWN_TICKS;
      }
      state.emergencyCpuStrikes = cpu >= 200 ? state.emergencyCpuStrikes + 1 : 0;
      if (state.emergencyCpuStrikes >= 8) {
        if (!killedPids.has(tab.pid)) {
          killedPids.add(tab.pid);
          for (const sibling of pidTabs.get(tab.pid) ?? [tab.tabId]) this.deps.notifyKillNotice(sibling, 'cpu');
          try { wc.forcefullyCrashRenderer(); }
          catch (err) { this.deps.logger.warn('forcefullyCrashRenderer threw', err); }
        }
        this.states.delete(tab.tabId);
        continue;
      }
      if (pidForeground.has(tab.pid) || retained || memoryKB >= FG_MEMORY_KILL_KB) {
        state.bgCpuStrikes = 0;
        if (memoryKB >= FG_MEMORY_KILL_KB) {
          if (killedPids.has(tab.pid)) {
            this.states.delete(tab.tabId);
            continue;
          }
          killedPids.add(tab.pid);
          this.deps.logger.warn(
            `resource watchdog killing guest: tab=${tab.tabId} pid=${tab.pid} memoryKB=${memoryKB}`,
          );
          for (const sibling of pidTabs.get(tab.pid) ?? [tab.tabId]) {
            this.deps.notifyKillNotice(sibling);
          }
          try {
            wc.forcefullyCrashRenderer();
          } catch (err) {
            this.deps.logger.warn('forcefullyCrashRenderer threw', err);
          }
          this.states.delete(tab.tabId);
          continue;
        }
        if (cpu >= FG_CPU_PERCENT) {
          state.fgCpuStrikes += 1;
          if (state.fgCpuStrikes >= FG_CPU_ALERT_STRIKES && state.alertCooldownTicks === 0) {
            this.deps.logger.info(
              `resource watchdog cpu alert: tab=${tab.tabId} cpu=${cpu.toFixed(0)}%`,
            );
            this.deps.notifyCpuAlert(tab.tabId, cpu);
            state.fgCpuStrikes = 0;
            state.alertCooldownTicks = FG_CPU_ALERT_COOLDOWN_TICKS;
          }
        } else {
          state.fgCpuStrikes = 0;
        }
        continue;
      }

      state.fgCpuStrikes = 0;
      if (memoryKB >= BG_MEMORY_EVICT_KB) {
        this.deps.logger.info(
          `resource watchdog evicting background guest (memory): tab=${tab.tabId} memoryKB=${memoryKB}`,
        );
        this.deps.notifyEvict(tab.tabId);
        state.bgCpuStrikes = 0;
        continue;
      }
      if (cpu >= BG_CPU_PERCENT) {
        let audible = false;
        try {
          audible = wc.isCurrentlyAudible();
        } catch {
        }
        if (audible) {
          state.bgCpuStrikes = 0;
          continue;
        }
        state.bgCpuStrikes += 1;
        if (state.bgCpuStrikes >= BG_CPU_EVICT_STRIKES) {
          this.deps.logger.info(
            `resource watchdog evicting background guest (cpu): tab=${tab.tabId} cpu=${cpu.toFixed(0)}%`,
          );
          this.deps.notifyEvict(tab.tabId);
          state.bgCpuStrikes = 0;
        }
      } else {
        state.bgCpuStrikes = 0;
      }
    }

    for (const tabId of [...this.states.keys()]) {
      if (!liveTabIds.has(tabId)) this.states.delete(tabId);
    }
  }
}

export function pickResourceEventTarget<T extends { isDestroyed(): boolean }>(
  owner: T | null | undefined,
): T | null {
  return owner && !owner.isDestroyed() ? owner : null;
}

export class ForegroundTabTracker {
  private readonly bySender = new Map<number, string>();

  set(senderId: number, tabId: string | null): void {
    if (tabId === null) {
      this.bySender.delete(senderId);
    } else {
      this.bySender.set(senderId, tabId);
    }
  }

  drop(senderId: number): void {
    this.bySender.delete(senderId);
  }

  isForeground(tabId: string): boolean {
    for (const v of this.bySender.values()) {
      if (v === tabId) return true;
    }
    return false;
  }

  isForegroundFor(tabId: string, senderId: number): boolean {
    return this.bySender.get(senderId) === tabId;
  }
}
