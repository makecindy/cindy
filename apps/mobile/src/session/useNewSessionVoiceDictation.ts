import { useCallback, useEffect, useRef, useState } from 'react';

import { createComposerVoiceDictationMarks } from './composerVoiceDictation';
import type { NewSessionDraft } from './newSession';
import type { NewSessionDraftTextStore } from './newSessionDraftTextStore';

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

export function useNewSessionVoiceDictationStoreMarks(
  store: Pick<NewSessionDraftTextStore, 'getSnapshot' | 'subscribe'>,
) {
  const [marks] = useState(createComposerVoiceDictationMarks);
  const pendingRestoreRef = useRef<RestoredFirstMessage | null>(null);
  const apply = useCallback((firstMessage: string) => {
    const restored = pendingRestoreRef.current;
    if (restored) {
      pendingRestoreRef.current = null;
      if (restored.voiceDictation && restored.text.trim() && firstMessage === restored.text) {
        marks.mark(NEW_SESSION_VOICE_DICTATION_SCOPE);
      } else {
        marks.clear(NEW_SESSION_VOICE_DICTATION_SCOPE);
      }
      return;
    }
    marks.noteDraft(NEW_SESSION_VOICE_DICTATION_SCOPE, firstMessage);
  }, [marks]);
  useEffect(() => {
    apply(store.getSnapshot().text);
    return store.subscribe(() => {
      apply(store.getSnapshot().text);
    });
  }, [apply, store]);
  const noteRestoredFirstMessage = useCallback((draft: NewSessionDraft) => {
    const restored = { text: draft.firstMessage, voiceDictation: draft.voiceDictation === true };
    if (store.getSnapshot().text === restored.text) {
      pendingRestoreRef.current = null;
      if (restored.voiceDictation && restored.text.trim()) {
        marks.mark(NEW_SESSION_VOICE_DICTATION_SCOPE);
      } else {
        marks.clear(NEW_SESSION_VOICE_DICTATION_SCOPE);
      }
      return;
    }
    pendingRestoreRef.current = restored;
  }, [marks, store]);
  return { marks, noteRestoredFirstMessage };
}
