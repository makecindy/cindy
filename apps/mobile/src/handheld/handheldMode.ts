import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';

import { cindyHandheld, type HandheldVoiceKeyPhase } from '../../modules/cindy-handheld/src';

const STORAGE_KEY = 'cindy.mobile.handheld.v1';

export const HANDHELD_KEY_CODES = {
  A: 96,
  B: 97,
  X: 99,
  Y: 100,
  L1: 102,
  R1: 103,
  L2: 104,
  R2: 105,
  THUMBL: 106,
  THUMBR: 107,
  START: 108,
  SELECT: 109,
} as const;

export const DEFAULT_HANDHELD_VOICE_KEY = HANDHELD_KEY_CODES.X;

export const HANDHELD_VOICE_KEY_OPTIONS: readonly number[] = [
  HANDHELD_KEY_CODES.X,
  HANDHELD_KEY_CODES.Y,
  HANDHELD_KEY_CODES.L2,
  HANDHELD_KEY_CODES.R2,
  HANDHELD_KEY_CODES.THUMBL,
  HANDHELD_KEY_CODES.THUMBR,
  HANDHELD_KEY_CODES.SELECT,
  HANDHELD_KEY_CODES.START,
  HANDHELD_KEY_CODES.L1,
  HANDHELD_KEY_CODES.R1,
  HANDHELD_KEY_CODES.A,
  HANDHELD_KEY_CODES.B,
];

const KEY_LABELS: Record<number, string> = {
  96: 'A',
  97: 'B',
  98: 'C',
  99: 'X',
  100: 'Y',
  101: 'Z',
  102: 'L1',
  103: 'R1',
  104: 'L2',
  105: 'R2',
  106: 'L3',
  107: 'R3',
  108: 'Start',
  109: 'Select',
  110: 'Mode',
};

export function handheldKeyLabel(keyCode: number, nativeName?: string): string {
  const known = KEY_LABELS[keyCode];
  if (known) return known;
  if (nativeName) return nativeName.replace(/^KEYCODE_(BUTTON_)?/, '');
  return String(keyCode);
}

export type HandheldModeSettings = {
  enabled: boolean;
  voiceKeyCode: number;
  voiceKeyName?: string;
  useSecondaryDisplay: boolean;
};

export const DEFAULT_HANDHELD_SETTINGS: HandheldModeSettings = {
  enabled: false,
  voiceKeyCode: DEFAULT_HANDHELD_VOICE_KEY,
  useSecondaryDisplay: true,
};

export function isHandheldModeSupported(): boolean {
  return Platform.OS === 'android' && !!cindyHandheld?.available;
}

function parseHandheldOverrides(raw: string | null): Partial<HandheldModeSettings> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const fields = value as Partial<HandheldModeSettings>;
    const hasVoiceKey = typeof fields.voiceKeyCode === 'number' && Number.isInteger(fields.voiceKeyCode) && fields.voiceKeyCode > 0;
    return {
      ...(typeof fields.enabled === 'boolean' ? { enabled: fields.enabled } : {}),
      ...(hasVoiceKey ? { voiceKeyCode: fields.voiceKeyCode } : {}),
      ...(hasVoiceKey && typeof fields.voiceKeyName === 'string' && fields.voiceKeyName ? { voiceKeyName: fields.voiceKeyName } : {}),
      ...(typeof fields.useSecondaryDisplay === 'boolean' ? { useSecondaryDisplay: fields.useSecondaryDisplay } : {}),
    };
  } catch {
    return {};
  }
}

export function parseHandheldSettings(raw: string | null): HandheldModeSettings {
  return { ...DEFAULT_HANDHELD_SETTINGS, ...parseHandheldOverrides(raw) };
}

type SettingsSnapshot = { hydrated: boolean; settings: HandheldModeSettings };

let snapshot: SettingsSnapshot = { hydrated: false, settings: DEFAULT_HANDHELD_SETTINGS };
let overrides: Partial<HandheldModeSettings> = {};
let hydration: Promise<void> | null = null;
let settingsWriteQueue: Promise<void> = Promise.resolve();
const settingsListeners = new Set<() => void>();

function emitSettings(next: SettingsSnapshot) {
  snapshot = next;
  for (const listener of settingsListeners) listener();
}

export function getHandheldSettingsSnapshot(): SettingsSnapshot {
  return snapshot;
}

export function subscribeHandheldSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => settingsListeners.delete(listener);
}

export function hydrateHandheldSettings(): Promise<void> {
  if (!isHandheldModeSupported()) return Promise.resolve();
  hydration ??= AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      if (!snapshot.hydrated) {
        overrides = parseHandheldOverrides(raw);
        emitSettings({ hydrated: true, settings: { ...DEFAULT_HANDHELD_SETTINGS, ...overrides } });
      }
    })
    .catch(() => {
      if (!snapshot.hydrated) emitSettings({ hydrated: true, settings: DEFAULT_HANDHELD_SETTINGS });
    });
  return hydration;
}

export async function updateHandheldSettings(patch: Partial<HandheldModeSettings>): Promise<void> {
  overrides = { ...overrides, ...patch };
  if (patch.voiceKeyCode !== undefined && patch.voiceKeyName === undefined) delete overrides.voiceKeyName;
  emitSettings({ hydrated: true, settings: { ...DEFAULT_HANDHELD_SETTINGS, ...overrides } });
  const serialized = JSON.stringify(overrides);
  settingsWriteQueue = settingsWriteQueue.catch(() => undefined).then(() => AsyncStorage.setItem(STORAGE_KEY, serialized));
  await settingsWriteQueue;
}

