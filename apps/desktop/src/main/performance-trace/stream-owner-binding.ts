import type { AgentEvent, Session } from '@cindy/maker-core';
import { captureEngineTurnOwner, type EngineObservationContext } from '@cindy/maker-core/observability';
import {
  captureCollectionScope, collectionEnabled, collectionFingerprint, collectionIdentity,
  observeCollectionLazy, withCollectionScope, type CollectionScope,
} from './collection-context';

type StreamSession = Pick<Session, 'id' | 'instanceId' | 'remoteHostId' | 'agentDeviceId'>;
// Session lifetime owns the cache. Evicting an old dedup key can only repeat an
// exact binding, never assign an old message to a newer turn. No timer or ID log.
const seen = new WeakMap<StreamSession, Map<string, true>>();
const MAX_MESSAGES_PER_SESSION = 512;
const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\r\n\0]/.test(value);
interface BindingSnapshot {
  instance: string | null;
  generation: number | null;
  token: number | null;
  owner: EngineObservationContext | undefined;
  scope: CollectionScope;
  missingReason: 'missing-event-owner' | 'no-exact-turn-owner' | 'attempt-mismatch' | 'unknown-owner-scope' | null;
  key: string;
}

/** Capture before persistence submission can retire an owner or switch scenes. */
export function captureStreamOwnerBinding(session: StreamSession, event: AgentEvent): BindingSnapshot | undefined {
  if (!collectionEnabled('D11', 'desktop.stream')) return;
  try {
    if (event.type !== 'text' || event.runtimeRecovery || event.hostProjection || event.turnScope === 'background'
      || session.remoteHostId || session.agentDeviceId || !validId(session.id)) return;
    const data = event.data as { text?: unknown } | null;
    if (typeof data?.text !== 'string' || data.text.length === 0) return;
    const instance = validId(event.sessionInstanceId) && event.sessionInstanceId === session.instanceId ? event.sessionInstanceId : null;
    const generation = Number.isSafeInteger(event.sessionTurnGeneration) && event.sessionTurnGeneration! >= 0 ? event.sessionTurnGeneration! : null;
    const token = Number.isSafeInteger(event.turnAttemptToken) && event.turnAttemptToken! >= 0 ? event.turnAttemptToken! : null;
    // This is an exact lookup key under Session.send's existing identity scheme;
    // emitted operation/attempt values below are copied only from the real owner.
    const owner = instance && generation !== null ? captureEngineTurnOwner(session.id, `${instance}:${generation}`) : undefined;
    const missingReason = !instance || generation === null ? 'missing-event-owner'
      : !owner?.operationId || !owner.attemptId ? 'no-exact-turn-owner'
      : (event.turnAttemptToken !== undefined && (token === null || owner.attemptId !== `${owner.operationId}:${token}`)) ? 'attempt-mismatch'
      : !owner.runId || !owner.scenarioId || !owner.windowId || owner.windowId === 'unattributed' ? 'unknown-owner-scope' : null;
    const scope = { ...captureCollectionScope(), runId: owner?.runId ?? undefined,
      scenarioId: owner?.scenarioId ?? undefined, windowId: owner?.windowId ?? 'unattributed' };
    return {instance,generation,token,owner,scope,missingReason,
      key:JSON.stringify([event.sessionInstanceId ?? null,generation,event.turnAttemptToken ?? null])};
  } catch { return; }
}

/** Main-owned persisted text identity; the prepared snapshot is never recaptured. */
export function observeStreamOwnerBinding(session: StreamSession, binding: BindingSnapshot | undefined, persistId: string | undefined): void {
  if (!binding) return;
  try {
    if (!validId(persistId)) return;
    const {instance,generation,token,owner,scope,missingReason} = binding;
    const key = JSON.stringify([binding.key,persistId]);
    let messages = seen.get(session);
    if (messages?.has(key)) return;
    const exact = missingReason === null || missingReason === 'unknown-owner-scope';
    withCollectionScope(scope, () => observeCollectionLazy('stream.owner-binding', 'D11', () => ({
      attributes: {
        sessionFingerprint: collectionFingerprint(session.id), messageFingerprint: collectionFingerprint(persistId),
        fingerprintDomain: collectionIdentity(), sessionInstanceId: instance, turnGeneration: generation,
        turnAttemptToken: token, bindingStatus: missingReason === null ? 'bound' : 'unknown', missingReason,
      },
      extra: { operationId: exact ? owner?.operationId : undefined, attemptId: exact ? owner?.attemptId : undefined },
    })));
    if (!messages) { messages = new Map(); seen.set(session, messages); }
    if (messages.size >= MAX_MESSAGES_PER_SESSION) messages.delete(messages.keys().next().value!);
    messages.set(key, true);
  } catch { /* Collection failure must never reject, delay or alter the broadcast. */ }
}
