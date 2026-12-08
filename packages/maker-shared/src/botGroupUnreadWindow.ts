import type { BotGroupDetail, BotGroupExecutionFailureView, BotGroupMessageView, BotGroupPlanView } from './botGroupChat.js';

export const GROUP_READING_PAGE_SIZE = 50;

export interface GroupReadingPage {
  messages: BotGroupMessageView[];
  plans: BotGroupPlanView[];
  executionFailures?: BotGroupExecutionFailureView[];
  next: string | null;
}
type WindowState = GroupReadingPage & { failed: boolean; loaded: boolean; before?: string | null; loadingBefore?: boolean };
const empty: WindowState = { messages: [], plans: [], executionFailures: [], next: null, failed: false, loaded: false };

function mergeReadingFailures(
  existing: readonly BotGroupExecutionFailureView[] | undefined,
  incoming: readonly BotGroupExecutionFailureView[] | undefined,
  incomingMessages?: readonly Pick<BotGroupMessageView, 'id'>[],
): BotGroupExecutionFailureView[] {
  if (!existing?.length && !incoming?.length) return [];
  const replacedSources = incomingMessages ? new Set(incomingMessages.map(message => message.id)) : null;
  const byKey = new Map<string, BotGroupExecutionFailureView>();
  for (const item of existing ?? []) {
    if (replacedSources?.has(item.sourceMessageId)) continue;
    byKey.set(`${item.executionId}:${item.epoch}`, item);
  }
  for (const item of incoming ?? []) byKey.set(`${item.executionId}:${item.epoch}`, item);
  return [...byKey.values()];
}

/**
 * Merges reading-window execution failures with the freshest tail snapshot.
 * Any source message present in `latestMessages` is authoritatively described by `latestFailures`,
 * so stale failures from older reading-window fetches disappear once a retry succeeds.
 */
export function mergeBotGroupReadingFailures(
  latestMessages: readonly Pick<BotGroupMessageView, 'id'>[],
  latestFailures: readonly BotGroupExecutionFailureView[] | undefined,
  readingFailures: readonly BotGroupExecutionFailureView[] | undefined,
): BotGroupExecutionFailureView[] {
  return mergeReadingFailures(readingFailures, latestFailures, latestMessages);
}

function parseSequence(value: string | number | bigint | null | undefined): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return null;
}

function continuousTailFloor(
  group: Pick<BotGroupDetail, 'messages' | 'pageOldestSequence'> | null,
  explicitFloor?: string | number | bigint | null,
): bigint | null {
  return parseSequence(explicitFloor)
    ?? parseSequence(group?.pageOldestSequence)
    ?? (group?.messages[0] ? parseSequence(group.messages[0].serverSequence ?? group.messages[0].sequence) : null);
}

export function unreadWindowStart(
  group: BotGroupDetail | null,
  read: string | undefined,
  tailFloor?: string | number | bigint | null,
) {
  if (!group?.serverBacked || !group.hasMoreBefore || group.serverUnread?.count === 0 || read === undefined || !/^\d+$/.test(read)) return null;
  const oldest = continuousTailFloor(group, tailFloor);
  if (oldest === null || oldest <= BigInt(read)) return null;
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

export class BotGroupUnreadWindow {
  private entry: string | null | undefined;
  private tailFloor: bigint | null = null;
  start(
    group: BotGroupDetail | null,
    read: string | undefined,
    verified: boolean,
    tailFloor?: string | number | bigint | null,
  ) {
    if (this.closed || !group) return null;
    if (this.entry !== undefined) return this.entry;
    const cursor = unreadWindowStart(group, read, tailFloor);
    this.tailFloor = cursor !== null ? continuousTailFloor(group, tailFloor) : null;
    if (verified) this.entry = cursor;
    return cursor;
  }
  private state = empty;
  private listeners = new Set<() => void>();
  private pending = false;
  private firstRequest?: { after: string; page: Promise<GroupReadingPage> };
  prefetch(after: string, fetch: (cursor: string) => Promise<GroupReadingPage>) {
    if (this.closed || this.firstRequest?.after === after) return;
    const page = fetch(after);
    const request = { after, page };
    this.firstRequest = request;
    void page.catch(() => {
      if (this.firstRequest === request) this.firstRequest = undefined;
    });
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
      let page: GroupReadingPage;
      if (request?.after === after) {
        try {
          page = await request.page;
        } catch {
          if (this.closed) return;
          page = await fetch(after);
        }
      } else {
        page = await fetch(after);
      }
      if (this.closed) return;
      if (page.next !== null && BigInt(page.next) <= BigInt(after)) throw new Error('INVALID_PAGE_CURSOR');
      const plans = new Map([...this.state.plans, ...page.plans].map(plan => [plan.id, plan]));
      this.publish({
        ...this.state,
        messages: mergeReadingMessages(this.state.messages, page.messages),
        plans: [...plans.values()],
        executionFailures: mergeReadingFailures(this.state.executionFailures, page.executionFailures, page.messages),
        next: page.next,
        loaded: true,
        failed: false,
      });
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
      this.publish({
        ...this.state,
        before: page.next,
        messages: mergeReadingMessages(page.messages, this.state.messages),
        plans: [...plans.values()],
        executionFailures: mergeReadingFailures(this.state.executionFailures, page.executionFailures, page.messages),
      });
    } finally {
      if (!this.closed) this.publish({ ...this.state, loadingBefore: false });
    }
  }
  patchMessages(update: (messages: BotGroupMessageView[]) => BotGroupMessageView[]) {
    if (this.closed || !this.state.messages.length) return;
    const next = update(this.state.messages);
    if (next === this.state.messages) return;
    const remainingIds = new Set(next.map(message => message.id));
    const nextFailures = this.state.executionFailures?.filter(item => remainingIds.has(item.sourceMessageId));
    this.publish({ ...this.state, messages: next, executionFailures: nextFailures });
  }
  reachesTail(tail: readonly BotGroupMessageView[], tailFloor?: string | number | bigint | null) {
    if (!this.state.loaded) return false;
    if (this.state.next === null) return true;
    const explicit = tailFloor !== undefined ? parseSequence(tailFloor) : undefined;
    const first = tail[0] ? parseSequence(tail[0].serverSequence ?? tail[0].sequence) : null;
    const floor = explicit !== undefined
      ? (explicit ?? first)
      : this.tailFloor !== null
        ? (first !== null && first > this.tailFloor ? first : this.tailFloor)
        : first;
    return floor !== null && BigInt(this.state.next) >= floor;
  }
}
