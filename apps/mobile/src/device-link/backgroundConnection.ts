export const BACKGROUND_STOP_GRACE_MS = 2_500;
export const BACKGROUND_TRANSITION_TIMEOUT_MS = 4_000;
export const BACKGROUND_SHORT_KEEPALIVE_MS = 12_000;
export const BACKGROUND_SUSPEND_DRIFT_TICK_MS = 1_000;
export const BACKGROUND_SUSPEND_DRIFT_THRESHOLD_MS = 2_500;

export interface BackgroundKeepAliveLease {
  granted: boolean;
  budgetMs: number;
  end(): void;
}

export interface BackgroundConnectionDiagnostic {
  phase:
    | "background"
    | "keepalive-granted"
    | "release-settled"
    | "grace-fired"
    | "stop"
    | "active";
  generation: number;
  elapsedMs: number;
  reason?:
    | "grace"
    | "suspended"
    | "hold-released"
    | "lease-expiring"
    | "connection-lost";
  held?: boolean;
  releases?: number;
  transitions?: number;
  failed?: number;
  releaseOutcome?: "settled" | "timed-out";
  budgetMs?: number;
  driftMs?: number;
  keepAlive?: boolean;
}

interface BackgroundConnectionOptions {
  isBackground(): boolean;
  releaseTopics(): Promise<void>[];
  pendingTransitions?(): Promise<void>[];
  stop(): void;
  connect(reason: "active" | "hold"): void;
  isHeld?(): boolean;
  canKeepAlive?(): boolean;
  shortKeepAliveMs?: number;
  beginKeepAliveLease?(
    maxMs: number,
    options: { onExpiring: () => void },
  ): Promise<BackgroundKeepAliveLease>;
  suspendDriftTickMs?: number;
  suspendDriftThresholdMs?: number;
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
  let driftTimer: ReturnType<typeof setInterval> | null = null;
  let activeLease: BackgroundKeepAliveLease | null = null;
  let keepAliveGranted = false;
  let stoppedInBackground = false;
  let connectionLostInBackground = false;
  let driftDetected = false;
  let lastAliveTickAt: number | null = null;
  let lastObservedDriftMs = 0;
  let suspendStopReportedAt: number | null = null;
  let stopScheduleRevision = 0;
  let shutdownStarted = false;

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
  const clearStopTimers = () => {
    stopScheduleRevision += 1;
    if (stopTimer !== null) clearTimeout(stopTimer);
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    stopTimer = releaseTimer = null;
  };
  const clearDriftTimer = () => {
    if (driftTimer !== null) clearInterval(driftTimer);
    driftTimer = null;
  };
  const clearTimers = () => {
    clearStopTimers();
    clearDriftTimer();
  };
  const releaseLease = () => {
    const lease = activeLease;
    activeLease = null;
    if (lease) {
      try {
        lease.end();
      } catch {
      }
    }
  };
  const resetBackgroundTracking = () => {
    stoppedInBackground = false;
    connectionLostInBackground = false;
    keepAliveGranted = false;
    driftDetected = false;
    lastAliveTickAt = null;
    lastObservedDriftMs = 0;
    suspendStopReportedAt = null;
    shutdownStarted = false;
  };

  const stopImmediatelyInBackground = (
    captured: number,
    reason: "suspended" | "lease-expiring" | "connection-lost",
    extra: Partial<BackgroundConnectionDiagnostic> = {},
    interruptGracefulShutdown = false,
  ) => {
    if (
      generation !== captured
      || stoppedInBackground
      || (shutdownStarted && !interruptGracefulShutdown)
    ) return;
    shutdownStarted = true;
    clearTimers();
    releaseLease();
    if (!options.isBackground() || options.isHeld?.()) return;
    stoppedInBackground = true;
    if (reason === "suspended") {
      suspendStopReportedAt = Date.now();
    }
    report("stop", { reason, ...extra });
    options.stop();
  };

