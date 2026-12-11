import type { Effort } from '@/lib/userPreferences.types';

export type ApplyRuntimeEffort = (sessionId: string, effort: Effort) => Promise<unknown>;

export function isSessionScopeCurrent(
  sourceSessionId: string | undefined,
  currentSessionId: string | undefined,
): boolean {
  return sourceSessionId === currentSessionId;
}

export interface EffortChangeCoordinator {
  enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  getCommittedEffort(sessionId: string): Effort | undefined;
  setCommittedEffort(sessionId: string, effort: Effort): void;
  adoptExternalEffort(sessionId: string, effort: Effort, applyRuntime: ApplyRuntimeEffort): void;
  publishRuntimeEffort(sessionId: string, effort: Effort, applyRuntime: ApplyRuntimeEffort): void;
  suppressRuntimeEffort(sessionId: string): void;
  isRuntimeDirty(sessionId: string): boolean;
  awaitRuntimeSettled(sessionId: string): Promise<void>;
}

export interface EffortChangePipeline {
  persist(sessionId: string, effort: Effort): Promise<unknown>;
  applyRuntime?: ApplyRuntimeEffort;
  onCommitted(sessionId: string, effort: Effort): void;
}

interface RuntimeTarget {
  effort: Effort;
  applyRuntime: ApplyRuntimeEffort;
}

interface SessionLane {
  commitTail: Promise<void>;
  committedEffort?: Effort;
  runtimeRevision: number;
  latestRuntimeTarget?: RuntimeTarget;
  runtimeDirty: boolean;
  runtimeAttempts: Set<Promise<void>>;
}

function createSessionLane(): SessionLane {
  return {
    commitTail: Promise.resolve(),
    runtimeRevision: 0,
    runtimeDirty: false,
    runtimeAttempts: new Set(),
  };
}

function trackRuntimeAttempt(lane: SessionLane, attempt: Promise<void>): void {
  lane.runtimeAttempts.add(attempt);
  void attempt.finally(() => lane.runtimeAttempts.delete(attempt));
}

function startRuntimeAttempt(
  lane: SessionLane,
  sessionId: string,
  revision: number,
  target: RuntimeTarget,
): void {
  let attempt: Promise<unknown>;
  try {
    attempt = target.applyRuntime(sessionId, target.effort);
  } catch {
    if (revision === lane.runtimeRevision) lane.runtimeDirty = true;
    return;
  }

  const settled = attempt.then(
    () => {
      if (revision === lane.runtimeRevision) {
        lane.runtimeDirty = false;
        return;
      }
      const latestTarget = lane.latestRuntimeTarget;
      if (!latestTarget) return;
      startRuntimeAttempt(lane, sessionId, lane.runtimeRevision, latestTarget);
    },
    () => {
      if (revision === lane.runtimeRevision) lane.runtimeDirty = true;
    },
  );
  trackRuntimeAttempt(lane, settled);
}

export function createEffortChangeCoordinator(): EffortChangeCoordinator {
  const lanes = new Map<string, SessionLane>();
  const getLane = (sessionId: string): SessionLane => {
    let lane = lanes.get(sessionId);
    if (!lane) {
      lane = createSessionLane();
      lanes.set(sessionId, lane);
    }
    return lane;
  };

  return {
    enqueue(sessionId, task) {
      const lane = getLane(sessionId);
      const result = lane.commitTail.then(task, task);
      lane.commitTail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    getCommittedEffort(sessionId) {
      return getLane(sessionId).committedEffort;
    },
    setCommittedEffort(sessionId, effort) {
      getLane(sessionId).committedEffort = effort;
    },
    adoptExternalEffort(sessionId, effort, applyRuntime) {
      const lane = getLane(sessionId);
      if (lane.committedEffort === effort) return;
      lane.committedEffort = effort;
      lane.runtimeDirty = false;

      if (!lane.latestRuntimeTarget) return;
      lane.runtimeRevision += 1;
      const target = { effort, applyRuntime };
      lane.latestRuntimeTarget = target;
      startRuntimeAttempt(lane, sessionId, lane.runtimeRevision, target);
    },
    publishRuntimeEffort(sessionId, effort, applyRuntime) {
      const lane = getLane(sessionId);
      lane.runtimeRevision += 1;
      lane.runtimeDirty = false;
      const target = { effort, applyRuntime };
      lane.latestRuntimeTarget = target;
      startRuntimeAttempt(lane, sessionId, lane.runtimeRevision, target);
    },
    suppressRuntimeEffort(sessionId) {
      const lane = getLane(sessionId);
      lane.runtimeRevision += 1;
      lane.latestRuntimeTarget = undefined;
      lane.runtimeDirty = false;
    },
    isRuntimeDirty(sessionId) {
      return getLane(sessionId).runtimeDirty;
    },
    async awaitRuntimeSettled(sessionId) {
      const lane = getLane(sessionId);
      for (;;) {
        const commitTail = lane.commitTail;
        await commitTail;
        const runtimeAttempts = [...lane.runtimeAttempts];
        if (runtimeAttempts.length > 0) await Promise.allSettled(runtimeAttempts);
        if (commitTail === lane.commitTail && lane.runtimeAttempts.size === 0) return;
      }
    },
  };
}

const sharedEffortChangeCoordinator = createEffortChangeCoordinator();

export function getEffortChangeCoordinator(): EffortChangeCoordinator {
  return sharedEffortChangeCoordinator;
}

export function enqueueEffortChange(
  coordinator: EffortChangeCoordinator,
  sessionId: string,
  effort: Effort,
  pipeline: EffortChangePipeline,
): Promise<void> {
  return coordinator.enqueue(sessionId, async () => {
    await pipeline.persist(sessionId, effort);
    coordinator.setCommittedEffort(sessionId, effort);
    pipeline.onCommitted(sessionId, effort);
    if (pipeline.applyRuntime) {
      coordinator.publishRuntimeEffort(sessionId, effort, pipeline.applyRuntime);
    } else {
      coordinator.suppressRuntimeEffort(sessionId);
    }
  });
}
