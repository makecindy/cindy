import { ServerApiError } from '../serverApiClient.js';
import { describeErrorChain } from '../utils/errorChain.js';

export type ModelDisableWriteKind = 'model' | 'provider' | 'provider-hidden' | 'reset';

export interface ModelDisableAvailabilityRequest {
  kind: ModelDisableWriteKind;
  providerId: string;
  disableKey: string;
  disabled?: boolean;
  modelIds?: readonly string[];
  remoteDeviceId?: string;
}

export interface ModelDisableAvailabilityLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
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

function isAlreadyLoggedServerApiError(error: unknown): boolean {
  return error instanceof ServerApiError && error.code !== 'EMPTY_RESPONSE';
}

function readControlledErrorFields(error: unknown): { code?: string; statusCode?: number } {
  if (!error || typeof error !== 'object') return {};
  const candidate = error as { code?: unknown; statusCode?: unknown; status?: unknown };
  const code = typeof candidate.code === 'string' && candidate.code.length > 0 ? candidate.code : undefined;
  const statusCode =
    typeof candidate.statusCode === 'number'
      ? candidate.statusCode
      : typeof candidate.status === 'number'
        ? candidate.status
        : undefined;
  return {
    ...(code !== undefined ? { code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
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
    log?: ModelDisableAvailabilityLogger;
  }): Promise<T> => {
    const { request, enqueue, withAvailabilityPolicyMutation, execute, log } = args;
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
    let enteredWork = false;
    try {
      return await withAvailabilityPolicyMutation(request.disableKey, () => {
        enteredWork = true;
        return enqueue(() => {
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
        });
      });
    } catch (error) {
      if (!enteredWork && log && !isAlreadyLoggedServerApiError(error)) {
        log.warn('model disable standby availability revocation failed', {
          providerId: request.providerId,
          kind: request.kind,
          ...readControlledErrorFields(error),
          error: describeErrorChain(error),
        });
      }
      throw error;
    } finally {
      inFlightRevocations -= 1;
      clearIfIdle();
    }
  };

  return { run };
}
