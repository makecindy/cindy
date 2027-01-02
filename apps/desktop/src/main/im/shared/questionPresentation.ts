import { randomBytes } from 'node:crypto';
import type { FeishuIM, IMMessageEvent, ImOutputDriver, TextChannelIM } from '@cindy/im';
import type { QuestionControls } from '../../maker-ipc/interactionRouter';
import { createQuestionCard, type QuestionRequest } from './questionCard';
import { imText } from './imText';

export const IM_QUESTION_TIMEOUT_MS = 30 * 60_000;

type Reply = Pick<IMMessageEvent, 'senderId' | 'text'> & Partial<IMMessageEvent>;
export function imQuestionRespondent(event: Pick<Reply, 'speaker' | 'senderId'>) {
  return event.speaker?.id ?? event.senderId;
}
export function imQuestionRespondentIsOwner(event: Pick<Reply, 'speaker' | 'senderId' | 'verifiedOwnerRespondentId'>,
  authority?: 'owner' | 'guest' | 'unknown'): boolean | undefined {
  if (event.speaker?.isOwner === false || authority === 'guest') return false;
  if (event.speaker?.isOwner === true || authority === 'owner'
    || (event.verifiedOwnerRespondentId && event.verifiedOwnerRespondentId === imQuestionRespondent(event))) return true;
  return undefined;
}
type Pending = { code: string; lane: string; respondent: string; scope?: string;
  messages: Set<string>; current(): boolean; answer(text: string, isOwner?: boolean): Promise<boolean> };
const pending = new WeakMap<TextChannelIM, Set<Pending>>();
export function findImQuestionReply(im: TextChannelIM, event: Reply,
  authority?: () => 'owner' | 'guest' | 'unknown' | undefined): (() => Promise<boolean>) | undefined {
  if (/^\s*[!/]/.test(event.text)) return;
  for (const entry of pending.get(im) ?? []) {
    const coded = event.text.trim().match(/^\[?(Q[0-9a-f]{8})\]?\s+([\s\S]+)$/i);
    const quoted = event.replyContext?.messageId && entry.messages.has(event.replyContext.messageId);
    if (!quoted && coded?.[1].toLowerCase() !== entry.code.toLowerCase()) continue;
    if (event.senderId !== entry.lane || imQuestionRespondent(event) !== entry.respondent
      || (entry.scope !== undefined && event.scopeKey !== entry.scope) || !entry.current()) {
      return async () => false;
    }
    return () => entry.answer(coded ? coded[2] : event.text, imQuestionRespondentIsOwner(event, authority?.()));
  }
}

export async function presentImQuestion(args: {
  output: ImOutputDriver; lane: string; respondent: string; scope?: string; replyToMessageId?: string;
  request: QuestionRequest; controls: QuestionControls; current(): boolean;
  warn(): void;
}): Promise<void> {
  const { output, request, controls } = args;
  const im = output.im;
  const initialStatus = im.getStatus?.();
  const getAccountKey = (im as typeof im & Partial<Pick<FeishuIM, 'getQuestionAccountKey'>>)
    .getQuestionAccountKey?.bind(im);
  const accountKey = getAccountKey?.();
  if (getAccountKey && accountKey === undefined) throw new Error('question account unavailable');
  let revoked = false;
  let paused = false;
  let settled = false;
  const canPublish = () => {
    if (revoked || paused || !args.current()) return false;
    if (getAccountKey) return getAccountKey() === accountKey;
    const status = im.getStatus?.();
    return initialStatus?.kind !== 'connected' || (status?.kind === 'connected' && status.appId === initialStatus.appId);
  };
  const accountConnected = () => !getAccountKey || im.getStatus?.().kind === 'connected';
  const current = () => !settled && canPublish() && accountConnected();
  const code = `Q${randomBytes(4).toString('hex')}`;
  const entries = pending.get(im) ?? new Set<Pending>();
  pending.set(im, entries);
  let messageId: string | undefined;
  let attempted = false;
  const messages = new Set<string>();
  const card = createQuestionCard(request, controls, async (spec, closed) => {
    if (!canPublish() || (messageId && !accountConnected())) throw new Error('stale question session');
    if (output.kind === 'rich-card') {
      if (messageId) await output.im.updateInteractiveCard(messageId, spec, {
        questionRespondentId: args.respondent, questionClosed: closed,
      });
      else {
        if (attempted) throw new Error('question delivery already attempted');
        attempted = true;
        messageId = (await output.im.sendInteractiveCard(args.lane, spec, {
          threadTs: args.scope, questionRespondentId: args.respondent,
          ...(args.replyToMessageId ? { replyToMessageId: args.replyToMessageId } : {}),
        })).messageId;
        messages.add(messageId);
      }
    } else {
      const sent = await im.sendText(args.lane, spec.body, { threadTs: args.scope });
      messages.add(sent.messageId);
    }
  }, imText(output.kind === 'rich-card' ? 'imBot.text.questions.replyHint' : 'imBot.text.questions.textHint', { code }));
  const entry: Pending = { code, lane: args.lane, respondent: args.respondent, scope: args.scope,
    messages, current, answer: (text, isOwner) => getAccountKey && !current()
      ? Promise.resolve(false) : card.replyText(text, isOwner) };
  entries.add(entry);
  const unsubscribe = output.kind === 'rich-card' ? output.im.onCardAction(event => {
    if (event.messageId !== messageId || event.senderId !== args.lane || !current()) return;
    if ((event.actorId ?? event.senderId) !== args.respondent) return;
    void (event.buttonId === 'question:reply' && typeof event.payload?.answerText === 'string'
      ? card.replyText(event.payload.answerText, event.actorIsOwner)
      : card.click(event.buttonId, event.actorIsOwner)).catch(args.warn);
  }) : () => {};
  const unsubscribeStatus = im.onStatusChange?.(status => {
    if (status.kind === 'connecting') return;
    if (getAccountKey && status.kind !== 'connected' && 'resumeKey' in status && status.resumeKey !== undefined) {
      paused = true;
    } else if (status.kind !== 'connected'
      || (getAccountKey ? getAccountKey() !== accountKey
        : initialStatus?.kind === 'connected' && status.appId !== initialStatus.appId)) {
      revoked = true; entries.delete(entry); unsubscribe();
    } else {
      paused = false;
    }
  });
  const cleanup = () => { settled = true; entries.delete(entry); unsubscribe(); unsubscribeStatus?.(); };
  void controls.settled.then(cleanup, cleanup);
  try { await card.ready; } catch (error) { cleanup(); throw error; }
}
