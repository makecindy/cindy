export type SessionMessageReclaimReason =
  | 'detail-blur'
  | 'session-switch'
  | 'app-background';

export interface SessionMessageAuthority {
  readonly sessionId: string;
  readonly generation: number;
}

export interface SessionMessageUnenteredAuthority extends SessionMessageAuthority {
  readonly resetEpoch: number;
}

export interface SessionMessageWorkLease {
  update(active: boolean): void;
  release(): void;
}

type Reclaimer = (sessionId: string, reason: SessionMessageReclaimReason) => boolean;

interface SessionLifecycleState {
  generation: number;
  visible: boolean;
  pendingReclaim: SessionMessageReclaimReason | null;
  work: Map<symbol, boolean>;
  workEpoch: number;
  reclaimScheduled: boolean;
}

function createState(): SessionLifecycleState {
  return {
    generation: 0,
    visible: false,
    pendingReclaim: null,
    work: new Map(),
    workEpoch: 0,
    reclaimScheduled: false,
  };
}

export function createSessionMessageLifecycleController() {
  const states = new Map<string, SessionLifecycleState>();
  const listeners = new Set<() => void>();
  let reclaimer: Reclaimer | null = null;
  let nextGeneration = 0;
  let resetEpoch = 0;

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const stateFor = (sessionId: string): SessionLifecycleState => {
    let state = states.get(sessionId);
    if (!state) {
      state = createState();
      states.set(sessionId, state);
    }
    return state;
  };

  const hasWork = (state: SessionLifecycleState): boolean => {
    for (const active of state.work.values()) {
      if (active) return true;
    }
    return false;
  };

  const schedulePendingReclaim = (sessionId: string): void => {
    const state = states.get(sessionId);
    if (
      !state
      || state.reclaimScheduled
      || state.visible
      || state.pendingReclaim === null
      || hasWork(state)
    ) return;
    state.reclaimScheduled = true;
    const generationAtSchedule = state.generation;
    queueMicrotask(() => {
      const current = states.get(sessionId);
      if (!current) return;
      current.reclaimScheduled = false;
      if (current.generation !== generationAtSchedule) {
        schedulePendingReclaim(sessionId);
        return;
      }
      if (
        current.visible
        || current.pendingReclaim === null
        || hasWork(current)
      ) return;
      const reason = current.pendingReclaim;
      if (reclaimer?.(sessionId, reason) === true) current.pendingReclaim = null;
    });
  };

  return {
    setReclaimer(next: Reclaimer | null): void {
      reclaimer = next;
    },

    enter(sessionId: string): SessionMessageAuthority {
      const state = stateFor(sessionId);
      state.generation = ++nextGeneration;
      state.visible = true;
      state.pendingReclaim = null;
      notify();
      return { sessionId, generation: state.generation };
    },

    leave(
      sessionId: string,
      reason: SessionMessageReclaimReason,
      token?: SessionMessageAuthority | null,
    ): boolean {
      const state = stateFor(sessionId);
      if (token && (
        token.sessionId !== sessionId
        || token.generation !== state.generation
        || !state.visible
      )) return false;
      state.generation = ++nextGeneration;
      state.visible = false;
      state.pendingReclaim = reason;
      notify();
      schedulePendingReclaim(sessionId);
      return true;
    },

    capture(sessionId: string): SessionMessageAuthority {
      return { sessionId, generation: states.get(sessionId)?.generation ?? 0 };
    },

    captureUnentered(sessionId: string): SessionMessageUnenteredAuthority {
      return { sessionId, generation: states.get(sessionId)?.generation ?? 0, resetEpoch };
    },

    canCommit(authority: SessionMessageAuthority | null | undefined): boolean {
      if (!authority) return false;
      const state = states.get(authority.sessionId);
      return state?.visible === true && state.generation === authority.generation;
    },

    canCommitUnentered(
      authority: SessionMessageUnenteredAuthority | null | undefined,
    ): boolean {
      if (!authority || authority.resetEpoch !== resetEpoch) return false;
      const state = states.get(authority.sessionId);
      return !state?.visible && (state?.generation ?? 0) === 0 && authority.generation === 0;
    },

    isVisible(sessionId: string): boolean {
      return states.get(sessionId)?.visible === true;
    },

    hasEntered(sessionId: string): boolean {
      return (states.get(sessionId)?.generation ?? 0) > 0;
    },

    getSnapshot(sessionId: string): string {
      const state = states.get(sessionId);
      return `${state?.generation ?? 0}:${state?.visible ? 1 : 0}`;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    hasLocalWork(sessionId: string): boolean {
      const state = states.get(sessionId);
      return state !== undefined && hasWork(state);
    },

    acquireWork(sessionId: string, active = false): SessionMessageWorkLease {
      const state = stateFor(sessionId);
      const id = Symbol(sessionId);
      const workEpoch = state.workEpoch;
      let released = false;
      state.work.set(id, active);
      return {
        update(nextActive: boolean): void {
          if (released) return;
          const current = states.get(sessionId);
          if (!current || current !== state || current.workEpoch !== workEpoch) return;
          current.work.set(id, nextActive);
          if (!nextActive) schedulePendingReclaim(sessionId);
        },
        release(): void {
          if (released) return;
          released = true;
          const current = states.get(sessionId);
          if (!current || current !== state || current.workEpoch !== workEpoch) return;
          current.work.delete(id);
          schedulePendingReclaim(sessionId);
        },
      };
    },

    retryPendingReclaim(sessionId: string): void {
      schedulePendingReclaim(sessionId);
    },

    forget(sessionId: string): void {
      const state = stateFor(sessionId);
      state.generation = ++nextGeneration;
      state.visible = false;
      state.pendingReclaim = null;
      state.work.clear();
      state.workEpoch += 1;
      state.reclaimScheduled = false;
      notify();
    },

    reset(): void {
      resetEpoch += 1;
      states.clear();
      notify();
    },

    inspect(sessionId: string): {
      generation: number;
      visible: boolean;
      pendingReclaim: SessionMessageReclaimReason | null;
      workCount: number;
    } {
      const state = stateFor(sessionId);
      return {
        generation: state.generation,
        visible: state.visible,
        pendingReclaim: state.pendingReclaim,
        workCount: [...state.work.values()].filter(Boolean).length,
      };
    },
  };
}

export const sessionMessageLifecycle = createSessionMessageLifecycleController();
