import {
  collectBotGroupTimelineMarks,
  isSameBotTimelineDay,
  type BotGroupTimelineMarkOptions,
} from '@cindy/maker-shared/botTimeline';
import type {
  BotGroupAttachment,
  BotGroupDetail,
  BotGroupMemberView,
  BotGroupMention,
  BotGroupMessageView,
  BotGroupPlanStepView,
  BotGroupPlanView,
  BotGroupQuoteView,
  BotGroupThreadSummary,
} from '../../../shared/botGroupChat';
import type { BotGroupOutboxEntry } from './botGroupOutbox';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import { mergeBotGroupMessages, mergeBotGroupPlans } from './botGroupPresentation';

export type BotGroupTimelineMessage = BotGroupMessageView & { pending?: true; sendConfirmed?: true; outbox?: BotGroupOutboxEntry };

export const BOT_GROUP_MERGE_WINDOW_MS = 5 * 60 * 1_000;

export interface BotGroupLoadedTimeline {
  group: BotGroupDetail;
  older: BotGroupMessageView[];
  olderPlans: BotGroupPlanView[];
  olderHasMore: boolean;
  olderBeforeSequence?: number | null;
  latestPageCeiling?: number;
}

const signatures = new WeakMap<object, string>();
function signature(value: object): string {
  let cached = signatures.get(value);
  if (cached === undefined) {
    cached = JSON.stringify(value);
    signatures.set(value, cached);
  }
  return cached;
}

function withThreadUnread(older: BotGroupMessageView[], threads: readonly BotGroupThreadSummary[] | undefined): BotGroupMessageView[] {
  if (!threads?.length || !older.length) return older;
  const unread = new Map(threads.map(thread => [thread.rootId, thread.unread]));
  let changed = false;
  const next = older.map((message) => {
    const latest = unread.get(message.id);
    if (!latest || signature(latest) === signature(message.threadUnread ?? {})) return message;
    changed = true;
    return { ...message, threadUnread: latest };
  });
  return changed ? next : older;
}

export function stabilizeById<T extends { id: string }>(
  previous: readonly T[],
  next: readonly T[],
  pool: readonly T[] = [],
): T[] {
  if (previous === next) return next as T[];
  const byId = new Map([...pool, ...previous].map((item) => [item.id, item]));
  let same = previous.length === next.length;
  const result = next.map((item, index) => {
    const old = byId.get(item.id);
    if (old && (old === item || signature(old) === signature(item))) {
      if (previous[index] !== old) same = false;
      return old;
    }
    same = false;
    return item;
  });
  return same ? (previous as T[]) : result;
}

