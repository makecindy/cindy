import type {
  DaemonUpgradeStatus,
  StageUpgradeRequest,
  UpgradeBlockReason,
  UpgradeStateSnapshot,
} from '../protocol.js';
import { VersionedDaemonStore } from './versionedStore.js';

export const DEFAULT_DISCONNECT_GRACE_MS = 60_000;
export const DEFAULT_UPGRADE_POLL_MS = 10_000;

export interface UpgradeBusyProbes {
  hasActiveRemoteDesktop: () => boolean;
  hasActiveMediaOrFileTransfers?: () => boolean;
  isAwayPrivacyCoverActive?: () => boolean;
  hasInFlightCriticalRemoteOps?: () => boolean;
}

export interface RemoteDaemonUpgradeControllerDeps {
  runningVersion: string;
  store: VersionedDaemonStore;
  probes: UpgradeBusyProbes;
  requestRestart: (targetVersion: string, activeDir: string) => Promise<void> | void;
  disconnectGraceMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  onStateChange?: (snapshot: UpgradeStateSnapshot) => void;
}

export class RemoteDaemonUpgradeController {
  private readonly runningVersion: string;
  private readonly store: VersionedDaemonStore;
  private readonly probes: UpgradeBusyProbes;
  private readonly requestRestart: (targetVersion: string, activeDir: string) => Promise<void> | void;
  private readonly disconnectGraceMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly onStateChange?: (snapshot: UpgradeStateSnapshot) => void;

  private stagedVersion: string | null = null;
  private previousVersion: string | null = null;
  private stagedAt: number | null = null;
  private applyAttempts = 0;
  private lastBusyAt: number | null = null;
  private wasBusy = false;
  private applying = false;
  private reservedUntil = 0;
  private pendingOps = 0;
  private disposed = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightApply: Promise<{ applied: boolean; reasons: UpgradeBlockReason[] }> | null = null;
  private operationChain: Promise<unknown> = Promise.resolve();

  constructor(deps: RemoteDaemonUpgradeControllerDeps) {
    this.runningVersion = deps.runningVersion;
    this.store = deps.store;
    this.probes = deps.probes;
    this.requestRestart = deps.requestRestart;
    this.disconnectGraceMs = deps.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_UPGRADE_POLL_MS;
    this.now = deps.now ?? (() => Date.now());
    this.onStateChange = deps.onStateChange;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    this.pendingOps++;
    const next = this.operationChain.then(run, run).finally(() => {
      this.pendingOps--;
    });
    this.operationChain = next.catch(() => {});
    return next;
  }

  async init(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed) return;
      const record = await this.store.readUpgradeRecord();
      if (this.disposed) return;
      this.stagedVersion =
        record.stagedVersion && record.stagedVersion !== this.runningVersion
          ? record.stagedVersion
          : null;
      this.previousVersion = record.previousVersion;
      this.stagedAt = this.stagedVersion ? record.stagedAt : null;
      this.applyAttempts = record.applyAttempts;
      this.sampleBusyReasons();
      this.ensurePolling();
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private sampleBusyReasons(): UpgradeBlockReason[] {
    const reasons: UpgradeBlockReason[] = [];
    const check = (
      label: UpgradeBlockReason,
      probeName: string,
      fn?: () => boolean,
    ): void => {
      if (!fn) return;
      try {
        if (fn()) reasons.push(label);
      } catch {
        reasons.push(`${probeName}-probe-failed`);
      }
    };

    check('remote-desktop-active', 'remote-desktop', this.probes.hasActiveRemoteDesktop);
    check(
      'media-transfer-active',
      'media-transfer',
      this.probes.hasActiveMediaOrFileTransfers,
    );
    check(
      'away-privacy-cover-active',
      'away-privacy-cover',
      this.probes.isAwayPrivacyCoverActive,
    );
    check(
      'critical-remote-op-in-flight',
      'critical-remote-op',
      this.probes.hasInFlightCriticalRemoteOps,
    );
    const busy = reasons.length > 0;
    if (busy || this.wasBusy) this.lastBusyAt = this.now();
    this.wasBusy = busy;
    return reasons;
  }

  private quietPeriodRemaining(): number {
    return this.lastBusyAt === null
      ? 0
      : Math.max(0, this.disconnectGraceMs - (this.now() - this.lastBusyAt));
  }

  private sampleActivityBlockReasons(): UpgradeBlockReason[] {
    const busy = this.sampleBusyReasons();
    if (busy.length > 0) return busy;
    return this.quietPeriodRemaining() > 0 ? ['disconnect-grace-period'] : [];
  }

  evaluateBlockReasons(): UpgradeBlockReason[] {
    if (this.isApplying) return ['already-applying'];
    if (!this.stagedVersion) return ['no-staged-update'];

    return this.sampleActivityBlockReasons();
  }

  reserveIdleRestart(): boolean {
    if (this.disposed || this.pendingOps > 0 || this.stagedVersion || this.isApplying ||
        this.sampleActivityBlockReasons().length > 0) return false;
    this.reservedUntil = this.now() + 15000;
    return true;
  }

  get isApplying(): boolean {
    return this.applying || this.now() < this.reservedUntil;
  }

