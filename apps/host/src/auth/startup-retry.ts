import { isDeepStrictEqual } from 'node:util';

import { AuthRefreshBackoff } from '../../../desktop/src/main/authRefreshBackoff.js';
import { watchNetworkChanges } from '../../../desktop/src/main/device-link/networkChanges.js';

const CHECK_INTERVAL_MS = 5_000;
const EPOCH = 0;

function forwardClock(): () => number {
  let wall = Date.now();
  let elapsed = 0;
  return () => {
    const next = Date.now();
    elapsed += Math.max(0, next - wall);
    wall = next;
    return elapsed;
  };
}

export function createStartupRetry(ports: {
  start(): Promise<void>;
  wanted(): boolean;
  busy(): boolean;
  readState(): unknown;
  onStateChanged(): void;
  watchNetwork?: (onChange: () => void) => () => void;
  backoff?: AuthRefreshBackoff;
}) {
  const backoff = ports.backoff ?? new AuthRefreshBackoff(forwardClock());
  let phase: 'idle' | 'waiting' | 'running' | 'stopped' = 'idle';
  let timer: NodeJS.Timeout | undefined;
  let unwatch: (() => void) | undefined;
  let holds = 0;

  const cancelTimer = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const release = () => {
    cancelTimer();
    unwatch?.();
    unwatch = undefined;
  };
  const reset = () => {
    release();
    phase = 'idle';
    backoff.clear();
  };
  const attempt = async () => {
    const before = ports.readState();
    try { await ports.start(); }
    finally {
      if (phase === 'running') {
        if (!isDeepStrictEqual(before, ports.readState())) ports.onStateChanged();
        if (ports.wanted()) wait();
        else reset();
      }
    }
  };
  const checkAfter = (delay: number) => {
    cancelTimer();
    timer = setTimeout(check, Math.min(delay, CHECK_INTERVAL_MS));
    timer.unref();
  };
  const check = () => {
    cancelTimer();
    if (!ports.wanted()) { reset(); return; }
    const remaining = backoff.runtimeRemaining(EPOCH);
    if (remaining > 0 || holds > 0 || ports.busy()) { checkAfter(remaining || CHECK_INTERVAL_MS); return; }
    release();
    phase = 'running';
    backoff.startRuntimeAttempt(EPOCH);
    void attempt();
  };
  const wait = () => {
    phase = 'waiting';
    unwatch ??= (ports.watchNetwork ?? watchNetworkChanges)(nudge);
    checkAfter(backoff.deferColdStartNetwork(EPOCH));
  };
  const nudge = () => {
    if (phase === 'waiting' && !ports.wanted()) reset();
    if (phase === 'waiting' && backoff.nudgeColdStartNetworkRecovery(EPOCH)) check();
    return phase === 'waiting' || phase === 'running';
  };

  return {
    arm(): void {
      if (phase === 'idle' || phase === 'waiting') wait();
    },
    nudge,
    hold(): () => void {
      holds++;
      return () => { holds--; };
    },
    isRunning: () => phase === 'running',
    stop(): void {
      release();
      phase = 'stopped';
    },
  };
}
