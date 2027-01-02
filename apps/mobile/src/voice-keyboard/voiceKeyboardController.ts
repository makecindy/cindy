import {
  getNativeVoiceKeyboardModule,
  isVoiceKeyboardAddedInSystemSettings,
  isVoiceKeyboardNativeAvailable,
} from './native';

export interface VoiceKeyboardBridgeHandlers {
  arm: () => Promise<number>;
  disarm: () => Promise<void>;
}

export interface VoiceKeyboardStatusSnapshot {
  available: boolean;
  systemEnabled: boolean | null;
  armedUntilMs: number;
  armed: boolean;
  remainingMinutes: number;
}

let activeBridge: VoiceKeyboardBridgeHandlers | null = null;
const listeners = new Set<() => void>();

export function registerVoiceKeyboardBridge(handlers: VoiceKeyboardBridgeHandlers): () => void {
  activeBridge = handlers;
  notifyVoiceKeyboardStateChanged();
  return () => {
    if (activeBridge === handlers) {
      activeBridge = null;
      notifyVoiceKeyboardStateChanged();
    }
  };
}

export function notifyVoiceKeyboardStateChanged(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      continue;
    }
  }
}

export function subscribeVoiceKeyboardState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function armVoiceKeyboard(): Promise<number> {
  if (!activeBridge) return 0;
  try {
    return await activeBridge.arm();
  } finally {
    notifyVoiceKeyboardStateChanged();
  }
}

export async function disarmVoiceKeyboard(): Promise<void> {
  if (!activeBridge) return;
  try {
    await activeBridge.disarm();
  } finally {
    notifyVoiceKeyboardStateChanged();
  }
}

export function readVoiceKeyboardStatusSnapshot(nowMs = Date.now()): VoiceKeyboardStatusSnapshot {
  if (!isVoiceKeyboardNativeAvailable()) {
    return {
      available: false,
      systemEnabled: null,
      armedUntilMs: 0,
      armed: false,
      remainingMinutes: 0,
    };
  }
  const native = getNativeVoiceKeyboardModule();
  let armedUntilMs = 0;
  if (native) {
    try {
      const value = native.getArmedUntilMs();
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        armedUntilMs = value;
      }
    } catch {
      armedUntilMs = 0;
    }
  }
  const remainingMs = Math.max(0, armedUntilMs - nowMs);
  const armed = remainingMs > 0;
  const remainingMinutes = armed ? Math.max(1, Math.ceil(remainingMs / 60_000)) : 0;
  return {
    available: true,
    systemEnabled: isVoiceKeyboardAddedInSystemSettings(),
    armedUntilMs,
    armed,
    remainingMinutes,
  };
}

export function resetVoiceKeyboardControllerForTests(): void {
  activeBridge = null;
  listeners.clear();
}