  const scheduleGraceStop = (
    captured: number,
    delayMs: number,
    transitionBudgetMs = Math.max(
      BACKGROUND_TRANSITION_TIMEOUT_MS,
      options.graceMs + options.releaseWaitMs,
    ),
  ) => {
    clearStopTimers();
    const scheduleRevision = stopScheduleRevision;
    stopTimer = setTimeout(() => {
      stopTimer = null;
      if (
        scheduleRevision !== stopScheduleRevision
        || !options.isBackground()
        || generation !== captured
        || stoppedInBackground
      ) {
        return;
      }
      shutdownStarted = true;
      const transitions = options.pendingTransitions?.() ?? [];
      report("grace-fired", { transitions: transitions.length });
      const topicReleases = options.releaseTopics();
      const releases = Promise.allSettled([...topicReleases, ...transitions]);
      const remainingTransitionMs = transitions.length
        ? Math.max(0, transitionBudgetMs - (Date.now() - backgroundAt!))
        : 0;
      const boundedWait = new Promise<void>((resolve) => {
        releaseTimer = setTimeout(
          resolve,
          transitions.length ? remainingTransitionMs : options.releaseWaitMs,
        );
      });
      void Promise.race([releases, boundedWait]).then((result) => {
        if (generation !== captured || scheduleRevision !== stopScheduleRevision) return;
        clearTimers();
        releaseLease();
        if (options.isBackground() && options.isHeld?.()) {
          report("grace-fired", { held: true });
        } else if (options.isBackground() && !stoppedInBackground) {
          stoppedInBackground = true;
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
    }, Math.max(0, delayMs));
  };

  return {
    background(backgroundOptions?: { allowShortKeepAlive?: boolean }) {
      clearTimers();
      releaseLease();
      resetBackgroundTracking();
      const captured = ++generation;
      backgroundAt = Date.now();
      const initialReleases = options.releaseTopics();
      report("background", { releases: initialReleases.length });
      const initialReleasesSettled = Promise.allSettled(initialReleases);
      void initialReleasesSettled.then((results) => {
        if (captured !== generation) return;
        report("release-settled", {
          releases: results.length,
          failed: results.filter((result) => result.status === "rejected")
            .length,
        });
      });
      scheduleGraceStop(captured, options.graceMs);

      const shortKeepAliveMs = options.shortKeepAliveMs ?? 0;
      const allowShortKeepAlive =
        backgroundOptions?.allowShortKeepAlive === true
        && shortKeepAliveMs > options.graceMs
        && typeof options.beginKeepAliveLease === "function"
        && (options.canKeepAlive?.() ?? true);
      if (!allowShortKeepAlive) return;

      const requestedBudgetMs = shortKeepAliveMs + options.releaseWaitMs;
      const startKeepAlive = (results?: PromiseSettledResult<void>[]) => {
        if (
          results?.some((result) => result.status === "rejected")
          || captured !== generation
          || !options.isBackground()
          || stoppedInBackground
          || shutdownStarted
          || connectionLostInBackground
          || driftDetected
        ) {
          return;
        }
        return options.beginKeepAliveLease!(requestedBudgetMs, {
          onExpiring: () => {
            stopImmediatelyInBackground(captured, "lease-expiring", {}, true);
          },
        }).then((lease) => {
          if (
            captured !== generation
            || !options.isBackground()
            || stoppedInBackground
            || shutdownStarted
            || connectionLostInBackground
            || driftDetected
          ) {
            try {
              lease.end();
            } catch {
            }
            return;
          }
          const stopDelayFromBackground = Math.min(
            shortKeepAliveMs,
            lease.budgetMs - options.releaseWaitMs,
          );
          if (!lease.granted || stopDelayFromBackground <= options.graceMs) {
            try {
              lease.end();
            } catch {
            }
            return;
          }
          activeLease = lease;
          keepAliveGranted = true;
          const tickMs =
            options.suspendDriftTickMs ?? BACKGROUND_SUSPEND_DRIFT_TICK_MS;
          const driftThresholdMs =
            options.suspendDriftThresholdMs ?? BACKGROUND_SUSPEND_DRIFT_THRESHOLD_MS;
          lastAliveTickAt = Date.now();
          driftTimer = setInterval(() => {
            if (captured !== generation || !options.isBackground() || stoppedInBackground) {
              clearDriftTimer();
              return;
            }
            const now = Date.now();
            const gapMs = Math.max(0, now - (lastAliveTickAt ?? now));
            lastAliveTickAt = now;
            if (gapMs > tickMs + driftThresholdMs) {
              driftDetected = true;
              lastObservedDriftMs = gapMs;
              stopImmediatelyInBackground(captured, "suspended", {
                driftMs: gapMs,
              });
            }
          }, tickMs);
          const remainingDelayMs = Math.max(
            0,
            backgroundAt! + stopDelayFromBackground - Date.now(),
          );
          scheduleGraceStop(
            captured,
            remainingDelayMs,
            Math.max(
              BACKGROUND_TRANSITION_TIMEOUT_MS,
              stopDelayFromBackground + options.releaseWaitMs,
            ),
          );
          report("keepalive-granted", { budgetMs: stopDelayFromBackground });
        }).catch(() => undefined);
      };
      if (initialReleases.length === 0) {
        void startKeepAlive();
      } else {
        void initialReleasesSettled.then((results) => startKeepAlive(results));
      }
    },
    active() {
      const backgroundGeneration = generation;
      const now = Date.now();
      const elapsed =
        backgroundAt === null ? 0 : Math.max(0, now - backgroundAt);
      const tickMs =
        options.suspendDriftTickMs ?? BACKGROUND_SUSPEND_DRIFT_TICK_MS;
      const driftThresholdMs =
        options.suspendDriftThresholdMs ?? BACKGROUND_SUSPEND_DRIFT_THRESHOLD_MS;
      const activeTickGapMs =
        keepAliveGranted && lastAliveTickAt !== null
          ? Math.max(0, now - lastAliveTickAt)
          : 0;
      const observedDriftMs = Math.max(
        lastObservedDriftMs,
        activeTickGapMs > tickMs + driftThresholdMs ? activeTickGapMs : 0,
      );
      const observedSuspendDrift =
        keepAliveGranted && (driftDetected || observedDriftMs > 0);
      const keepAliveStillLive =
        keepAliveGranted && !stoppedInBackground && !observedSuspendDrift;
      const recentlyReportedSuspend =
        stoppedInBackground
        && suspendStopReportedAt !== null
        && now - suspendStopReportedAt < 2_000;
      const shouldStopForSuspend =
        !options.isHeld?.()
        && !recentlyReportedSuspend
        && (
          observedSuspendDrift
          || (elapsed > options.suspendMs && !keepAliveStillLive)
        );
      report(
        "active",
        keepAliveGranted
          ? {
              keepAlive: keepAliveStillLive,
              ...(observedDriftMs > 0 ? { driftMs: observedDriftMs } : {}),
            }
          : {},
      );
      backgroundAt = null;
      generation += 1;
      clearTimers();
      releaseLease();
      resetBackgroundTracking();
      if (shouldStopForSuspend) {
        report("stop", {
          reason: "suspended",
          elapsedMs: elapsed,
          generation: backgroundGeneration,
          ...(observedDriftMs > 0 ? { driftMs: observedDriftMs } : {}),
        });
        options.stop();
      }
      options.connect("active");
    },
    noteConnectionLost() {
      if (!options.isBackground() || stoppedInBackground) {
        return;
      }
      connectionLostInBackground = true;
      if (!keepAliveGranted) {
        return;
      }
      stopImmediatelyInBackground(generation, "connection-lost");
    },
    held() {
      if (options.isBackground()) options.connect("hold");
    },
    unheld() {
      if (stopTimer !== null || releaseTimer !== null) return;
      if (!options.isBackground() || options.isHeld?.()) return;
      stoppedInBackground = true;
      report("stop", { reason: "hold-released" });
      options.stop();
    },
    dispose() {
      generation += 1;
      backgroundAt = null;
      clearTimers();
      releaseLease();
      resetBackgroundTracking();
    },
  };
}
