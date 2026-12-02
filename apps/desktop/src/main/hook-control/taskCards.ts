import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import type { FeishuBotHostSession } from '@cindy/mcps';
import { makeFeishuCardRequest, type FeishuCardRequest, type FeishuCardResult, type HookMessage } from '@cindy/slack-hook-protocol';
import { operateTaskCard, type CardCaller, type CardInput, type CardRecord } from '../im/feishu/taskCards.js';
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
    send(req: FeishuCardRequest, send: (frame: HookMessage) => boolean) {
      return new Promise<void>((resolve, reject) => {
        const finish = (error?: string) => {
          clearTimeout(timer); waiting.delete(req.operationId);
          if (error) reject(new Error(error)); else resolve();
        };
        const timer = setTimeout(() => finish('CARD_DELIVERY_UNKNOWN'), 15000);
        timer.unref?.();
        waiting.set(req.operationId, res => {
          if (res.cardId === req.cardId && res.revision === req.revision && res.requestId === req.requestId)
            finish(res.ok ? undefined : officialCardFailure(res.error));
        });
        if (!send(makeFeishuCardRequest(req))) finish('CARD_CONNECTION_UNAVAILABLE');
      });
    },
  };
}

// An original task may update its own recorded card after the originating turn ended.
// Resolve the current authenticated connection again, including after a host restart.
const officialRoutes = new WeakMap<object, (row: CardRecord) => CardCaller>();
export function registerOfficialCardRoute(resolve: (row: CardRecord) => CardCaller) {
  const owner = getCurrentDbClientSnapshot();
  if (owner) officialRoutes.set(owner, resolve);
}
export function currentOfficialCardRoute(row: CardRecord) {
  const owner = getCurrentDbClientSnapshot();
  const resolve = owner && officialRoutes.get(owner);
  if (!resolve) throw new Error('CARD_CONNECTION_UNAVAILABLE');
  return resolve(row);
}
