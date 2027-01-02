export type SleepAwareMode = 'off' | 'shadow' | 'enforce';
export type SleepState = 'awake' | 'asleep' | 'waking';
export type SystemPresence = 'active' | 'locked' | 'asleep';
type SleepEvent = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen';
type TransitionReason = 'suspend' | 'resume' | 'unlock' | 'user-input' | 'stable' | 'clock-fallback' | 'false-wake-reverted';

export const SLEEP_AWARE_MODE: Readonly<Record<'darwin' | 'other', SleepAwareMode>> = {
  darwin: 'shadow',
  other: 'off',
};
export const SLEEP_WAKE_STABLE_MS = 20_000;
export const SLEEP_CLOCK_FALLBACK_MS = 30 * 60_000;
export const SLEEP_CANCEL_INPUT_GRACE_MS = 30_000;
export const SLEEP_INPUT_CONFIRMATION_MS = 8_000;
export const SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS = 120_000;
export const SLEEP_SCHEDULER_RESUME_FALLBACK_MS = 120_000;
export const SLEEP_FALSE_WAKE_WINDOW_MS = 60_000;
export const SLEEP_SAMPLE_INTERVAL_MS = 1_000;
const CLOCK_GAP_MS = 3 * SLEEP_SAMPLE_INTERVAL_MS;
const IDLE_TIME_PRECISION_MS = 1000;
const RECENT_INPUT_IDLE_SECONDS = 1;

type SchedulerWake = {
  at: number;
  suspendedAt: number;
  reason: 'unlock' | 'user-input' | 'resume-fallback' | 'clock-fallback';
};

type SchedulerWakeWait = {
  suspendedAt: number;
  resumed: boolean;
  lastSampleAt: number;
  stableSince: number;
  inputAfter: number;
  inputSince?: number;
};

type SleepLogFields = Record<string, string | number | boolean>;
export type SleepDecision =
  | 'would-hold'
  | 'would-not-count'
  | 'would-not-switch'
  | 'would-defer'
  | 'would-keep-holding';

export type ObserveSleepDecision = (decision: SleepDecision, fields?: SleepLogFields) => void;

export interface SleepAwareDeps {
  platform: NodeJS.Platform;
  mode?: SleepAwareMode;
  subscribe(event: SleepEvent, listener: () => void): () => void;
  now(): number;
  monotonicNow?(): number;
  getSystemIdleTime(): number;
  isScreenLocked?(): boolean;
  startSampling(listener: () => void, intervalMs: number): () => void;
  log(message: string, fields: SleepLogFields): void;
}

export function resolveSleepAwareMode(platform: NodeJS.Platform, requested?: string): SleepAwareMode {
  if (platform !== 'darwin') return SLEEP_AWARE_MODE.other;
  return requested === 'enforce' || requested === 'off' ? requested : SLEEP_AWARE_MODE.darwin;
}

export interface SleepWorkGate {
  isHeld(): boolean;
  isEnforcing?(): boolean;
  subscribeAwake(listener: () => void): () => void;
}

export function isLocalSleepExecution(
  { createOpts, sharedTaskAuthor }: {
    createOpts: { remoteHostId?: string | null; agentDeviceId?: string | null };
    sharedTaskAuthor?: unknown;
  },
  selfDeviceId: string | null | undefined,
): boolean {
  return !sharedTaskAuthor && !createOpts.remoteHostId &&
    (!createOpts.agentDeviceId || createOpts.agentDeviceId === selfDeviceId);
}

export const OFF_SLEEP_WORK_GATE: SleepWorkGate = {
  isHeld: () => false,
  subscribeAwake: () => () => {},
};

function inputOccurredAfter(now: number, idleSeconds: number, boundary: number): boolean {
  return idleSeconds >= 0 && idleSeconds * 1000 + IDLE_TIME_PRECISION_MS < now - boundary;
}

