import { resolveFallbackSpeechLocale } from '@cindy/voice-input-core';
import type { LateVoiceRefinement } from './lateVoiceRefinement';

export type HoldToTalkFailureReason = 'micDenied' | 'micUnavailable' | 'unsupported' | 'recognition' | 'rateLimited';

export type HoldToTalkExternalActionKind = 'send' | 'edit' | 'cancel' | 'interrupted' | 'limitReached';

export type HoldToTalkOverlayAction = HoldToTalkExternalActionKind | 'minimize';

export type HoldToTalkOutcome =
  | { kind: 'send'; text: string; lateRefinement?: LateVoiceRefinement }
  | { kind: 'edit'; text: string }
  | { kind: 'interrupted'; text: string }
  | { kind: 'cancelled' }
  | { kind: 'empty' }
  | { kind: 'failed'; reason: HoldToTalkFailureReason };

export type HoldToTalkNotice = 'micDenied' | 'unsupported' | 'failed' | 'rateLimited';

export type HoldToTalkAction =
  | { type: 'send'; text: string; lateRefinement?: LateVoiceRefinement }
  | { type: 'edit'; text: string }
  | { type: 'restore'; text: string }
  | { type: 'notice'; notice: HoldToTalkNotice }
  | { type: 'none' };

const FAILURE_REASONS: readonly HoldToTalkFailureReason[] = [
  'micDenied',
  'micUnavailable',
  'unsupported',
  'recognition',
  'rateLimited',
];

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
      if (!text) return { type: 'none' };
      if (outcome.kind === 'send') {
        return { type: 'send', text, ...(outcome.lateRefinement ? { lateRefinement: outcome.lateRefinement } : {}) };
      }
      if (outcome.kind === 'edit') return { type: 'edit', text };
      return { type: 'restore', text };
    }
    case 'failed':
      if (outcome.reason === 'micDenied') return { type: 'notice', notice: 'micDenied' };
      if (outcome.reason === 'unsupported') return { type: 'notice', notice: 'unsupported' };
      if (outcome.reason === 'rateLimited') return { type: 'notice', notice: 'rateLimited' };
      return { type: 'notice', notice: 'failed' };
    case 'empty':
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

export function parseHoldToTalkExternalAction(payload: unknown): HoldToTalkOverlayAction | null {
  if (!payload || typeof payload !== 'object') return null;
  const kind = (payload as Record<string, unknown>).kind;
  if (
    kind === 'send'
    || kind === 'edit'
    || kind === 'cancel'
    || kind === 'interrupted'
    || kind === 'limitReached'
    || kind === 'minimize'
  ) {
    return kind;
  }
  return null;
}

export function resolveHoldToTalkSpeechLocale(appLanguage: string, deviceLanguageTag?: string | null): string {
  return resolveFallbackSpeechLocale(appLanguage, deviceLanguageTag);
}
