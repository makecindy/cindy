import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isBotGroupPluginCard, type BotGroupPluginCard } from '../../shared/botGroupChat.js';
import { botGroupMentionAudience, splitBotGroupRelaySteps } from '@cindy/maker-shared/botGroupMentions';
import { chatGroupQualifiedMemberName } from '@cindy/maker-shared/botGroupPresentation';
import { buildBotGroupQuoteCard, canPostNewBotGroupTopic, normalizeBotGroupTopicTitle, readBotGroupThreadShareCard, type BotGroupAttachment, type BotGroupFailure,
  type BotGroupMention, type BotGroupQuoteView } from '../../shared/botGroupChat.js';
import { draftPlanSteps, type PlanStepDraft } from './botGroupDivision.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from './botGroupChatService.js';
import { quoteAttachments, type ServerPlan } from './chatExecutionCore.js';
import { markUserMessageCounted, noteUserMessageTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import { chatSendJournal, type CommitChatSendReceipt } from './chatSendJournal.js';
import { ChatResponseError, chatErrorDiagnostic, chatGroupFailure, isSlowmodeLimitedError } from './chatServerErrors.js';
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
  conversationKind: z.literal('direct').optional(), groupId: id, text: z.string().max(8000), title: z.string().max(400).nullable().optional(), clientId: z.string().min(8).max(160),
  mentions: z.object({ all: z.boolean(), allBots: z.boolean().optional(), botIds: z.array(z.string()) }),
  division: z.boolean().optional(), attachments: z.array(z.unknown()).optional(),
  quote: z.object({ messageId: id }).strict().optional(),
  pluginCard: z.custom<BotGroupPluginCard>(isBotGroupPluginCard).optional(),
});
function journalIdentity(input: z.infer<typeof sendInput>, controllerDeviceId?: string) {
  return {
    key: JSON.stringify([input.groupId, input.clientId, controllerDeviceId ?? null]),
    signature: createHash('sha256').update(JSON.stringify({ ...input, attachments: undefined })).digest('hex'),
  };
}

export function readChatGroupSendReceipt(endpoint: string, input: unknown, assertCurrent: () => void): string | undefined {
  assertCurrent();
  const parsed = sendInput.safeParse(input);
  if (!parsed.success) return;
  const { key, signature } = journalIdentity(parsed.data);
  return chatSendJournal(endpoint, () => { assertCurrent(); return true; }).readReceipt(key, signature);
}

