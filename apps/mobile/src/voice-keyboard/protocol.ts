export const VOICE_KEYBOARD_PROTOCOL_VERSION = 1;
export const VOICE_KEYBOARD_DEFAULT_ARM_SECONDS = 15 * 60;
export const VOICE_KEYBOARD_HOST_DEVICE_ID = 'voice-keyboard';

export type VoiceKeyboardTargetLanguage = 'auto' | 'en' | 'zh' | 'ja' | 'ko';
export type VoiceKeyboardDeliveryMode = 'refine' | 'translate';
export type VoiceKeyboardAction = 'start' | 'stop' | 'cancel' | 'translate_text' | 'ping';
export type VoiceKeyboardPhase =
  | 'idle'
  | 'listening'
  | 'refining'
  | 'translating'
  | 'committed'
  | 'error';

export interface VoiceKeyboardCommand {
  id: string;
  action: VoiceKeyboardAction;
  deliveryMode: VoiceKeyboardDeliveryMode;
  targetLanguage: VoiceKeyboardTargetLanguage;
  contextBefore?: string;
  textToTranslate?: string;
  sentAtMs: number;
}

export interface VoiceKeyboardState {
  version: number;
  armedUntilMs: number;
  phase: VoiceKeyboardPhase;
  commandId: string;
  settled: string;
  pending: string;
  finalText: string;
  finalMode?: VoiceKeyboardDeliveryMode;
  targetLanguage?: VoiceKeyboardTargetLanguage;
  level: number;
  errorMessage?: string;
  updatedAtMs: number;
}

const VALID_ACTIONS = new Set<VoiceKeyboardAction>([
  'start',
  'stop',
  'cancel',
  'translate_text',
  'ping',
]);

const VALID_DELIVERY_MODES = new Set<VoiceKeyboardDeliveryMode>(['refine', 'translate']);

const VALID_TARGET_LANGUAGES = new Set<VoiceKeyboardTargetLanguage>([
  'auto',
  'en',
  'zh',
  'ja',
  'ko',
]);

export function parseVoiceKeyboardCommand(raw: string): VoiceKeyboardCommand | null {
  if (!raw || typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const action = typeof record.action === 'string' ? record.action : '';
  if (!id || !VALID_ACTIONS.has(action as VoiceKeyboardAction)) return null;
  const deliveryMode: VoiceKeyboardDeliveryMode =
    typeof record.deliveryMode === 'string' && VALID_DELIVERY_MODES.has(record.deliveryMode as VoiceKeyboardDeliveryMode)
      ? (record.deliveryMode as VoiceKeyboardDeliveryMode)
      : 'refine';
  const targetLanguage: VoiceKeyboardTargetLanguage =
    typeof record.targetLanguage === 'string' && VALID_TARGET_LANGUAGES.has(record.targetLanguage as VoiceKeyboardTargetLanguage)
      ? (record.targetLanguage as VoiceKeyboardTargetLanguage)
      : 'auto';
  const sentAtMs = typeof record.sentAtMs === 'number' && Number.isFinite(record.sentAtMs)
    ? record.sentAtMs
    : Date.now();
  const contextBefore = typeof record.contextBefore === 'string' && record.contextBefore.length > 0
    ? record.contextBefore.slice(-500)
    : undefined;
  const textToTranslate = typeof record.textToTranslate === 'string' && record.textToTranslate.length > 0
    ? record.textToTranslate.slice(0, 2000)
    : undefined;
  return {
    id,
    action: action as VoiceKeyboardAction,
    deliveryMode,
    targetLanguage,
    ...(contextBefore !== undefined ? { contextBefore } : {}),
    ...(textToTranslate !== undefined ? { textToTranslate } : {}),
    sentAtMs,
  };
}

export function createVoiceKeyboardState(
  overrides: Partial<VoiceKeyboardState> & { armedUntilMs: number; phase: VoiceKeyboardPhase },
): VoiceKeyboardState {
  return {
    version: VOICE_KEYBOARD_PROTOCOL_VERSION,
    armedUntilMs: overrides.armedUntilMs,
    phase: overrides.phase,
    commandId: overrides.commandId ?? '',
    settled: overrides.settled ?? '',
    pending: overrides.pending ?? '',
    finalText: overrides.finalText ?? '',
    ...(overrides.finalMode ? { finalMode: overrides.finalMode } : {}),
    ...(overrides.targetLanguage ? { targetLanguage: overrides.targetLanguage } : {}),
    level: Number.isFinite(overrides.level) ? Math.max(0, Math.min(1, overrides.level ?? 0)) : 0,
    ...(overrides.errorMessage ? { errorMessage: overrides.errorMessage } : {}),
    updatedAtMs: overrides.updatedAtMs ?? Date.now(),
  };
}

export function isVoiceKeyboardArmDeepLink(url: string | null | undefined): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const normalizedPath = `${parsed.hostname}${parsed.pathname}`.replace(/^\/+|\/+$/g, '').toLowerCase();
    return normalizedPath === 'voice-keyboard/arm';
  } catch {
    return /^cindy(?:cn|dev)?:\/\/voice-keyboard\/arm(?:[?#].*)?$/i.test(trimmed);
  }
}

let pendingVoiceKeyboardArm = false;

export function receiveVoiceKeyboardArmDeepLink(url: string | null | undefined): boolean {
  if (!isVoiceKeyboardArmDeepLink(url)) return false;
  pendingVoiceKeyboardArm = true;
  return true;
}

export function consumePendingVoiceKeyboardArm(): boolean {
  const value = pendingVoiceKeyboardArm;
  pendingVoiceKeyboardArm = false;
  return value;
}
