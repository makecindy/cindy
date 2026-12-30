import { ghostInstallApprovalToken, type InstalledGhost } from '../../../shared/ghost.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';

export type GhostRuntimeState = 'off' | 'starting' | 'running' | 'stopping' | 'crashed' | 'fused';

export interface SandboxHandle {
  load(): Promise<void>;
  destroy(): void;
  crashForTest(): void;
  onGone(cb: (details: { reason: string }) => void): void;
}

export interface SandboxHostAdapter {
  create(ghost: InstalledGhost): SandboxHandle;
}

interface GhostRuntimeOptions {
  adapter: SandboxHostAdapter;
  crashWindowMs?: number;
  crashLimit?: number;
  onFused?: (id: string) => void;
  onStateChanged?: (id: string, state: GhostRuntimeState) => void;
  now?: () => number;
  startBlockedReason?: (id: string) => string | null;
  isInstallCurrent?: (ghost: InstalledGhost) => boolean;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

interface RuntimeEntry {
  state: GhostRuntimeState;
  handle: SandboxHandle | null;
  loading: Promise<void> | null;
  identity: string | null;
  crashTimestamps: number[];
}

function sandboxIdentity(ghost: InstalledGhost): string {
  return JSON.stringify([
    ghost.dir,
    ghostInstallApprovalToken(ghost.approval),
    ghost.manifest.version,
    ghost.namespace ?? null,
  ]);
}

export class GhostRuntime {
  private readonly options: Required<Pick<GhostRuntimeOptions, 'crashWindowMs' | 'crashLimit'>> &
    GhostRuntimeOptions;

  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly readinessObservers = new Map<string, Set<() => void>>();

  constructor(options: GhostRuntimeOptions) {
    this.options = { crashWindowMs: 60_000, crashLimit: 3, ...options };
  }

  stateOf(id: string): GhostRuntimeState {
    return this.entries.get(id)?.state ?? 'off';
  }

  isRunningInstall(ghost: InstalledGhost): boolean {
    const entry = this.entries.get(installedGhostStoragePart(ghost));
    return entry?.state === 'running' && entry.identity === sandboxIdentity(ghost);
  }

  listStates(): Record<string, GhostRuntimeState> {
    const out: Record<string, GhostRuntimeState> = {};
    for (const [id, entry] of this.entries) out[id] = entry.state;
    return out;
  }

  async spawn(ghost: InstalledGhost): Promise<{ ok: true; state: GhostRuntimeState } | { ok: false; reason: string }> {
    if (this.options.isInstallCurrent?.(ghost) === false) return { ok: false, reason: 'Plugin installation changed' };
    const id = installedGhostStoragePart(ghost);
    const entry = this.getEntry(id);
    const identity = sandboxIdentity(ghost);
    if (entry.state === 'starting' || entry.state === 'running') {
      if (entry.identity === identity) {
        const blocked = this.options.startBlockedReason?.(id);
        return blocked ? { ok: false, reason: blocked } : { ok: true, state: entry.state };
      }
      this.options.log?.info('ghost sandbox restarts for the updated install', { id });
      this.stop(id);
    }
    if (entry.state === 'fused') return { ok: false, reason: '已熔断(反复崩溃),重新唤醒后可再试' };
    if (entry.state === 'stopping') return { ok: false, reason: '正在熄灯,稍后再试' };
    const blocked = this.options.startBlockedReason?.(id) ?? null;
    if (blocked !== null) return { ok: false, reason: blocked };

    this.setState(id, entry, 'starting');
    let handle: SandboxHandle;
    try {
      handle = this.options.adapter.create(ghost);
    } catch (err) {
      this.options.log?.warn('ghost sandbox create failed', { id, error: err instanceof Error ? err.message : String(err) });
      this.recordCrash(id, entry);
      return { ok: false, reason: '沙箱创建失败' };
    }
    entry.handle = handle;
    entry.identity = identity;
    handle.onGone((details) => this.handleGone(id, details.reason));
    try {
      entry.loading = handle.load();
      await entry.loading;
    } catch (err) {
      if (entry.handle === handle && this.options.isInstallCurrent?.(ghost) === false) {
        this.stop(id);
        return { ok: false, reason: 'Plugin installation changed' };
      }
      this.options.log?.warn('ghost sandbox load failed', { id, error: err instanceof Error ? err.message : String(err) });
      handle.destroy();
      if (entry.handle === handle) {
        entry.handle = null;
        this.recordCrash(id, entry);
      }
      return { ok: false, reason: '入口加载失败' };
    }
    if (entry.handle !== handle) {
      return { ok: false, reason: '沙箱启动已取消或被替代' };
    }
    if (this.options.isInstallCurrent?.(ghost) === false) {
      this.stop(id);
      return { ok: false, reason: 'Plugin installation changed' };
    }
    if (this.stateOf(id) === 'starting') this.setState(id, entry, 'running');
    return { ok: true, state: this.stateOf(id) };
  }

