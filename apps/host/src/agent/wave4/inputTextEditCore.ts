import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { stampMobileClientOrigin } from '../../../../desktop/src/main/maker-ipc/mobileClientPromptNote.js';
import { stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin } from '../../../../desktop/src/main/maker-ipc/queuedInputOrigin.js';
import { MAX_SESSION_REFERENCES, type AgentInputQueuedMessage, type AgentInputSessionRef } from '../../../../desktop/src/shared/agentInputQueue.js';

const MAX_ID = 512;

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID) throwIpcError('INVALID_PARAMS', field + ' required');
  return value;
}

export function readTextEditSessionRefs(value: unknown): AgentInputSessionRef[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SESSION_REFERENCES)
    throwIpcError('INVALID_PARAMS', `sessionRefs must contain at most ${MAX_SESSION_REFERENCES} items`);
  const seen = new Set<string>();
  for (const ref of value as AgentInputSessionRef[]) {
    if (!ref || typeof ref.sessionId !== 'string' || ref.sessionId.length === 0 || ref.sessionId.length > 256 ||
        (ref.deviceId !== undefined && (typeof ref.deviceId !== 'string' || ref.deviceId.length === 0 || ref.deviceId.length > 256)) ||
        (ref.messageClientId !== undefined && (typeof ref.messageClientId !== 'string' ||
          ref.messageClientId.length === 0 || ref.messageClientId.length > 256)))
      throwIpcError('INVALID_PARAMS', 'sessionRefs contains an invalid reference');
    const key = `${ref.deviceId ?? ''}\u0000${ref.sessionId}\u0000${ref.messageClientId ?? ''}`;
    if (seen.has(key)) throwIpcError('INVALID_PARAMS', 'sessionRefs contains duplicates');
    seen.add(key);
  }
  return value as AgentInputSessionRef[];
}

export function readInputTextEditCall(args: readonly unknown[]): unknown[] {
  if (typeof args[2] !== 'string') throwIpcError('INVALID_PARAMS', 'newText required');
  const refs = readTextEditSessionRefs(args[3]);
  return [id(args[0], 'sessionId'), id(args[1], 'clientId'), args[2], args[5] ?? undefined, undefined, refs];
}

export function stampLocalQueuedTextEdit(updated: AgentInputQueuedMessage): AgentInputQueuedMessage {
  return stampTrustedDeviceLinkQueuedOrigin(
    stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, false), false, true), false);
}
