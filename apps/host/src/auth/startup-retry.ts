import { isDeepStrictEqual } from 'node:util';

import { AuthRefreshBackoff } from '../../../desktop/src/main/authRefreshBackoff.js';
import { watchNetworkChanges } from '../../../desktop/src/main/device-link/networkChanges.js';

const CHECK_INTERVAL_MS = 5_000;
const MAX_ASKED_WAIT_MS = 5 * 60_000;
const MAX_SPREAD_MS = 60_000;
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
  retryAt?(): number | undefined;
  readState(): unknown;
  onStateChanged(): void;
  watchNetwork?: (onChange: () => void) => () => void;
}) {
  const clock = forwardClock();
  const backoff = new AuthRefreshBackoff(clock);
  let notBefore = 0;
  let spread = 0;
  let nudged = false;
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
  const askedWait = () => notBefore + spread - clock();
  const remaining = () => Math.max(backoff.runtimeRemaining(EPOCH), askedWait());
  const checkAfter = (delay: number) => {
    cancelTimer();
    timer = setTimeout(check, Math.min(delay, CHECK_INTERVAL_MS));
    timer.unref();
  };
  const check = () => {
    cancelTimer();
    if (!ports.wanted()) { reset(); return; }
    if (nudged && askedWait() <= 0) {
      nudged = false;
      backoff.nudgeColdStartNetworkRecovery(EPOCH);
    }
    const delay = remaining();
    if (delay > 0 || holds > 0 || ports.busy()) { checkAfter(delay > 0 ? delay : CHECK_INTERVAL_MS); return; }
    release();
    phase = 'running';
    backoff.startRuntimeAttempt(EPOCH);
    void attempt();
  };
  const wait = () => {
    phase = 'waiting';
    unwatch ??= (ports.watchNetwork ?? watchNetworkChanges)(() => { nudge(false); });
    const retryAt = ports.retryAt?.();
    const asked = Number.isFinite(retryAt) ? Math.min(Math.max(0, retryAt! - Date.now()), MAX_ASKED_WAIT_MS) : 0;
    notBefore = clock() + asked;
    spread = Math.floor(Math.random() * Math.min(asked, MAX_SPREAD_MS));
    nudged = false;
    backoff.deferColdStartNetwork(EPOCH);
    checkAfter(remaining());
  };
  const nudge = (byUser: boolean) => {
    if (phase === 'waiting' && !ports.wanted()) reset();
    if (phase === 'waiting') {
      if (byUser) spread = 0;
      nudged = true;
      check();
    }
    return phase === 'waiting' || phase === 'running';
  };

  return {
    arm(): void {
      if (phase === 'idle' || phase === 'waiting') wait();
    },
    nudge: () => nudge(true),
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
