import type { SessionRuntimeProfileProjection } from '@/lib/ccAgent.types';
export type ComposerOptimisticSelection = Pick<
  SessionRuntimeProfileProjection,
  'model' | 'providerId' | 'effort' | 'fastMode'
>;

const selections = new Map<string, ComposerOptimisticSelection>();

export function publishComposerOptimisticSelection(
  sessionId: string,
  selection: ComposerOptimisticSelection,
): () => void {
  selections.set(sessionId, selection);
  return () => {
    if (selections.get(sessionId) === selection) selections.delete(sessionId);
  };
}

export function readComposerOptimisticSelection(
  sessionId: string,
): ComposerOptimisticSelection | null {
  return selections.get(sessionId) ?? null;
}
