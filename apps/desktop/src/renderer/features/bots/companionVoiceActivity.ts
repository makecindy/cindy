/**
 * companionVoiceActivity — tracks which sessions/companions currently have REAL
 * voice activity (active voice call listening/speaking, TTS message read-aloud,
 * or microphone voice dictation in the composer).
 *
 * Kept strictly separate from normal text streaming (`workingPhase === 'replying'`)
 * so the Cindy Black Cat only morphs into the 5-bar audio waveform when audio
 * input or playback is actually active.
 */
import { useSyncExternalStore } from 'react';
import { getVoiceCallStatus, subscribeVoiceCallStatus } from './voice/voiceCallStore';
import type { VoiceCallStatus } from '@/../shared/voiceConversation';

const EMPTY_SET: ReadonlySet<string> = new Set();

const composerVoiceSessions = new Set<string>();
const readAloudKeys = new Map<string, number>();
const listeners = new Set<() => void>();

let voiceCallSessionId: string | null = null;
let voiceCallBotId: string | null = null;
let voiceCallUnsub: (() => void) | null = null;
let snapshot: ReadonlySet<string> = EMPTY_SET;

function computeSnapshot(): ReadonlySet<string> {
  if (
    composerVoiceSessions.size === 0 &&
    readAloudKeys.size === 0 &&
    !voiceCallSessionId &&
    !voiceCallBotId
  ) {
    return EMPTY_SET;
  }
  const next = new Set<string>();
  for (const id of composerVoiceSessions) next.add(id);
  for (const key of readAloudKeys.keys()) next.add(key);
  if (voiceCallSessionId) next.add(voiceCallSessionId);
  if (voiceCallBotId) next.add(voiceCallBotId);
  return next;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function refreshAndNotify(): void {
  const next = computeSnapshot();
  if (sameSet(snapshot, next)) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

function applyVoiceCallStatus(status: VoiceCallStatus | null): void {
  const active = Boolean(
    status?.open &&
      (status.state.phase === 'listening' || status.state.phase === 'speaking'),
  );
  const nextSession = active && status?.sessionId ? status.sessionId : null;
  const nextBot = active && status?.bot?.id ? `bot:${status.bot.id}` : null;
  if (voiceCallSessionId === nextSession && voiceCallBotId === nextBot) return;
  voiceCallSessionId = nextSession;
  voiceCallBotId = nextBot;
  refreshAndNotify();
}

function ensureVoiceCallSubscribed(): void {
  if (voiceCallUnsub) return;
  const sync = () => applyVoiceCallStatus(getVoiceCallStatus());
  voiceCallUnsub = subscribeVoiceCallStatus(sync);
  sync();
}

export function setComposerVoiceInputActive(sessionId: string | null | undefined, active: boolean): void {
  if (!sessionId) return;
  const changed = active ? !composerVoiceSessions.has(sessionId) : composerVoiceSessions.has(sessionId);
  if (!changed) return;
  if (active) composerVoiceSessions.add(sessionId);
  else composerVoiceSessions.delete(sessionId);
  refreshAndNotify();
}

export function setMessageReadAloudVoiceActive(
  sessionId: string | null | undefined,
  botId: string | null | undefined,
  active: boolean,
): void {
  let changed = false;
  for (const key of [sessionId ?? '', botId ? `bot:${botId}` : '']) {
    if (!key) continue;
    const previous = readAloudKeys.get(key) ?? 0;
    const next = active ? previous + 1 : Math.max(0, previous - 1);
    if (next > 0) readAloudKeys.set(key, next);
    else readAloudKeys.delete(key);
    if (Boolean(previous) !== Boolean(next)) changed = true;
  }
  if (changed) refreshAndNotify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureVoiceCallSubscribed();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && voiceCallUnsub) {
      voiceCallUnsub();
      voiceCallUnsub = null;
    }
  };
}

/** Stable set of active voice sessionIds and `bot:<botId>` keys (empty singleton when silent). */
export function useCompanionVoiceActiveIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export function isCompanionVoiceActive(
  activeIds: ReadonlySet<string>,
  sessionId?: string | null,
  botId?: string | null,
): boolean {
  if (activeIds.size === 0) return false;
  if (sessionId && activeIds.has(sessionId)) return true;
  if (botId && activeIds.has(`bot:${botId}`)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Typing / listening signal (3.2s debounce window per active session composer)
// ---------------------------------------------------------------------------

const COMPOSER_TYPING_HOLD_MS = 3200;
const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const typingListeners = new Set<() => void>();
let typingSnapshot: ReadonlySet<string> = EMPTY_SET;

function refreshTypingSnapshot(): void {
  const next: ReadonlySet<string> = typingTimers.size === 0 ? EMPTY_SET : new Set(typingTimers.keys());
  if (sameSet(typingSnapshot, next)) return;
  typingSnapshot = next;
  for (const listener of typingListeners) listener();
}

export function pulseComposerTypingActive(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const existing = typingTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    typingTimers.delete(sessionId);
    refreshTypingSnapshot();
  }, COMPOSER_TYPING_HOLD_MS);
  typingTimers.set(sessionId, timer);
  if (!existing) refreshTypingSnapshot();
}

export function clearComposerTypingActive(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const existing = typingTimers.get(sessionId);
  if (!existing) return;
  clearTimeout(existing);
  typingTimers.delete(sessionId);
  refreshTypingSnapshot();
}

function subscribeTyping(listener: () => void): () => void {
  typingListeners.add(listener);
  return () => typingListeners.delete(listener);
}

export function useCompanionTypingActiveIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeTyping, () => typingSnapshot);
}

export function isCompanionTypingActive(
  activeIds: ReadonlySet<string>,
  sessionId?: string | null,
): boolean {
  return Boolean(sessionId && activeIds.size > 0 && activeIds.has(sessionId));
}
