export type ModelDisableWriteKind = 'model' | 'provider' | 'provider-hidden' | 'reset';

export interface ModelDisableAvailabilityRequest {
  kind: ModelDisableWriteKind;
  providerId: string;
  disableKey: string;
  disabled?: boolean;
  modelIds?: readonly string[];
  remoteDeviceId?: string;
}

export interface ModelDisableWriteContext {
  activeModelIds: readonly string[];
  isSuperseded(): boolean;
  commitSupersede(): void;
}

export function requiresStandbyAvailabilityRevocation(
  request: Pick<ModelDisableAvailabilityRequest, 'kind' | 'disabled' | 'remoteDeviceId'>,
): boolean {
  return (
    request.remoteDeviceId === undefined &&
    (request.kind === 'provider' || request.kind === 'model') &&
    request.disabled === true
  );
}

export function createModelDisableAvailabilityGate() {
  let nextSeq = 0;
  let inFlightRevocations = 0;
  const providerSupersededSeq = new Map<string, number>();
  const resetSupersededSeq = new Map<string, number>();
  const modelSupersededSeq = new Map<string, number>();

  const modelKey = (providerId: string, modelId: string): string => `${providerId}\0${modelId}`;

  const bumpMax = (map: Map<string, number>, key: string, seq: number): void => {
    const previous = map.get(key) ?? 0;
    if (seq > previous) map.set(key, seq);
  };

  const clearIfIdle = (): void => {
    if (inFlightRevocations !== 0) return;
    providerSupersededSeq.clear();
    resetSupersededSeq.clear();
    modelSupersededSeq.clear();
  };

  const computeRemainingModelIds = (
    providerId: string,
    modelIds: readonly string[],
    startedSeq: number,
  ): string[] => {
    const resetAt = resetSupersededSeq.get(providerId) ?? 0;
    if (resetAt > startedSeq) return [];
    return modelIds.filter(
      (modelId) => (modelSupersededSeq.get(modelKey(providerId, modelId)) ?? 0) <= startedSeq,
    );
  };

  const run = async <T>(args: {
    request: ModelDisableAvailabilityRequest;
    enqueue: <R>(work: () => R | Promise<R>) => Promise<R>;
    withAvailabilityPolicyMutation: <R>(providerId: string, work: () => Promise<R>) => Promise<R>;
    execute: (context: ModelDisableWriteContext) => Promise<T>;
  }): Promise<T> => {
    const { request, enqueue, withAvailabilityPolicyMutation, execute } = args;
    const entrySeq = ++nextSeq;

    if (!requiresStandbyAvailabilityRevocation(request)) {
      const commitSupersede = (): void => {
        if (inFlightRevocations === 0 || request.remoteDeviceId !== undefined) return;
        if (request.kind === 'reset') {
          bumpMax(providerSupersededSeq, request.disableKey, entrySeq);
          bumpMax(resetSupersededSeq, request.providerId, entrySeq);
        } else if (request.kind === 'provider' && request.disabled === false) {
          bumpMax(providerSupersededSeq, request.disableKey, entrySeq);
        } else if (request.kind === 'model' && request.disabled === false) {
          for (const modelId of request.modelIds ?? []) {
            bumpMax(modelSupersededSeq, modelKey(request.providerId, modelId), entrySeq);
          }
        }
      };

      return enqueue(() =>
        execute({
          activeModelIds: request.modelIds ?? [],
          isSuperseded: () => false,
          commitSupersede,
        }),
      );
    }

    inFlightRevocations += 1;
    try {
      return await withAvailabilityPolicyMutation(request.disableKey, () =>
        enqueue(() => {
          const activeModelIds =
            request.kind === 'model'
              ? computeRemainingModelIds(request.providerId, request.modelIds ?? [], entrySeq)
              : [];
          const isSuperseded = (): boolean => {
            if (request.kind === 'provider') {
              return (providerSupersededSeq.get(request.disableKey) ?? 0) > entrySeq;
            }
            if (request.kind === 'model') {
              return activeModelIds.length === 0;
            }
            return false;
          };
          return execute({
            activeModelIds,
            isSuperseded,
            commitSupersede: () => undefined,
          });
        }),
      );
    } finally {
      inFlightRevocations -= 1;
      clearIfIdle();
    }
  };

  return { run };
}