export function mergeBotGroupLatestPage(
  previous: BotGroupLoadedTimeline,
  next: BotGroupDetail,
): BotGroupLoadedTimeline {
  if (next.historyRevision && next.historyRevision !== previous.group.historyRevision) {
    return { group: next, older: [], olderPlans: [], olderHasMore: next.hasMoreBefore };
  }
  const page = next.messages;
  const floor = next.pageOldestSequence ?? page.reduce((min, message) => Math.min(min, message.sequence), Infinity);
  const previousFloor = previous.group.pageOldestSequence
    ?? previous.group.messages.reduce((min, message) => Math.min(min, message.sequence), Infinity);
  const nextCeiling = next.pageNewestSequence
    ?? page.reduce((max, message) => Math.max(max, message.sequence), Number.NEGATIVE_INFINITY);
  const ceiling = previous.latestPageCeiling ?? previous.group.pageNewestSequence
    ?? previous.group.messages.reduce((max, message) => Math.max(max, message.sequence), Number.NEGATIVE_INFINITY);
  const updates = new Map(next.messageUpdates?.map(message => [message.id, message]));
  const newerTail = previous.group.messages
    .filter((message) => message.sequence > nextCeiling)
    .map((message) => updates.get(message.id) ?? message);
  const disjointStalePage = newerTail.length > 0 && (
    (Number.isFinite(previousFloor) && Number.isFinite(nextCeiling) && nextCeiling + 1 < previousFloor)
    || (page.length === 0 && next.pageNewestSequence === undefined)
  );
  if (disjointStalePage) {
    const messages = updates.size
      ? stabilizeById(previous.group.messages, previous.group.messages.map((message) => updates.get(message.id) ?? message), previous.older)
      : previous.group.messages;
    const refreshedOlder = updates.size
      ? stabilizeById(previous.older, previous.older.map((message) => updates.get(message.id) ?? message))
      : previous.older;
    const older = withThreadUnread(refreshedOlder, next.threads);
    const openPlanId = next.openPlan?.id;
    const openPlan = openPlanId && !previous.group.plans.some((plan) => plan.id === openPlanId)
      ? next.plans.find((plan) => plan.id === openPlanId)
      : undefined;
    const plans = openPlan
      ? stabilizeById(previous.group.plans, [...previous.group.plans, openPlan], previous.olderPlans)
      : previous.group.plans;
    const group: BotGroupDetail = {
      ...next,
      messages,
      plans,
      hasMoreBefore: previous.group.hasMoreBefore,
      pageOldestSequence: previous.group.pageOldestSequence,
      pageNewestSequence: previous.group.pageNewestSequence,
    };
    if (messages === previous.group.messages && plans === previous.group.plans && older === previous.older
      && signature({ ...group, messages: null, plans: null }) === signature({ ...previous.group, messages: null, plans: null })) {
      return previous;
    }
    return {
      ...previous,
      group,
      older,
    };
  }
  const nextPage = newerTail.length > 0 ? mergeBotGroupMessages(page, newerTail) : page;
  const retainedPlanIds = newerTail.length > 0
    ? new Set(newerTail.map((message) => message.planId).filter((id): id is string => !!id))
    : null;
  const nextPlanIds = retainedPlanIds?.size ? new Set(next.plans.map((plan) => plan.id)) : null;
  const retainedPlans = retainedPlanIds?.size
    ? mergeBotGroupPlans(previous.olderPlans, previous.group.plans)
      .filter((plan) => retainedPlanIds.has(plan.id) && !nextPlanIds!.has(plan.id))
    : [];
  const nextPlans = retainedPlans.length > 0 ? mergeBotGroupPlans(next.plans, retainedPlans) : next.plans;
  const verifiedCeiling = Math.max(ceiling, nextCeiling);
  const nextPageMax = nextPage.reduce((max, message) => Math.max(max, message.sequence), Number.NEGATIVE_INFINITY);
  const latestPageCeiling = newerTail.length > 0 && (
    verifiedCeiling < nextPageMax
    || (next.pageNewestSequence !== undefined && verifiedCeiling !== next.pageNewestSequence)
  ) ? verifiedCeiling : undefined;
  if (next.hasMoreBefore && Number.isFinite(floor) && Number.isFinite(ceiling) && floor > ceiling + 1) {
    return {
      group: { ...next, messages: stabilizeById(previous.group.messages, nextPage, previous.older),
        plans: stabilizeById(previous.group.plans, nextPlans, previous.olderPlans) },
      older: [],
      olderPlans: [],
      olderHasMore: next.hasMoreBefore,
      ...(latestPageCeiling !== undefined ? { latestPageCeiling } : {}),
    };
  }
  const pushedOut = next.hasMoreBefore
    ? previous.group.messages.filter((message) => message.sequence < floor)
    : [];
  const refreshedOlder = updates.size ? stabilizeById(previous.older, previous.older.map(message => updates.get(message.id) ?? message)) : previous.older;
  const older = withThreadUnread(pushedOut.length > 0
    ? stabilizeById(refreshedOlder, mergeBotGroupMessages(refreshedOlder, pushedOut.map(message => updates.get(message.id) ?? message)))
    : refreshedOlder, next.threads);
  const usePreviousPage = pushedOut.length > 0 && previous.older.length === 0 && previous.olderBeforeSequence === undefined;
  const olderHasMore = usePreviousPage ? previous.group.hasMoreBefore : previous.olderHasMore;
  const olderBeforeSequence = usePreviousPage ? previous.group.pageOldestSequence : previous.olderBeforeSequence;
  const messages = stabilizeById(previous.group.messages, nextPage, previous.older);
  const plans = stabilizeById(previous.group.plans, nextPlans, previous.olderPlans);
  const olderPlans = pushedOut.length > 0
    ? stabilizeById(previous.olderPlans, mergeBotGroupPlans(previous.olderPlans, previous.group.plans))
    : previous.olderPlans;
  if (messages === previous.group.messages && plans === previous.group.plans && older === previous.older
    && latestPageCeiling === previous.latestPageCeiling
    && olderPlans === previous.olderPlans
    && olderHasMore === previous.olderHasMore
    && signature({ ...next, messages: null, plans: null }) === signature({ ...previous.group, messages: null, plans: null })) {
    return previous;
  }
  return {
    group: { ...next, messages, plans },
    older,
    olderPlans,
    olderHasMore,
    olderBeforeSequence,
    ...(latestPageCeiling !== undefined ? { latestPageCeiling } : {}),
  };
}

