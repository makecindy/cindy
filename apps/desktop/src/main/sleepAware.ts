export type SleepAwareMode = 'off' | 'shadow' | 'enforce';
export type SleepState = 'awake' | 'asleep' | 'waking';
type SleepEvent = 'suspend' | 'resume' | 'unlock-screen';
type TransitionReason = 'suspend' | 'resume' | 'unlock' | 'user-input' | 'stable' | 'clock-fallback';

export const SLEEP_AWARE_MODE: Readonly<Record<'darwin' | 'other', SleepAwareMode>> = {
  darwin: 'shadow',
  other: 'off',
};
export const SLEEP_WAKE_STABLE_MS = 45_000;
export const SLEEP_CLOCK_FALLBACK_MS = 10 * 60_000;
export const SLEEP_SAMPLE_INTERVAL_MS = 1_000;
const CLOCK_GAP_MS = 3 * SLEEP_SAMPLE_INTERVAL_MS;
const IDLE_TIME_PRECISION_MS = 1000;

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
  subscribe(event: SleepEvent, listener: () => void): () => void;
  now(): number;
  getSystemIdleTime(): number;
  startSampling(listener: () => void, intervalMs: number): () => void;
  log(message: string, fields: SleepLogFields): void;
}

export function createSleepAware(deps: SleepAwareDeps) {
  const mode = SLEEP_AWARE_MODE[deps.platform === 'darwin' ? 'darwin' : 'other'];
  let state: SleepState = 'awake';
  let lastSampleAt = 0;
  let continuousSince = 0;
  let resumedAt = 0;
  let asleepSegmentStartedAt: number | undefined;
  let stopSampling: (() => void) | undefined;

  const log = (message: string, fields: SleepLogFields) => {
    try { deps.log(message, fields); } catch {}
  };

  function closeAsleepSample() {
    if (asleepSegmentStartedAt !== undefined) {
      log('asleep wake segment', { durationMs: Math.max(0, lastSampleAt - asleepSegmentStartedAt) });
      asleepSegmentStartedAt = undefined;
    }
  }

  function transition(next: SleepState, reason: TransitionReason, idleSeconds?: number) {
    if (state === next) return;
    const previous = state;
    closeAsleepSample();
    if (previous === 'waking' && next === 'asleep') {
      log('interrupted wake segment', { durationMs: Math.max(0, deps.now() - resumedAt) });
    }
    state = next;
    continuousSince = lastSampleAt = deps.now();
    log('state changed', {
      from: previous, to: next, reason,
      ...(previous === 'waking' && next === 'awake' ? { sinceResumeMs: Math.max(0, lastSampleAt - resumedAt) } : {}),
      ...(reason === 'user-input' && idleSeconds !== undefined ? { idleSeconds } : {}),
    });
    if (next === 'awake') {
      stopSampling?.();
      stopSampling = undefined;
    } else if (!stopSampling) {
      stopSampling = deps.startSampling(sample, SLEEP_SAMPLE_INTERVAL_MS);
    }
  }

  function sample() {
    if (state === 'awake') return;
    const now = deps.now();
    const gap = now - lastSampleAt;
    if (gap < 0 || gap > CLOCK_GAP_MS) {
      closeAsleepSample();
      continuousSince = now;
    }
    lastSampleAt = now;
    if (state === 'asleep') {
      asleepSegmentStartedAt ??= now;
      if (now - continuousSince >= SLEEP_CLOCK_FALLBACK_MS) transition('awake', 'clock-fallback');
      return;
    }
    let idleSeconds = Number.POSITIVE_INFINITY;
    try { idleSeconds = deps.getSystemIdleTime(); } catch {}
    if (idleSeconds >= 0 && idleSeconds * 1000 + IDLE_TIME_PRECISION_MS < now - continuousSince) {
      transition('awake', 'user-input', idleSeconds);
    } else if (now - continuousSince >= SLEEP_WAKE_STABLE_MS) {
      transition('awake', 'stable');
    }
  }

  const stops = mode === 'off' ? [] : [
    deps.subscribe('suspend', () => {
      if (state === 'asleep') {
        closeAsleepSample();
        continuousSince = lastSampleAt = deps.now();
      } else {
        transition('asleep', 'suspend');
      }
    }),
    deps.subscribe('resume', () => {
      if (state !== 'asleep') return;
      resumedAt = deps.now();
      transition('waking', 'resume');
    }),
    deps.subscribe('unlock-screen', () => {
      if (state === 'waking') transition('awake', 'unlock');
    }),
  ];

  const observe: ObserveSleepDecision = (decision, fields) => {
    if (mode === 'shadow' && state !== 'awake') log(decision, { ...fields, state });
  };

  return {
    getState: () => state,
    observe,
    dispose() {
      for (const stop of stops) stop();
      stopSampling?.();
      stopSampling = undefined;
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

export const observeSleepDecision: ObserveSleepDecision = (decision, fields) =>
  activeSleepAware?.observe(decision, fields);
