import type { FeishuCardRequest, FeishuCardResult, FeishuCardSubmission, FeishuCardReceipt } from './feishuCards';

import { randomUUID } from 'node:crypto';

import {
  HOOK_PROTOCOL_VERSION,
  type BindRevokePayload,
  type BindStartPayload,
  type BindStatePayload,
  type BindUpdatePayload,
  type HelloPayload,
  type HookBindRevokeMessage,
  type HookBindStartMessage,
  type HookBindStateMessage,
  type HookBindUpdateMessage,
  type HookEnvelope,
  type HookHelloMessage,
  type HookInteractionCancelMessage,
  type HookInteractionDecisionMessage,
  type HookInteractionRequestMessage,
  type HookLifecyclePreferenceMessage,
  type HookMessage,
  type HookMessageType,
  type HookPingMessage,
  type HookPongMessage,
  type HookPrefsGetMessage,
  type HookPrefsSetMessage,
  type HookPrefsStateMessage,
  type HookProviderBindCancelMessage,
  type HookProviderBindConfirmMessage,
  type HookProviderBindRevokeMessage,
  type HookProviderBindSelectMessage,
  type HookProviderBindSelectionMessage,
  type HookProviderBindStartMessage,
  type HookProviderBindStateMessage,
  type HookProviderBindUpdateMessage,
  type GroupMessagePayload,
  type HookGroupMessageMessage,
  type HookProviderBehaviorGetMessage,
  type HookProviderBehaviorSetMessage,
  type HookProviderBehaviorStateMessage,
  type HookProviderPrefsGetMessage,
  type HookProviderPrefsSetMessage,
  type HookProviderPrefsStateMessage,
  type HookQueryRequestMessage,
  type HookQueryResponseMessage,
  type HookSessionArchiveMessage,
  type HookTaskAckMessage,
  type HookTaskCancelMessage,
  type HookTaskDispatchMessage,
  type HookToolRequestMessage,
  type HookToolResponseMessage,
  type HookTurnEndMessage,
  type HookTurnDeliveryMessage,
  type HookXMediaAbortMessage,
  type HookXMediaAppendMessage,
  type HookXMediaFinalizeMessage,
  type HookXMediaInitMessage,
  type HookXMediaResultMessage,
  type HookTurnProgressMessage,
  type HookTurnReopenMessage,
  type HookWelcomeMessage,
  type InteractionCancelPayload,
  type InteractionDecisionPayload,
  type InteractionRequestPayload,
  type LifecyclePreferencePayload,
  type PrefsGetPayload,
  type PrefsSetPayload,
  type PrefsStatePayload,
  type ProviderBehaviorGetPayload,
  type ProviderBehaviorSetPayload,
  type ProviderBehaviorStatePayload,
  type ProviderBindCancelPayload,
  type ProviderBindConfirmPayload,
  type ProviderBindRevokePayload,
  type ProviderBindSelectPayload,
  type ProviderBindSelectionPayload,
  type ProviderBindStartPayload,
  type ProviderBindStatePayload,
  type ProviderBindUpdatePayload,
  type ProviderPrefsGetPayload,
  type ProviderPrefsSetPayload,
  type ProviderPrefsStatePayload,
  type QueryRequestPayload,
  type QueryResponsePayload,
  type SessionArchivePayload,
  type TaskAckPayload,
  type TaskCancelPayload,
  type TaskDispatchPayload,
  type ToolRequestPayload,
  type ToolResponsePayload,
  type TurnEndPayload,
  type TurnDeliveryPayload,
  type XMediaAbortPayload,
  type XMediaAppendPayload,
  type XMediaFinalizePayload,
  type XMediaInitPayload,
  type XMediaResultPayload,
  type TurnProgressPayload,
  type MessageOpPayload,
  type MessageOpResultPayload,
  type HookMessageOpMessage,
  type HookMessageOpResultMessage,
  type HookProviderCommandsSetMessage,
  type ProviderCommandsSetPayload,
  type TurnReopenPayload,
  type WelcomePayload,
} from './types';

function envelope<TType extends HookMessageType, TPayload>(
  type: TType,
  payload: TPayload,
): HookEnvelope<TType, TPayload> {
  return { v: HOOK_PROTOCOL_VERSION, type, id: randomUUID(), ts: Date.now(), payload };
}

