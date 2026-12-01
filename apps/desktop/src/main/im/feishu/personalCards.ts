import { isImDefaultSettingsChannel } from '../../../shared/imDefaultSettings.js';
import { getActiveInteractionRoute } from '../../maker-ipc/interactionRouter.js';
import { personalFeishuCardGeneration } from '../shared/personalChannelStore.js';
import type { FeishuIM } from '@cindy/im';
import type { FeishuBotHostSession } from '@cindy/mcps';
import { readChannelToolScope, type FeishuToolTransport } from '../shared/channelToolScope.js';
import { applyCardKit, renderFeishuCard } from './cardKit.js';
import { operateTaskCard, receiveTaskCard, recoverPersonalTaskCards, readOwnedTaskCard, type CardInput, type CardRecord } from './taskCards.js';
import { readImRuntimePorts } from '../shared/runtimePorts.js';
import { currentOfficialCardRoute, submitOfficialCardOperation } from '../../hook-control/taskCards.js';

const connections = new Map<FeishuToolTransport, { id: string; companion: () => string | null }>();
function bindingId(im: FeishuToolTransport, id: string, create = false) {
  const generation = im.cardBindingGeneration(create);
  if (!generation) return null;
  return JSON.stringify([id, im.getOwnerOpenId(), generation, id === 'personal' ? personalFeishuCardGeneration() : 0]);
}
let personal: FeishuToolTransport | undefined;
export function attachPersonalCards(im: FeishuIM, id: string | undefined, binding?: string | (() => string | null)) {
  const connection = { id: id ?? 'personal', companion: typeof binding === 'function' ? binding : () => binding ?? null };
  connections.set(im, connection);
  if (!id) personal = im;
  const current = (row: CardRecord) => connections.get(im) === connection && im.getStatus().kind === 'connected' &&
    row.route.channel === 'personal' && row.route.bindingId === bindingId(im, connection.id) &&
    row.route.scopeId === im.getBotAppId() && row.route.companion === connection.companion();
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
      submissionId: event.eventKey, formButton: event.formButton, fields: event.fields }, valid, patch).catch(retryLater);
  });
  const status = im.onStatusChange(s => { if (s.kind === 'connected') { delay = 1000; recover(); } });
  if (im.getStatus().kind === 'connected') recover();
  return () => { connections.delete(im); if (personal === im) personal = undefined; clearTimeout(retry); status(); handle(); };
}
export async function runFeishuCard(input: CardInput, session: FeishuBotHostSession, fallback?: () => Promise<{
  im: FeishuToolTransport; assertCurrent(): void;
}>) {
  if (!session.sessionId || !session.sessionInstanceId) throw new Error('CARD_SESSION_UNAVAILABLE');
  const official = submitOfficialCardOperation(session, input);
  if (official) return official;
  const scope = readChannelToolScope(session);
  if (scope && scope.channel !== 'feishu') throw new Error('CARD_SCOPE_UNAVAILABLE');
  const live = () => {
    const current = readImRuntimePorts().maker().getSession(session.sessionId!);
    if (!current || current.instanceId !== session.sessionInstanceId) throw new Error('CARD_SESSION_UNAVAILABLE');
    if (readChannelToolScope(session) !== scope) throw new Error('CARD_ROUTE_CHANGED');
    if (!scope && input.op === 'create') {
      const source = session.vendorOptions?.source;
      if (isImDefaultSettingsChannel(source) || source === 'x') throw new Error('CARD_SCOPE_UNAVAILABLE');
      // An official bot can take over an existing task without changing its vendorOptions.
      const origin = getActiveInteractionRoute(current)?.origin;
      if (origin && origin.kind !== 'desktop' &&
          !(origin.kind === 'im' && origin.channel === 'feishu') &&
          !(origin.kind === 'hook' && origin.source === 'feishu')) throw new Error('CARD_SCOPE_UNAVAILABLE');
    }
  };
  live();
  if (!scope && input.op !== 'create') {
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
  if (typeof session.vendorOptions?.source === 'string' && session.vendorOptions.source.endsWith('-hook')) throw new Error('CARD_UNSUPPORTED');
  const selected = !scope && fallback ? await fallback() : null;
  const im = scope?.im ?? selected?.im ?? personal;
  const binding = im && connections.get(im);
  const scopeId = im?.getBotAppId();
  const ownerId = im?.getOwnerOpenId();
  const respondent = scope?.respondent ?? (!scope ? ownerId : undefined);
  if (!im || !binding || !scopeId || !ownerId || !respondent) throw new Error('CARD_SCOPE_UNAVAILABLE');
  const grant = bindingId(im, binding.id, true);
  if (!grant) throw new Error('CARD_ROUTE_UNAVAILABLE');
  const companion = binding.companion();
  const assertCurrent = () => {
    live();
    selected?.assertCurrent();
    if (connections.get(im) !== binding || im.getBotAppId() !== scopeId || im.getOwnerOpenId() !== ownerId ||
        bindingId(im, binding.id) !== grant || binding.companion() !== companion) throw new Error('CARD_ROUTE_CHANGED');
  };
  const route = { channel: 'personal' as const, scopeId, respondent, ownerOpenId: ownerId, bindingId: grant,
    companion, group: scope?.chatKind === 'group', conversation: scope?.laneUserId ?? ownerId };
  return operateTaskCard(session.sessionId, { route, requestId: scope?.inputClientId ?? session.sessionId, assertCurrent,
    groupMemberOpenId: scope?.chatKind === 'group' && !scope.requesterIsOwner ? respondent : undefined,
    apply: (state, req, save) => applyCardKit(im, { chatId: scope?.chatId ?? ownerId,
      ...(scope?.threadId ? { replyTo: scope.triggerMessageId, thread: true } : {}) },
      state, req, save, assertCurrent, state.submissions.filter(s => s.once).map(s => s.action), state.sequence),
  }, input);
}
