export type ComposerTriggerSnapshot =
  | { kind: 'none' }
  | { kind: 'slash'; sigil: '/' | '$'; query: string; from: number }
  | { kind: 'at'; query: string; from: number };

export interface ComposerRenderSnapshot {
  trigger: ComposerTriggerSnapshot;
  hasMessage: boolean;
  multiline?: boolean;
}

/**
 * Returns whether a React render is needed after an editor transaction.
 * Ordinary text updates with no active trigger keep the editor mutable outside
 * React; only palette state, the empty/non-empty send state, or smart-send
 * single-line/multiline transitions can change.
 */
export function shouldRefreshComposerRender(
  previous: ComposerRenderSnapshot | null,
  next: ComposerRenderSnapshot,
): boolean {
  if (!previous) return true;
  if (previous.hasMessage !== next.hasMessage) return true;
  if (Boolean(previous.multiline) !== Boolean(next.multiline)) return true;
  // Check `next` first so TS narrows `next.trigger` off `'none'` before the
  // single kind comparison below runs — that comparison then narrows
  // `previous.trigger` too, since it's checked against an already-narrowed
  // type instead of the other way around (a second, separate kind check on
  // the un-narrowed `next.trigger` would only be redundant at runtime while
  // failing to narrow `previous.trigger` for the property reads that follow).
  if (next.trigger.kind === 'none') return previous.trigger.kind !== 'none';
  if (previous.trigger.kind !== next.trigger.kind) return true;
  if (previous.trigger.from !== next.trigger.from) return true;
  if (
    next.trigger.kind === 'slash' &&
    previous.trigger.kind === 'slash' &&
    previous.trigger.sigil !== next.trigger.sigil
  ) {
    return true;
  }
  return previous.trigger.query !== next.trigger.query;
}

export function composerRenderSnapshot(
  trigger: ComposerTriggerSnapshot,
  hasMessage: boolean,
  multiline = false,
): ComposerRenderSnapshot {
  return { trigger, hasMessage, multiline };
}

export const __composerRenderGateDefaultsForTest = {
  ordinaryTextUpdatesRefresh: false,
};