export function createChatGroupSend(ports: {
  endpoint: string;
  preloadJournalRooms: boolean;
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
  const sendJournal = chatSendJournal<SavedChatSend>(ports.endpoint, current, { preloadRooms: ports.preloadJournalRooms });
  const planning = new Map<string, { botId: string; controller: AbortController; sourceMessageId: string; timelineAt: number }>();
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
  function retirePlanning(roomId: string, sourceId?: string) {
    if (sourceId !== undefined && planIntents.get(roomId)?.sourceId !== sourceId && planning.get(roomId)?.sourceMessageId !== sourceId) return;
    acceptedIntentVersions.set(roomId, ++nextIntentVersion);
    planning.get(roomId)?.controller.abort(); planning.delete(roomId);
    planIntents.delete(roomId); pendingPlanCancels.delete(roomId);
  }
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
  async function flushPlanCancels(roomId: string, previousSourceId?: string) {
    if (previousSourceId) await cancelPlanning(roomId, previousSourceId);
    for (const [sourceId, failed] of pendingPlanCancels.get(roomId) ?? []) await cancelPlanning(roomId, sourceId, failed);
  }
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
        if (explicit) await settleExplicitRequest(s.room.id, sourceId, forced);
        else await api(`/conversations/${s.room.id}/messages/${sourceId}/continue`, 'POST', { operationId: `discuss:${sourceId}`, ...(ports.caps().groupDiscussionParity ? { automatic: true } : {}) });
        deps.log?.warn('Group arrangement could not be prepared', { groupId: s.room.id });
      }
    } finally { delete intent.sourceId; if (planning.get(s.room.id) === pending) { planning.delete(s.room.id); changed(s.room.id); } }
  }
  function planRequest(text: string, quote: BotGroupQuoteView | null) {
    const quoteLine = quote ? buildBotGroupQuoteCard(quote).fallback : '';
    return quoteLine && text.length + quoteLine.length + 2 <= 8000 ? `${text}\n\n${quoteLine}` : text;
  }
  async function settleExplicitRequest(roomId: string, sourceId: string, answer: boolean) {
    if (!ports.caps().singleSpeaker) return cancelPlanning(roomId, sourceId, true);
    if (answer) await api(`/conversations/${roomId}/messages/${sourceId}/continue`, 'POST', { operationId: `discuss:${sourceId}` });
  }
  function writtenPlanSteps(s: Snapshot, text: string, picked: string[]): PlanStepDraft[] | null {
    const roster = s.room.assistant === false ? s.members.filter(m => m.kind !== 'bot' || isCompanion(m)) : s.members;
    const bots = roster.filter(m => isCompanion(m) && m.state === 'joined');
    const written = splitBotGroupRelaySteps(text, { allLabels: [],
      members: roster.filter(m => m.kind === 'bot' && m.state === 'joined')
        .map(m => ({ botId: m.id, name: memberName(m, roster), displayName: m.name, nickname: m.nickname,
          aliases: [publicMemberName(m, roster), chatGroupQualifiedMemberName(m, roster)] })) });
    if (written && !picked.every(target => written.some(step => step.botId === target || localBot(step.botId)?.id === target))) return null;
    const assignable = (botId: string) => bots.some(m => m.id === botId && (m.ownerActorId === ports.self() || m.guestAccess !== 'none')
      && (!localBot(m.id) || localBot(m.id)?.status === 'active'));
    return written?.every(step => assignable(step.botId)) ? draftPlanSteps(written) : null;
  }
  async function openWrittenPlan(s: Snapshot, sourceId: string, request: string, steps: PlanStepDraft[], intent: PlanIntent) {
    if (!current() || planIntents.get(s.room.id) !== intent) return;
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
    if (current() && planIntents.get(s.room.id) === intent) await api(`/conversations/${s.room.id}/plans/${plan.id}`, 'POST', {
      operationId: `start:${plan.id}`, expectedRevision: plan.revision, action: 'start' });
    changed(s.room.id);
  }
  const namesNobody = (mentions: BotGroupMention) => !mentions.all && !mentions.allBots && !mentions.botIds.length;
  function withReplyRecipient(members: Member[], mentions: BotGroupMention, target?: string) {
    return namesNobody(mentions) && target && members.some(member => member.id === target && member.state === 'joined')
      ? { ...mentions, botIds: [target] } : mentions;
  }
  function resolveMentions(members: Member[], mentions: BotGroupMention, conversationKind?: 'direct') {
    const joined = members.filter(m => m.state === 'joined');
    const named = mentions.botIds.map(target => {
      const member = joined.find(m => m.id === target || localBot(m.id)?.id === target);
      if (!member) throw new Error('MENTION_UNAVAILABLE');
      return member.id;
    });
    const explicit = conversationKind === 'direct' ? named.filter(id => id !== ports.self()) : named;
    const recipients = [...explicit, ...joined.filter(m => m.id !== ports.self() && ((mentions.all && m.kind === 'human') || (mentions.allBots && m.kind === 'bot'))).map(m => m.id)];
    const resolved = [...new Set(recipients)];
    return mentions.all && !resolved.length && !ports.caps().supportsMentionAudiences ? [ports.self()] : resolved;
  }
  function namedBroadcastMentions(mention: BotGroupMention, recipients: string[]) {
    if (!ports.caps().supportsPersonalMentionHistory || !mention.all || !mention.botIds.length) return {};
    const picked = new Set(mention.botIds);
    return { namedMentions: recipients.filter(id => picked.has(id) || picked.has(localBot(id)?.id ?? id)) };
  }
  const postedQuotes = new Map<string, { quote: BotGroupQuoteView & { recipientActorId?: string };
    mentions: BotGroupMention; recipients: string[] }>();
  const sendMessage: BotGroupChatService['sendMessage'] = (input, origin) => safe(async () => {
    const started = Date.now();
    const i = sendInput.parse(input);
    const { key: journalKey, signature } = journalIdentity(i, origin?.controllerDeviceId);
    const outboxReceipt = ports.outboxReceipt?.();
    const journal = sendJournal.read(journalKey, signature);
    if (journal?.receipt) return { ok: true as const, messageId: journal.receipt };
    noteUserMessageTokenRequest(`group-send:${i.groupId}:${i.clientId}`);
    const recovered = journal?.intent;
    i.groupId = recovered?.snapshot.room.id ?? await resolveGroup(i.groupId);
    const direct = i.conversationKind === 'direct';
    if (recovered) await ports.resumeSend(i.groupId, direct);
    if (direct && (i.division || i.pluginCard)) throw new Error('INVALID_INPUT');
    if (!i.text.trim() && !i.pluginCard && !i.attachments?.length) throw new Error('INVALID_INPUT');
    if (!recovered && (!ports.caps().independentReplies || i.division) && ports.caps().singleSpeaker && planIntents.get(i.groupId)?.sourceId) throw new Error('PLAN_OPEN');
    const intentVersion = ++nextIntentVersion;
    const snapshotRead = recovered ? Promise.resolve(recovered.snapshot) : direct ? ports.directSnapshot(i.groupId) : ports.groupSnapshot(i.groupId);
    if (ports.snapshotNeedsConfirmation(i.groupId)) await snapshotRead;
    const quoteKey = i.quote ? JSON.stringify([i.groupId, i.clientId, i.quote.messageId, i.text, i.mentions, i.division]) : '';
    const knownQuote = i.quote ? postedQuotes.get(quoteKey) : undefined;
    const snapshotMembers = snapshotRead.then(value => value.members);
    const quoteRead = i.quote && !knownQuote && !recovered ? quoteSnapshot(i.groupId, i.quote.messageId, snapshotMembers, direct) : undefined;
    const plansRead = recovered ? Promise.resolve(recovered.plans) : direct || (ports.caps().independentReplies && !i.division) ? Promise.resolve([] as ServerPlan[]) : api<ServerPlan[]>(`/conversations/${i.groupId}/plans`);
    const membersRead = recovered ? Promise.resolve(recovered.members) : namesNobody(i.mentions) && !i.quote ? undefined : api<Member[]>(`/conversations/${i.groupId}/members`);
    for (const read of [snapshotMembers, quoteRead, plansRead, membersRead]) read?.catch(() => undefined);
    const s = await snapshotRead;
    const topicMode = !direct && s.room.chat_mode === 'topic';
    if (!recovered && topicMode && !canPostNewBotGroupTopic({
      chatMode: s.room.chat_mode,
      topicPostPermission: s.room.topic_post_permission,
      viewerRole: s.members.find(m => m.id === ports.self())?.role ?? null,
    })) throw new Error('TOPIC_POST_FORBIDDEN');
    if (!recovered && i.mentions.all && !direct && ports.caps().supportsMemberMentionAll && !s.room.allow_member_mention_all
      && !['owner', 'admin'].includes(s.members.find(m => m.id === ports.self())?.role ?? '')) throw new Error('ALL_HUMANS_MENTION_FORBIDDEN');
    if (!recovered && i.mentions.allBots && (direct || !ports.caps().supportsMentionAudiences || !s.room.allow_mention_all_bots)) throw new Error('ALL_BOTS_MENTION_DISABLED');
    const quote = recovered ? recovered.quote : i.quote ? knownQuote?.quote ?? await quoteRead! : null;
    const members = membersRead ? await membersRead : [];
    i.mentions = recovered?.mentions ?? knownQuote?.mentions ?? withReplyRecipient(members, i.mentions, quote?.recipientActorId);
    const plans = await plansRead;
    const openPlan = plans.find(p => ['proposed','running','waiting'].includes(p.status));
    const proposed = openPlan?.status === 'proposed' && openPlan.creator_id === ports.self();
    const mayAdd = !!openPlan && (openPlan.creator_id === ports.self() || s.members.some(m => m.id === ports.self() && ['owner','admin'].includes(m.role)));
    const settleQueue = ports.caps().singleSpeaker && i.division && openPlan?.kind === 'talk' && openPlan.status === 'waiting' && mayAdd ? openPlan : undefined;
    if (i.division && openPlan && !proposed && !settleQueue) throw new Error('PLAN_OPEN');
    const namedBot = i.mentions.botIds.some(target => s.members.some(m => m.kind === 'bot' && (m.id === target || localBot(m.id)?.id === target)));
    const canTrigger = !direct && (i.division || i.mentions.allBots || namedBot || (namesNobody(i.mentions) && s.room.response_mode !== 'mentioned'));
    const commentPlan = !topicMode && canTrigger && !ports.caps().independentReplies && openPlan && openPlan.status !== 'proposed' && !(ports.caps().singleSpeaker && openPlan.kind === 'talk' && openPlan.status === 'waiting') && !i.mentions.botIds.length && !i.mentions.all && !i.mentions.allBots && mayAdd ? openPlan : undefined;
    const shouldPlan = recovered?.shouldPlan ?? (!direct && !topicMode && (!ports.caps().independentReplies || i.division) && (ports.caps().singleSpeaker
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
      if (quote) {
        postedQuotes.set(quoteKey, { quote, mentions: i.mentions, recipients: mentions });
        if (postedQuotes.size > 128) postedQuotes.delete(postedQuotes.keys().next().value!);
      }
      const normalizedTitle = topicMode ? normalizeBotGroupTopicTitle(i.title) : null;
      const route = recovered?.route ?? `/conversations/${i.groupId}/${commentPlan ? `plans/${commentPlan.id}/messages` : 'messages'}`;
      const body = recovered?.body ?? {
        operationId: i.clientId, content: [ ...(quote ? [buildBotGroupQuoteCard(quote)] : []), ...(i.text ? [{ type: 'text', text: i.text }] : []), ...(i.pluginCard ? [i.pluginCard] : []),
          ...uploaded ], ...(normalizedTitle ? { title: normalizedTitle } : {}), mentions, deferExecution: shouldPlan,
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
      if (posting && error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408) postedQuotes.delete(quoteKey);
      if (posting && error instanceof ChatResponseError && error.status === 429 && !isSlowmodeLimitedError(error))
        throw new MessagePostRateLimited(error.message, error.status, error.retryAt);
      throw error;
    }
    if (confirmOutbox) outboxReceipt?.(result.id, confirmOutbox);
    if (prepared?.ok) prepared.commit();
    if (!confirmOutbox) sendJournal.confirm(journalKey, signature, result.id);
    markUserMessageCounted(`group-message:${result.id}:1`);
    deps.log?.info?.('Chat group send confirmed', { groupId: i.groupId, messageId: result.id,
      trace: createHash('sha256').update(i.clientId).digest('hex').slice(0, 16), durationMs: Date.now() - started });
    postedQuotes.delete(quoteKey);
    if (direct || independentSend) { changed(i.groupId); return { ok: true as const, messageId: result.id }; }
    const roomId = i.groupId;
    const messageId = result.id;
    void (async () => {
      if (!current()) return;
      const installed = intentVersion > (acceptedIntentVersions.get(roomId) ?? 0) ? installPlanIntent(roomId, intentVersion) : null;
      if (installed) await cancelPlanningWithRetry(roomId, () => flushPlanCancels(roomId, installed.previousSourceId));
      if (!current()) return;
      const intent = installed?.intent ?? null;
      if (shouldPlan) {
        if (!intent || planIntents.get(roomId) !== intent) await cancelPlanningWithRetry(roomId, () => cancelPlanning(roomId, messageId));
        else {
          intent.sourceId = messageId;
          const arrange = async () => {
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
    changed(roomId);
    return { ok: true as const, messageId };
  }, (error): BotGroupFailure & { retryAt?: number; postRateLimited?: true } => {
    const failure = chatGroupFailure(error);
    const deferred = ports.deferredAt?.(error);
    if (deferred !== undefined) return { ...failure, retryAt: deferred };
    if (!(error instanceof ChatResponseError) || error.status !== 429) return failure;
    const now = Date.now();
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
