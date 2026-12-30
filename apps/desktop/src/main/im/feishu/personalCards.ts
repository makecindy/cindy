import { activeScheduledCardDelivery, submitScheduledCard } from './scheduledCardTurn.js';
import { personalScheduleChannel } from './scheduledPersonal.js';
import { personalFeishuCardGeneration } from '../shared/personalChannelStore.js';
import { decodeFeishuLaneUserId, type FeishuIM } from '@cindy/im';
import { createHash } from 'node:crypto';
import type { FeishuBotHostSession } from '@cindy/mcps';
import { readChannelToolScope, type FeishuToolTransport } from '../shared/channelToolScope.js';
import { applyCardKit, renderFeishuCard } from './cardKit.js';
import { cardOwner, operateTaskCard, receiveTaskCard, recoverPersonalTaskCards, readOwnedTaskCard, type CardInput, type CardRecord } from './taskCards.js';
import { readImRuntimePorts } from '../shared/runtimePorts.js';
import { currentOfficialCardRoute, submitOfficialCardOperation } from '../../hook-control/taskCards.js';
import { taskMoveImNotice } from '../shared/taskMoveNotice.js';

const connections = new Map<FeishuToolTransport, { im: FeishuIM; id: string; connected: () => boolean; companion: () => string | null; current: (row: CardRecord) => boolean; scheduledTarget?: (sessionId: string) => string | undefined }>();
function bindingId(im: FeishuToolTransport, id: string, create = false) {
  const generation = im.cardBindingGeneration(create);
  if (!generation) return null;
  return JSON.stringify([id, im.getOwnerOpenId(), generation, id === 'personal' ? personalFeishuCardGeneration() : 0]);
}
export function attachPersonalCards(im: FeishuIM, id: string | undefined, binding?: string | (() => string | null),
  scheduledTarget?: (sessionId: string) => string | undefined) {
  const companion = typeof binding === 'function' ? binding : () => binding ?? null;
  const current = (row: CardRecord): boolean => connections.get(im) === connection && im.getStatus().kind === 'connected' &&
    row.route.channel === 'personal' && row.route.bindingId === bindingId(im, connection.id) &&
    row.route.scopeId === im.getBotAppId() && row.route.companion === companion();
  const connection = { im, id: id ?? 'personal', connected: () => im.getStatus().kind === 'connected', companion, current, scheduledTarget };
  connections.set(im, connection);
  const patch = async (row: CardRecord, save: () => Promise<void>) => {
    if (!current(row) || !row.statusPatch) return;
    const card = renderFeishuCard(row.card, row.cardId, row.revision, false, row.submissions.filter(s => s.once).map(s => s.action),
      { text: '已提交', i18n: { en_us: 'Submitted' } });
    await im.callApi({ method: 'PUT', path: '/open-apis/cardkit/v1/cards/' + encodeURIComponent(row.entityId!), data: {
      card: { type: 'card_json', data: JSON.stringify(card) }, ...row.statusPatch,
    } });
    delete row.statusPatch;
    await save();
  };
  let recovering: Promise<void> | undefined;
  let retry: NodeJS.Timeout | undefined;
  const recover = () => {
    if (recovering || connections.get(im) !== connection || im.getStatus().kind !== 'connected') return;
    recovering = recoverPersonalTaskCards(current, patch).catch(() => retryLater()).finally(() => { recovering = undefined; });
  };
  let delay = 1000;
  const retryLater = () => {
    if (retry || connections.get(im) !== connection || im.getStatus().kind !== 'connected') return;
    retry = setTimeout(() => { retry = undefined; recover(); }, delay);
    retry.unref?.();
    delay = Math.min(60_000, delay * 2);
  };
  const handle = im.onTaskCardAction(event => {
    const valid = (row: CardRecord) => current(row) && row.messageId === event.messageId && row.chatId === event.chatId;
    void receiveTaskCard({ cardId: event.cardId, revision: event.revision, action: event.action, actorOpenId: event.actorOpenId,
      submissionId: event.eventKey, formButton: event.formButton, fields: event.fields }, valid, patch, async (row) => {
      const notice = taskMoveImNotice(row.sessionId);
      if (notice) await sendPersonalCardReply(row, notice, 'task-moved-' + row.cardId + '-' + event.eventKey);
    }).catch(retryLater);
  });
  const status = im.onStatusChange(s => { if (s.kind === 'connected') { delay = 1000; recover(); } });
  if (im.getStatus().kind === 'connected') recover();
  return () => { connections.delete(im); clearTimeout(retry); status(); handle(); };
}
export function personalFeishuConnection(): FeishuIM | null {
  return [...connections.values()].findLast(connection => connection.id === 'personal')?.im ?? null;
}
export function companionFeishuConnection(botId: string, ownerOpenId?: string): FeishuIM | null {
  const matches = [...connections.values()].filter(connection => {
    const owner = connection.im.getOwnerOpenId();
    return connection.companion() === botId && connection.connected() && owner && (!ownerOpenId || owner === ownerOpenId);
  });
  return (matches.findLast(connection => connection.id !== 'personal') ?? matches.at(-1))?.im ?? null;
}
export const isFeishuConnectionAttached = (im: FeishuToolTransport): boolean => connections.has(im);
export const hasConnectedFeishu = (): boolean => [...connections.values()].some(connection => connection.connected());
export function hasPersonalScheduledTarget(sessionId: string) {
  return [...connections.values()].some(binding => !!binding.scheduledTarget?.(sessionId));
}
export function scheduledPersonalChannel(sessionId: string) {
  const matches = [...connections].flatMap(([im, binding]) => {
    const conversation = binding.scheduledTarget?.(sessionId);
    return conversation ? [{ im, binding, conversation }] : [];
  });
  if (matches.length !== 1) return;
  const [{ im, binding, conversation }] = matches;
  const scopeId = im.getBotAppId();
  const respondent = im.getOwnerOpenId();
  if (!scopeId || !respondent) return;
  if (conversation !== respondent && !decodeFeishuLaneUserId(conversation)) throw new Error('BOUND_SCOPE_UNAVAILABLE');
  const companion = binding.companion();
  let generation = bindingId(im, binding.id);
  const assertCurrent = () => {
    if (connections.get(im) !== binding || binding.scheduledTarget?.(sessionId) !== conversation ||
        companion !== binding.companion() || im.getBotAppId() !== scopeId || im.getOwnerOpenId() !== respondent ||
        (generation && bindingId(im, binding.id) !== generation)) throw new Error('CARD_ROUTE_CHANGED');
    if (!binding.connected()) throw new Error('CARD_CONNECTION_UNAVAILABLE');
  };
  return () => {
    assertCurrent();
    generation ??= bindingId(im, binding.id, true);
    if (!generation) throw new Error('CARD_CONNECTION_UNAVAILABLE');
    return personalScheduleChannel(im, { channel: 'personal', scopeId, respondent, ownerOpenId: respondent,
      bindingId: generation, conversation, companion, group: conversation !== respondent }, assertCurrent, sessionId);
  };
}
export async function sendPersonalCardReply(row: CardRecord, text: string, clientId: string) {
  const owner = cardOwner();
  const entry = [...connections].find(([, connection]) => connection.current(row));
  if (!entry || !row.messageId) throw new Error('CARD_ROUTE_CHANGED');
  const [im, connection] = entry;
  const thread = Boolean(decodeFeishuLaneUserId(row.route.conversation)?.threadId);
  let part = 0;
  for (const [chunk] of text.matchAll(/[\s\S]{1,3000}/gu)) {
    owner.check();
    if (!connection.current(row)) throw new Error('CARD_ROUTE_CHANGED');
    await im.callApi({ method: 'POST', path: '/open-apis/im/v1/messages/' + encodeURIComponent(row.messageId) + '/reply',
      data: { msg_type: 'text', content: JSON.stringify({ text: chunk }), reply_in_thread: thread,
        uuid: createHash('sha256').update(clientId + '/' + part++).digest('hex').slice(0, 32) } });
  }
}
export function hasScheduledCardDelivery(session: FeishuBotHostSession): boolean {
  if (!session.sessionId || !session.sessionInstanceId) return false;
  const instance = readImRuntimePorts().maker().getSession(session.sessionId);
  return !!instance && instance.instanceId === session.sessionInstanceId && !!activeScheduledCardDelivery(instance);
}