export function createSleepAware(deps: SleepAwareDeps) {
  const mode = resolveSleepAwareMode(deps.platform, deps.mode);
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  let state: SleepState = 'awake';
  let lastSampleAt = 0;
  let continuousSince = 0;
  let resumedAt = 0;
  let lastSuspendAt: number | undefined;
  let lastResumeAt: number | undefined;
  let observedSleepGap = false;
  let screenLocked = false;
  let recentInputSince: number | undefined;
  let loggedAsleepInput = false;
  let sleepStartedAt: number | undefined;
  let elapsedSleepMs = 0;
  let powerSuspendedAt: number | undefined;
  let powerSuspendedMs = 0;
  let revertedPowerSuspend: { startedAt: number; addedMs: number } | undefined;
  let observeWakeUntil: number | undefined;
  let confirmedWake: { at: number; reason: TransitionReason } | undefined;
  const listeners = new Set<(state: SleepState) => void>();
  let asleepSegmentStartedAt: number | undefined;
  let stopSampling: (() => void) | undefined;
  let schedulerWait: SchedulerWakeWait | undefined;
  let schedulerWake: SchedulerWake | undefined;
  let remoteWakeHeldAt: number | undefined;
  let elapsedRemoteSleepMs = 0;
  const remoteWakeListeners = new Set<() => void>();

  const log = (message: string, fields: SleepLogFields) => {
    try { deps.log(message, fields); } catch {}
  };

  function closeAsleepSample() {
    if (asleepSegmentStartedAt !== undefined) {
      log('asleep wake segment', { durationMs: Math.max(0, lastSampleAt - asleepSegmentStartedAt) });
      asleepSegmentStartedAt = undefined;
    }
    loggedAsleepInput = false;
  }

  function stopSamplingIfIdle() {
    if (state !== 'awake' || observeWakeUntil !== undefined || schedulerWait) return;
    stopSampling?.();
    stopSampling = undefined;
  }

  function resetSchedulerWait(at: number, resumed: boolean, suspendedAt: number) {
    schedulerWake = undefined;
    schedulerWait = {
      suspendedAt, resumed, lastSampleAt: at, stableSince: at,
      inputAfter: resumed ? at : at + SLEEP_CANCEL_INPUT_GRACE_MS,
    };
  }

  function holdRemoteWake(at: number) {
    remoteWakeHeldAt ??= at;
  }

  function confirmRemoteWake(at: number, confirmedAwakeMs = 0) {
    if (remoteWakeHeldAt === undefined) return;
    elapsedRemoteSleepMs += Math.max(0, at - remoteWakeHeldAt - confirmedAwakeMs);
    remoteWakeHeldAt = undefined;
    for (const listener of [...remoteWakeListeners]) {
      try { listener(); } catch {}
    }
  }

  function confirmSchedulerWake(at: number, reason: SchedulerWake['reason']) {
    if (!schedulerWait) return;
    schedulerWake = { at, reason, suspendedAt: schedulerWait.suspendedAt };
    schedulerWait = undefined;
    confirmRemoteWake(at, reason === 'clock-fallback' ? SLEEP_CLOCK_FALLBACK_MS : 0);
    stopSamplingIfIdle();
  }

  function sampleSchedulerWake(now: number, idleSeconds: number) {
    const wait = schedulerWait;
    if (!wait) return;
    const gap = now - wait.lastSampleAt;
    if (gap < 0 || gap > CLOCK_GAP_MS) {
      wait.stableSince = wait.inputAfter = now;
      wait.inputSince = undefined;
    }
    wait.lastSampleAt = now;

    if (!screenLocked && idleSeconds <= RECENT_INPUT_IDLE_SECONDS && inputOccurredAfter(now, idleSeconds, wait.inputAfter)) {
      wait.inputSince ??= now;
    } else {
      wait.inputSince = undefined;
    }
    if (wait.inputSince !== undefined && now - wait.inputSince >= SLEEP_INPUT_CONFIRMATION_MS) {
      confirmSchedulerWake(now, 'user-input');
    } else if (now - wait.stableSince >= (wait.resumed ? SLEEP_SCHEDULER_RESUME_FALLBACK_MS : SLEEP_CLOCK_FALLBACK_MS)) {
      confirmSchedulerWake(now, wait.resumed ? 'resume-fallback' : 'clock-fallback');
    } else if (wait.resumed && now - wait.stableSince >= SLEEP_WAKE_STABLE_MS) {
      confirmRemoteWake(now);
    }
  }

  function finishPowerSuspend(confirmedAwakeMs = 0): { startedAt: number; addedMs: number } | undefined {
    if (powerSuspendedAt === undefined) return undefined;
    const startedAt = powerSuspendedAt;
    const addedMs = Math.max(0, monotonicNow() - startedAt - confirmedAwakeMs);
    powerSuspendedMs += addedMs;
    powerSuspendedAt = undefined;
    return { startedAt, addedMs };
  }

  function transition(next: SleepState, reason: TransitionReason, idleSeconds?: number) {
    if (state === next) return;
    const previous = state;
    closeAsleepSample();
    if (next === 'asleep' && previous === 'awake' && confirmedWake) {
      const sinceAwakeMs = deps.now() - confirmedWake.at;
      if (reason === 'suspend' && sinceAwakeMs >= 0 && sinceAwakeMs <= SLEEP_FALSE_WAKE_WINDOW_MS) {
        log('possible false wake', { reason: confirmedWake.reason, durationMs: sinceAwakeMs });
      }
      confirmedWake = undefined;
    }
    if (previous === 'waking' && next === 'asleep') {
      log('interrupted wake segment', { durationMs: Math.max(0, deps.now() - resumedAt) });
    }
    observeWakeUntil = undefined;
    recentInputSince = undefined;
    state = next;
    const transitionAt = deps.now();
    if (mode === 'enforce') {
      if (previous === 'awake') {
        sleepStartedAt = reason === 'false-wake-reverted' ? Math.min(lastSampleAt, transitionAt) : transitionAt;
      } else if (next === 'awake' && sleepStartedAt !== undefined) {
        elapsedSleepMs += Math.max(0, transitionAt - sleepStartedAt);
        sleepStartedAt = undefined;
      }
    }
    continuousSince = lastSampleAt = transitionAt;
    log('state changed', {
      from: previous, to: next, reason,
      ...(previous === 'waking' && next === 'awake' ? { sinceResumeMs: Math.max(0, lastSampleAt - resumedAt) } : {}),
      ...(reason === 'user-input' && idleSeconds !== undefined ? { idleSeconds } : {}),
    });
    if (next === 'awake') {
      const closedPowerSuspend = finishPowerSuspend(reason === 'clock-fallback' ? SLEEP_CLOCK_FALLBACK_MS : 0);
      revertedPowerSuspend = previous === 'asleep' ? closedPowerSuspend : undefined;
      confirmedWake = { at: lastSampleAt, reason };
      if (previous === 'asleep') {
        observeWakeUntil = lastSampleAt + SLEEP_UNCONFIRMED_WAKE_OBSERVE_MS;
      } else {
        stopSamplingIfIdle();
      }
    } else if (!stopSampling) {
      stopSampling = deps.startSampling(sample, SLEEP_SAMPLE_INTERVAL_MS);
    }
    for (const listener of [...listeners]) {
      try { listener(state); } catch {}
    }
  }

  function hasWakeInput(now: number, idleSeconds: number): boolean {
    const inputSince = state === 'asleep' && !observedSleepGap
      ? continuousSince + SLEEP_CANCEL_INPUT_GRACE_MS
      : continuousSince;
    const inputAfterBoundary = inputOccurredAfter(now, idleSeconds, inputSince);
    if (state !== 'asleep' || mode !== 'enforce') return inputAfterBoundary;
    if (!loggedAsleepInput && idleSeconds >= 0 && idleSeconds <= RECENT_INPUT_IDLE_SECONDS) {
      loggedAsleepInput = true;
      const reason = screenLocked
        ? 'screen-locked' : (inputAfterBoundary ? 'awaiting-sustained-input' : 'before-input-boundary');
      log('wake input observed', { idleSeconds, screenLocked, reason });
    }
    if (!inputAfterBoundary || screenLocked || idleSeconds > RECENT_INPUT_IDLE_SECONDS) {
      recentInputSince = undefined;
      return false;
    }
    recentInputSince ??= now;
    return now - recentInputSince >= SLEEP_INPUT_CONFIRMATION_MS;
  }

  function sample() {
    const now = deps.now();
    let idleSeconds = Number.POSITIVE_INFINITY;
    if (schedulerWait || state !== 'awake') {
      try { idleSeconds = deps.getSystemIdleTime(); } catch {}
    }
    sampleSchedulerWake(now, idleSeconds);
    const gap = now - lastSampleAt;
    const clockJump = gap < 0 || gap > CLOCK_GAP_MS;
    if (state === 'awake') {
      if (observeWakeUntil === undefined) return;
      if (clockJump) {
        log('false wake reverted', { reason: confirmedWake?.reason ?? 'clock-fallback', durationMs: Math.abs(gap) });
        if (revertedPowerSuspend && powerSuspendedAt === undefined) {
          powerSuspendedMs = Math.max(0, powerSuspendedMs - revertedPowerSuspend.addedMs);
          powerSuspendedAt = revertedPowerSuspend.startedAt;
        }
        revertedPowerSuspend = undefined;
        observedSleepGap = true;
        if (schedulerWake) resetSchedulerWait(now, true, schedulerWake.suspendedAt);
        if (schedulerWait) holdRemoteWake(Math.min(lastSampleAt, now));
        transition('asleep', 'false-wake-reverted');
      } else if (now >= observeWakeUntil) {
        observeWakeUntil = undefined;
        revertedPowerSuspend = undefined;
        stopSamplingIfIdle();
      } else {
        lastSampleAt = now;
      }
      return;
    }
    if (clockJump) {
      closeAsleepSample();
      continuousSince = now;
      recentInputSince = undefined;
      if (state === 'asleep') observedSleepGap = true;
    }
    lastSampleAt = now;
    if (state === 'asleep') {
      asleepSegmentStartedAt ??= now;
    }
    if (hasWakeInput(now, idleSeconds)) {
      transition('awake', 'user-input', idleSeconds);
    } else if (state === 'waking' && now - continuousSince >= SLEEP_WAKE_STABLE_MS) {
      transition('awake', 'stable');
    } else if (state === 'asleep' && now - continuousSince >= SLEEP_CLOCK_FALLBACK_MS) {
      transition('awake', 'clock-fallback');
    }
  }

  const stops = mode === 'off' ? [
    deps.subscribe('suspend', () => {
      lastSuspendAt = deps.now();
    }),
    deps.subscribe('resume', () => {
      lastResumeAt = deps.now();
    }),
  ] : [
    deps.subscribe('suspend', () => {
      powerSuspendedAt ??= monotonicNow();
      revertedPowerSuspend = undefined;
      const at = deps.now();
      lastSuspendAt = at;
      holdRemoteWake(at);
      resetSchedulerWait(at, false, schedulerWait?.suspendedAt ?? at);
      observedSleepGap = false;
      recentInputSince = undefined;
      if (state === 'asleep') {
        closeAsleepSample();
        continuousSince = lastSampleAt = at;
      } else {
        transition('asleep', 'suspend');
      }
    }),
    deps.subscribe('resume', () => {
      finishPowerSuspend();
      revertedPowerSuspend = undefined;
      const at = deps.now();
      lastResumeAt = at;
      if (schedulerWait && !schedulerWait.resumed) resetSchedulerWait(at, true, schedulerWait.suspendedAt);
      if (state !== 'asleep') return;
      resumedAt = at;
      transition('waking', 'resume');
    }),
    deps.subscribe('unlock-screen', () => {
      screenLocked = false;
      if (schedulerWait) confirmSchedulerWake(deps.now(), 'unlock');
      if (state !== 'awake') transition('awake', 'unlock');
    }),
    deps.subscribe('lock-screen', () => {
      screenLocked = true;
      recentInputSince = undefined;
      if (schedulerWait) schedulerWait.inputSince = undefined;
    }),
  ];

  const observe: ObserveSleepDecision = (decision, fields) => {
    if (state !== 'awake' && (mode === 'shadow' || (mode === 'enforce' && decision === 'would-keep-holding'))) {
      log(decision, { ...fields, state });
    }
  };

  return {
    getMode: () => mode,
    getState: () => state,
    getPresence(): SystemPresence {
      if (state !== 'awake') return 'asleep';
      let probed: boolean | undefined;
      try { probed = deps.isScreenLocked?.(); } catch { probed = undefined; }
      return probed ?? screenLocked ? 'locked' : 'active';
    },
    getWakeAt: () => confirmedWake?.at,
    getSchedulerWake: () => schedulerWake,
    isSchedulerHeld: () => schedulerWait !== undefined,
    isRemoteWakeHeld: () => remoteWakeHeldAt !== undefined,
    remoteWakeNow: () => (remoteWakeHeldAt ?? deps.now()) - elapsedRemoteSleepMs,
    subscribeRemoteWake(listener: () => void): () => void {
      remoteWakeListeners.add(listener);
      return () => { remoteWakeListeners.delete(listener); };
    },
    didSystemSuspendSince(sinceMs: number): boolean | undefined {
      return (
        state === 'asleep' ||
        (lastSuspendAt !== undefined && lastSuspendAt >= sinceMs) ||
        (lastResumeAt !== undefined && lastResumeAt >= sinceMs)
      );
    },
    powerSleepTime: (mono = monotonicNow()) => ({
      suspended: powerSuspendedAt !== undefined,
      suspendedMs: powerSuspendedMs + (powerSuspendedAt === undefined ? 0 : Math.max(0, mono - powerSuspendedAt)),
    }),
    workNow: () => (sleepStartedAt ?? deps.now()) - elapsedSleepMs,
    isHeld: () => mode === 'enforce' && state !== 'awake',
    subscribe(listener: (state: SleepState) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    hold(decision: SleepDecision, fields?: SleepLogFields): boolean {
      if (mode === 'enforce' && state !== 'awake') {
        log(decision.slice('would-'.length), { ...fields, state });
        return true;
      }
      observe(decision, fields);
      return false;
    },
    observe,
    dispose() {
      for (const stop of stops) stop();
      stopSampling?.();
      stopSampling = undefined;
      listeners.clear();
      remoteWakeListeners.clear();
      remoteWakeHeldAt = undefined;
      revertedPowerSuspend = undefined;
      schedulerWait = undefined;
      schedulerWake = undefined;
      lastSuspendAt = undefined;
      lastResumeAt = undefined;
      state = 'awake';
    },
  };
}

let activeSleepAware: ReturnType<typeof createSleepAware> | undefined;

export function installSleepAware(deps: SleepAwareDeps): () => void {
  const tracker = createSleepAware(deps);
  activeSleepAware = tracker;
  return () => {
    tracker.dispose();
    if (activeSleepAware === tracker) activeSleepAware = undefined;
  };
}

export function getPowerSleepTime(mono = performance.now()): { suspended: boolean; suspendedMs: number } {
  return activeSleepAware?.powerSleepTime(mono) ?? { suspended: false, suspendedMs: 0 };
}

export function awakeNow(): number {
  return Date.now() - getPowerSleepTime().suspendedMs;
}

export function remoteWakeNow(): number {
  return activeSleepAware?.remoteWakeNow() ?? Date.now();
}

export const observeSleepDecision: ObserveSleepDecision = (decision, fields) =>
  activeSleepAware?.observe(decision, fields);

export function getSystemPresence(): SystemPresence {
  return activeSleepAware?.getPresence() ?? 'active';
}

export function isSleepWorkHeld(): boolean {
  return activeSleepAware?.isHeld() ?? false;
}

export function didSystemSuspendSince(sinceMs: number): boolean | undefined {
  return activeSleepAware?.didSystemSuspendSince(sinceMs);
}

export function subscribeSleepState(listener: (state: SleepState) => void): () => void {
  return activeSleepAware?.subscribe(listener) ?? (() => {});
}

export const DESKTOP_SLEEP_WORK_GATE: SleepWorkGate = {
  isHeld: isSleepWorkHeld,
  isEnforcing: () => activeSleepAware?.getMode() === 'enforce',
  subscribeAwake(listener) {
    return subscribeSleepState(state => { if (state === 'awake') listener(); });
  },
};

export function holdSleepDecision(decision: SleepDecision, fields?: SleepLogFields): boolean {
  return activeSleepAware?.hold(decision, fields) ?? false;
}

export const REMOTE_AGENT_WAKE_GATE: SleepWorkGate = {
  isHeld: () => activeSleepAware?.isRemoteWakeHeld() ?? false,
  subscribeAwake: listener => activeSleepAware?.subscribeRemoteWake(listener) ?? (() => {}),
};

export function createSleepTimeoutGate(
  source: 'codex-reconnect-watchdog' | 'remote-agent-stream' | 'scheduler-pre-run-hook',
) {
  const isEnforcing = () => activeSleepAware?.getMode() === 'enforce';
  return {
    isEnforcing,
    now: () => activeSleepAware?.workNow() ?? Date.now(),
    hold: () => holdSleepDecision('would-hold', { source }),
    subscribeAwake: (listener: () => void) => subscribeSleepState(state => {
      if (state === 'awake' && isEnforcing()) listener();
    }),
  };
}

export const SLEEP_SCHEDULER_NETWORK_WAIT_MS = 90_000;
const SLEEP_SCHEDULER_NETWORK_RECHECK_MS = 3_000;
const SLEEP_SCHEDULER_OFFLINE_RECHECK_MS = 15_000;
const SLEEP_CATCH_UP_MIN_DELAY_MS = 60_000;

export function createSleepSchedulerGate({
  probeConnectivity,
  isSystemReportedOffline,
  log,
  now = Date.now,
}: {
  probeConnectivity: () => Promise<boolean>;
  isSystemReportedOffline?: () => boolean;
  log: SleepAwareDeps['log'];
  now?: () => number;
}) {
  let wake: { confirmation: SchedulerWake; online: boolean; pending: boolean; nextProbeAt: number; offlineRetryAt: number; loggedWait: boolean } | undefined;
  let nextSlotAt = 0;
  let loggedHold = false;
  return (due?: { scheduleId: string; plannedFireAt: number; lateMs: number }): boolean | 'sleep-catch-up' => {
    if (activeSleepAware?.isSchedulerHeld()) {
      if (!loggedHold) log('scheduler held for wake', { source: 'scheduler' });
      loggedHold = true;
      wake = undefined;
      return false;
    }
    loggedHold = false;
    if (!due) return true;
    const confirmation = activeSleepAware?.getSchedulerWake();
    if (!confirmation || due.plannedFireAt > confirmation.at) return true;
    if (wake?.confirmation !== confirmation) {
      wake = { confirmation, online: false, pending: false, nextProbeAt: confirmation.at, offlineRetryAt: confirmation.at, loggedWait: false };
      nextSlotAt = 0;
    }
    const at = now();
    const sinceWakeMs = at - confirmation.at;
    if (!wake.online && sinceWakeMs >= 0 && sinceWakeMs < SLEEP_SCHEDULER_NETWORK_WAIT_MS) {
      const currentWake = wake;
      if (!currentWake.pending && at >= currentWake.nextProbeAt
        && (at >= currentWake.offlineRetryAt || isSystemReportedOffline?.() !== true)) {
        currentWake.pending = true;
        currentWake.nextProbeAt = at + SLEEP_SCHEDULER_NETWORK_RECHECK_MS;
        void probeConnectivity().catch(() => false).then(online => {
          currentWake.pending = false;
          if (wake !== currentWake || activeSleepAware?.getSchedulerWake() !== confirmation) return;
          currentWake.online = online;
          currentWake.offlineRetryAt = now() + SLEEP_SCHEDULER_OFFLINE_RECHECK_MS;
          const elapsedMs = now() - confirmation.at;
          if (!online && !currentWake.loggedWait && elapsedMs < SLEEP_SCHEDULER_NETWORK_WAIT_MS) {
            currentWake.loggedWait = true;
            log('scheduler waiting for network', {
              source: 'scheduler', scheduleId: due.scheduleId, sinceWakeMs: elapsedMs,
            });
          }
        });
      }
      return false;
    }
    if (at < nextSlotAt) return false;
    nextSlotAt = at + 3_000;
    log('scheduler released after wake', {
      ...due, sinceWakeMs, reason: wake.online ? 'network-ready' : 'network-timeout',
      wakeConfirmation: confirmation.reason,
    });
    return due.plannedFireAt >= confirmation.suspendedAt
      && confirmation.at - due.plannedFireAt >= SLEEP_CATCH_UP_MIN_DELAY_MS
      ? 'sleep-catch-up' : true;
  };
}