export type HelloInput = Omit<HelloPayload, 'protocolVersion'>;

export function makeHello(input: HelloInput): HookHelloMessage {
  return envelope('hello', { protocolVersion: HOOK_PROTOCOL_VERSION, ...input });
}

export function makeWelcome(payload: WelcomePayload): HookWelcomeMessage {
  return envelope('welcome', payload);
}

export function makePing(): HookPingMessage {
  return envelope('ping', {});
}

export function makePong(): HookPongMessage {
  return envelope('pong', {});
}

export function makeTaskDispatch(
  input: Pick<TaskDispatchPayload, 'requestId' | 'externalKey' | 'prompt'> &
    Partial<
      Pick<TaskDispatchPayload, 'workspace' | 'sessionId' | 'options' | 'attachments' | 'source'>
    >,
): HookTaskDispatchMessage {
  return envelope('task.dispatch', {
    workspace: null,
    sessionId: null,
    ...input,
  });
}

export function makeTaskAck(payload: TaskAckPayload): HookTaskAckMessage {
  return envelope('task.ack', payload);
}

export function makeTurnEnd(payload: TurnEndPayload): HookTurnEndMessage {
  return envelope('turn.end', payload);
}

export function makeTurnDelivery(payload: TurnDeliveryPayload): HookTurnDeliveryMessage {
  return envelope('turn.delivery', payload);
}

export function makeXMediaInit(payload: XMediaInitPayload): HookXMediaInitMessage {
  return envelope('x.media.init', payload);
}

export function makeXMediaAppend(payload: XMediaAppendPayload): HookXMediaAppendMessage {
  return envelope('x.media.append', payload);
}

export function makeXMediaFinalize(payload: XMediaFinalizePayload): HookXMediaFinalizeMessage {
  return envelope('x.media.finalize', payload);
}

export function makeXMediaAbort(payload: XMediaAbortPayload): HookXMediaAbortMessage {
  return envelope('x.media.abort', payload);
}

export function makeXMediaResult(payload: XMediaResultPayload): HookXMediaResultMessage {
  return envelope('x.media.result', payload);
}

export function makeTurnProgress(payload: TurnProgressPayload): HookTurnProgressMessage {
  return envelope('turn.progress', payload);
}

export function makeMessageOp(payload: MessageOpPayload): HookMessageOpMessage {
  return envelope('msg.op', payload);
}

export function makeMessageOpResult(payload: MessageOpResultPayload): HookMessageOpResultMessage {
  return envelope('msg.op.result', payload);
}

export function makeTurnReopen(
  input: Pick<TurnReopenPayload, 'requestId' | 'reopenOf' | 'externalKey'> &
    Partial<Pick<TurnReopenPayload, 'sessionId' | 'reason'>>,
): HookTurnReopenMessage {
  return envelope('turn.reopen', {
    ...input,
    sessionId: input.sessionId ?? null,
    reason: input.reason ?? 'user-continued',
  });
}

export function makeBindStart(payload: BindStartPayload): HookBindStartMessage {
  return envelope('bind.start', payload);
}

export function makeBindUpdate(payload: BindUpdatePayload): HookBindUpdateMessage {
  return envelope('bind.update', payload);
}

export function makeBindRevoke(payload: BindRevokePayload = {}): HookBindRevokeMessage {
  return envelope('bind.revoke', payload);
}

export function makeBindState(payload: BindStatePayload): HookBindStateMessage {
  return envelope('bind.state', payload);
}

export function makeProviderBindStart(
  payload: ProviderBindStartPayload,
): HookProviderBindStartMessage {
  return envelope('provider.bind.start', payload);
}

export function makeProviderBindCancel(
  payload: ProviderBindCancelPayload,
): HookProviderBindCancelMessage {
  return envelope('provider.bind.cancel', payload);
}

export function makeProviderBindConfirm(
  payload: ProviderBindConfirmPayload,
): HookProviderBindConfirmMessage {
  return envelope('provider.bind.confirm', payload);
}

export function makeProviderBindRevoke(
  payload: ProviderBindRevokePayload,
): HookProviderBindRevokeMessage {
  return envelope('provider.bind.revoke', payload);
}

export function makeProviderBindSelect(payload: ProviderBindSelectPayload): HookProviderBindSelectMessage {
  return envelope('provider.bind.select', payload);
}
export function makeProviderBindSelection(payload: ProviderBindSelectionPayload): HookProviderBindSelectionMessage {
  return envelope('provider.bind.selection', payload);
}

