import { randomUUID } from 'node:crypto';
import { feishuLaneIdentityOf } from './providerRouting.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { observeHookTurn } from './turnObserver.js';
import { createLogger } from '../logger.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { FeishuBotHostSession } from '@cindy/mcps';
import { parseBoundCardCreate, FEISHU_CREATE_BOUND_CARD, validateFeishuCardFrame, makeToolRequest, makeFeishuCardRequest, type FeishuCardRequest, type FeishuCardResult, type HookMessage, type ToolResponsePayload } from '@cindy/slack-hook-protocol';
import { CardUpdateRefused, cardInputDigest, readOwnedTaskCard, operateTaskCard, type CardCaller, type CardInput, type CardRecord } from '../im/feishu/taskCards.js';
import { readImRuntimePorts } from '../im/shared/runtimePorts.js';

const active = new Map<string, { caller: CardCaller | undefined; instanceId: string }>();
export function beginOfficialCardTurn(sessionId: string, instanceId: string, caller?: CardCaller) {
  const entry = { instanceId, caller };
  active.set(sessionId, entry);
  return () => { if (active.get(sessionId) === entry) active.delete(sessionId); };
}
export function submitOfficialCardOperation(session: FeishuBotHostSession, input: CardInput) {
  const entry = session.sessionId && active.get(session.sessionId);
  if (!entry) return;
  const { caller } = entry;
  if (!caller) throw new Error('CARD_UNSUPPORTED');
  const sessionId = session.sessionId!;
  const check = () => {
    if (active.get(sessionId) !== entry || entry.instanceId !== session.sessionInstanceId || readImRuntimePorts().maker().getSession(sessionId)?.instanceId !== session.sessionInstanceId)
      throw new Error('CARD_ROUTE_CHANGED');
    caller.assertCurrent();
  };
  check();
  return operateTaskCard(sessionId, { ...caller, assertCurrent: check }, input);
}
function refusedBeforeUpdate(error?: string) {
  // OUTCOME_UNKNOWN and CARD_UNAVAILABLE can arrive after a remote mutation.
  return error === 'FEISHU_300301' || error === 'FEISHU_99991672' || error === 'CARD_PERMISSION_MISSING_ORG_APP' ||
    error === 'CARD_PERMISSION_MISSING_STORE_APP' || error === 'CARD_REVISION_CONFLICT' || error === 'IDEMPOTENCY_CONFLICT' ||
    error === 'CARD_STREAM_STATE';
}
function officialCardFailure(error?: string) {
  switch (error) {
    case 'CARD_PERMISSION_MISSING_STORE_APP':
    case 'CARD_PERMISSION_MISSING_ORG_APP':
    case 'FEISHU_99991672':
      return error;
    default:
      return 'CARD_OPERATION_REJECTED';
  }
}
/** One registry per authenticated hook manager, never shared by accounts/connections. */
export function createOfficialCardRequests() {
  const waiting = new Map<string, (result: FeishuCardResult) => void>();
  return {
    result(result: FeishuCardResult) { waiting.get(result.operationId)?.(result); },
    send(req: FeishuCardRequest, send: (frame: HookMessage) => boolean, preserveCode = false) {
      return new Promise<void>((resolve, reject) => {
        const finish = (error?: string, serverCode?: string, refused = false) => {
          clearTimeout(timer); waiting.delete(req.operationId);
          if (error) {
            // The wire accepts free text here. Log only machine codes and the suffix of our hash.
            const errorCode = serverCode === undefined ? error
              : /^(?:FEISHU_[0-9]{1,12}|CARD_[A-Z_]{1,64}|OUTCOME_UNKNOWN)$/.test(serverCode) ? serverCode : 'UNRECOGNIZED_CODE';
            log.warn('Official Feishu card request failed', {
              op: req.op, errorCode, operationSuffix: req.operationId.slice(-8),
            });
            // Ordinary hook calls expose a generic rejection code. Preserve uncertainty for the tool's reply.
            const unknown = serverCode === 'OUTCOME_UNKNOWN' || serverCode === 'CARD_SEND_UNKNOWN' ||
              serverCode === 'CARD_DELIVERY_UNKNOWN' || serverCode === 'CARD_UNAVAILABLE';
            reject(refused ? new CardUpdateRefused(error) : new Error(error, unknown ? { cause: 'CARD_DELIVERY_UNKNOWN' } : undefined));
          } else resolve();
        };
        const timer = setTimeout(() => finish('CARD_DELIVERY_UNKNOWN'), 15000);
        timer.unref?.();
        waiting.set(req.operationId, res => {
          if (res.cardId === req.cardId && res.revision === req.revision && res.requestId === req.requestId)
            finish(res.ok ? undefined : (preserveCode && res.error || officialCardFailure(res.error)), res.error, refusedBeforeUpdate(res.error));
        });
        if (!send(makeFeishuCardRequest(req))) finish('CARD_CONNECTION_UNAVAILABLE', undefined, true);
      });
    },
  };
}

