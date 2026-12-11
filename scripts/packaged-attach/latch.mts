import { fail } from './run-dir.mts';

export const taskInput = (turn: string) => `packaged-attach:${turn} reply with one short sentence.`;
export const replyText = (turn: string) => `Synthetic ${turn} complete`;

export function countReplies(list: unknown, turn: string) {
  const rows = Array.isArray(list) ? list : (list as { messages?: unknown[] } | null)?.messages;
  if (!Array.isArray(rows)) return fail('assertion', 'A3 message list has no rows');
  return rows.filter(row => (row as { role?: string })?.role === 'assistant' && JSON.stringify(row).includes(replyText(turn))).length;
}

export const LATCH_EVENTS = ['turn-held', 'released', 'release-ignored', 'turn-committed', 'queue-waiting', 'queue-released'] as const;
export type LatchEventName = typeof LATCH_EVENTS[number];
export type LatchEvent = { event: LatchEventName; turn: string; requestId?: string };
export type Hold = { id: string; turn: string; released: boolean };
export type LatchSnapshot = { holds: Hold[]; commits: Record<string, number>; events: LatchEvent[] };

export function checkCounts(snapshot: LatchSnapshot, label: string, turn: string, expected: { requests: number; commits: number }) {
  const actual = { requests: snapshot.holds.filter(hold => hold.turn === turn).length, commits: snapshot.commits[turn] ?? 0 };
  if (actual.requests !== expected.requests || actual.commits !== expected.commits) {
    fail('assertion', `${label}: ${turn} saw ${actual.requests} request(s) and ${actual.commits} commit(s), expected ${expected.requests} and ${expected.commits}`);
  }
}

export class Latch {
  holds: Hold[] = [];
  commits: Record<string, number> = {};
  events: LatchEvent[] = [];
  readonly onEvent: (event: LatchEvent, latch: Latch) => void;
  constructor(onEvent: (event: LatchEvent, latch: Latch) => void = () => {}) {
    this.onEvent = onEvent;
  }

  private note(event: LatchEvent) {
    this.events.push(event);
    this.onEvent(event, this);
  }

  hold(turn: string) {
    const id = `request-${this.holds.length + 1}`;
    this.holds.push({ id, turn, released: false });
    this.note({ event: 'turn-held', turn, requestId: id });
    return id;
  }

  release(id: string) {
    const hold = this.holds.find(item => item.id === id) ?? fail('usage', `Unknown request ${id}`);
    if (hold.released) {
      this.note({ event: 'release-ignored', turn: hold.turn, requestId: id });
      return false;
    }
    hold.released = true;
    this.note({ event: 'released', turn: hold.turn, requestId: id });
    return true;
  }

  committed(turn: string, persisted: number) {
    if (persisted <= (this.commits[turn] ?? 0)) return;
    this.commits[turn] = persisted;
    this.note({ event: 'turn-committed', turn });
  }

  mark(event: 'queue-waiting' | 'queue-released', turn: string) {
    this.note({ event, turn });
  }

  requests(turn: string) {
    return this.holds.filter(hold => hold.turn === turn).length;
  }

  find(event: LatchEventName, turn?: string) {
    return this.events.find(item => item.event === event && (turn === undefined || item.turn === turn));
  }

  expect(label: string, turn: string, expected: { requests: number; commits: number }) {
    checkCounts(this.snapshot(), label, turn, expected);
  }

  snapshot(): LatchSnapshot {
    return structuredClone({ holds: this.holds, commits: this.commits, events: this.events });
  }
}
