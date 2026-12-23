import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { stampMobileClientOrigin } from '../../../../desktop/src/main/maker-ipc/mobileClientPromptNote.js';
import { stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin } from '../../../../desktop/src/main/maker-ipc/queuedInputOrigin.js';
import { MAX_SESSION_REFERENCES, type AgentInputQueuedMessage, type AgentInputSessionRef } from '../../../../desktop/src/shared/agentInputQueue.js';

export const INPUT_TEXT_EDIT_CHANNEL = 'maker:input:update-text';

const MAX_ID = 512;
const MAX_REF_FIELD = 256;

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID) throwIpcError('INVALID_PARAMS', field + ' required');
  return value;
}

function optionalField(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= MAX_REF_FIELD);
}

export function readTextEditSessionRefs(value: unknown): AgentInputSessionRef[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_SESSION_REFERENCES)
    throwIpcError('INVALID_PARAMS', `sessionRefs must contain at most ${MAX_SESSION_REFERENCES} items`);
  const seen = new Set<string>();
  for (const ref of value as Partial<AgentInputSessionRef>[]) {
    if (!ref || typeof ref.sessionId !== 'string' || !ref.sessionId || ref.sessionId.length > MAX_REF_FIELD
      || !optionalField(ref.deviceId) || !optionalField(ref.messageClientId))
      throwIpcError('INVALID_PARAMS', 'sessionRefs contains an invalid reference');
    const key = `${ref.deviceId ?? ''}\u0000${ref.sessionId}\u0000${ref.messageClientId ?? ''}`;
    if (seen.has(key)) throwIpcError('INVALID_PARAMS', 'sessionRefs contains duplicates');
    seen.add(key);
  }
  return value as AgentInputSessionRef[];
}

export function readInputTextEditCall(args: readonly unknown[]): unknown[] {
  const session = id(args[0], 'sessionId');
  const client = id(args[1], 'clientId');
  if (typeof args[2] !== 'string') throwIpcError('INVALID_PARAMS', 'newText required');
  const refs = readTextEditSessionRefs(args[3]);
  return [session, client, args[2], args[5] ?? undefined, undefined, refs];
}

export function stampLocalQueuedTextEdit(updated: AgentInputQueuedMessage): AgentInputQueuedMessage {
  return stampTrustedDeviceLinkQueuedOrigin(
    stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(updated, false), false,
      { preserveSemanticOrigin: true, rendererInput: true }),
    false,
  );
}