// An original task may update its own recorded card after the originating turn ended.
// Resolve the current authenticated connection again, including after a host restart.
type OfficialCaller = CardCaller & { sendReply(text: string, key: string): Promise<void> };
const officialRoutes = new WeakMap<object, (row: CardRecord) => OfficialCaller>();
export function registerOfficialCardRoute(resolve: (row: CardRecord) => OfficialCaller) {
  const owner = getCurrentDbClientSnapshot();
  if (owner) officialRoutes.set(owner, resolve);
}
export function currentOfficialCardRoute(row: CardRecord) {
  const owner = getCurrentDbClientSnapshot();
  const resolve = owner && officialRoutes.get(owner);
  if (!resolve) throw new Error('CARD_CONNECTION_UNAVAILABLE');
  return resolve(row);
}

export interface ScheduledFeishuChannel {
  bindingGeneration?: number;
  botName?: string;
  assertCurrent(): void;
  route: CardRecord['route'];
  caller(requestId: string, check: () => Promise<void>): CardCaller;
  sendText(text: string, key: string, check: () => Promise<void>): Promise<void>;
}
type ResolveScheduled = (id: string, directory: string, link?: { botId: string; routeKey: string | null }) => ScheduledFeishuChannel | undefined;
const scheduledOfficial = new WeakMap<object, ResolveScheduled>();
const boundTasks = new WeakMap<object, (id: string) => boolean>();
export function registerOfficialBoundTasks(contains: (id: string) => boolean) {
  const owner = getCurrentDbClientSnapshot();
  if (owner) boundTasks.set(owner, contains);
}
export function hasOfficialBoundTask(id: string) {
  const owner = getCurrentDbClientSnapshot();
  return !!owner && !!boundTasks.get(owner)?.(id);
}
export function registerScheduledOfficial(resolve: ResolveScheduled) {
  const owner = getCurrentDbClientSnapshot();
  if (owner) scheduledOfficial.set(owner, resolve);
}
export function scheduledOfficialChannel(...args: Parameters<ResolveScheduled>) {
  const owner = getCurrentDbClientSnapshot();
  return owner ? scheduledOfficial.get(owner)?.(...args) : undefined;
}
export const FEISHU_CARD_REPLY_FEATURE = 'im-outbound-v1';
const log = createLogger('feishu-card-reply');

// Called only for the input admitted by receiveTaskCard. An edited/merged input loses its reply route.
export async function prepareFeishuCardReply(sessionId: string, clientId: string, text: string,
  receipt: NonNullable<AgentInputQueuedMessage['feishuCardReply']>) {
  if (cardInputDigest(clientId, text) !== receipt.inputDigest) return;
  const owner = getCurrentDbClientSnapshot();
  const row = await readOwnedTaskCard(sessionId, receipt.cardId);
  if (owner !== getCurrentDbClientSnapshot()) return;
  const personal = row.route.channel === 'personal' ? (await import('../im/feishu/personalCards.js')).sendPersonalCardReply : undefined;
  return observeOfficialFeishuReply(sessionId, async final => {
    if (personal) return personal(row, final, clientId);
    const route = currentOfficialCardRoute(row);
    route.assertCurrent();
    await route.sendReply(final, clientId);
  }, owner);
}