export async function runFeishuCard(input: CardInput, session: FeishuBotHostSession) {
  if (!session.sessionId || !session.sessionInstanceId) throw new Error('CARD_SESSION_UNAVAILABLE');
  const instance = readImRuntimePorts().maker().getSession(session.sessionId);
  if (instance?.instanceId === session.sessionInstanceId) {
    const scheduled = submitScheduledCard(instance, input, () => readImRuntimePorts().maker().getSession(session.sessionId!) === instance);
    if (scheduled) return scheduled;
  }
  const official = submitOfficialCardOperation(session, input);
  if (official) return official;
  const scope = readChannelToolScope(session);
  if (scope && scope.channel !== 'feishu') throw new Error('CARD_SCOPE_UNAVAILABLE');
  const live = () => {
    const current = readImRuntimePorts().maker().getSession(session.sessionId!);
    if (!current || current.instanceId !== session.sessionInstanceId) throw new Error('CARD_SESSION_UNAVAILABLE');
    if (readChannelToolScope(session) !== scope) throw new Error('CARD_ROUTE_CHANGED');
  };
  live();
  if (!scope) {
    if (input.op === 'create') {
      const cause = instance?.getCurrentTurnOrigin?.()?.kind === 'scheduler' ? 'NO_SCHEDULED_FEISHU_TARGET' : undefined;
      throw new Error('CARD_SCOPE_UNAVAILABLE', { cause });
    }
    const row = await readOwnedTaskCard(session.sessionId, input.cardId ?? '');
    live();
    if (row.route.channel === 'official') {
      const caller = currentOfficialCardRoute(row);
      return operateTaskCard(session.sessionId, { ...caller, assertCurrent() { live(); caller.assertCurrent(); } }, input);
    }
    const entry = [...connections].find(([im, c]) => im.getBotAppId() === row.route.scopeId &&
      bindingId(im, c.id) === row.route.bindingId && c.companion() === row.route.companion);
    if (!entry) throw new Error('CARD_ROUTE_CHANGED');
    const [im, c] = entry;
    const check = () => {
      live();
      if (connections.get(im) !== c || im.getBotAppId() !== row.route.scopeId || c.companion() !== row.route.companion ||
          bindingId(im, c.id) !== row.route.bindingId) throw new Error('CARD_ROUTE_CHANGED');
    };
    return operateTaskCard(session.sessionId, { route: row.route, requestId: row.requestId, assertCurrent: check,
      apply: (state, req, save) => applyCardKit(im, { chatId: row.chatId! }, state, req, save, check,
        state.submissions.filter(s => s.once).map(s => s.action), state.sequence) }, input);
  }
  const { im, respondent } = scope;
  const binding = connections.get(im);
  const scopeId = im.getBotAppId();
  const ownerId = im.getOwnerOpenId();
  if (!binding || !scopeId || !ownerId || !respondent) throw new Error('CARD_SCOPE_UNAVAILABLE');
  const grant = bindingId(im, binding.id, true);
  if (!grant) throw new Error('CARD_ROUTE_UNAVAILABLE');
  const companion = binding.companion();
  const assertCurrent = () => {
    live();
    if (connections.get(im) !== binding || im.getBotAppId() !== scopeId || im.getOwnerOpenId() !== ownerId ||
        bindingId(im, binding.id) !== grant || binding.companion() !== companion) throw new Error('CARD_ROUTE_CHANGED');
  };
  const route = { channel: 'personal' as const, scopeId, respondent, ownerOpenId: ownerId, bindingId: grant,
    companion, group: scope.chatKind === 'group', conversation: scope.laneUserId };
  return operateTaskCard(session.sessionId, { route, requestId: scope.inputClientId ?? session.sessionId, assertCurrent,
    groupMemberOpenId: scope.chatKind === 'group' && !scope.requesterIsOwner ? respondent : undefined,
    apply: (state, req, save) => applyCardKit(im, { chatId: scope.chatId,
      ...(scope.threadId ? { replyTo: scope.triggerMessageId, thread: true } : {}) },
      state, req, save, assertCurrent, state.submissions.filter(s => s.once).map(s => s.action), state.sequence),
  }, input);
}
