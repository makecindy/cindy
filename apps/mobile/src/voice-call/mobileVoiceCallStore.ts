import { useSyncExternalStore } from 'react';
import type {
  MobileVoiceCallQuestionTarget,
  MobileVoiceCallSnapshot,
} from './MobileVoiceCallController';

export type ActiveMobileVoiceCallTarget = {
  deviceId: string;
  deviceName: string;
  /** Companion ID when calling a Companion; absent for ordinary task sessions. */
  botId?: string;
  /** Display name of the companion or ordinary task. */
  botName: string;
  /** Absent / 'companion' = Companion chat; 'session' = ordinary task session. */
  kind?: 'companion' | 'session';
  sessionId: string;
  /** Call initiation surface; CarPlay and Apple Watch calls stay alive across phone screen lock. */
  origin?: 'phone' | 'carplay' | 'watch';
  /** Audio I/O routing when initiated from Apple Watch (`watch_audio` streams PCM/ADPCM over WCSession). */
  watchAudioMode?: 'watch_audio' | 'phone_audio';
};

export type MobileVoiceCallStoreState = {
  target: ActiveMobileVoiceCallTarget | null;
  snapshot: MobileVoiceCallSnapshot;
  transcriptOpen: boolean;
  settingsOpen: boolean;
  inlineOwner: { deviceId: string; sessionId: string } | null;
  /** Top content clearance (pt) reserved when the floating voice bar is docked below the top header. */
  floatingDockTopInset: number;
  startedAtMs: number | null;
  carPlayConnected: boolean;
  watchConnected: boolean;
};

type HostHandlers = {
  start(target: ActiveMobileVoiceCallTarget): void;
  toggleMute(): void;
  interrupt(): void;
  finishUtterance(): void;
  end(): void;
  cancelExitCountdown(): void;
  retry(): void;
  refreshQuestion(): void;
};

const EMPTY_SNAPSHOT: MobileVoiceCallSnapshot = {
  phase: 'idle',
  callId: null,
  muted: false,
  level: 0,
  transcript: '',
  callRecord: null,
  modelName: '',
  voice: '',
  reconnecting: null,
  speakerFiltered: false,
  exitCountdown: null,
  error: null,
};

let state: MobileVoiceCallStoreState = {
  target: null,
  snapshot: EMPTY_SNAPSHOT,
  transcriptOpen: false,
  settingsOpen: false,
  inlineOwner: null,
  floatingDockTopInset: 0,
  startedAtMs: null,
  carPlayConnected: false,
  watchConnected: false,
};

let pendingSettingsAfterTranscript = false;

let handlers: HostHandlers | null = null;
const inlineOwners = new Map<symbol, { deviceId: string; sessionId: string }>();
const questionStateBySession = new Map<
  string,
  { pending: boolean; target: MobileVoiceCallQuestionTarget | null }
>();
const listeners = new Set<() => void>();

function sessionKey(deviceId: string, sessionId: string): string {
  return `${deviceId}\u0000${sessionId}`;
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* Keep store updates isolated from listener errors. */
    }
  }
}

function setState(patch: Partial<MobileVoiceCallStoreState>): void {
  state = { ...state, ...patch };
  emit();
}

function syncInlineOwner(): void {
  let latest: { deviceId: string; sessionId: string } | null = null;
  for (const entry of inlineOwners.values()) {
    latest = entry;
  }
  if (
    latest?.deviceId === state.inlineOwner?.deviceId &&
    latest?.sessionId === state.inlineOwner?.sessionId
  ) {
    return;
  }
  setState({ inlineOwner: latest });
}

