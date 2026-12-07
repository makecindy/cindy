export interface BrowserCommentEditorDraft {
  text: string;
  styleEdits: Record<string, string>;
  textEdit: string | null;
}

export function createEmptyBrowserCommentEditorDraft(): BrowserCommentEditorDraft {
  return {
    text: '',
    styleEdits: {},
    textEdit: null,
  };
}

export function hasBrowserCommentDesignDraft(draft: BrowserCommentEditorDraft): boolean {
  return draft.textEdit !== null || Object.keys(draft.styleEdits).length > 0;
}

export function hasBrowserCommentEditorDraft(draft: BrowserCommentEditorDraft): boolean {
  return draft.text.length > 0 || hasBrowserCommentDesignDraft(draft);
}
