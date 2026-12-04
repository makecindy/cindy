import type { AgentEvent, Session } from '@cindy/maker-core';
import {
  captureEngineEventObservationOwner,
  captureEngineTurnOwner,
} from '@cindy/maker-core/observability';
import {
  captureCollectionScope,
  collectionEnabled,
  collectionFingerprint,
  collectionIdentity,
  observeCollectionLazy,
  withCollectionScope,
} from './collection-context';

type PublicBinding = { turnToken: string; boundary: 'native-runtime-turn-v1' };
// Metadata is not enumerable on the normal broadcast payload: Node Host and
// device-link keep their unchanged redacted wire contract. Desktop alone asks
// for an enriched local IPC copy. Weak keys cannot retain completed payloads.
const localBindings = new WeakMap<object, PublicBinding>();
export function bindRendererTurnObservation(
  payload: object,
  session: Pick<Session, 'id' | 'instanceId' | 'remoteHostId' | 'agentDeviceId'>,
  event: AgentEvent,
): void {
  if (!collectionEnabled('D12', 'desktop.legacy')) return;
  try {
    const terminal =
      event.type === 'done' ||
      (event.type === 'error' &&
        (event.data as { isTerminal?: boolean } | null)?.isTerminal === true);
    if (
      (event.type !== 'text' && !terminal) ||
      event.hostProjection ||
      event.runtimeRecovery ||
      event.turnScope === 'background' ||
      session.remoteHostId ||
      session.agentDeviceId
    )
      return;
    const instance = event.sessionInstanceId,
      generation = event.sessionTurnGeneration;
    if (
      typeof instance !== 'string' ||
      instance !== session.instanceId ||
      !Number.isSafeInteger(generation) ||
      generation! < 0
    )
      return;
    const owner =
      captureEngineEventObservationOwner(event) ??
      captureEngineTurnOwner(session.id, `${instance}:${generation}`);
    if (owner?.operationId !== `${instance}:${generation}`) return;
    if (
      !owner?.runId ||
      !owner.operationId ||
      !owner.attemptId ||
      !owner.windowId ||
      owner.windowId === 'unattributed'
    )
      return;
    if (
      event.turnAttemptToken !== undefined &&
      owner.attemptId !== `${owner.operationId}:${event.turnAttemptToken}`
    )
      return;
    const turnToken = collectionFingerprint(
      JSON.stringify([
        'renderer-turn-v1',
        owner.runId,
        session.id,
        instance,
        generation,
        owner.attemptId,
      ]),
    );
    localBindings.set(payload, { turnToken, boundary: 'native-runtime-turn-v1' });
    if (terminal)
      withCollectionScope(
        {
          ...captureCollectionScope(),
          runId: owner.runId,
          scenarioId: owner.scenarioId ?? undefined,
          windowId: owner.windowId,
        },
        () =>
          observeCollectionLazy('turn.renderer-terminal', 'D12', () => ({
            attributes: {
              turnToken,
              fingerprintDomain: collectionIdentity(),
              ownerSessionId: session.id,
              eventType: event.type,
              boundary: 'native-runtime-turn-v1',
            },
            extra: { operationId: owner.operationId, attemptId: owner.attemptId },
          })),
      );
  } catch {
    /* Observation cannot affect delivery, and never logs event content. */
  }
}
/** Call only at the local Desktop webContents boundary, after the remote tap. */
export function rendererTurnObservationPayload(payload: unknown): unknown {
  if (!collectionEnabled('D12', 'desktop.legacy') || !payload || typeof payload !== 'object')
    return payload;
  const binding = localBindings.get(payload);
  return binding ? { ...payload, performanceOwner: binding } : payload;
}
