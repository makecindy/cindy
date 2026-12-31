import { readMessageSourceDispatchReceipt } from './messageSource.js';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from './botDmThread.js';
import { hasRichAnswer } from './richAnswer.js';

export interface SilentTurnTask {
  sessionId: string;
  created: boolean;
}

export type SilentTurnTopics = ReadonlyMap<string, { sessionId: string }>;

export const NO_SILENT_TURN_TOPICS: SilentTurnTopics = new Map();

export function reuseSilentTurnTopics(previous: SilentTurnTopics, next: SilentTurnTopics | undefined): SilentTurnTopics {
  if (!next?.size) return previous.size ? NO_SILENT_TURN_TOPICS : previous;
  if (previous.size === next.size && [...next].every(([id, topic]) => previous.get(id)?.sessionId === topic.sessionId)) return previous;
  return next;
}

export type SilentTurnRow =
  | { kind: 'trigger'; turnId: string; silenced: boolean }
  | { kind: 'prompt'; turnId: string; silenced: boolean; topicSessionId?: string; batchId?: string }
  | { kind: 'boundary' }
  | { kind: 'process'; running: boolean }
  | { kind: 'reply'; text: string; completed: boolean; tasks: readonly SilentTurnTask[] }
  | { kind: 'topicEntry'; opened: 'by-companion' | 'later'; topicSessionId?: string; tasks: readonly SilentTurnTask[] }
  | { kind: 'handoff'; tasks: readonly SilentTurnTask[] }
  | { kind: 'visible' };

export interface SilentTurnContent<T> {
  turnId: string;
  items: T[];
  rows?: T[];
}

export function unfoldSilentTurnContents<T extends { key: string }>(
  items: readonly T[],
  contentsOf: (item: T) => readonly SilentTurnContent<T>[] | null,
): T[] {
  const shownInTurn = new Set<string>();
  for (const item of items) for (const { rows } of contentsOf(item) ?? []) for (const row of rows ?? []) shownInTurn.add(row.key);
  return items.flatMap(item => {
    const turns = contentsOf(item);
    if (turns) return turns.flatMap(turn => turn.rows ?? turn.items);
    return shownInTurn.has(item.key) ? [] : [item];
  });
}

export function silentTurnTimeGroupRows<T extends { key: string }>(
  items: readonly T[],
  groups: ReadonlyMap<string, number>,
  contentsOf: (item: T) => readonly SilentTurnContent<T>[] | null,
  sentAt: (item: T) => string | undefined,
): ReadonlyMap<string, number> {
  if (!groups.size) return groups;
  const result = new Map(groups);
  items.forEach((item, index) => {
    const turns = contentsOf(item);
    if (!turns) return;
    const [firstKey, ...laterKeys] = turns.flatMap(turn => turn.items.map(child => child.key));
    const first = groups.get(firstKey!);
    if (first !== undefined) {
      result.set(item.key, first);
      result.delete(firstKey!);
    }
    if (!laterKeys.some(key => groups.has(key))) return;
    const shownInTurn = new Set(turns.flatMap(turn => turn.rows?.map(row => row.key) ?? []));
    let nextIndex = index + 1;
    while (nextIndex < items.length && shownInTurn.has(items[nextIndex]!.key)) nextIndex += 1;
    const next = items[nextIndex];
    if (!next || result.has(next.key)) return;
    const at = Date.parse(sentAt(next) ?? '');
    if (Number.isFinite(at)) result.set(next.key, at);
  });
  return result;
}

export interface SilentTurnFold<T> {
  key: string;
  turnIds: string[];
  turns: SilentTurnContent<T>[];
  items: T[];
  preview: string;
}

export interface SilentTurnFoldAdapter<T> {
  describe(item: T): SilentTurnRow;
  create(fold: SilentTurnFold<T>): T;
  withoutTasks(item: T): T;
  startsHiddenTurn?(item: T): boolean;
  keepOpen?(turnId: string): boolean;
}

export const SILENT_TURNS_KEY_PREFIX = 'silent-turns-';

export function isInternalTurnOrigin(origin: unknown): boolean {
  if (!origin || typeof origin !== 'object') return false;
  const { kind, groupRequest, groupThread, pluginReply } = origin as Record<string, unknown>;
  return (kind === 'session' || kind === 'orca') && !groupRequest && !groupThread && !pluginReply;
}

export function carriesSilentTurnMark(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const { turnSilenced, origin } = meta as Record<string, unknown>;
  return turnSilenced === true && (origin == null || isInternalTurnOrigin(origin));
}

export function isProblemReport(origin: unknown): boolean {
  const status = readMessageSourceDispatchReceipt(origin)?.status;
  return status === 'failed' || status === 'blocked';
}

export function silentTurnTopicEntry(
  clientId: string | undefined,
  topics: SilentTurnTopics,
  tasks: readonly SilentTurnTask[],
): Extract<SilentTurnRow, { kind: 'topicEntry' }> | null {
  if (!clientId) return null;
  const topicSessionId = topics.get(clientId)?.sessionId;
  const byCompanion = clientId.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX);
  if (!topicSessionId && !byCompanion) return null;
  return { kind: 'topicEntry', opened: byCompanion ? 'by-companion' : 'later', tasks, ...(topicSessionId ? { topicSessionId } : {}) };
}

