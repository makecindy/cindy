import { createHash } from 'node:crypto';
import { z } from 'zod';
import { botGroupMentionAudience, splitBotGroupRelaySteps } from '@cindy/maker-shared/botGroupMentions';
import { buildBotGroupQuoteCard, readBotGroupThreadShareCard, type BotGroupAttachment, type BotGroupFailure,
  type BotGroupMention, type BotGroupQuoteView } from '../../shared/botGroupChat.js';
import { draftPlanSteps, type PlanStepDraft } from './botGroupDivision.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from './botGroupChatService.js';
import { quoteAttachments, type ServerPlan } from './chatExecutionCore.js';
import { chatSendJournal, type CommitChatSendReceipt } from './chatSendJournal.js';
import { ChatResponseError, chatErrorDiagnostic, chatGroupFailure } from './chatServerErrors.js';
import { bodyText, chatId as id, type ChatRequest, type Member, type Snapshot } from './chatServerGroupCore.js';
import type { createChatMediaCore } from './chatServerMediaCore.js';

interface SavedChatSend {
  snapshot: Snapshot; plans: ServerPlan[]; members: Member[];
  quote: (BotGroupQuoteView & { recipientActorId?: string }) | null;
  mentions: BotGroupMention;
  shouldPlan: boolean; route: string; body: unknown; attachments: BotGroupAttachment[];
}

class MessagePostRateLimited extends ChatResponseError {}
export const CHAT_SEND_RATE_LIMIT_FALLBACK_MS = 5_000;

const sendInput = z.object({
  conversationKind: z.literal('direct').optional(), groupId: id, text: z.string().max(8000), clientId: z.string().min(8).max(160),
  mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()) }),
  division: z.boolean().optional(), attachments: z.array(z.unknown()).optional(),
  quote: z.object({ messageId: id }).strict().optional(),
});
function journalIdentity(input: z.infer<typeof sendInput>, controllerDeviceId?: string) {
  return {
    key: JSON.stringify([input.groupId, input.clientId, controllerDeviceId ?? null]),
    signature: createHash('sha256').update(JSON.stringify({ ...input, attachments: undefined })).digest('hex'),
  };
}

/** Recover an outbox receipt from the same endpoint, local-controller key and send signature. */
export function readChatGroupSendReceipt(endpoint: string, input: unknown, assertCurrent: () => void): string | undefined {
  assertCurrent();
  const parsed = sendInput.safeParse(input);
  if (!parsed.success) return;
  const { key, signature } = journalIdentity(parsed.data);
  return chatSendJournal(endpoint, () => { assertCurrent(); return true; }).readReceipt(key, signature);
}

