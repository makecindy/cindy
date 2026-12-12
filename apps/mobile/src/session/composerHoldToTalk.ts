export type HoldToTalkFailureReason = 'micDenied' | 'micUnavailable' | 'unsupported' | 'recognition';

export type HoldToTalkOutcome =
  | { kind: 'send'; text: string }
  | { kind: 'edit'; text: string }
  | { kind: 'interrupted'; text: string }
  | { kind: 'cancelled' }
  | { kind: 'empty' }
  | { kind: 'failed'; reason: HoldToTalkFailureReason };

export type HoldToTalkNotice = 'notHeard' | 'micDenied' | 'unsupported' | 'failed';

export type HoldToTalkAction =
  | { type: 'send'; text: string }
  | { type: 'edit'; text: string }
  | { type: 'restore'; text: string }
  | { type: 'notice'; notice: HoldToTalkNotice }
  | { type: 'none' };

const FAILURE_REASONS: readonly HoldToTalkFailureReason[] = ['micDenied', 'micUnavailable', 'unsupported', 'recognition'];

export function parseHoldToTalkOutcome(payload: unknown): HoldToTalkOutcome | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const text = typeof record.text === 'string' ? record.text : '';
  switch (record.kind) {
    case 'send':
    case 'edit':
    case 'interrupted':
      return { kind: record.kind, text };
    case 'cancelled':
    case 'empty':
      return { kind: record.kind };
    case 'failed':
      return {
        kind: 'failed',
        reason: FAILURE_REASONS.includes(record.reason as HoldToTalkFailureReason)
          ? record.reason as HoldToTalkFailureReason
          : 'recognition',
      };
    default:
      return null;
  }
}

export function resolveHoldToTalkAction(outcome: HoldToTalkOutcome): HoldToTalkAction {
  switch (outcome.kind) {
    case 'send':
    case 'edit':
    case 'interrupted': {
      const text = outcome.text.trim();
      if (!text) return outcome.kind === 'interrupted' ? { type: 'none' } : { type: 'notice', notice: 'notHeard' };
      if (outcome.kind === 'send') return { type: 'send', text };
      if (outcome.kind === 'edit') return { type: 'edit', text };
      return { type: 'restore', text };
    }
    case 'empty':
      return { type: 'notice', notice: 'notHeard' };
    case 'failed':
      if (outcome.reason === 'micDenied') return { type: 'notice', notice: 'micDenied' };
      if (outcome.reason === 'unsupported') return { type: 'notice', notice: 'unsupported' };
      return { type: 'notice', notice: 'failed' };
    case 'cancelled':
      return { type: 'none' };
  }
}

export function canHoldToTalk(input: {
  editable: boolean;
  draftEmpty: boolean;
  voiceBusy: boolean;
  voiceStartPending: boolean;
  sending: boolean;
}): boolean {
  return input.editable
    && input.draftEmpty
    && !input.voiceBusy
    && !input.voiceStartPending
    && !input.sending;
}

const SPEECH_LOCALE_BY_APP_LANGUAGE: Record<string, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  'zh-Hans-x-lzh': 'zh-CN',
  'zh-Hant-x-lzh': 'zh-TW',
  en: 'en-US',
  ja: 'ja-JP',
  ko: 'ko-KR',
  de: 'de-DE',
  es: 'es-ES',
  fr: 'fr-FR',
  id: 'id-ID',
  'pt-BR': 'pt-BR',
  'pt-PT': 'pt-PT',
};

function languageOf(tag: string): string {
  return tag.split(/[-_]/)[0]?.toLowerCase() ?? '';
}

export function resolveHoldToTalkSpeechLocale(appLanguage: string, deviceLanguageTag?: string | null): string {
  const preferred = SPEECH_LOCALE_BY_APP_LANGUAGE[appLanguage] ?? (appLanguage || 'en-US');
  const device = deviceLanguageTag?.trim();
  if (!device || languageOf(device) !== languageOf(preferred)) return preferred;
  if (languageOf(preferred) === 'zh') return preferred;
  return device;
}