  async spawnForTool(
    ghost: InstalledGhost,
    options: { startupTimeoutMs?: number | null } = {},
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const starting = this.spawn(ghost);
    const id = installedGhostStoragePart(ghost);
    const entry = this.entries.get(id);
    const handle = entry?.handle;
    if (!entry || !handle) {
      const result = await starting;
      return result.ok ? { ok: false, reason: '插件未就绪' } : result;
    }
    const result = await new Promise<{ ok: true } | { ok: false; reason: string }>((resolve) => {
      const observers = this.readinessObservers.get(id) ?? new Set<() => void>();
      this.readinessObservers.set(id, observers);
      let settled = false;
      const finish = (result: { ok: true } | { ok: false; reason: string }) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        observers.delete(check);
        if (observers.size === 0) this.readinessObservers.delete(id);
        resolve(result);
      };
      const check = () => {
        if (entry.handle !== handle || entry.identity !== sandboxIdentity(ghost) ||
            (entry.state !== 'starting' && entry.state !== 'running')) {
          finish({ ok: false, reason: '插件启动已停止或实例已更换' });
        } else if (entry.state === 'running') finish({ ok: true });
      };
      const startupTimeoutMs = options.startupTimeoutMs === undefined ? 30_000 : options.startupTimeoutMs;
      const timer = startupTimeoutMs === null ? undefined
        : setTimeout(() => finish({ ok: false, reason: '插件启动等待超时' }), startupTimeoutMs);
      observers.add(check);
      void starting.then(result => result.ok ? check() : finish(result),
        () => finish({ ok: false, reason: '插件启动失败' }));
      check();
    });
    if (result.ok && (entry.handle !== handle || entry.state !== 'running')) {
      return { ok: false, reason: '插件就绪后实例已更换或停止' };
    }
    return result;
  }

  async waitUntilRunning(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    const handle = entry?.handle;
    if (!entry || !handle) return false;
    try { await entry.loading; } catch { return false; }
    return entry.handle === handle && entry.state === 'running';
  }

  stop(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || !entry.handle || entry.state === 'off') return;
    this.setState(id, entry, 'stopping');
    entry.handle.destroy();
    entry.handle = null;
    this.setState(id, entry, 'off');
  }

  crashForTest(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry?.handle || entry.state !== 'running') return false;
    entry.handle.crashForTest();
    return true;
  }

  resetFuse(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.crashTimestamps = [];
    if (entry.state === 'fused' || entry.state === 'crashed') this.setState(id, entry, 'off');
  }

  destroyAll(): void {
    for (const [id, entry] of this.entries) {
      if (entry.handle) {
        entry.handle.destroy();
        entry.handle = null;
      }
      if (entry.state !== 'fused') this.setState(id, entry, 'off');
    }
  }

  private getEntry(id: string): RuntimeEntry {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { state: 'off', handle: null, loading: null, identity: null, crashTimestamps: [] };
      this.entries.set(id, entry);
    }
    return entry;
  }

  private handleGone(id: string, reason: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (!entry.handle) return;
    this.options.log?.warn('ghost sandbox gone', { id, reason });
    entry.handle.destroy();
    entry.handle = null;
    this.recordCrash(id, entry);
  }

  private recordCrash(id: string, entry: RuntimeEntry): void {
    const now = (this.options.now ?? Date.now)();
    entry.crashTimestamps = entry.crashTimestamps.filter((t) => now - t < this.options.crashWindowMs);
    entry.crashTimestamps.push(now);
    if (entry.crashTimestamps.length >= this.options.crashLimit) {
      this.setState(id, entry, 'fused');
      this.options.log?.warn('ghost fused after repeated crashes', { id, crashes: entry.crashTimestamps.length });
      this.options.onFused?.(id);
    } else {
      this.setState(id, entry, 'crashed');
    }
  }

  private setState(id: string, entry: RuntimeEntry, state: GhostRuntimeState): void {
    if (entry.state === state) return;
    entry.state = state;
    for (const observer of [...(this.readinessObservers.get(id) ?? [])]) observer();
    this.options.onStateChanged?.(id, state);
  }
}
