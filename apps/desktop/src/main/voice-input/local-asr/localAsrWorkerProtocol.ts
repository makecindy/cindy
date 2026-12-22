export type LocalAsrModelSpec = {
  model: string;
  tokens: string;
};

export type LocalAsrWorkerRequest =
  | { id: number; op: 'init'; spec: LocalAsrModelSpec; language?: string }
  | { id: number; op: 'transcribe'; samples: Float32Array; sampleRate: number };

export type LocalAsrWorkerResponse =
  | { id: number; ok: true; text?: string }
  | { id: number; ok: false; error: string };

export function localAsrModelSpecKey(spec: LocalAsrModelSpec, language = ''): string {
  return `${spec.model}|${spec.tokens}|${language}`;
}

export const SENSE_VOICE_LANGUAGES = new Set(['zh', 'en', 'ja', 'ko', 'yue']);

export function normalizeLanguageHint(language: string | undefined): string {
  if (!language) return '';
  const lower = language.trim().toLowerCase();
  if (!lower || lower === 'auto') return '';
  const base = lower.split(/[-_]/)[0] ?? '';
  return base;
}

export function senseVoiceRecognizesLanguage(language: string | undefined): boolean {
  const base = normalizeLanguageHint(language);
  return !base || SENSE_VOICE_LANGUAGES.has(base);
}
