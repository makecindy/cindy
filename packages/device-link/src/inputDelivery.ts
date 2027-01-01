export const CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1 = 'unsent-inputs-v1';

export interface UnsentInput<T> {
  generation: string;
  item: T;
  receivedAt?: number;
}

export interface UnsentInputMutation {
  clientId: string;
  generation: string;
  action: 'retry' | 'delete';
}

export function readUnsentInputMutation(clientId: unknown, options: unknown): UnsentInputMutation | undefined {
  if (!options || typeof options !== 'object' || !('unsentInput' in options)) return;
  const value = options.unsentInput as Partial<UnsentInputMutation> | null;
  if (clientId !== null || !value || typeof value !== 'object'
    || typeof value.clientId !== 'string' || !value.clientId.trim() || value.clientId.length > 256
    || typeof value.generation !== 'string' || !value.generation || value.generation.length > 64
    || (value.action !== 'retry' && value.action !== 'delete')) {
    throw new Error('Invalid unsent input mutation');
  }
  return { clientId: value.clientId, generation: value.generation, action: value.action };
}

export function withoutUnsentInputs<T>(projection: T): T {
  if (!projection || typeof projection !== 'object' || !('unsentInputs' in projection)) return projection;
  const { unsentInputs: _unsent, ...legacy } = projection as T & { unsentInputs?: unknown };
  return legacy as T;
}

export type InputDeliveryState = "pending" | "accepted" | "removed" | "unknown";
export interface InputDeliveryReceipt {
  clientId: string;
  state: InputDeliveryState;
}
export interface InputDeliveryProjection {
  inputDeliveryVersion?: 1;
  deliveryReceipts?: InputDeliveryReceipt[];
  dispatchedInput?: { clientId: string; agentKind: string };
}

export function projectionContainsInput(projection: InputDeliveryProjection & {
  pendingQueue: readonly { clientId: string }[];
  unsentInputs?: readonly UnsentInput<{ clientId: string }>[];
  steeringQueueClientIds?: readonly string[];
  queueSnapshot?: { dispatchClientId?: string | null; pendingSteerClientIds?: readonly string[] };
  withdrawnQueueClientIds?: readonly string[];
  continuationTurnClientId?: string | null;
  continuationInFlightClientId?: string | null;
  recovery?: unknown;
}, clientId: string): boolean {
  const recovery = projection.recovery as { clientId?: string; item?: { clientId?: string } } | null | undefined;
  return Boolean(projection.pendingQueue.some((item) => item.clientId === clientId)
    || projection.unsentInputs?.some(({ item }) => item.clientId === clientId)
    || projection.steeringQueueClientIds?.includes(clientId)
    || projection.queueSnapshot?.pendingSteerClientIds?.includes(clientId)
    || projection.queueSnapshot?.dispatchClientId === clientId
    || projection.dispatchedInput?.clientId === clientId
    || projection.continuationTurnClientId === clientId
    || projection.continuationInFlightClientId === clientId
    || recovery?.clientId === clientId || recovery?.item?.clientId === clientId
    || projection.withdrawnQueueClientIds?.includes(clientId)
    || projection.deliveryReceipts?.some((receipt) => receipt.clientId === clientId && receipt.state !== 'unknown'));
}

const PLUGIN_ENGINE_LEAD_ONLY_REFUSAL = '[PERMISSION_DENIED] Plugin engine input requires the Worker Lead computer';

const SHADOWED_COMPANION_REFUSAL = '[PRECONDITION_FAILED] This buddy now runs on its main computer; continue it there or take it over on this computer';

export function remoteInputRefusal(message: string):
  'companionMovedHome' | 'taskInactive' | 'maintenanceRetry' | 'profileInUseByDesktop' | 'inputNotSupported' | 'invalidInput' | 'taskClearedBeforeSend' | 'pluginEngineLeadOnly' | 'other' | undefined {
  if (message.startsWith('[PRECONDITION_FAILED] MAINTENANCE_RETRY:')) return 'maintenanceRetry';
  if (message === PLUGIN_ENGINE_LEAD_ONLY_REFUSAL) return 'pluginEngineLeadOnly';
  if (message === SHADOWED_COMPANION_REFUSAL) return 'companionMovedHome';
  if (message === 'session is not active' || message === '[PRECONDITION_FAILED] Session is not active') return 'taskInactive';
  if (message.startsWith('[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP:')) return 'profileInUseByDesktop';
  if (message.startsWith('[UNSUPPORTED_CAPABILITY] ')) return 'inputNotSupported';
  if (message.startsWith('[INVALID_PARAMS] ')) return 'invalidInput';
  if (message.startsWith('[PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_CLEARED:')) return 'taskClearedBeforeSend';
  if (/^\[NOT_FOUND\] Session \S+ not found$/.test(message)
      || /^\[(?:CHANNEL_NOT_ALLOWED|REMOTE_DISABLED)\] /.test(message)
      || /^\[PRECONDITION_FAILED\] (?:REMOTE_OPTIMISTIC_INPUT_SUPERSEDED:|Account changed before input$|binary_not_ready:)/.test(message)) return 'other';
  return undefined;
}

export function readInputDeliveryClientIds(
  options: unknown,
): string[] | undefined {
  if (
    !options ||
    typeof options !== "object" ||
    !("deliveryClientIds" in options)
  )
    return undefined;
  const ids = (options as { deliveryClientIds?: unknown }).deliveryClientIds;
  if (
    !Array.isArray(ids) ||
    ids.length > 64 ||
    ids.some((id) => typeof id !== "string" || !id || id.length > 256)
  ) {
    throw new Error(
      "deliveryClientIds must contain at most 64 nonempty IDs (256 characters each)",
    );
  }
  return [...new Set(ids as string[])];
}
