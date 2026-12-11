import { useCallback, useEffect, useRef, useState } from 'react';

import { createComposerVoiceDictationMarks } from './composerVoiceDictation';
import type { NewSessionDraft } from './newSession';

export const NEW_SESSION_VOICE_DICTATION_SCOPE = 'new-session';

export function applyNewSessionVoiceDictation(draft: NewSessionDraft, marked: boolean): NewSessionDraft {
  const { voiceDictation: _previous, ...withoutVoiceDictation } = draft;
  return marked && draft.firstMessage.trim()
    ? { ...withoutVoiceDictation, voiceDictation: true }
    : withoutVoiceDictation;
}

interface RestoredFirstMessage {
  text: string;
  voiceDictation: boolean;
}

export function useNewSessionVoiceDictationMarks(firstMessage: string) {
  const [marks] = useState(createComposerVoiceDictationMarks);
  const [restored, setRestored] = useState<RestoredFirstMessage | null>(null);
  const appliedRestoreRef = useRef<RestoredFirstMessage | null>(null);
  useEffect(() => {
    if (restored && appliedRestoreRef.current !== restored) {
      appliedRestoreRef.current = restored;
      if (restored.voiceDictation && restored.text.trim() && firstMessage === restored.text) {
        marks.mark(NEW_SESSION_VOICE_DICTATION_SCOPE);
      } else {
        marks.clear(NEW_SESSION_VOICE_DICTATION_SCOPE);
      }
      return;
    }
    marks.noteDraft(NEW_SESSION_VOICE_DICTATION_SCOPE, firstMessage);
  }, [firstMessage, marks, restored]);
  const noteRestoredFirstMessage = useCallback((draft: NewSessionDraft) => {
    setRestored({ text: draft.firstMessage, voiceDictation: draft.voiceDictation === true });
  }, []);
  return { marks, noteRestoredFirstMessage };
}