export async function resetHandheldSettings(): Promise<void> {
  overrides = {};
  emitSettings({ hydrated: true, settings: DEFAULT_HANDHELD_SETTINGS });
  settingsWriteQueue = settingsWriteQueue.catch(() => undefined).then(() => AsyncStorage.removeItem(STORAGE_KEY));
  await settingsWriteQueue;
}

export function useHandheldSettings(): SettingsSnapshot {
  return useSyncExternalStore(subscribeHandheldSettings, getHandheldSettingsSnapshot, getHandheldSettingsSnapshot);
}

export type HandheldVoiceKeyHandler = {
  start(): void;
  end(): void;
};

const voiceHandlers: HandheldVoiceKeyHandler[] = [];
let voiceHeld = false;
let voiceOwner: HandheldVoiceKeyHandler | null = null;

export function registerHandheldVoiceKeyHandler(handler: HandheldVoiceKeyHandler): () => void {
  voiceHandlers.push(handler);
  if (voiceHeld && voiceOwner !== handler) {
    const previous = voiceOwner;
    voiceOwner = null;
    previous?.end();
    voiceOwner = handler;
    handler.start();
  }
  return () => {
    const index = voiceHandlers.lastIndexOf(handler);
    if (index >= 0) voiceHandlers.splice(index, 1);
    if (voiceOwner === handler) {
      voiceOwner = null;
      handler.end();
    }
  };
}

export function dispatchHandheldVoiceKey(phase: HandheldVoiceKeyPhase): void {
  if (phase === 'start') {
    voiceHeld = true;
    voiceOwner = voiceHandlers[voiceHandlers.length - 1] ?? null;
    voiceOwner?.start();
    return;
  }
  if (phase === 'tap') return;
  voiceHeld = false;
  const owner = voiceOwner;
  voiceOwner = null;
  owner?.end();
}

export function useHandheldVoiceKey(handlers: HandheldVoiceKeyHandler, enabled = true): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  useFocusEffect(useCallback(() => {
    if (!enabled || !isHandheldModeSupported()) return undefined;
    return registerHandheldVoiceKeyHandler({
      start: () => handlersRef.current.start(),
      end: () => handlersRef.current.end(),
    });
  }, [enabled]));
}

let sessionControlSequence = 0;
let sessionControlOwner: string | null = null;

export function registerHandheldSessionControls(sendTarget: string, onSend: () => void): () => void {
  if (!cindyHandheld?.setSessionControls) return () => undefined;
  let scope = `${sendTarget}:${++sessionControlSequence}`;
  let active = AppState.currentState === 'active';
  sessionControlOwner = scope;
  const subscription = cindyHandheld.addListener('onSessionSend', (event) => {
    const { enabled, voiceKeyCode } = snapshot.settings;
    if (!active || sessionControlOwner !== scope || event.scope !== scope || !enabled
      || voiceKeyCode === HANDHELD_KEY_CODES.START || AppState.currentState !== 'active') return;
    onSend();
  });
  const syncNative = () => {
    void cindyHandheld!.setSessionControls!(active ? { scope, sendTarget } : null).catch(() => undefined);
  };
  const setActive = (next: boolean) => {
    if (sessionControlOwner !== scope) return;
    active = next;
    scope = `${sendTarget}:${++sessionControlSequence}`;
    sessionControlOwner = scope;
    syncNative();
  };
  const appSubscription = AppState.addEventListener('change', (state) => setActive(state === 'active'));
  const blurSubscription = AppState.addEventListener('blur', () => setActive(false));
  const focusSubscription = AppState.addEventListener('focus', () => setActive(AppState.currentState === 'active'));
  syncNative();
  return () => {
    subscription.remove();
    appSubscription.remove();
    blurSubscription.remove();
    focusSubscription.remove();
    if (sessionControlOwner !== scope) return;
    sessionControlOwner = null;
    void cindyHandheld?.setSessionControls?.(null).catch(() => undefined);
  };
}

export function useHandheldSessionControls(sessionId: string, onSend: () => void, unobstructed = true): string {
  const targetRef = useRef<string | null>(null);
  targetRef.current ??= `handheld-send-${++sessionControlSequence}`;
  const handlerRef = useRef(onSend);
  handlerRef.current = onSend;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const unobstructedRef = useRef(unobstructed);
  unobstructedRef.current = unobstructed;
  const { settings } = useHandheldSettings();
  useFocusEffect(useCallback(() => {
    if (!settings.enabled || !isHandheldModeSupported()) return undefined;
    return registerHandheldSessionControls(unobstructed ? targetRef.current! : '', () => {
      if (sessionIdRef.current === sessionId && unobstructedRef.current) handlerRef.current();
    });
  }, [sessionId, settings.enabled, unobstructed]));
  return targetRef.current;
}

export function resetHandheldVoiceKeyForTests(): void {
  voiceHandlers.length = 0;
  voiceHeld = false;
  voiceOwner = null;
  snapshot = { hydrated: false, settings: DEFAULT_HANDHELD_SETTINGS };
  overrides = {};
  hydration = null;
  settingsWriteQueue = Promise.resolve();
  sessionControlOwner = null;
}
