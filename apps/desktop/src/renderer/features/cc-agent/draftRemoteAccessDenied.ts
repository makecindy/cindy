import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import { extractIpcError } from '@/utils/ipcError';

export function isDraftRemoteAccessDenied(error: unknown): boolean {
  const ipcError = extractIpcError(error);
  if (ipcError?.code === 'DEVICE_LINK_REMOTE_DISABLED') return true;
  if (ipcError?.code === 'DEVICE_LINK_NOT_CONNECTED') {
    const detail = ipcError.message.replace(/^(?:Error invoking remote method '[^']+': Error: )?\[DEVICE_LINK_NOT_CONNECTED\]\s*/, '');
    return detail === 'relay rejected reliable link (REMOTE_DISABLED)';
  }
  return !ipcError && error instanceof Error
    && parseAgentErrorCode(error.message)?.code === 'REMOTE_AGENT_ACCESS_DENIED';
}
