export const UI_THREAD_STALL_MS = 500;
export const UI_THREAD_UNANSWERED_MS = 3_000;

type Ping = (sentAt: number, arrived: (sentAt: number, arrivedAt: number) => void) => void;

export function createUiThreadProbe(options: {
  ping: Ping;
  now?: () => number;
  onLag: (lagMs: number) => void;
  onUnanswered: (pendingMs: number) => void;
}) {
  const now = options.now ?? Date.now;
  let pendingSince: number | null = null;
  let reported = false;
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
        options.ping(sentAt, (from, arrivedAt) => {
          if (pendingSince !== from) return;
          pendingSince = null;
          options.onLag(Math.max(0, arrivedAt - from));
        });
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
    return (sentAt, arrived) => {
      scheduleOnUI((from: number) => {
        'worklet';
        scheduleOnRN(arrived, from, Date.now());
      }, sentAt);
    };
  } catch {
    return null;
  }
}
