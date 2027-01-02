export type CloudClearBoundaryStage = 'cleaning' | 'runtime-cleared' | 'snapshot-persisted';

interface CloudClearBoundaryEntry {
  boundaryMs: number;
  stage: CloudClearBoundaryStage;
}

export interface CloudClearRuntimeCoordinatorDeps {
  getInMemoryClearBoundaryMs(sessionId: string): number | null | undefined;
  confirmClearBoundaryPersisted(sessionId: string, boundaryMs: number): void;
  beginRemoteInputClearGate(sessionId: string): void;
  endRemoteInputClearGate(sessionId: string): void;
  clearGoal(sessionId: string): void | Promise<void>;
  clearRuntimeState(sessionId: string, clearedAtMs: number): void;
  awaitQueueSnapshotPersistence(sessionId: string): Promise<void>;
  sealClearBoundary(sessionId: string): void;
}

export class CloudClearRuntimeCoordinator {
  private readonly states = new Map<string, CloudClearBoundaryEntry>();
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly deps: CloudClearRuntimeCoordinatorDeps) {}

  private withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate, () => gate);
    this.locks.set(sessionId, tail);
    return previous
      .catch(() => undefined)
      .then(() => task())
      .finally(() => {
        release();
        if (this.locks.get(sessionId) === tail) {
          this.locks.delete(sessionId);
        }
      });
  }

  private clearTrackedBoundaryIfCovered(sessionId: string, boundaryMs: number): void {
    const entry = this.states.get(sessionId);
    if (entry && entry.boundaryMs <= boundaryMs) {
      this.states.delete(sessionId);
    }
  }

  private isSupersededInMemory(sessionId: string, clearedAtMs: number): boolean {
    const inMemory = this.deps.getInMemoryClearBoundaryMs(sessionId);
    if (typeof inMemory !== 'number' || inMemory < clearedAtMs) return false;
    const entry = this.states.get(sessionId);
    return entry === undefined || inMemory > entry.boundaryMs || clearedAtMs < entry.boundaryMs;
  }

  runLocalClear<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    return this.withSessionLock(sessionId, task);
  }

  noteLocalClear(sessionId: string, boundaryMs: number): void {
    this.clearTrackedBoundaryIfCovered(sessionId, boundaryMs);
  }

  shouldDeferPendingBoundaryPersist(
    sessionId: string,
    inMemoryMs: number,
    persistedMs: number | null | undefined,
  ): boolean {
    const entry = this.states.get(sessionId);
    if (!entry) return false;
    if (typeof persistedMs === 'number' && persistedMs >= entry.boundaryMs) {
      this.states.delete(sessionId);
      return false;
    }
    if (inMemoryMs > entry.boundaryMs) {
      this.states.delete(sessionId);
      return false;
    }
    return entry.stage !== 'snapshot-persisted';
  }

  notePendingBoundaryPersisted(sessionId: string, boundaryMs: number): void {
    this.clearTrackedBoundaryIfCovered(sessionId, boundaryMs);
  }

  private async finishSnapshotAndPersist(
    sessionId: string,
    clearedAtMs: number,
    recheckBoundary: () => Promise<boolean>,
    persistClear: () => Promise<void>,
  ): Promise<boolean> {
    await this.deps.awaitQueueSnapshotPersistence(sessionId);
    if (this.states.get(sessionId)?.boundaryMs === clearedAtMs) {
      this.states.set(sessionId, { boundaryMs: clearedAtMs, stage: 'snapshot-persisted' });
    }
    if (!(await recheckBoundary())) {
      this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
      return false;
    }
    if (this.isSupersededInMemory(sessionId, clearedAtMs)) {
      this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
      return false;
    }
    await persistClear();
    this.deps.confirmClearBoundaryPersisted(sessionId, clearedAtMs);
    this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
    return true;
  }

  runCloudClear(
    sessionId: string,
    clearedAtMs: number,
    recheckBoundary: () => Promise<boolean>,
    persistClear: () => Promise<void>,
  ): Promise<boolean> {
    return this.withSessionLock(sessionId, async () => {
      this.deps.beginRemoteInputClearGate(sessionId);
      try {
        if (this.isSupersededInMemory(sessionId, clearedAtMs)) {
          this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
          return false;
        }
        if (!(await recheckBoundary())) {
          this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
          return false;
        }
        if (this.isSupersededInMemory(sessionId, clearedAtMs)) {
          this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
          return false;
        }

        const existing = this.states.get(sessionId);
        if (existing && existing.boundaryMs === clearedAtMs && existing.stage === 'snapshot-persisted') {
          await persistClear();
          this.deps.confirmClearBoundaryPersisted(sessionId, clearedAtMs);
          this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
          return true;
        }
        if (existing && existing.boundaryMs === clearedAtMs && existing.stage === 'runtime-cleared') {
          return await this.finishSnapshotAndPersist(sessionId, clearedAtMs, recheckBoundary, persistClear);
        }

        await Promise.resolve(this.deps.clearGoal(sessionId));
        if (!(await recheckBoundary())) {
          this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
          return false;
        }
        if (this.isSupersededInMemory(sessionId, clearedAtMs)) {
          this.clearTrackedBoundaryIfCovered(sessionId, clearedAtMs);
          return false;
        }

        this.states.set(sessionId, { boundaryMs: clearedAtMs, stage: 'cleaning' });
        try {
          this.deps.clearRuntimeState(sessionId, clearedAtMs);
          if (this.states.get(sessionId)?.boundaryMs === clearedAtMs) {
            this.states.set(sessionId, { boundaryMs: clearedAtMs, stage: 'runtime-cleared' });
          }
          return await this.finishSnapshotAndPersist(sessionId, clearedAtMs, recheckBoundary, persistClear);
        } finally {
          this.deps.sealClearBoundary(sessionId);
        }
      } finally {
        this.deps.endRemoteInputClearGate(sessionId);
      }
    });
  }
}
