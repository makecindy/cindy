export const UI_THREAD_STALL_MS = 500;
export const UI_THREAD_UNANSWERED_MS = 3_000;

type Ping = (sentAt: number, arrived: (sentAt: number, arrivedAt: number) => void) => void;

const MAX_PENDING_WORKLET_PINGS = 32;
let nextWorkletPingToken = 0;
const pendingWorkletPings = new Map<number, (sentAt: number, arrivedAt: number) => void>();

function deliverWorkletUiPong(token: number, from: number, arrivedAt: number): void {
  const arrived = pendingWorkletPings.get(token);
  if (!arrived) return;
  pendingWorkletPings.delete(token);
  arrived(from, arrivedAt);
}

export function createUiThreadProbe(options: {
  ping: Ping;
  now?: () => number;
  onLag: (lagMs: number) => void;
  onUnanswered: (pendingMs: number) => void;
}) {
  const now = options.now ?? Date.now;
  let pendingSince: number | null = null;
  let reported = false;
  const onArrived = (from: number, arrivedAt: number) => {
    if (pendingSince !== from) return;
    pendingSince = null;
    options.onLag(Math.max(0, arrivedAt - from));
  };
  return {
    sample(): void {
      if (pendingSince !== null) {
        const pendingMs = now() - pendingSince;
        if (!reported && pendingMs >= UI_THREAD_UNANSWERED_MS) {
          reported = true;
          options.onUnanswered(pendingMs);
        }
        return;
      }
      const sentAt = now();
      pendingSince = sentAt;
      reported = false;
      try {
        options.ping(sentAt, onArrived);
      } catch {
        pendingSince = null;
      }
    },
    reset(): void {
      pendingSince = null;
      reported = false;
    },
  };
}

export function createWorkletUiPing(): Ping | null {
  try {
    const { scheduleOnRN, scheduleOnUI } = require('react-native-worklets') as typeof import('react-native-worklets');
    const dispatchWorklet = (token: number, from: number) => {
      'worklet';
      scheduleOnRN(deliverWorkletUiPong, token, from, Date.now());
    };
    return (sentAt, arrived) => {
      const token = ++nextWorkletPingToken;
      if (pendingWorkletPings.size >= MAX_PENDING_WORKLET_PINGS) {
        const oldest = pendingWorkletPings.keys().next().value;
        if (oldest !== undefined) pendingWorkletPings.delete(oldest);
      }
      pendingWorkletPings.set(token, arrived);
      scheduleOnUI(dispatchWorklet, token, sentAt);
    };
  } catch {
    return null;
  }
}
