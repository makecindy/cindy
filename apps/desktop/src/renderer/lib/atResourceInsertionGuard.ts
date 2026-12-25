interface AtResourceInsertEditor {
  isDestroyed: boolean;
  state: { doc: unknown };
}

export function isAtResourceInsertTargetCurrent(
  originEditor: AtResourceInsertEditor,
  currentEditor: AtResourceInsertEditor | null,
  originDoc: unknown,
  originStorageKey: string | undefined,
  currentStorageKey: string | undefined,
): boolean {
  return (
    currentEditor === originEditor &&
    !originEditor.isDestroyed &&
    originEditor.state.doc === originDoc &&
    currentStorageKey === originStorageKey
  );
}