function nextReplyLink(text: string, from: number, opener: '[' | '![') {
  while (from < text.length) {
    const start = text.indexOf(opener, from);
    if (start < 0) return null;
    const labelStart = start + opener.length;
    const labelEnd = text.indexOf(']', labelStart);
    if (labelEnd < 0) return null;
    from = labelEnd + 1;
    if (text[from] !== '(' || (opener === '[' && labelEnd === labelStart)) continue;
    const close = text.indexOf(')', from + 1);
    if (close < 0) return null;
    return { start, labelStart, labelEnd, end: close + 1 };
  }
  return null;
}

function unwrapReplyLinks(line: string): string {
  let plain = '';
  let from = 0;
  for (;;) {
    const link = nextReplyLink(line, from, '[');
    if (!link) return plain + line.slice(from);
    plain += line.slice(from, link.start) + line.slice(link.labelStart, link.labelEnd);
    from = link.end;
  }
}

export function isFoldableSilentReply(text: string): boolean {
  return !hasRichAnswer(text) && !/<img\b/i.test(text) && !nextReplyLink(text, 0, '![');
}

export function silentReplyPreview(text: string): string {
  for (const line of text.split('\n')) {
    const content = line
      .replace(/^\s*(?:`{3,}.*|~{3,}.*|[-*_]{3,}\s*)$/, '')
      .replace(/^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/, '');
    const plain = unwrapReplyLinks(content)
      .replace(/\*\*|__|~~|`/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain) return plain;
  }
  return '';
}

interface OpenTurn<T> {
  turnId: string | null;
  fromUser: boolean;
  topics: Set<string>;
  tasks: SilentTurnTask[];
  topicEntries: Set<T>;
  batchId?: string;
  rows?: T[];
  items: T[];
  foldable: boolean;
  completed: boolean;
  preview: string;
}

function handsOffOnlyWhatStaysReachable(turn: OpenTurn<unknown>): boolean {
  if (turn.fromUser) return turn.tasks.length > 0 && turn.tasks.every(task => turn.topics.has(task.sessionId));
  return turn.tasks.every(task => !task.created || turn.topics.has(task.sessionId));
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
      turns: run.map(entry => ({ turnId: entry.turnId!, items: entry.items, ...(entry.rows ? { rows: entry.rows } : {}) })),
      items: run.flatMap(entry => entry.items),
      preview: run.findLast(entry => entry.preview)?.preview ?? '',
    }));
    run = [];
  };
  const closeTurn = () => {
    if (!turn) return;
    if (turn.turnId !== null && turn.foldable && handsOffOnlyWhatStaysReachable(turn) && adapter.keepOpen?.(turn.turnId) !== true) {
      const { topicEntries, topics, tasks } = turn;
      if (!topicEntries.size) {
        if (turn.items.length) run.push(turn);
      } else {
        const rows = turn.items;
        const items = rows.filter(item => !topicEntries.has(item));
        const namesOnlyItsTopic = tasks.every(task => topics.has(task.sessionId));
        const show = (entry: T) => result.push(namesOnlyItsTopic ? adapter.withoutTasks(entry) : entry);
        const entries = [...topicEntries];
        const leading = rows.findIndex(item => !topicEntries.has(item));
        if (leading !== 0) flushRun();
        entries.slice(0, leading < 0 ? entries.length : leading).forEach(show);
        if (items.length) run.push({ ...turn, items, rows });
        if (leading >= 0 && leading < entries.length) {
          flushRun();
          entries.slice(leading).forEach(show);
        }
      }
    } else {
      flushRun();
      for (const item of turn.items) result.push(item);
    }
    turn = null;
  };
  const openTurn = (turnId: string | null, foldable: boolean, fromUser = false, topics = new Set<string>(), batchId?: string) => {
    closeTurn();
    turn = { turnId, fromUser, topics, ...(batchId === undefined ? {} : { batchId }), tasks: [], topicEntries: new Set(), items: [], foldable, completed: false, preview: '' };
  };

  for (const item of items) {
    const row = adapter.describe(item);
    if (row.kind === 'prompt') {
      const previous = turn as OpenTurn<T> | null;
      const sameBatch = row.batchId !== undefined && previous?.fromUser === true && !previous.items.length
        && (previous.batchId === row.batchId || previous.turnId === row.batchId);
      const batchedTopics: Set<string> = sameBatch ? previous.topics : new Set();
      openTurn(row.turnId, row.silenced, true, batchedTopics, row.batchId);
      if (row.topicSessionId) batchedTopics.add(row.topicSessionId);
      flushRun();
      result.push(item);
      continue;
    }
    if (row.kind === 'trigger') openTurn(row.turnId, row.silenced);
    else if (row.kind === 'boundary' || adapter.startsHiddenTurn?.(item)) openTurn(null, false);
    if (!turn) openTurn(null, false);
    const current = turn as unknown as OpenTurn<T>;
    current.items.push(item);
    if (row.kind === 'visible' || (row.kind === 'process' && row.running)) current.foldable = false;
    if (row.kind === 'handoff' || row.kind === 'reply' || row.kind === 'topicEntry') {
      for (const task of row.tasks) current.tasks.push(task);
    }
    if (row.kind === 'topicEntry') {
      if (current.fromUser && row.opened === 'later') current.foldable = false;
      if (row.topicSessionId) current.topics.add(row.topicSessionId);
      current.topicEntries.add(item);
    }
    if (row.kind === 'reply' && current.foldable) {
      if (current.completed || current.fromUser || !isFoldableSilentReply(row.text)) current.foldable = false;
      current.completed ||= row.completed;
      current.preview = silentReplyPreview(row.text) || current.preview;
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
