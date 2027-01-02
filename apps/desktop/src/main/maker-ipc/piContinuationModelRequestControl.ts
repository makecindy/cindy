import type { ModelRequestControl } from '@cindy/maker-core';

const PI_CONTINUATION_MODEL_REQUEST_CARRIER = Symbol('cindy.pi.continuation-model-request-carrier');

export interface PiModelRequestContinuationCarrier {
  sessionId: string;
  canContinue(model: string, providerId?: string | null): boolean;
  control: ModelRequestControl;
}

interface ContinuationBinding {
  generation: number;
  carrier: PiModelRequestContinuationCarrier;
}

const continuations = new WeakMap<object, ContinuationBinding>();

export function attachPiModelRequestContinuation(
  control: ModelRequestControl,
  carrier: PiModelRequestContinuationCarrier,
): ModelRequestControl {
  Object.defineProperty(control, PI_CONTINUATION_MODEL_REQUEST_CARRIER, { value: carrier });
  return control;
}

export function registerPiModelRequestContinuation(
  session: object,
  generation: number,
  control: ModelRequestControl | undefined,
): { rollback(): void } | undefined {
  if (!control) return undefined;
  const carrier = (control as ModelRequestControl & {
    [PI_CONTINUATION_MODEL_REQUEST_CARRIER]?: PiModelRequestContinuationCarrier;
  })[PI_CONTINUATION_MODEL_REQUEST_CARRIER];
  if (!carrier) return undefined;
  const binding: ContinuationBinding = { generation, carrier };
  continuations.set(session, binding);
  return {
    rollback() {
      if (continuations.get(session) === binding) continuations.delete(session);
    },
  };
}

export function continuePiModelRequestControl(
  session: {
    id: string;
    agentKind: string;
    remoteHostId?: string | null;
    agentDeviceId?: string | null;
    model: string;
    getProviderId?(): string | null | undefined;
  },
  generation: number,
): { control: ModelRequestControl; adopt(reservedGeneration: number): void; rollback(): void } | undefined {
  if (session.agentKind !== 'pi' || session.remoteHostId || session.agentDeviceId) return undefined;
  const binding = continuations.get(session);
  if (!binding || binding.generation !== generation || binding.carrier.sessionId !== session.id) return undefined;
  const providerId = session.getProviderId?.();
  if (!binding.carrier.canContinue(session.model, providerId)) return undefined;
  return {
    control: binding.carrier.control,
    adopt(reservedGeneration: number) {
      if (continuations.get(session) === binding) binding.generation = reservedGeneration;
    },
    rollback() {
      if (continuations.get(session) === binding) continuations.delete(session);
    },
  };
}
