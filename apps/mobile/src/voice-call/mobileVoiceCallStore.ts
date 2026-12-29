import { useSyncExternalStore } from 'react';
import type {
  MobileVoiceCallQuestionTarget,
  MobileVoiceCallSnapshot,
} from './MobileVoiceCallController';

export type ActiveMobileVoiceCallTarget = {
  deviceId: string;
  deviceName: string;
  botId?: string;
  botName: string;
  kind?: 'companion' | 'session';
  sessionId: string;
  origin?: 'phone' | 'carplay' | 'watch';
  watchAudioMode?: 'watch_audio' | 'phone_audio';
};

export type MobileVoiceCallStoreState = {
  target: ActiveMobileVoiceCallTarget | null;
  snapshot: MobileVoiceCallSnapshot;
  transcriptOpen: boolean;
  settingsOpen: boolean;
  inlineOwner: { deviceId: string; sessionId: string } | null;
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

let level = 0;

let pendingSettingsAfterTranscript = false;

let handlers: HostHandlers | null = null;
const inlineOwners = new Map<symbol, { deviceId: string; sessionId: string }>();
const questionStateBySession = new Map<
  string,
  { pending: boolean; target: MobileVoiceCallQuestionTarget | null }
>();
const listeners = new Set<() => void>();
const levelListeners = new Set<() => void>();

function sessionKey(deviceId: string, sessionId: string): string {
  return `${deviceId}\u0000${sessionId}`;
}

function emit(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
    }
  }
}

function emitLevel(): void {
  for (const listener of levelListeners) {
    try {
      listener();
    } catch {
    }
  }
}

function setState(patch: Partial<MobileVoiceCallStoreState>): void {
  state = { ...state, ...patch };
  emit();
}

function snapshotEqualsIgnoringLevel(
  prev: MobileVoiceCallSnapshot,
  next: MobileVoiceCallSnapshot,
): boolean {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of nextKeys) {
    if (key === 'level') continue;
    const field = key as keyof MobileVoiceCallSnapshot;
    if (prev[field] !== next[field]) return false;
  }
  return true;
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

  subscribeLevel(listener: () => void): () => void {
    levelListeners.add(listener);
    return () => {
      levelListeners.delete(listener);
    };
  },

  getState(): MobileVoiceCallStoreState {
    return state;
  },

  getLevel(): number {
    return level;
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
    const levelChanged = !Object.is(level, snapshot.level);
    const nonLevelChanged =
      state.target !== target ||
      state.startedAtMs !== startedAtMs ||
      (target == null &&
        (state.transcriptOpen || state.settingsOpen || state.floatingDockTopInset !== 0)) ||
      !snapshotEqualsIgnoringLevel(state.snapshot, snapshot);
    if (levelChanged) {
      level = snapshot.level;
    }
    if (nonLevelChanged) {
      setState({
        target,
        snapshot,
        startedAtMs,
        ...(target == null
          ? { transcriptOpen: false, settingsOpen: false, floatingDockTopInset: 0 }
          : {}),
      });
    } else if (levelChanged) {
      state = { ...state, snapshot };
    }
    if (levelChanged) {
      emitLevel();
    }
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
    const snapshot = state.snapshot;
    const target = state.target;
    if (!handlers || !target) return;
    if (snapshot.phase !== 'error' && snapshot.phase !== 'paused') return;
    mobileVoiceCallStore.setTargetAndSnapshot(target, {
      ...snapshot,
      phase: 'connecting',
      error: null,
      reconnecting: null,
      exitCountdown: null,
    });
    handlers.retry();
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

  isActiveOrVisible(current: MobileVoiceCallStoreState = state): boolean {
    return current.target !== null && current.snapshot.phase !== 'idle';
  },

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
    const levelChanged = !Object.is(level, 0);
    if (levelChanged) {
      level = 0;
    }
    emit();
    if (levelChanged) {
      emitLevel();
    }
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

export function useMobileVoiceCallLevel(): number {
  return useSyncExternalStore(
    mobileVoiceCallStore.subscribeLevel,
    mobileVoiceCallStore.getLevel,
    mobileVoiceCallStore.getLevel,
  );
}
