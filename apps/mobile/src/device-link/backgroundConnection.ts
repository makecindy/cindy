export const BACKGROUND_STOP_GRACE_MS = 12_000;
export const BACKGROUND_TRANSITION_TIMEOUT_MS = 4_000;

export interface BackgroundConnectionDiagnostic {
  phase: "background" | "release-settled" | "grace-fired" | "stop" | "active";
  generation: number;
  elapsedMs: number;
  reason?: "grace" | "suspended" | "hold-released";
  held?: boolean;
  releases?: number;
  transitions?: number;
  failed?: number;
  releaseOutcome?: "settled" | "timed-out";
}

interface BackgroundConnectionOptions {
  isBackground(): boolean;
  releaseTopics(): Promise<void>[];
  pendingTransitions?(): Promise<void>[];
  stop(): void;
  connect(reason: "active" | "hold"): void;
  isHeld?(): boolean;
  graceMs: number;
  releaseWaitMs: number;
  suspendMs: number;
  report?(event: BackgroundConnectionDiagnostic): void;
}

export function createBackgroundConnection(
  options: BackgroundConnectionOptions,
) {
  let backgroundAt: number | null = null;
  let generation = 0;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;
  const report = (
    phase: BackgroundConnectionDiagnostic["phase"],
    extra: Partial<BackgroundConnectionDiagnostic> = {},
  ) => {
    try {
      options.report?.({
        phase,
        generation,
        elapsedMs:
          backgroundAt === null ? 0 : Math.max(0, Date.now() - backgroundAt),
        ...extra,
      });
    } catch {
    }
  };
  const clearTimers = () => {
    if (stopTimer !== null) clearTimeout(stopTimer);
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    stopTimer = releaseTimer = null;
  };
  return {
    background() {
      clearTimers();
      const captured = ++generation;
      backgroundAt = Date.now();
      const initialReleases = options.releaseTopics();
      report("background", { releases: initialReleases.length });
      void Promise.allSettled(initialReleases).then((results) => {
        if (captured !== generation) return;
        report("release-settled", {
          releases: results.length,
          failed: results.filter((result) => result.status === "rejected")
            .length,
        });
      });
      stopTimer = setTimeout(() => {
        stopTimer = null;
        if (!options.isBackground() || generation !== captured) return;
        const transitions = options.pendingTransitions?.() ?? [];
        report("grace-fired", { transitions: transitions.length });
        const topicReleases = options.releaseTopics();
        const releases = Promise.allSettled([...topicReleases, ...transitions]);
        const transitionBudgetMs = Math.max(
          BACKGROUND_TRANSITION_TIMEOUT_MS,
          options.graceMs + options.releaseWaitMs,
        );
        const remainingTransitionMs = transitions.length
          ? Math.max(
              0,
              transitionBudgetMs - (Date.now() - backgroundAt!),
            )
          : 0;
        const boundedWait = new Promise<void>((resolve) => {
          releaseTimer = setTimeout(
            resolve,
            transitions.length ? remainingTransitionMs : options.releaseWaitMs,
          );
        });
        void Promise.race([releases, boundedWait]).then((result) => {
          if (generation !== captured) return;
          clearTimers();
          if (options.isBackground() && options.isHeld?.()) {
            report("grace-fired", { held: true });
          } else if (options.isBackground()) {
            report("stop", {
              reason: "grace",
              releaseOutcome: Array.isArray(result) ? "settled" : "timed-out",
              ...(Array.isArray(result)
                ? {
                    releases: topicReleases.length,
                    failed: result
                      .slice(0, topicReleases.length)
                      .filter((entry) => entry.status === "rejected").length,
                  }
                : {}),
            });
            options.stop();
          }
        });
      }, options.graceMs);
    },
    active() {
      const backgroundGeneration = generation;
      const elapsed = backgroundAt === null ? 0 : Date.now() - backgroundAt;
      report("active");
      backgroundAt = null;
      generation += 1;
      clearTimers();
      if (elapsed > options.suspendMs && !options.isHeld?.()) {
        report("stop", {
          reason: "suspended",
          elapsedMs: elapsed,
          generation: backgroundGeneration,
        });
        options.stop();
      }
      options.connect("active");
    },
    held() {
      if (options.isBackground()) options.connect("hold");
    },
    unheld() {
      if (stopTimer !== null || releaseTimer !== null) return;
      if (!options.isBackground() || options.isHeld?.()) return;
      report("stop", { reason: "hold-released" });
      options.stop();
    },
    dispose() {
      generation += 1;
      backgroundAt = null;
      clearTimers();
    },
  };
}
