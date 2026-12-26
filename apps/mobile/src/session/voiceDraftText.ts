import type { MobileVoiceDraftInsertion, MobileVoiceSelection } from './mobileVoiceInput';

export type VoiceDraftSnapshot = { initialDraft: string; initialSelection: MobileVoiceSelection };

type VoiceTranscript = { settled: string; pending: string };

export function insertVoiceTranscriptDraftWithRange(
  current: string,
  transcript: string,
  selection: MobileVoiceSelection,
): { draft: string; insertion: MobileVoiceDraftInsertion | null } {
  const text = transcript.trim();
  if (!text) return { draft: current, insertion: null };
  const start = Math.max(0, Math.min(current.length, selection.start));
  const end = Math.max(start, Math.min(current.length, selection.end));
  return {
    draft: current.slice(0, start) + text + current.slice(end),
    insertion: { start, end: start + text.length, text },
  };
}

export function composeVoiceDraft(transcript: VoiceTranscript, snapshot: VoiceDraftSnapshot) {
  const { initialDraft, initialSelection } = snapshot;
  const spoken = transcript.settled + transcript.pending;
  const { draft: combined, insertion } = insertVoiceTranscriptDraftWithRange(initialDraft, spoken, initialSelection);
  const end = insertion?.end ?? Math.max(0, Math.min(initialDraft.length, initialSelection.start));
  const leadingWhitespace = spoken.length - spoken.trimStart().length;
  const pendingStart = insertion == null
    ? end
    : Math.min(end, insertion.start + Math.max(0, transcript.settled.length - leadingWhitespace));
  return { combined, end, pendingStart };
}

export function composeVoiceOverlayText(
  transcript: VoiceTranscript,
  snapshot: VoiceDraftSnapshot | null | undefined,
): VoiceTranscript {
  if (!snapshot?.initialDraft.trim()) return { settled: transcript.settled, pending: transcript.pending };
  const { combined, end, pendingStart } = composeVoiceDraft(transcript, snapshot);
  return end < combined.length
    ? { settled: combined, pending: '' }
    : { settled: combined.slice(0, pendingStart), pending: combined.slice(pendingStart) };
}