/** The same send journal, mention resolution and arrangement lifecycle for Desktop and Host. */
export function createChatGroupSend(ports: {
  endpoint: string;
  current(): boolean;
  self(): string;
  api: ChatRequest;
  changed(roomId: string): void;
  resolveGroup(groupId: string): Promise<string>;
  resumeSend(roomId: string, direct: boolean): Promise<void>;
  groupSnapshot(roomId: string): Promise<Snapshot>;
  directSnapshot(roomId: string): Promise<Snapshot>;
  snapshotNeedsConfirmation(roomId: string): boolean;
  localBot(actorId: string): { id: string; status: string; description?: string | null } | undefined;
  quoteSnapshot(roomId: string, messageId: string, members: Promise<Member[]>, direct: boolean): Promise<BotGroupQuoteView & { recipientActorId?: string }>;
  isCompanion(member: Member): boolean;
  memberName(member: Member, members: Member[]): string;
  /** The name other members read too (「伙伴名 (所属用户)」), still accepted for one's own companion. */
  publicMemberName(member: Member, members: Member[]): string;
  markStartedHere(roomId: string, planId: string): void;
  media: Pick<ReturnType<typeof createChatMediaCore>, 'upload'>;
  runtime: Pick<BotGroupChatServiceDeps, 'decidePlan' | 'prepareAttachments' | 'log'>;
  caps(): { groupDiscussionParity: boolean; independentReplies: boolean; singleSpeaker: boolean;
    supportsMemberMentionAll: boolean; supportsMentionAudiences: boolean; supportsPersonalMentionHistory: boolean };
  safe<T>(run: () => Promise<T>, failure: (error: unknown) => BotGroupFailure): Promise<T | BotGroupFailure>;
  deferredAt?(error: unknown): number | undefined;
  outboxReceipt?(): ((receipt: string, confirm: CommitChatSendReceipt) => void) | undefined;
}) {
  const { api, current, changed, localBot, isCompanion, memberName, publicMemberName, markStartedHere, media, resolveGroup, quoteSnapshot, safe, runtime: deps } = ports;
  const sendJournal = chatSendJournal<SavedChatSend>(ports.endpoint, current);
  const planning = new Map<string, { botId: string; controller: AbortController; sourceMessageId: string; timelineAt: number }>();
  // Invalidate even a send still preparing/uploading its attachments. Its delayed
  // receipt must not start an arrangement after a newer message or control action.
  let nextIntentVersion = 0;
  const acceptedIntentVersions = new Map<string, number>();
  type PlanIntent = { sourceId?: string };
  const planIntents = new Map<string, PlanIntent>();
  const pendingPlanCancels = new Map<string, Map<string, boolean>>();
  async function cancelPlanning(roomId: string, sourceId: string, failed = false) {
    if (!ports.caps().groupDiscussionParity) return;
    let pending = pendingPlanCancels.get(roomId);
    if (!pending) { pending = new Map(); pendingPlanCancels.set(roomId, pending); }
    pending.set(sourceId, failed);
    await api(`/conversations/${roomId}/messages/${sourceId}/cancel-planning`, 'POST', { operationId: `cancel-plan:${sourceId}:${failed}`, failed });
    pending.delete(sourceId);
    if (!pending.size) pendingPlanCancels.delete(roomId);
  }
  function retirePlanning(roomId: string) {
    acceptedIntentVersions.set(roomId, ++nextIntentVersion);
    planning.get(roomId)?.controller.abort(); planning.delete(roomId);
    planIntents.delete(roomId); pendingPlanCancels.delete(roomId);
  }
  /** The synchronous half: a newer intent replaces the room's pending decision at once. */
  function installPlanIntent(roomId: string, version: number) {
    acceptedIntentVersions.set(roomId, version);
    const pending = planning.get(roomId);
    pending?.controller.abort();
    planning.delete(roomId);
    if (pending) changed(roomId);
    const previous = planIntents.get(roomId);
    const intent: PlanIntent = {};
    planIntents.set(roomId, intent);
    return { intent, previousSourceId: previous?.sourceId };
  }
  /** Cancels the replaced decision's deferred message and any cancel that failed before. */
  async function flushPlanCancels(roomId: string, previousSourceId?: string) {
    if (previousSourceId) await cancelPlanning(roomId, previousSourceId);
    for (const [sourceId, failed] of pendingPlanCancels.get(roomId) ?? []) await cancelPlanning(roomId, sourceId, failed);
  }
  /**
   * A failed cancel stays pending and is retried once here, then with backoff until it lands
   * (the next intent flushes it too): nothing else would release the deferred message.
   */
  async function cancelPlanningWithRetry(roomId: string, cancel: () => Promise<void>) {
    try { await cancel(); }
    catch (error) {
      deps.log?.warn('Group arrangement cancel will retry', { groupId: roomId, ...chatErrorDiagnostic(error) });
      await flushPlanCancels(roomId).catch(retryError => {
        deps.log?.warn('Group arrangement cancel failed', { groupId: roomId, ...chatErrorDiagnostic(retryError) });
        schedulePlanCancelRetry(roomId);
      });
    }
  }
  const planCancelRetries = new Map<string, ReturnType<typeof setTimeout>>();
  function schedulePlanCancelRetry(roomId: string, attempt = 1) {
    if (planCancelRetries.has(roomId) || !current()) return;
    planCancelRetries.set(roomId, setTimeout(() => {
      planCancelRetries.delete(roomId);
      if (!current() || !pendingPlanCancels.get(roomId)?.size) return;
      void flushPlanCancels(roomId).catch(error => {
        deps.log?.warn('Group arrangement cancel failed', { groupId: roomId, ...chatErrorDiagnostic(error) });
        schedulePlanCancelRetry(roomId, attempt + 1);
      });
    }, Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6))));
  }
  async function replacePlanIntent(roomId: string, version = ++nextIntentVersion) {
    const { intent, previousSourceId } = installPlanIntent(roomId, version);
    await flushPlanCancels(roomId, previousSourceId);
    return intent;
  }
  async function decideArrangement(s: Snapshot, sourceId: string, text: string, forced: boolean, attachments: BotGroupAttachment[], intent: PlanIntent, quote: BotGroupQuoteView | null = null) {
    if (!current() || planIntents.get(s.room.id) !== intent) return;
    const members = s.members.filter(m => isCompanion(m) && m.state === 'joined' && (!localBot(m.id) || localBot(m.id)?.status === 'active') && (m.ownerActorId === ports.self() || m.guestAccess !== 'none'));
    const organizer = members.find(m => m.id === s.room.organizer_id) ?? members[0];
    if (!organizer || !deps.decidePlan) {
      // Nobody can arrange it: release the request now, or every later send would wait for a card that never comes.
      delete intent.sourceId;
      if (forced) await settleExplicitRequest(s.room.id, sourceId, true);
      throw new Error('MEMBER_UNAVAILABLE');
    }
    planning.get(s.room.id)?.controller.abort();
    const controller = new AbortController();
    const pending = { botId: localBot(organizer.id)?.id ?? organizer.id, controller, sourceMessageId: sourceId, timelineAt: Date.now() };
    planning.set(s.room.id, pending); changed(s.room.id);
    let explicit = forced;
    try {
      const plans = await api<ServerPlan[]>(`/conversations/${s.room.id}/plans`);
      if (!current() || controller.signal.aborted) return;
      const proposed = plans.find(p => p.status === 'proposed' && p.creator_id === ports.self());
      explicit ||= !!proposed;
      const decision = await deps.decidePlan({ mode: proposed ? 'revise' : forced ? 'forced' : 'auto', groupName: s.room.name,
        organizerName: organizer.name, members: members.map(m => ({ botId: m.id, name: m.name, description: localBot(m.id)?.description ?? '' })),
        recent: s.messages.slice(0, 12).reverse().map(m => {
          const shared = readBotGroupThreadShareCard(m);
          return { from: m.author.name, text: bodyText(m), ...(shared ? { sharedReplyId: shared.messageId } : {}) };
        }), request: text,
        requestAttachments: attachments.map(a => a.name), currentSteps: proposed?.steps,
        ...(quote ? { requestQuote: { from: quote.authorName, text: quote.excerpt, ...quoteAttachments(quote.attachmentCount, quote.attachmentName) } } : {}) }, controller.signal);
      const request = planRequest(text, quote);
      if (!current() || controller.signal.aborted || planIntents.get(s.room.id) !== intent) return;
      if (decision?.needsPlan) markStartedHere(s.room.id, (await api<ServerPlan>(`/conversations/${s.room.id}/plans`, 'POST', {
        operationId: `plan:${sourceId}`, sourceMessageId: sourceId, organizerId: organizer.id, request, steps: decision.steps })).id);
      else if (explicit) await settleExplicitRequest(s.room.id, sourceId, forced && !proposed);
      else await api(`/conversations/${s.room.id}/messages/${sourceId}/continue`, 'POST', { operationId: `discuss:${sourceId}`, ...(ports.caps().groupDiscussionParity ? { automatic: true } : {}) });
    } catch {
      if (current() && !controller.signal.aborted) {
        // An organizer failure must not swallow the user's posted request.
        if (explicit) await settleExplicitRequest(s.room.id, sourceId, forced);
        else await api(`/conversations/${s.room.id}/messages/${sourceId}/continue`, 'POST', { operationId: `discuss:${sourceId}`, ...(ports.caps().groupDiscussionParity ? { automatic: true } : {}) });
        deps.log?.warn('Group arrangement could not be prepared', { groupId: s.room.id });
      }
    } finally { delete intent.sourceId; if (planning.get(s.room.id) === pending) { planning.delete(s.room.id); changed(s.room.id); } }
  }
  /** Steps read the plan's request; keep what it quotes beside it when the server's limit allows. */
  function planRequest(text: string, quote: BotGroupQuoteView | null) {
    const quoteLine = quote ? buildBotGroupQuoteCard(quote).fallback : '';
    return quoteLine && text.length + quoteLine.length + 2 <= 8000 ? `${text}\n\n${quoteLine}` : text;
  }
  /**
   * A 分工 with no card. Servers that can cancel a planning hold are told so. A single-speaker
   * server cannot, and would queue the held request two minutes later; a 「安排分工」 request is
   * answered right away instead (named teammates, else the first), and a note on your proposed
   * card stays a note.
   */
  async function settleExplicitRequest(roomId: string, sourceId: string, answer: boolean) {
    if (!ports.caps().singleSpeaker) return cancelPlanning(roomId, sourceId, true);
    if (answer) await api(`/conversations/${roomId}/messages/${sourceId}/continue`, 'POST', { operationId: `discuss:${sourceId}` });
  }
  /** Steps a 分工 request wrote out (§7.0), as teammates this account may give work to. */
  function writtenPlanSteps(s: Snapshot, text: string, picked: string[]): PlanStepDraft[] | null {
    const bots = s.members.filter(m => isCompanion(m) && m.state === 'joined');
    // Names are read against every teammate, the group's Cindy included, so 「@Cindy」 is not
    // taken for a companion that only shares the short name; it is simply not assignable below.
    const written = splitBotGroupRelaySteps(text, { allLabels: [],
      members: s.members.filter(m => m.kind === 'bot' && m.state === 'joined')
        .map(m => ({ botId: m.id, name: memberName(m, s.members), displayName: m.name, nickname: m.nickname,
          aliases: [publicMemberName(m, s.members)] })) });
    // A picked teammate whose name no longer reads in the text (renamed meanwhile) would silently
    // drop its step: let the organizer arrange it instead.
    if (written && !picked.every(target => written.some(step => step.botId === target || localBot(step.botId)?.id === target))) return null;
    // A step for a teammate you may not give work to goes to the organizer, not into a neighbour's task.
    const assignable = (botId: string) => bots.some(m => m.id === botId && (m.ownerActorId === ports.self() || m.guestAccess !== 'none')
      && (!localBot(m.id) || localBot(m.id)?.status === 'active'));
    return written?.every(step => assignable(step.botId)) ? draftPlanSteps(written) : null;
  }
  /** The user wrote the card, so it starts at once; each step still stops for 继续 (§7.4). */
  async function openWrittenPlan(s: Snapshot, sourceId: string, request: string, steps: PlanStepDraft[], intent: PlanIntent) {
    if (!current() || planIntents.get(s.room.id) !== intent) return;
    // The organizer settings show: the chosen one, else the first companion.
    const shown = s.room.organizer_id ?? s.members.find(m => isCompanion(m) && m.state === 'joined')?.id;
    const organizerId = steps.some(step => step.botId === shown) ? shown! : steps[0]!.botId;
    let plan: ServerPlan;
    try {
      plan = await api<ServerPlan>(`/conversations/${s.room.id}/plans`, 'POST', {
        operationId: `plan:${sourceId}`, sourceMessageId: sourceId, organizerId, request, steps });
      markStartedHere(s.room.id, plan.id);
    } catch (error) {
      await settleExplicitRequest(s.room.id, sourceId, true);
      throw error;
    } finally { delete intent.sourceId; }
    // Not started (the card stays proposed with 开始) if a newer action took over meanwhile.
    if (current() && planIntents.get(s.room.id) === intent) await api(`/conversations/${s.room.id}/plans/${plan.id}`, 'POST', {
      operationId: `start:${plan.id}`, expectedRevision: plan.revision, action: 'start' });
    changed(s.room.id);
  }
  /** A message that names nobody needs no member read: its mention list is empty either way. */
  const namesNobody = (mentions: BotGroupMention) => !mentions.all && !mentions.allBots && !mentions.botIds.length;
  /** Only the server-read author can become an implicit recipient, never names in quoted text. */
  function withReplyRecipient(members: Member[], mentions: BotGroupMention, target?: string) {
    return !mentions.all && !mentions.allBots && target && members.some(member => member.id === target && member.state === 'joined')
      ? { ...mentions, botIds: [...new Set([...mentions.botIds, target])] } : mentions;
  }
  function resolveMentions(members: Member[], mentions: BotGroupMention, conversationKind?: 'direct') {
    const joined = members.filter(m => m.state === 'joined');
    // A stale explicit target must never become an unaddressed message. Check
    // every pick, including mixed valid/stale picks, before expanding Everyone.
    const named = mentions.botIds.map(target => {
      const member = joined.find(m => m.id === target || localBot(m.id)?.id === target);
      if (!member) throw new Error('MENTION_UNAVAILABLE');
      return member.id;
    });
    const explicit = conversationKind === 'direct' ? named.filter(id => id !== ports.self()) : named;
    const recipients = [...explicit, ...joined.filter(m => m.id !== ports.self() && ((mentions.all && m.kind === 'human') || (mentions.allBots && m.kind === 'bot'))).map(m => m.id)];
    const resolved = [...new Set(recipients)];
    // Old servers have no broadcast marker: keep an empty human broadcast directed.
    return mentions.all && !resolved.length && !ports.caps().supportsMentionAudiences ? [ports.self()] : resolved;
  }
  // Desktop sends the expanded audience for older dispatchers. Preserve individual
  // picks separately when the server can distinguish them in personal history.
  function namedBroadcastMentions(mention: BotGroupMention, recipients: string[]) {
    if (!ports.caps().supportsPersonalMentionHistory || !mention.all || !mention.botIds.length) return {};
    const picked = new Set(mention.botIds);
    return { namedMentions: recipients.filter(id => picked.has(id) || picked.has(localBot(id)?.id ?? id)) };
  }
  /**
   * Quote snapshots of sends that have not finished: from just before the POST (attachments
   * already uploaded) until the send
   * returns ok (post-send bookkeeping included) or the server definitely refuses the POST.
   * Invariant: retries keep the quote and recipients even if the original is deleted or its
   * author leaves, so the server returns the stored message instead of an operation conflict.
   */
  const postedQuotes = new Map<string, { quote: BotGroupQuoteView & { recipientActorId?: string };
    mentions: BotGroupMention; recipients: string[] }>();
  const sendMessage: BotGroupChatService['sendMessage'] = (input, origin) => safe(async () => {
    const started = Date.now();
    const i = sendInput.parse(input);
    const { key: journalKey, signature } = journalIdentity(i, origin?.controllerDeviceId);
    const outboxReceipt = ports.outboxReceipt?.();
    const journal = sendJournal.read(journalKey, signature);
    if (journal?.receipt) return { ok: true as const, messageId: journal.receipt };
    const recovered = journal?.intent;
    i.groupId = recovered?.snapshot.room.id ?? await resolveGroup(i.groupId);
    const direct = i.conversationKind === 'direct';
    if (recovered) await ports.resumeSend(i.groupId, direct);
    if (direct && i.division) throw new Error('INVALID_INPUT');
    if (!i.text.trim() && !i.attachments?.length) throw new Error('INVALID_INPUT');
    // A single-speaker server cannot release a held request (no cancel-planning): a newer message
    // replacing a 分工 still being arranged would leave it to be queued two minutes later. Wait for its card.
    if (!recovered && (!ports.caps().independentReplies || i.division) && ports.caps().singleSpeaker && planIntents.get(i.groupId)?.sourceId) throw new Error('PLAN_OPEN');
    // An attempted send must not cancel a valid decision until its message exists.
    const intentVersion = ++nextIntentVersion;
    // The reads a send needs share one round trip (none for a snapshot the live subscription
    // vouches for). Each is awaited in the former order, so the first failure reported is the
    // one the serial version reported.
    const snapshotRead = recovered ? Promise.resolve(recovered.snapshot) : direct ? ports.directSnapshot(i.groupId) : ports.groupSnapshot(i.groupId);
    // An unopened room must be confirmed as a group before reading its other resources.
    if (ports.snapshotNeedsConfirmation(i.groupId)) await snapshotRead;
    const quoteKey = i.quote ? JSON.stringify([i.groupId, i.clientId, i.quote.messageId, i.text, i.mentions, i.division]) : '';
    const knownQuote = i.quote ? postedQuotes.get(quoteKey) : undefined;
    const snapshotMembers = snapshotRead.then(value => value.members);
    const quoteRead = i.quote && !knownQuote && !recovered ? quoteSnapshot(i.groupId, i.quote.messageId, snapshotMembers, direct) : undefined;
    const plansRead = recovered ? Promise.resolve(recovered.plans) : direct || (ports.caps().independentReplies && !i.division) ? Promise.resolve([] as ServerPlan[]) : api<ServerPlan[]>(`/conversations/${i.groupId}/plans`);
    const membersRead = recovered ? Promise.resolve(recovered.members) : namesNobody(i.mentions) && !i.quote ? undefined : api<Member[]>(`/conversations/${i.groupId}/members`);
    for (const read of [snapshotMembers, quoteRead, plansRead, membersRead]) read?.catch(() => undefined);
    const s = await snapshotRead;
    if (!recovered && i.mentions.all && !direct && ports.caps().supportsMemberMentionAll && !s.room.allow_member_mention_all
      && !['owner', 'admin'].includes(s.members.find(m => m.id === ports.self())?.role ?? '')) throw new Error('ALL_HUMANS_MENTION_FORBIDDEN');
    if (!recovered && i.mentions.allBots && (direct || !ports.caps().supportsMentionAudiences || !s.room.allow_mention_all_bots)) throw new Error('ALL_BOTS_MENTION_DISABLED');
    // Read before preparing attachments: an unavailable quote must not stage files.
    const quote = recovered ? recovered.quote : i.quote ? knownQuote?.quote ?? await quoteRead! : null;
    const members = membersRead ? await membersRead : [];
    i.mentions = recovered?.mentions ?? knownQuote?.mentions ?? withReplyRecipient(members, i.mentions, quote?.recipientActorId);
    const plans = await plansRead;
    const openPlan = plans.find(p => ['proposed','running','waiting'].includes(p.status));
    const proposed = openPlan?.status === 'proposed' && openPlan.creator_id === ports.self();
    // Additions are written as the human, so a teammate's role does not count (planView's canAdd).
    const mayAdd = !!openPlan && (openPlan.creator_id === ports.self() || s.members.some(m => m.id === ports.self() && ['owner','admin'].includes(m.role)));
    // The server opens one card at a time: a queue of yours waiting for 继续 ends when you ask for a
    // 分工; anything else still open refuses it (bot-group-chat.md §7.0).
    const settleQueue = ports.caps().singleSpeaker && i.division && openPlan?.kind === 'talk' && openPlan.status === 'waiting' && mayAdd ? openPlan : undefined;
    if (i.division && openPlan && !proposed && !settleQueue) throw new Error('PLAN_OPEN');
    // Reply mode decides whether an unaddressed message wakes anyone (single-speaker servers apply it too).
    const namedBot = i.mentions.botIds.some(target => s.members.some(m => m.kind === 'bot' && (m.id === target || localBot(m.id)?.id === target)));
    const canTrigger = !direct && (i.division || i.mentions.allBots || namedBot || (namesNobody(i.mentions) && s.room.response_mode !== 'mentioned'));
    // Words for a card under way reach its current step only when they would wake anyone (§4.0,
    // §7.4); a queue waiting for 继续 gives way to a new request instead.
    const commentPlan = canTrigger && !ports.caps().independentReplies && openPlan && openPlan.status !== 'proposed' && !(ports.caps().singleSpeaker && openPlan.kind === 'talk' && openPlan.status === 'waiting') && !i.mentions.botIds.length && !i.mentions.all && !i.mentions.allBots && mayAdd ? openPlan : undefined;
    // Single-speaker servers queue turns themselves; only a 分工, or words about your proposed card,
    // wait for the arrangement. A 分工 that writes out its steps needs no helper model.
    const shouldPlan = recovered?.shouldPlan ?? (!direct && (!ports.caps().independentReplies || i.division) && (ports.caps().singleSpeaker
      ? i.division || (canTrigger && proposed && namesNobody(i.mentions) && !!deps.decidePlan)
      : canTrigger && !!deps.decidePlan && (i.division || (!i.mentions.botIds.length && (!proposed || (!i.mentions.all && !i.mentions.allBots))))
        && (!openPlan || proposed)));
    const prepared = !recovered && i.attachments?.length ? await deps.prepareAttachments?.({ groupId: i.groupId, attachments: i.attachments, controllerDeviceId: origin?.controllerDeviceId }) : undefined;
    if (!recovered && i.attachments?.length && (!prepared || !prepared.ok)) {
      const error = new Error(prepared && !prepared.ok ? prepared.errorCode === 'INVALID_PARAMS' ? 'INVALID_ATTACHMENT' : prepared.errorCode : 'INVALID_ATTACHMENT');
      deps.log?.warn('Chat attachment preparation failed', { groupId: i.groupId, trace: createHash('sha256').update(i.clientId).digest('hex').slice(0, 16), ...chatErrorDiagnostic(prepared && !prepared.ok ? new Error(prepared.message) : error) });
      throw error;
    }
    const independentSend = recovered
      ? (recovered.body as { independentReplies?: boolean } | null)?.independentReplies === true
      : !direct && !i.division && ports.caps().independentReplies;
    let result: { id: string };
    let confirmOutbox: CommitChatSendReceipt | undefined;
    let posting = false;
    try {
      const mentions = recovered ? [] : knownQuote?.recipients ?? (membersRead ? resolveMentions(members, i.mentions, i.conversationKind) : []);
      const uploaded = recovered ? [] : await media.upload(i.groupId, i.clientId, prepared?.ok ? prepared.attachments : [], ports.self());
      // Cached only once the message may reach the server; a failure before this stored nothing.
      if (quote) {
        postedQuotes.set(quoteKey, { quote, mentions: i.mentions, recipients: mentions });
        if (postedQuotes.size > 128) postedQuotes.delete(postedQuotes.keys().next().value!);
      }
      const route = recovered?.route ?? `/conversations/${i.groupId}/${commentPlan ? `plans/${commentPlan.id}/messages` : 'messages'}`;
      const body = recovered?.body ?? {
        operationId: i.clientId, content: [ ...(quote ? [buildBotGroupQuoteCard(quote)] : []), ...(i.text ? [{ type: 'text', text: i.text }] : []),
          ...uploaded ], mentions, deferExecution: shouldPlan,
          ...namedBroadcastMentions(i.mentions, mentions),
          ...(independentSend ? { independentReplies: true } : {}),
          ...(!direct && ports.caps().supportsMentionAudiences && botGroupMentionAudience(i.mentions) ? { mentionAudience: botGroupMentionAudience(i.mentions) } : {}), ...(!direct && ports.caps().groupDiscussionParity ? { mentionsAll: i.mentions.allBots === true, planningMode: i.division || proposed ? 'explicit' : 'auto' } : {}),
      };
      if (!recovered) sendJournal.save(journalKey, signature, { snapshot: s, plans, members, quote, mentions: i.mentions,
        shouldPlan: !!shouldPlan, route, body, attachments: prepared?.ok ? prepared.attachments : [] }, i.groupId);
      if (outboxReceipt) confirmOutbox = sendJournal.captureConfirmation(journalKey, signature);
      posting = true;
      result = await api<{ id: string }>(route, 'POST', body);
    } catch (error) {
      if (prepared?.ok) await prepared.discard();
      // A definite refusal of this post stored nothing; a lost answer, or a failure before an
      // earlier lost post's retry reached the server, keeps the snapshot for the next retry.
      if (posting && error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408) postedQuotes.delete(quoteKey);
      if (posting && error instanceof ChatResponseError && error.status === 429)
        throw new MessagePostRateLimited(error.message, error.status, error.retryAt);
      throw error;
    }
    if (confirmOutbox) outboxReceipt?.(result.id, confirmOutbox);
    if (prepared?.ok) prepared.commit();
    if (!confirmOutbox) sendJournal.confirm(journalKey, signature, result.id);
    deps.log?.info?.('Chat group send confirmed', { groupId: i.groupId, messageId: result.id,
      trace: createHash('sha256').update(i.clientId).digest('hex').slice(0, 16), durationMs: Date.now() - started });
    // The message exists: the send is answered now and its receipt answers any retry, so the
    // quote snapshot is no longer needed. Arrangement bookkeeping continues after the answer.
    postedQuotes.delete(quoteKey);
    if (direct || independentSend) { changed(i.groupId); return { ok: true as const, messageId: result.id }; }
    const roomId = i.groupId;
    const messageId = result.id;
    void (async () => {
      if (!current()) return;
      // Installing the intent is synchronous, so a newer send or control action still
      // supersedes this one in order; only the cancels of replaced decisions are awaited.
      const installed = intentVersion > (acceptedIntentVersions.get(roomId) ?? 0) ? installPlanIntent(roomId, intentVersion) : null;
      if (installed) await cancelPlanningWithRetry(roomId, () => flushPlanCancels(roomId, installed.previousSourceId));
      if (!current()) return;
      const intent = installed?.intent ?? null;
      if (shouldPlan) {
        // Overtaken by a newer message or control action: this message must not stay deferred,
        // so its cancel gets the same immediate retry as a replaced decision's.
        if (!intent || planIntents.get(roomId) !== intent) await cancelPlanningWithRetry(roomId, () => cancelPlanning(roomId, messageId));
        else {
          intent.sourceId = messageId;
          const arrange = async () => {
            // If the queue moved on meanwhile, the server refuses the card and the request is answered instead.
            if (settleQueue) await api(`/conversations/${roomId}/plans/${settleQueue.id}`, 'POST', {
              operationId: `settle:${settleQueue.id}:${messageId}`, expectedRevision: settleQueue.revision, action: 'stop' })
              .catch(error => deps.log?.warn('Waiting queue could not be ended', { groupId: roomId, ...chatErrorDiagnostic(error) }));
            const written = ports.caps().singleSpeaker && i.division && !i.mentions.all ? writtenPlanSteps(s, i.text, i.mentions.botIds) : null;
            if (written) await openWrittenPlan(s, messageId, planRequest(i.text, quote), written, intent);
            else await decideArrangement(s, messageId, i.text, i.division === true, recovered?.attachments ?? (prepared?.ok ? prepared.attachments : []), intent, quote);
          };
          void arrange().catch(error => deps.log?.warn('Group arrangement failed', { groupId: roomId, ...chatErrorDiagnostic(error) }));
        }
      }
    })().catch(error => deps.log?.warn('Group send bookkeeping failed', { groupId: roomId, ...chatErrorDiagnostic(error) }));
    // Acknowledge the write locally even if the room subscription has no server echo yet.
    changed(roomId);
    return { ok: true as const, messageId };
  }, (error): BotGroupFailure & { retryAt?: number; postRateLimited?: true } => {
    const failure = chatGroupFailure(error);
    const deferred = ports.deferredAt?.(error);
    if (deferred !== undefined) return { ...failure, retryAt: deferred };
    if (!(error instanceof ChatResponseError) || error.status !== 429) return failure;
    const now = Date.now();
    // Even Retry-After: 0 must not feed a failed send straight back into the outbox.
    return { ...failure, retryAt: Math.max(now + 1_000, error.retryAt ?? now + CHAT_SEND_RATE_LIMIT_FALLBACK_MS),
      ...(error instanceof MessagePostRateLimited ? { postRateLimited: true } : {}) };
  });

  return {
    sendMessage, namesNobody, withReplyRecipient, resolveMentions, namedBroadcastMentions, retirePlanning, replacePlanIntent, planning,
    hasPlanning: (room: string) => planning.has(room) || !!pendingPlanCancels.get(room)?.size,
    forgetRoom: sendJournal.forgetRoom,
    dispose() {
      for (const retry of planCancelRetries.values()) clearTimeout(retry);
      planCancelRetries.clear();
      for (const pending of planning.values()) pending.controller.abort();
      planning.clear();
      planIntents.clear();
    },
  };
}
