import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import { extractIpcError } from '@/utils/ipcError';
import {
  capturePeerUpstreamAttempt,
  isPeerSteadilyUnavailableError,
  isPeerUpstreamProbed,
  recordPeerUpstreamDisconnected,
  subscribePeerUpstreamCleared,
  subscribePeerUpstreamProbersChanged,
  type PeerUpstreamAttemptFence,
} from './remoteChannelBackoff';

const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 15_000;
const TURN_GAP_MS = 2_500;
const MAX_AUTOMATIC_RETRIES = 2;

const TRANSIENT_READ_FAILURE_CODES: ReadonlySet<string> = new Set([
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_BUSY',
  'DEVICE_LINK_NOT_CONNECTED',
]);
const DEVICE_UNRESPONSIVE_CODE = 'DEVICE_LINK_DEVICE_UNRESPONSIVE';

interface ReadState {
  failures: number;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
  attempt?: object;
  upstreamFence?: PeerUpstreamAttemptFence;
  awaitingPeer: boolean;
  attemptWasRequested: boolean;
  ignoreAttemptFailure: boolean;
  recoveredDuringAttempt: boolean;
  linkChangedDuringAttempt: boolean;
  readRequested: boolean;
  automaticRetryDue: boolean;
  unresponsive: boolean;
  linkReadUsed: boolean;
  responsiveReadUsed: boolean;
}

interface Reader {
  states: Map<string, ReadState>;
  arm: (deviceId: string, state: ReadState) => void;
}

const readersByLink = new WeakMap<object, Set<Reader>>();

const withJitter = (delayMs: number) => delayMs * (0.7 + Math.random() * 0.3);

