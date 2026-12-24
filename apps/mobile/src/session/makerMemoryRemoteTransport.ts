import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import {
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
  parseMakerMemoryRemoteEnvelope,
  type MakerMemoryRemoteActionId,
} from '@cindy/maker-shared/maker-memory-remote';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';

const REMOTE_CLIENT = {
  protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
  primitives: [],
};

export class UnsupportedRemoteMemoryError extends Error {
  constructor() {
    super('UNSUPPORTED_CAPABILITY');
    this.name = 'UnsupportedRemoteMemoryError';
  }
}

export class RemoteMemoryDomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteMemoryDomainError';
  }
}

export function errorCodeOf(error: unknown): string | null {
  if (error instanceof RemoteMemoryDomainError) return error.code;
  const text = error instanceof Error ? error.message : String(error ?? '');
  const match = /^\[([A-Z0-9_]+)\]/.exec(text);
  if (match) return match[1]!;
  if (/(^|\s)NOT_FOUND(\s|:|$)/.test(text)) return 'NOT_FOUND';
  if (/(^|\s)UNSUPPORTED_CAPABILITY(\s|:|$)/.test(text)) return 'UNSUPPORTED_CAPABILITY';
  return null;
}

export async function invokeMakerMemoryRemote<T>(
  invoke: RemoteInvoke,
  deviceId: string,
  actionId: MakerMemoryRemoteActionId,
  input: Record<string, unknown>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [
      {
        client: REMOTE_CLIENT,
        collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
        actionId,
        input,
      },
    ]);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'NOT_FOUND' || code === 'UNSUPPORTED_CAPABILITY') {
      throw new UnsupportedRemoteMemoryError();
    }
    throw error;
  }
  const envelope = parseMakerMemoryRemoteEnvelope<T>(
    raw && typeof raw === 'object' ? (raw as { result?: unknown }).result : null,
  );
  if (!envelope) throw new Error('Invalid remote memory response');
  if (!envelope.ok) throw new RemoteMemoryDomainError(envelope.code, envelope.message);
  return envelope.value;
}
