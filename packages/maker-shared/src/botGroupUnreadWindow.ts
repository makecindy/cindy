import type { BotGroupDetail, BotGroupMessageView, BotGroupPlanView } from './botGroupChat.js';

export const GROUP_READING_PAGE_SIZE = 50;

export interface GroupReadingPage {
  messages: BotGroupMessageView[];
  plans: BotGroupPlanView[];
  /** Exclusive raw server cursor, including rows hidden by the presentation layer. */
  next: string | null;
}
type WindowState = GroupReadingPage & { failed: boolean; loaded: boolean; before?: string | null; loadingBefore?: boolean };
const empty: WindowState = { messages: [], plans: [], next: null, failed: false, loaded: false };

export function unreadWindowStart(group: BotGroupDetail | null, read: string | undefined) {
  if (!group?.serverBacked || !group.hasMoreBefore || group.serverUnread?.count === 0 || read === undefined || !/^\d+$/.test(read)) return null;
  const oldest = group.messages[0];
  if (!oldest || BigInt(oldest.serverSequence ?? oldest.sequence) <= BigInt(read)) return null;
  return read;
}

export function mergeReadingMessages(older: BotGroupMessageView[], newer: BotGroupMessageView[]) {
  const byId = new Map(older.map(m => [m.id, m]));
  for (const m of newer) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => {
    const x = BigInt(a.serverSequence ?? a.sequence), y = BigInt(b.serverSequence ?? b.sequence);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** A visit owns its forward pages. The normal room subscription continues to own the latest page. */
export class BotGroupUnreadWindow {
  private entry: string | null | undefined;
  start(group: BotGroupDetail | null, read: string | undefined, verified: boolean) {
    if (this.closed || !group) return null;
    if (this.entry !== undefined) return this.entry;
    const cursor = unreadWindowStart(group, read);
    if (verified) this.entry = cursor;
    return cursor;
  }
  private state = empty;
  private listeners = new Set<() => void>();
  private pending = false;
  private firstRequest?: { after: string; page: Promise<GroupReadingPage> };
  /** Warm the entry page alongside the latest-page verification. The verified cursor decides whether to use it. */
  prefetch(after: string, fetch: (cursor: string) => Promise<GroupReadingPage>) {
    if (this.closed || this.firstRequest?.after === after) return;
    const page = fetch(after);
    void page.catch(() => undefined);
    this.firstRequest = { after, page };
  }
  private closed = false;
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(state: WindowState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  get dismissed() { return this.closed; }
  showLatest() {
    this.closed = true;
    this.publish({ ...empty });
  }
  async load(start: string, fetch: (after: string) => Promise<GroupReadingPage>) {
    if (this.closed || this.pending || (this.state.loaded && this.state.next === null)) return;
    const after = this.state.next ?? start;
    this.pending = true;
    try {
      const request = this.firstRequest;
      this.firstRequest = undefined;
      const page = await (request?.after === after ? request.page : fetch(after));
      if (this.closed) return;
      if (page.next !== null && BigInt(page.next) <= BigInt(after)) throw new Error('INVALID_PAGE_CURSOR');
      const plans = new Map([...this.state.plans, ...page.plans].map(plan => [plan.id, plan]));
      this.publish({ ...this.state, messages: mergeReadingMessages(this.state.messages, page.messages), plans: [...plans.values()],
        next: page.next, loaded: true, failed: false });
    } catch {
      if (!this.closed) this.publish({ ...this.state, failed: true });
    } finally { this.pending = false; }
  }
  get before() {
    if (this.state.before !== undefined) return this.state.before;
    const first = this.state.messages[0];
    return first ? String(first.serverSequence ?? first.sequence) : null;
  }
  async loadBefore(fetch: (before: string) => Promise<GroupReadingPage>) {
    const cursor = this.before;
    if (this.closed || this.state.loadingBefore || !cursor) return;
    this.publish({ ...this.state, loadingBefore: true });
    try {
      const page = await fetch(cursor);
      if (this.closed) return;
      if (page.next !== null && BigInt(page.next) >= BigInt(cursor)) throw new Error('INVALID_PAGE_CURSOR');
      const plans = new Map([...page.plans, ...this.state.plans].map(plan => [plan.id, plan]));
      this.publish({ ...this.state, before: page.next, messages: mergeReadingMessages(page.messages, this.state.messages), plans: [...plans.values()] });
    } finally {
      if (!this.closed) this.publish({ ...this.state, loadingBefore: false });
    }
  }
  reachesTail(tail: readonly BotGroupMessageView[]) {
    if (!this.state.loaded) return false;
    const first = tail[0];
    return this.state.next === null || !!first && BigInt(this.state.next) >= BigInt(first.serverSequence ?? first.sequence);
  }
}
