import {
  isAuthFailure,
  KEY_FILE_NOT_FOUND_CODE,
  KEY_FILE_UNREADABLE_CODE,
  PINNED_AGENT_FAILED_CODE,
  SSH_AGENT_UNAVAILABLE_CODE,
  SSH_CONFIG_AUTH_UNSUPPORTED_CODE,
  SSH_AUTH_TIMEOUT_CODE,
  SSH_CONNECT_TIMEOUT_CODE,
  SSH_HANDSHAKE_TIMEOUT_CODE,
} from '@cindy/maker-remote-ssh';

export type ConnectFailureClass =
  | 'SSH_HOST_UNVERIFIED'
  | 'SSH_HOST_KEY_MISMATCH'
  | 'SSH_AUTH_FAILED'
  | 'SSH_KEY_FILE_NOT_FOUND'
  | 'SSH_AGENT_UNAVAILABLE'
  | 'SSH_CONFIG_AUTH_UNSUPPORTED'
  | 'SSH_CONNECT_TIMEOUT'
  | 'SSH_HANDSHAKE_TIMEOUT'
  | 'SSH_AUTH_TIMEOUT'
  | 'SSH_CONNECT_FAILED';

export function classifyConnectFailure(err: unknown): { code: ConnectFailureClass; msg: string } {
  const msg = String((err as Error)?.message ?? err);
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'SSH_HOST_UNVERIFIED' || code === 'SSH_HOST_KEY_MISMATCH') return { code, msg };
  if (code === SSH_CONFIG_AUTH_UNSUPPORTED_CODE) {
    return { code: 'SSH_CONFIG_AUTH_UNSUPPORTED', msg };
  }
  if (code === SSH_AGENT_UNAVAILABLE_CODE) {
    return { code: 'SSH_AGENT_UNAVAILABLE', msg };
  }
  if (code === SSH_CONNECT_TIMEOUT_CODE) return { code: 'SSH_CONNECT_TIMEOUT', msg };
  if (code === SSH_HANDSHAKE_TIMEOUT_CODE) return { code: 'SSH_HANDSHAKE_TIMEOUT', msg };
  if (code === SSH_AUTH_TIMEOUT_CODE) return { code: 'SSH_AUTH_TIMEOUT', msg };
  if (
    code === KEY_FILE_NOT_FOUND_CODE
    || code === KEY_FILE_UNREADABLE_CODE
    || code === PINNED_AGENT_FAILED_CODE
  ) {
    return { code: 'SSH_KEY_FILE_NOT_FOUND', msg };
  }
  if (isAuthFailure(msg)) return { code: 'SSH_AUTH_FAILED', msg };
  return { code: 'SSH_CONNECT_FAILED', msg };
}