export const mobileVoiceCallStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getState(): MobileVoiceCallStoreState {
    return state;
  },

  bindHost(next: HostHandlers | null): void {
    handlers = next;
  },

  setCarPlayConnected(connected: boolean): void {
    if (state.carPlayConnected === connected) return;
    setState({ carPlayConnected: connected });
  },

  setWatchConnected(connected: boolean): void {
    if (state.watchConnected === connected) return;
    setState({ watchConnected: connected });
  },

  setTargetAndSnapshot(
    target: ActiveMobileVoiceCallTarget | null,
    snapshot: MobileVoiceCallSnapshot,
  ): void {
    const isNowLive =
      snapshot.phase === 'listening' ||
      snapshot.phase === 'thinking' ||
      snapshot.phase === 'preparing' ||
      snapshot.phase === 'speaking';
    const startedAtMs =
      target == null || snapshot.phase === 'idle'
        ? null
        : state.startedAtMs ?? (isNowLive ? Date.now() : null);
    if (target == null) {
      pendingSettingsAfterTranscript = false;
    }
    setState({
      target,
      snapshot,
      startedAtMs,
      ...(target == null
        ? { transcriptOpen: false, settingsOpen: false, floatingDockTopInset: 0 }
        : {}),
    });
  },

  setFloatingDockTopInset(inset: number): void {
    const normalized = Number.isFinite(inset) && inset > 0 ? Math.round(inset) : 0;
    if (state.floatingDockTopInset === normalized) return;
    setState({ floatingDockTopInset: normalized });
  },

  startCall(target: ActiveMobileVoiceCallTarget): boolean {
    if (!handlers) return false;
    handlers.start(target);
    return true;
  },

  toggleMute(): void {
    handlers?.toggleMute();
  },

  interrupt(): void {
    handlers?.interrupt();
  },

  finishUtterance(): void {
    handlers?.finishUtterance();
  },

  endCall(): void {
    pendingSettingsAfterTranscript = false;
    setState({ transcriptOpen: false, settingsOpen: false });
    handlers?.end();
  },

  cancelExitCountdown(): void {
    handlers?.cancelExitCountdown();
  },

  retryCall(): void {
    handlers?.retry();
  },

  openTranscript(): void {
    if (!state.target) return;
    pendingSettingsAfterTranscript = false;
    setState({ transcriptOpen: true, settingsOpen: false });
  },

  closeTranscript(): void {
    if (!state.transcriptOpen) return;
    setState({ transcriptOpen: false });
  },

  toggleTranscript(): void {
    if (!state.target) return;
    pendingSettingsAfterTranscript = false;
    setState({ transcriptOpen: !state.transcriptOpen, settingsOpen: false });
  },

  openSettings(waitForTranscriptDismiss = false): void {
    if (!state.target) return;
    if (state.transcriptOpen && waitForTranscriptDismiss) {
      pendingSettingsAfterTranscript = true;
      setState({ transcriptOpen: false });
      return;
    }
    pendingSettingsAfterTranscript = false;
    setState({ transcriptOpen: false, settingsOpen: true });
  },

  finishTranscriptDismiss(): void {
    if (!pendingSettingsAfterTranscript) return;
    pendingSettingsAfterTranscript = false;
    if (!state.target) return;
    setState({ settingsOpen: true });
  },

  closeSettings(): void {
    if (!state.settingsOpen) return;
    setState({ settingsOpen: false });
  },

  registerInlineOwner(deviceId: string, sessionId: string): () => void {
    const token = Symbol('voice-call-inline-owner');
    inlineOwners.set(token, { deviceId, sessionId });
    syncInlineOwner();
    return () => {
      inlineOwners.delete(token);
      syncInlineOwner();
    };
  },

  setQuestionBridge(
    deviceId: string,
    sessionId: string,
    pending: boolean,
    target?: MobileVoiceCallQuestionTarget | null,
  ): void {
    const key = sessionKey(deviceId, sessionId);
    if (!pending && !target) {
      questionStateBySession.delete(key);
    } else {
      questionStateBySession.set(key, {
        pending,
        target: target === undefined ? questionStateBySession.get(key)?.target ?? null : target,
      });
    }
    if (
      state.target?.deviceId === deviceId &&
      state.target?.sessionId === sessionId
    ) {
      handlers?.refreshQuestion();
    }
  },

  isQuestionPending(deviceId: string, sessionId: string): boolean {
    return questionStateBySession.get(sessionKey(deviceId, sessionId))?.pending ?? false;
  },

  getQuestionTarget(
    deviceId: string,
    sessionId: string,
  ): MobileVoiceCallQuestionTarget | null {
    return questionStateBySession.get(sessionKey(deviceId, sessionId))?.target ?? null;
  },

  /** Returns true when a call bar should be visible (active, paused, or displaying a call error). */
  isActiveOrVisible(current: MobileVoiceCallStoreState = state): boolean {
    return current.target !== null && current.snapshot.phase !== 'idle';
  },

  /** Reset helper for tests. */
  reset(): void {
    handlers = null;
    pendingSettingsAfterTranscript = false;
    inlineOwners.clear();
    questionStateBySession.clear();
    state = {
      target: null,
      snapshot: EMPTY_SNAPSHOT,
      transcriptOpen: false,
      settingsOpen: false,
      inlineOwner: null,
      floatingDockTopInset: 0,
      startedAtMs: null,
      carPlayConnected: false,
      watchConnected: false,
    };
    emit();
  },
};

export function useMobileVoiceCallState(): MobileVoiceCallStoreState {
  return useSyncExternalStore(
    mobileVoiceCallStore.subscribe,
    mobileVoiceCallStore.getState,
    mobileVoiceCallStore.getState,
  );
}

export function useMobileVoiceFloatingTopInset(): number {
  return useSyncExternalStore(
    mobileVoiceCallStore.subscribe,
    () => mobileVoiceCallStore.getState().floatingDockTopInset,
    () => mobileVoiceCallStore.getState().floatingDockTopInset,
  );
}
