export type ComposerTriggerSnapshot =
  | { kind: 'none' }
  | { kind: 'slash'; sigil: '/' | '$'; query: string; from: number }
  | { kind: 'at'; query: string; from: number };

export interface ComposerRenderSnapshot {
  trigger: ComposerTriggerSnapshot;
  hasMessage: boolean;
  multiline?: boolean;
}

export function shouldRefreshComposerRender(
  previous: ComposerRenderSnapshot | null,
  next: ComposerRenderSnapshot,
): boolean {
  if (!previous) return true;
  if (previous.hasMessage !== next.hasMessage) return true;
  if (Boolean(previous.multiline) !== Boolean(next.multiline)) return true;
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
