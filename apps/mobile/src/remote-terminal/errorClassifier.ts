import { DeviceLinkError, remoteTerminalErrorCode } from '@cindy/device-link';

export type RemoteTerminalErrorKind =
  | 'upgrade-required'
  | 'disabled'
  | 'remote-control-disabled'
  | 'revoked'
  | 'limit'
  | 'offline'
  | 'generic';

export function classifyRemoteTerminalError(err: unknown): RemoteTerminalErrorKind {
  const dlCode = err instanceof DeviceLinkError ? err.code : undefined;
  const message = err instanceof Error ? err.message : String(err ?? '');

  if (dlCode === 'CHANNEL_NOT_ALLOWED' || /\bCHANNEL_NOT_ALLOWED\b/.test(message)) {
    return 'upgrade-required';
  }
  if (dlCode === 'REMOTE_DISABLED' || /\bREMOTE_DISABLED\b/.test(message)) {
    return 'remote-control-disabled';
  }
  if (dlCode === 'ACCESS_REVOKED' || /\bACCESS_REVOKED\b/.test(message)) {
    return 'revoked';
  }
  if (
    dlCode === 'DEVICE_OFFLINE' ||
    dlCode === 'NOT_CONNECTED' ||
    dlCode === 'LINK_NOT_OPEN' ||
    dlCode === 'INVOKE_TIMEOUT' ||
    dlCode === 'PEER_RESET' ||
    /\b(?:SYNC_TIMEOUT|DEVICE_LINK_TIMEOUT)\b/.test(message)
  ) {
    return 'offline';
  }

  const termCode = remoteTerminalErrorCode(message);
  if (termCode === 'REMOTE_TERMINAL_DISABLED') return 'disabled';
  if (termCode === 'REMOTE_TERMINAL_LIMIT') return 'limit';

  return 'generic';
}
