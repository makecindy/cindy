import { decodeCatalogModelPin, encodeCatalogModelPin } from './catalogModelPin.js';

export const VOICE_REPLY_EFFORTS = ['minimal', 'low', 'medium', 'high'] as const;
export type VoiceReplyEffort = typeof VOICE_REPLY_EFFORTS[number];

export type VoiceReplySelection = { pin: string; reasoningEffort?: VoiceReplyEffort };
export type VoiceReplyOption = { pin: string; label: string; efforts: VoiceReplyEffort[] };
export type VoiceReplyPreference = {
  selection?: VoiceReplySelection;
  global?: VoiceReplySelection;
  options: VoiceReplyOption[] | null;
};

export function isVoiceReplyEffort(value: unknown): value is VoiceReplyEffort {
  return VOICE_REPLY_EFFORTS.some(effort => effort === value);
}

export function parseVoiceReplySelection(raw: unknown): VoiceReplySelection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'pin') ||
      Object.keys(raw).some(key => key !== 'pin' && key !== 'reasoningEffort')) return;
  const { pin, reasoningEffort } = raw as Partial<VoiceReplySelection>;
  if (typeof pin !== 'string' || pin.length > 2048 || !pin.startsWith('cat:')) return;
  const route = decodeCatalogModelPin(pin);
  if (!route || route.providerId.trim() !== route.providerId || route.model.trim() !== route.model ||
      /[\u0000-\u001f\u007f]/.test(route.providerId + route.model) || encodeCatalogModelPin(route) !== pin) return;
  if (!Object.hasOwn(raw, 'reasoningEffort')) return { pin };
  return isVoiceReplyEffort(reasoningEffort) ? { pin, reasoningEffort } : undefined;
}

export function validReplyBotId(id: string): boolean {
  return !!id && id.length <= 256 && id.trim() === id && !Object.hasOwn(Object.prototype, id) && id !== 'prototype';
}

export function normalizeVoiceReplySettings(raw: object) {
  const stored = (value: unknown) => parseVoiceReplySelection(value) ?? { pin: '' };
  const settings = raw as Record<string, unknown>;
  const global = Object.hasOwn(raw, 'voiceReplyModel') ? settings.voiceReplyModel : undefined;
  const byBot = Object.hasOwn(raw, 'companionReplyModels') ? settings.companionReplyModels : undefined;
  const models: Record<string, VoiceReplySelection> = {};
  if (byBot && typeof byBot === 'object' && !Array.isArray(byBot)) {
    for (const [id, value] of Object.entries(byBot)) {
      if (validReplyBotId(id)) models[id] = stored(value);
    }
  }
  return {
    ...(global != null ? { voiceReplyModel: stored(global) } : {}),
    ...(Object.keys(models).length ? { companionReplyModels: models } : {}),
  };
}