  getSnapshot(): UpgradeStateSnapshot {
    const reasons = this.evaluateBlockReasons();
    let status: DaemonUpgradeStatus = 'idle';
    if (this.isApplying) {
      status = 'applying';
    } else if (this.stagedVersion) {
      status = 'staged-waiting-idle';
    }
    return {
      runningVersion: this.runningVersion,
      stagedVersion: this.stagedVersion,
      previousVersion: this.previousVersion,
      status,
      blockReasons: this.stagedVersion || this.isApplying ? reasons : [],
      stagedAt: this.stagedAt,
      lastBusyAt: this.lastBusyAt,
      disconnectGraceMs: this.disconnectGraceMs,
      applyAttempts: this.applyAttempts,
    };
  }

  async stageUpgrade(request: StageUpgradeRequest): Promise<UpgradeStateSnapshot> {
    return this.enqueue(async () => {
      if (this.disposed) throw new Error('CINDY_DAEMON_UPGRADING');
      if (this.applying) return this.getSnapshot();
      if (this.isApplying) throw new Error('CINDY_DAEMON_UPGRADING');
      const nowMs = this.now();
      this.sampleBusyReasons();
      const record = await this.store.stageVersion({
        version: request.version,
        sourceDir: request.sourceDir,
        expectedSha256: request.sha256,
        runningVersion: this.runningVersion,
        allowSameOrOlder: request.allowSameOrOlder,
        nowMs,
      });
      if (this.disposed) throw new Error('CINDY_DAEMON_UPGRADING');
      this.stagedVersion = record.stagedVersion;
      this.previousVersion = record.previousVersion;
      this.stagedAt = record.stagedAt;
      this.applyAttempts = record.applyAttempts;
      this.emitState();
      this.ensurePolling();
      await this.runTryApplyIfIdle();
      return this.getSnapshot();
    });
  }

  notifyActivityChanged(): void {
    if (this.disposed) return;
    const busy = this.sampleBusyReasons();
    if (busy.length > 0) {
      if (this.graceTimer) {
        clearTimeout(this.graceTimer);
        this.graceTimer = null;
      }
      if (this.stagedVersion) this.emitState();
      return;
    }

    if (!this.stagedVersion || this.applying) return;

    const remaining = this.quietPeriodRemaining();
    if (remaining === 0) {
      this.triggerBackgroundApply();
      return;
    }
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.triggerBackgroundApply();
    }, remaining);
    this.graceTimer.unref?.();
    this.emitState();
  }

  async waitForPendingApply(): Promise<void> {
    if (this.inflightApply) {
      await this.inflightApply.catch(() => {});
    }
  }

  private triggerBackgroundApply(): void {
    if (this.inflightApply || this.disposed) return;
    const p = this.tryApplyIfIdle().finally(() => {
      if (this.inflightApply === p) this.inflightApply = null;
    });
    this.inflightApply = p;
    void p.catch(() => {});
  }

  async tryApplyIfIdle(): Promise<{ applied: boolean; reasons: UpgradeBlockReason[] }> {
    return this.enqueue(() => this.runTryApplyIfIdle());
  }

  private async runTryApplyIfIdle(): Promise<{ applied: boolean; reasons: UpgradeBlockReason[] }> {
    if (this.disposed) return { applied: false, reasons: ['already-applying'] };
    const firstReasons = this.evaluateBlockReasons();
    if (firstReasons.length > 0) {
      return { applied: false, reasons: firstReasons };
    }

    this.applying = true;
    this.emitState();
    try {
      const raceBusy = this.sampleActivityBlockReasons();
      if (raceBusy.length > 0) {
        this.applying = false;
        this.emitState();
        return { applied: false, reasons: raceBusy };
      }

      let activated: { activatedVersion: string; previousVersion: string; activeDir: string };
      try {
        activated = await this.store.activateStagedVersion(
          this.runningVersion,
          () => this.sampleActivityBlockReasons().length === 0,
        );
      } catch (err) {
        if (err instanceof Error && err.message === 'ACTIVATION_ABORTED_BUSY') {
          const busyNow = this.sampleActivityBlockReasons();
          this.applying = false;
          this.emitState();
          return { applied: false, reasons: busyNow.length ? busyNow : ['remote-desktop-active'] };
        }
        throw err;
      }

      const finalBusy = this.sampleActivityBlockReasons();
      if (finalBusy.length > 0) {
        await this.store.revertPendingActivation(this.runningVersion).catch(() => {});
        this.applying = false;
        this.emitState();
        return { applied: false, reasons: finalBusy };
      }

      await this.requestRestart(activated.activatedVersion, activated.activeDir);
      return { applied: true, reasons: [] };
    } catch (err) {
      this.applying = false;
      this.emitState();
      throw err;
    }
  }

  private ensurePolling(): void {
    if (this.disposed || this.pollTimer || !this.stagedVersion) return;
    this.pollTimer = setInterval(() => {
      if (this.disposed || !this.stagedVersion) {
        if (this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
        return;
      }
      this.triggerBackgroundApply();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private emitState(): void {
    this.onStateChange?.(this.getSnapshot());
  }
}
