export const WAKE_WORD_SENSITIVITIES = ['low', 'balanced', 'high'] as const;
export type WakeWordSensitivity = (typeof WAKE_WORD_SENSITIVITIES)[number];
export const DEFAULT_WAKE_WORD_SENSITIVITY: WakeWordSensitivity = 'balanced';

export const WAKE_WORD_THRESHOLDS: Record<WakeWordSensitivity, number> = {
  low: 0.35,
  balanced: 0.25,
  high: 0.18,
};

export const MAX_WAKE_WORD_PHRASE_CHARS = 40;
export const MAX_WAKE_WORD_PHRASES = 64;

export function isWakeWordSensitivity(value: unknown): value is WakeWordSensitivity {
  return WAKE_WORD_SENSITIVITIES.includes(value as WakeWordSensitivity);
}

export function normalizeWakeWordSensitivity(value: unknown): WakeWordSensitivity | undefined {
  return isWakeWordSensitivity(value) ? value : undefined;
}

export function defaultWakeWordPhrase(name: string): string {
  const trimmed = name.replace(/\s+/g, ' ').trim();
  return trimmed ? `hi ${trimmed}` : '';
}

export function normalizeWakeWordPhrase(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_WAKE_WORD_PHRASE_CHARS);
}

export function normalizeWakeWordPhrases(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([botId, phrase]) => [botId.trim(), normalizeWakeWordPhrase(phrase)] as const)
    .filter(([botId, phrase]) => botId.length > 0 && phrase.length > 0)
    .slice(0, MAX_WAKE_WORD_PHRASES);
  return Object.fromEntries(entries);
}

export function setWakeWordPhrase(
  phrases: Record<string, string>,
  botId: string,
  phrase: string | null,
): Record<string, string> {
  const next = { ...phrases };
  const normalized = normalizeWakeWordPhrase(phrase);
  if (normalized) next[botId] = normalized;
  else delete next[botId];
  return normalizeWakeWordPhrases(next);
}
