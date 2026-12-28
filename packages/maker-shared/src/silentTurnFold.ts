import { readMessageSourceDispatchReceipt } from './messageSource.js';
import { hasRichAnswer } from './richAnswer.js';

export type SilentTurnRow =
  | { kind: 'trigger'; turnId: string; silenced: boolean }
  | { kind: 'boundary' }
  | { kind: 'process'; running: boolean }
  | { kind: 'reply'; text: string; completed: boolean }
  | { kind: 'handoff' }
  | { kind: 'visible' };

export interface SilentTurnFold<T> {
  key: string;
  turnIds: string[];
  turns: { turnId: string; items: T[] }[];
  items: T[];
  preview: string;
}

export interface SilentTurnFoldAdapter<T> {
  describe(item: T): SilentTurnRow;
  create(fold: SilentTurnFold<T>): T;
  startsHiddenTurn?(item: T): boolean;
  keepOpen?(turnId: string): boolean;
}

export const SILENT_TURNS_KEY_PREFIX = 'silent-turns-';

const MARKDOWN_IMAGE = /!\[[^\]]*\]\([^)]*\)|<img\b/i;

export function isInternalTurnOrigin(origin: unknown): boolean {
  if (!origin || typeof origin !== 'object') return false;
  const { kind, groupRequest, groupThread, pluginReply } = origin as Record<string, unknown>;
  return (kind === 'session' || kind === 'orca') && !groupRequest && !groupThread && !pluginReply;
}

export function isProblemReport(origin: unknown): boolean {
  const status = readMessageSourceDispatchReceipt(origin)?.status;
  return status === 'failed' || status === 'blocked';
}

export function isFoldableSilentReply(text: string): boolean {
  return !hasRichAnswer(text) && !MARKDOWN_IMAGE.test(text);
}

export function silentReplyPreview(text: string): string {
  for (const line of text.split('\n')) {
    const plain = line
      .replace(/^\s*(?:`{3,}.*|~{3,}.*|[-*_]{3,}\s*)$/, '')
      .replace(/^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|~~|`/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain) return plain;
  }
  return '';
}

interface OpenTurn<T> {
  turnId: string | null;
  items: T[];
  foldable: boolean;
  completed: boolean;
  preview: string;
}

export function foldSilentTurns<T extends { key: string }>(
  items: readonly T[],
  adapter: SilentTurnFoldAdapter<T>,
): T[] {
  const result: T[] = [];
  let run: OpenTurn<T>[] = [];
  let turn: OpenTurn<T> | null = null;

  const flushRun = () => {
    if (!run.length) return;
    const turnIds = run.map(entry => entry.turnId!);
    result.push(adapter.create({
      key: `${SILENT_TURNS_KEY_PREFIX}${turnIds[0]}`,
      turnIds,
      turns: run.map(entry => ({ turnId: entry.turnId!, items: entry.items })),
      items: run.flatMap(entry => entry.items),
      preview: run.findLast(entry => entry.preview)?.preview ?? '',
    }));
    run = [];
  };
  const closeTurn = () => {
    if (!turn) return;
    if (turn.turnId !== null && turn.foldable && adapter.keepOpen?.(turn.turnId) !== true) {
      run.push(turn);
    } else {
      flushRun();
      result.push(...turn.items);
    }
    turn = null;
  };
  const openTurn = (turnId: string | null, foldable: boolean) => {
    closeTurn();
    turn = { turnId, items: [], foldable, completed: false, preview: '' };
  };

  for (const item of items) {
    const row = adapter.describe(item);
    if (row.kind === 'trigger') openTurn(row.turnId, row.silenced);
    else if (row.kind === 'boundary' || adapter.startsHiddenTurn?.(item)) openTurn(null, false);
    turn ??= { turnId: null, items: [], foldable: false, completed: false, preview: '' };
    turn.items.push(item);
    if (row.kind === 'visible' || (row.kind === 'process' && row.running)) turn.foldable = false;
    if (row.kind === 'reply' && turn.foldable) {
      if (turn.completed || !isFoldableSilentReply(row.text)) turn.foldable = false;
      turn.completed ||= row.completed;
      turn.preview = silentReplyPreview(row.text) || turn.preview;
    }
  }
  closeTurn();
  flushRun();
  return result;
}

export interface SilentTurnGate {
  keepOpen(turnId: string): boolean;
  noteShown(turnIds: Iterable<string>): void;
  release(turnIds: Iterable<string>, animate: boolean): void;
  isEntering(turnId: string): boolean;
  settle(turnId: string): void;
}

export function createSilentTurnGate(): SilentTurnGate {
  const shown = new Set<string>();
  const entering = new Set<string>();
  return {
    keepOpen: turnId => shown.has(turnId),
    noteShown(turnIds) {
      for (const turnId of turnIds) shown.add(turnId);
    },
    release(turnIds, animate) {
      for (const turnId of turnIds) {
        if (!shown.delete(turnId)) continue;
        if (animate) entering.add(turnId);
      }
    },
    isEntering: turnId => entering.has(turnId),
    settle(turnId) {
      entering.delete(turnId);
    },
  };
}