export function observeOfficialFeishuReply(sessionId: string, send: (final: string) => Promise<void>, owner = getCurrentDbClientSnapshot()) {
  return (instance: object) => {
    const ports = readImRuntimePorts();
    const session = ports.maker().getSession(sessionId);
    if (!session || session !== instance || owner !== getCurrentDbClientSnapshot()) return;
    const generation = session.getTurnGeneration();
    let sameTurn = false;
    const observer = observeHookTurn(session, { log,
      onTurnTerminal: () => { sameTurn = session.getTurnGeneration() === generation; },
      onSilentStopSettled: (...args) => ports.sessionControl.onSilentStopSettled(...args) });
    void observer.finished.then(async () => {
      if (!sameTurn || owner !== getCurrentDbClientSnapshot() || ports.maker().getSession(sessionId) !== session) return;
      const final = observer.finalText();
      if (!final.trim()) return;
      await send(final);
    }).catch(() => log.warn('Feishu continuation did not deliver a final reply'));
    return () => observer.stop();
  };
}

/** Uses the deployed official outbound gateway. Serialize long replies by acknowledgment,
 * and use the same idempotency key if the same submission is presented again. */
export function createCardReplySender() {
  const pending = new Map<string, (response: ToolResponsePayload) => void>();
  async function request(tool: string, args: Record<string, unknown>, transmit: (frame: HookMessage) => boolean) {
    const requestId = randomUUID();
    let timer: NodeJS.Timeout;
    return new Promise<ToolResponsePayload>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('CARD_DELIVERY_UNKNOWN')), 15000);
      timer.unref?.();
      pending.set(requestId, resolve);
      if (!transmit(makeToolRequest({ requestId, tool, args }))) reject(new Error('CARD_CONNECTION_UNAVAILABLE'));
    }).finally(() => { clearTimeout(timer); pending.delete(requestId); });
  }
  return {
    result(response: ToolResponsePayload): boolean {
      const resolve = pending.get(response.replyTo);
      if (!resolve) return false;
      resolve(response);
      return true;
    },
    async createBound(route: CardRecord['route'], create: Extract<FeishuCardRequest, { op: 'create' }>,
      transmit: (frame: HookMessage) => boolean) {
      const { op: _op, ...card } = create;
      const args = { ...card, bindingId: route.bindingId, externalKey: route.conversation };
      if (!parseBoundCardCreate(args)) throw new Error('INVALID_ARGS');
      const response = await request(FEISHU_CREATE_BOUND_CARD, args, transmit);
      if (!response.ok) {
        if (response.error?.code === 'UNSUPPORTED') throw new Error('CARD_SCHEDULE_UNSUPPORTED');
        throw new Error(response.error?.code ?? 'CARD_DELIVERY_UNKNOWN');
      }
      const result = response.result as FeishuCardResult | undefined;
      if (!result || validateFeishuCardFrame('feishu.card.result', { ...result }) ||
          result.requestId !== create.requestId || result.operationId !== create.operationId ||
          result.cardId !== create.cardId || result.revision !== create.revision) throw new Error('CARD_DELIVERY_UNKNOWN');
      if (!result.ok) throw new Error(result.error ?? 'CARD_DELIVERY_UNKNOWN');
    },
    async send(row: Pick<CardRecord, 'route'>, text: string, key: string, transmit: (frame: HookMessage) => boolean, beforeSend?: () => Promise<void>) {
      const [, kind, appId, chatId, root] = row.route.conversation.split(':');
      const identity = feishuLaneIdentityOf(row.route.conversation);
      if (!identity || appId !== row.route.scopeId || identity.openId !== row.route.respondent) throw new Error('CARD_ROUTE_CHANGED');
      // The main group lane repeats chatId in the root slot. A topic carries its root message ID.
      const target = kind === 'topic' ? { kind: 'group', chatId, threadId: root === chatId ? null : root }
        : { kind: 'dm', chatId: identity.openId };
      let offset = 0;
      while (offset < text.length) {
        let end = Math.min(text.length, offset + 32000); // gateway limit in UTF-16 units
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        const idempotencyKey = key + '-' + offset;
        await beforeSend?.();
        const response = await request('im.send_message', {
          ...target, bindingId: row.route.bindingId, text: text.slice(offset, end), idempotencyKey,
        }, transmit);
        if (!response.ok) throw new Error(beforeSend && response.error?.code || 'CARD_DELIVERY_REJECTED');
        offset = end;
      }
    },
  };
}
