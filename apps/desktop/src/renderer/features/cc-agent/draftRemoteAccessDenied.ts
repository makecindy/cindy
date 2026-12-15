import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { getSessionCreateErrorSource } from '@/lib/sessionService';
import { extractIpcError } from '@/utils/ipcError';

const REMOTE_REFUSAL_PREFIX = /^(?:Error invoking remote method '[^'\r\n]+': Error: )?\[(DEVICE_LINK_REMOTE_DISABLED|DEVICE_LINK_NOT_CONNECTED|REMOTE_AGENT_ACCESS_DENIED)\]\s*/;

export function isDraftRemoteAccessDenied(error: unknown): boolean {
  const source = getSessionCreateErrorSource(error);
  if (!(source instanceof Error)) return false;
  const prefix = REMOTE_REFUSAL_PREFIX.exec(source.message);
  const structuredCode = 'code' in source && typeof source.code === 'string' ? source.code : undefined;
  const code = structuredCode ?? prefix?.[1];
  if (code === 'REMOTE_AGENT_ACCESS_DENIED') {
    return structuredCode === code || parseAgentErrorCode(source.message)?.code === code;
  }
  if (code !== 'DEVICE_LINK_REMOTE_DISABLED' && code !== 'DEVICE_LINK_NOT_CONNECTED') return false;

  const ipcError = extractIpcError(source);
  if (ipcError?.code !== code) return false;
  if (code === 'DEVICE_LINK_REMOTE_DISABLED') return true;
  const detail = prefix?.[1] === code ? source.message.slice(prefix[0].length) : ipcError.message;
  return detail === 'relay rejected reliable link (REMOTE_DISABLED)';
}