export interface BotGroupPendingSend {
  clientId: string;
  text: string;
  mentions: BotGroupMention;
  attachments: BotGroupAttachment[];
  quote: BotGroupQuoteView | null;
  createdAt: number;
  afterSequence: number;
  messageId?: string;
}

export function pendingBotGroupMessageId(clientId: string): string {
  return `pending:${clientId}`;
}

export function pendingBotGroupMessage(send: BotGroupPendingSend): BotGroupTimelineMessage {
  return {
    id: pendingBotGroupMessageId(send.clientId),
    sequence: Number.MAX_SAFE_INTEGER,
    kind: 'message',
    authorKind: 'user',
    isSelf: true,
    authorBotId: null,
    authorName: '',
    content: send.text,
    mentions: send.mentions,
    noticeCode: null,
    planId: null,
    files: [],
    attachments: send.attachments,
    ...(send.quote ? { quote: send.quote } : {}),
    createdAt: send.createdAt,
    pending: true,
    ...(send.messageId ? { sendConfirmed: true } : {}),
  };
}

function isOwnMessage(message: BotGroupMessageView): boolean {
  return message.kind === 'message' && message.authorKind === 'user' && message.isSelf !== false;
}

const NO_MATCHES: ReadonlyMap<string, string> = new Map();

export function matchBotGroupPendingSends(
  pending: readonly BotGroupPendingSend[],
  displayed: readonly BotGroupMessageView[],
  adopted: ReadonlyMap<string, string> = NO_MATCHES,
): ReadonlyMap<string, string> {
  if (pending.length === 0) return NO_MATCHES;
  const ids = new Set(displayed.map((message) => message.id));
  const claimed = new Set<string>();
  const matches = new Map<string, string>();
  for (const send of pending) {
    if (send.messageId && ids.has(send.messageId)) {
      claimed.add(send.messageId);
      matches.set(send.clientId, send.messageId);
    }
  }
  for (const send of pending) {
    if (send.messageId) continue;
    const text = send.text.trim();
    const key = pendingBotGroupMessageId(send.clientId);
    const echo = displayed.find((message) => !claimed.has(message.id) && (adopted.get(message.id) ?? key) === key && isOwnMessage(message)
      && message.sequence > send.afterSequence && message.content.trim() === text
      && message.attachments.length === send.attachments.length);
    if (!echo) continue;
    claimed.add(echo.id);
    matches.set(send.clientId, echo.id);
  }
  return matches.size === 0 ? NO_MATCHES : matches;
}

export function settleBotGroupPendingSends<T extends BotGroupPendingSend>(
  pending: readonly T[],
  displayed: readonly BotGroupMessageView[],
): T[] {
  const matches = matchBotGroupPendingSends(pending, displayed);
  if (matches.size === 0) return pending as T[];
  return pending.filter((send) => !matches.has(send.clientId));
}

export interface BotGroupRowLayout {
  continued: boolean;
  dateDivider: number | null;
  inlineDate: boolean;
}

function authorKey(message: BotGroupTimelineMessage): string | null {
  if (message.kind !== 'message' || message.authorKind === 'system' || message.planId) return null;
  if (isOwnMessage(message)) return 'self';
  return `${message.authorKind}:${message.authorBotId ?? ''}:${message.authorName}`;
}

function isConversationalTimelineRow(message: BotGroupTimelineMessage): boolean {
  return (message.kind === 'message' || message.kind === 'plan') && message.authorKind !== 'system';
}