export function makeProviderBindUpdate(
  payload: ProviderBindUpdatePayload,
): HookProviderBindUpdateMessage {
  return envelope('provider.bind.update', payload);
}

export function makeProviderBindState(
  payload: ProviderBindStatePayload,
): HookProviderBindStateMessage {
  return envelope('provider.bind.state', payload);
}

export function makeQueryRequest(payload: QueryRequestPayload): HookQueryRequestMessage {
  return envelope('query.request', payload);
}

export function makeQueryResponse(payload: QueryResponsePayload): HookQueryResponseMessage {
  return envelope('query.response', payload);
}

export function makeTaskCancel(payload: TaskCancelPayload): HookTaskCancelMessage {
  return envelope('task.cancel', payload);
}

export function makeSessionArchive(payload: SessionArchivePayload): HookSessionArchiveMessage {
  return envelope('session.archive', payload);
}

export function makeInteractionRequest(
  payload: InteractionRequestPayload,
): HookInteractionRequestMessage {
  return envelope('interaction.request', payload);
}

export function makeInteractionDecision(
  payload: InteractionDecisionPayload,
): HookInteractionDecisionMessage {
  return envelope('interaction.decision', payload);
}

export function makeInteractionCancel(
  payload: InteractionCancelPayload,
): HookInteractionCancelMessage {
  return envelope('interaction.cancel', payload);
}

export function makePrefsGet(payload: PrefsGetPayload): HookPrefsGetMessage {
  return envelope('prefs.get', payload);
}

export function makePrefsSet(payload: PrefsSetPayload): HookPrefsSetMessage {
  return envelope('prefs.set', payload);
}

export function makePrefsState(payload: PrefsStatePayload): HookPrefsStateMessage {
  return envelope('prefs.state', payload);
}

export function makeProviderPrefsGet(
  payload: ProviderPrefsGetPayload,
): HookProviderPrefsGetMessage {
  return envelope('provider.prefs.get', payload);
}

export function makeProviderPrefsSet(
  payload: ProviderPrefsSetPayload,
): HookProviderPrefsSetMessage {
  return envelope('provider.prefs.set', payload);
}

export function makeProviderPrefsState(
  payload: ProviderPrefsStatePayload,
): HookProviderPrefsStateMessage {
  return envelope('provider.prefs.state', payload);
}

export function makeProviderBehaviorGet(
  payload: ProviderBehaviorGetPayload,
): HookProviderBehaviorGetMessage {
  return envelope('provider.behavior.get', payload);
}

export function makeProviderBehaviorSet(
  payload: ProviderBehaviorSetPayload,
): HookProviderBehaviorSetMessage {
  return envelope('provider.behavior.set', payload);
}

export function makeProviderCommandsSet(
  payload: ProviderCommandsSetPayload,
): HookProviderCommandsSetMessage {
  return envelope('provider.commands.set', payload);
}

export function makeProviderBehaviorState(
  payload: ProviderBehaviorStatePayload,
): HookProviderBehaviorStateMessage {
  return envelope('provider.behavior.state', payload);
}

export function makeToolRequest(payload: ToolRequestPayload): HookToolRequestMessage {
  return envelope('tool.request', payload);
}

export function makeToolResponse(payload: ToolResponsePayload): HookToolResponseMessage {
  return envelope('tool.response', payload);
}

export function makeGroupMessage(payload: GroupMessagePayload): HookGroupMessageMessage {
  return envelope('group.message', payload);
}

export function makeLifecyclePreference(
  payload: LifecyclePreferencePayload,
): HookLifecyclePreferenceMessage {
  return envelope('lifecycle.preference', payload);
}

export function serializeHookMessage(message: HookMessage): string {
  return JSON.stringify(message);
}

export function makeFeishuCardRequest(payload: FeishuCardRequest) { return envelope('feishu.card.request', payload); }
export function makeFeishuCardResult(payload: FeishuCardResult) { return envelope('feishu.card.result', payload); }
export function makeFeishuCardSubmission(payload: FeishuCardSubmission) { return envelope('feishu.card.submit', payload); }
export function makeFeishuCardReceipt(payload: FeishuCardReceipt) { return envelope('feishu.card.receipt', payload); }