export function createRemoteResourceReadRetry(deviceLink: object, read: (deviceId: string) => void) {
  const states = new Map<string, ReadState>();
  const readers = readersByLink.get(deviceLink) ?? new Set<Reader>();
  readersByLink.set(deviceLink, readers);

  const ensure = (deviceId: string): ReadState => {
    let state = states.get(deviceId);
    if (!state) {
      state = {
        failures: 0,
        until: 0,
        awaitingPeer: false,
        attemptWasRequested: false,
        ignoreAttemptFailure: false,
        recoveredDuringAttempt: false,
        linkChangedDuringAttempt: false,
        readRequested: false,
        automaticRetryDue: false,
        unresponsive: false,
        linkReadUsed: false,
        responsiveReadUsed: false,
      };
      states.set(deviceId, state);
    }
    return state;
  };

  const stopTimer = (state: ReadState) => {
    clearTimeout(state.timer);
    state.timer = undefined;
  };

  const failingSiblings = (deviceId: string) => [...readers].flatMap((other) => {
    const state = other === reader ? undefined : other.states.get(deviceId);
    return state && state.failures > 0 ? [{ state, arm: () => other.arm(deviceId, state) }] : [];
  });

  const siblingIsReading = (deviceId: string) =>
    failingSiblings(deviceId).some(({ state }) => state.attempt !== undefined);

  const yieldTurn = (deviceId: string) => {
    for (const { state, arm: armSibling } of failingSiblings(deviceId)) {
      if (state.attempt || state.timer !== undefined) continue;
      state.until = Math.max(state.until, Date.now() + withJitter(TURN_GAP_MS));
      armSibling();
    }
  };

  const releaseSiblings = (deviceId: string) => {
    for (const { state, arm: armSibling } of failingSiblings(deviceId)) {
      readEarly(state);
      armSibling();
    }
  };

  const forget = (deviceId: string) => {
    const state = states.get(deviceId);
    if (!state) return;
    stopTimer(state);
    states.delete(deviceId);
    if (state.attempt) yieldTurn(deviceId);
  };

  const arm = (deviceId: string, state: ReadState) => {
    if (state.timer !== undefined || state.unresponsive || state.attempt) return;
    if (!state.readRequested && !(state.automaticRetryDue && isWindowShown())) return;
    if (state.failures > 0 && siblingIsReading(deviceId)) return;
    const delay = state.until - Date.now();
    if (delay <= 0) {
      read(deviceId);
      return;
    }
    state.timer = setTimeout(() => {
      state.timer = undefined;
      state.until = 0;
      read(deviceId);
    }, delay);
  };

  const readEarly = (state: ReadState) => {
    if (state.attempt) state.ignoreAttemptFailure = true;
    else state.automaticRetryDue = true;
    stopTimer(state);
    state.until = 0;
  };

  const settle = (deviceId: string, state: ReadState) => {
    forget(deviceId);
    const readAgain = state.readRequested || state.linkChangedDuringAttempt;
    if (!readAgain && !state.unresponsive) return;
    const next = ensure(deviceId);
    next.readRequested = readAgain;
    next.unresponsive = state.unresponsive;
    arm(deviceId, next);
  };

  const carryRequest = (state: ReadState) => {
    state.readRequested ||= state.attemptWasRequested || state.linkChangedDuringAttempt;
  };

  const reader: Reader = { states, arm };
  readers.add(reader);

  const offShown = subscribeWindowShown((shown) => {
    for (const [deviceId, state] of states) {
      if (shown) arm(deviceId, state);
      else if (!state.readRequested) stopTimer(state);
    }
  });

  const offUpstreamCleared = subscribePeerUpstreamCleared((deviceId) => {
    const state = states.get(deviceId);
    if (!state?.awaitingPeer || state.attempt) return;
    state.awaitingPeer = false;
    readEarly(state);
    arm(deviceId, state);
  });

  const canRetryAutomatically = (state: ReadState) =>
    state.failures <= MAX_AUTOMATIC_RETRIES && !state.responsiveReadUsed;

  const offProbersChanged = subscribePeerUpstreamProbersChanged(() => {
    for (const [deviceId, state] of states) {
      if (!state.awaitingPeer || isPeerUpstreamProbed(deviceId)) continue;
      state.awaitingPeer = false;
      state.automaticRetryDue = canRetryAutomatically(state);
      arm(deviceId, state);
    }
  });

  const clearAll = () => {
    for (const deviceId of [...states.keys()]) forget(deviceId);
  };

  return {
    begin(deviceId: string): object {
      const state = ensure(deviceId);
      stopTimer(state);
      const attempt = {};
      state.attempt = attempt;
      state.upstreamFence = capturePeerUpstreamAttempt(deviceId);
      state.awaitingPeer = false;
      state.attemptWasRequested = state.readRequested;
      state.ignoreAttemptFailure = false;
      state.recoveredDuringAttempt = false;
      state.linkChangedDuringAttempt = false;
      state.readRequested = false;
      state.automaticRetryDue = false;
      return attempt;
    },
    succeeded(deviceId: string, attempt: object): void {
      const state = states.get(deviceId);
      if (state?.attempt !== attempt) return;
      state.attempt = undefined;
      if (state.failures > 0) releaseSiblings(deviceId);
      settle(deviceId, state);
    },
    failed(deviceId: string, attempt: object, error: unknown): void {
      const state = states.get(deviceId);
      if (!state || state.attempt !== attempt) return;
      state.attempt = undefined;
      const code = extractIpcError(error)?.code ?? '';
      if (code === DEVICE_UNRESPONSIVE_CODE) {
        state.unresponsive = !state.recoveredDuringAttempt;
        state.automaticRetryDue = true;
        carryRequest(state);
        yieldTurn(deviceId);
        arm(deviceId, state);
        return;
      }
      if (!TRANSIENT_READ_FAILURE_CODES.has(code)) {
        settle(deviceId, state);
        yieldTurn(deviceId);
        return;
      }
      if (state.ignoreAttemptFailure) {
        carryRequest(state);
        readEarly(state);
        yieldTurn(deviceId);
        arm(deviceId, state);
        return;
      }
      state.failures += 1;
      state.until = Date.now()
        + withJitter(Math.min(RETRY_BASE_MS * 2 ** (state.failures - 1), RETRY_MAX_MS));
      state.awaitingPeer = isPeerSteadilyUnavailableError(deviceId, error)
        && isPeerUpstreamProbed(deviceId)
        && state.upstreamFence !== undefined
        && recordPeerUpstreamDisconnected(deviceId, error, state.upstreamFence);
      state.automaticRetryDue = !state.awaitingPeer && canRetryAutomatically(state);
      yieldTurn(deviceId);
      arm(deviceId, state);
    },
    blocked(deviceId: string): boolean {
      const state = states.get(deviceId);
      if (!state) return false;
      if (state.unresponsive) {
        state.readRequested = true;
        return true;
      }
      if (state.attempt) return false;
      if (Date.now() >= state.until) return state.failures > 0 && siblingIsReading(deviceId);
      arm(deviceId, state);
      return true;
    },
    noteChange(deviceId: string): void {
      ensure(deviceId).readRequested = true;
    },
    acceptLinkEvent(deviceId: string): boolean {
      const state = states.get(deviceId);
      if (!state) return true;
      if (state.attempt) state.linkChangedDuringAttempt = true;
      else if (state.failures === 0) return true;
      if (state.linkReadUsed) return false;
      state.linkReadUsed = true;
      readEarly(state);
      if (!state.attempt) state.readRequested = true;
      arm(deviceId, state);
      return false;
    },
    markUnresponsive(deviceId: string): void {
      const state = ensure(deviceId);
      state.unresponsive = true;
      stopTimer(state);
    },
    acceptResponsive(deviceId: string, recovered: boolean): void {
      const state = states.get(deviceId);
      if (!state) return;
      state.unresponsive = false;
      if (state.attempt) state.recoveredDuringAttempt = true;
      if (state.attempt || state.failures > 0) {
        if (recovered && !state.responsiveReadUsed) {
          state.responsiveReadUsed = true;
          readEarly(state);
        }
      } else if (!state.readRequested && !state.automaticRetryDue) {
        forget(deviceId);
        return;
      }
      arm(deviceId, state);
    },
    clear: forget,
    clearAll,
    dispose(): void {
      offShown();
      offUpstreamCleared();
      offProbersChanged();
      readers.delete(reader);
      clearAll();
    },
  };
}
