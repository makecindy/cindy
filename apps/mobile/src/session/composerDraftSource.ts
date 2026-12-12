import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { composerDocumentProjectedText, type ComposerDocument } from '@/session/composerDocument';

export interface ComposerDraftSnapshot {
  document: ComposerDocument;
  draft: string;
}

export function createComposerDraftSource(document: ComposerDocument) {
  let snapshot: ComposerDraftSnapshot = { document, draft: composerDocumentProjectedText(document) };
  const listeners = new Set<() => void>();
  let frame: number | null = null;
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
        }
      };
    },
    setDocument: (next: ComposerDocument) => {
      if (snapshot.document === next) return;
      snapshot = { document: next, draft: composerDocumentProjectedText(next) };
      if (frame !== null || listeners.size === 0) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        for (const listener of [...listeners]) {
          if (listeners.has(listener)) listener();
        }
      });
    },
  };
}

export type ComposerDraftSource = ReturnType<typeof createComposerDraftSource>;

export function useComposerVoiceDraftWriter<T>(sessionId: string, writeDraft: (draft: T) => void) {
  const owner = useMemo(() => ({ sessionId }), [sessionId]);
  const latest = useRef<{ owner: typeof owner; writeDraft: typeof writeDraft } | null>(null);
  latest.current = { owner, writeDraft };
  useLayoutEffect(() => {
    latest.current = { owner, writeDraft };
    return () => {
      if (latest.current?.owner === owner) latest.current = null;
    };
  }, [owner]);
  return useCallback((draft: T) => {
    const current = latest.current;
    if (current?.owner === owner) current.writeDraft(draft);
  }, [owner]);
}
