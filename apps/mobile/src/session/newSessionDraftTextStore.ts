export interface NewSessionDraftSelection {
  start: number;
  end: number;
}

export interface NewSessionDraftTextSnapshot {
  text: string;
  selection: NewSessionDraftSelection;
}

export function createNewSessionDraftTextStore(initialText: string) {
  let snapshot: NewSessionDraftTextSnapshot = {
    text: initialText,
    selection: { start: initialText.length, end: initialText.length },
  };
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  };
  return {
    getSnapshot: () => snapshot,
    getText: () => snapshot.text,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setText: (text: string) => {
      if (snapshot.text === text) return;
      snapshot = { text, selection: snapshot.selection };
      emit();
    },
    setSelection: (selection: NewSessionDraftSelection) => {
      if (
        snapshot.selection.start === selection.start
        && snapshot.selection.end === selection.end
      ) {
        return;
      }
      snapshot = { text: snapshot.text, selection };
      emit();
    },
    setTextAndSelection: (text: string, selection: NewSessionDraftSelection) => {
      if (
        snapshot.text === text
        && snapshot.selection.start === selection.start
        && snapshot.selection.end === selection.end
      ) {
        return;
      }
      snapshot = { text, selection };
      emit();
    },
  };
}

export type NewSessionDraftTextStore = ReturnType<typeof createNewSessionDraftTextStore>;