export function layoutBotGroupTimeline(
  messages: readonly BotGroupTimelineMessage[],
  options?: BotGroupTimelineMarkOptions,
): ReadonlyMap<string, BotGroupRowLayout> {
  const marks = collectBotGroupTimelineMarks(
    messages.map((message) => ({
      clientId: message.id,
      createdAt: message.createdAt,
      conversational: isConversationalTimelineRow(message),
    })),
    options,
  );
  const layout = new Map<string, BotGroupRowLayout>();
  let previous: BotGroupTimelineMessage | null = null;
  for (const message of messages) {
    const mark = marks.get(message.id);
    const dateDivider = mark?.dateDivider ?? null;
    const inlineDate = mark?.inlineDate ?? false;
    const key = authorKey(message);
    const continued = previous !== null && dateDivider === null && !inlineDate && key !== null && key === authorKey(previous)
      && message.createdAt - previous.createdAt >= 0
      && message.createdAt - previous.createdAt < BOT_GROUP_MERGE_WINDOW_MS
      && isSameBotTimelineDay(previous.createdAt, message.createdAt);
    layout.set(message.id, { continued, dateDivider, inlineDate });
    previous = message;
  }
  return layout;
}

type NamedMember = Pick<BotGroupMemberView, 'name' | 'ownerName' | 'isOwned' | 'actorKind' | 'nickname' | 'orgName' | 'showOrgName'>;

function ownerSuffix(member: NamedMember): string | null {
  const owner = member.ownerName?.trim();
  return owner ? ` (${owner})` : null;
}

export function botGroupMemberBaseName(member: NamedMember): string {
  const name = member.name.trim();
  const suffix = ownerSuffix(member);
  return suffix && name.endsWith(suffix) && name.length > suffix.length ? name.slice(0, -suffix.length) : name;
}

export function botGroupMemberDisplayName(member: NamedMember): string {
  if (member.actorKind === 'human') return chatGroupHumanDisplayName(member);
  return member.name.trim();
}

export function botGroupOwnedBotNames(
  member: Pick<BotGroupMemberView, 'actorId' | 'actorKind'> | undefined,
  members: readonly BotGroupMemberView[],
): string[] {
  if (!member?.actorId || member.actorKind !== 'human') return [];
  return members
    .filter((candidate) => candidate.actorKind === 'bot' && candidate.ownerActorId === member.actorId)
    .map(botGroupMemberBaseName)
    .filter(Boolean);
}

export interface BotGroupRunningStep {
  plan: BotGroupPlanView;
  step: BotGroupPlanStepView;
  index: number;
  total: number;
}

export function runningBotGroupPlanStep(plan: BotGroupPlanView | null): BotGroupRunningStep | null {
  if (!plan || plan.status !== 'running') return null;
  const index = plan.steps.findIndex((step) => step.status === 'running');
  if (index < 0) return null;
  return { plan, step: plan.steps[index]!, index: index + 1, total: plan.steps.length };
}

export function botGroupHandoffStepNumbers(
  messages: readonly BotGroupMessageView[],
  plans: ReadonlyMap<string, BotGroupPlanView>,
): ReadonlyMap<string, number> {
  const numbers = new Map<string, number>();
  const handoffs = messages.filter((message) => message.kind === 'message' && message.authorKind === 'bot'
    && message.planId && message.authorBotId && plans.has(message.planId));
  const exact = new Map<string, number>();
  const exactPlans = new Set<string>();
  for (const plan of plans.values()) {
    plan.steps.forEach((step, index) => {
      if (step.resultMessageId === undefined) return;
      exactPlans.add(plan.id);
      if (step.resultMessageId) exact.set(step.resultMessageId, index + 1);
    });
  }
  const next = new Map<string, number>();
  for (const message of [...handoffs].reverse()) {
    if (!exactPlans.has(message.planId!)) continue;
    const key = `${message.planId}:${message.authorBotId}`;
    const number = exact.get(message.id) ?? next.get(key);
    if (number === undefined) continue;
    numbers.set(message.id, number);
    next.set(key, number);
  }
  const seen = new Map<string, number>();
  for (const message of handoffs) {
    if (exactPlans.has(message.planId!)) continue;
    const plan = plans.get(message.planId!)!;
    const key = `${plan.id}:${message.authorBotId}`;
    const nth = seen.get(key) ?? 0;
    const positions = plan.steps.flatMap((step, index) => (step.botId === message.authorBotId ? [index + 1] : []));
    const number = positions[Math.min(nth, positions.length - 1)];
    if (number !== undefined) numbers.set(message.id, number);
    seen.set(key, nth + 1);
  }
  return numbers;
}
