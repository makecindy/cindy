export interface ComposerVoiceDictationRun {
  scope: string;
  initialDraft: string;
  markedAtStart: boolean;
}

export function createComposerVoiceDictationMarks() {
  const marked = new Set<string>();
  return {
    has: (scope: string) => marked.has(scope),
    clear: (scope: string) => {
      marked.delete(scope);
    },
    mark: (scope: string) => {
      marked.add(scope);
    },
    noteDraft(scope: string, projectedText: string) {
      if (!projectedText.trim()) marked.delete(scope);
    },
    beginVoiceRun(scope: string, initialDraft: string): ComposerVoiceDictationRun {
      return { scope, initialDraft, markedAtStart: marked.has(scope) };
    },
    noteVoiceDraft(run: ComposerVoiceDictationRun, draft: string) {
      const text = draft.trim();
      if (text && (run.markedAtStart || text !== run.initialDraft.trim())) marked.add(run.scope);
      else marked.delete(run.scope);
    },
  };
}

export type ComposerVoiceDictationMarks = ReturnType<typeof createComposerVoiceDictationMarks>;
