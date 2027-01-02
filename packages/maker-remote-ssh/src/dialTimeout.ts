export const SSH_CONNECT_TIMEOUT_CODE = 'SSH_CONNECT_TIMEOUT';
export const SSH_HANDSHAKE_TIMEOUT_CODE = 'SSH_HANDSHAKE_TIMEOUT';
export const SSH_AUTH_TIMEOUT_CODE = 'SSH_AUTH_TIMEOUT';

export type SshDialTimeoutCode =
  | typeof SSH_CONNECT_TIMEOUT_CODE
  | typeof SSH_HANDSHAKE_TIMEOUT_CODE
  | typeof SSH_AUTH_TIMEOUT_CODE;

type SshDialTimeoutError = Error & { code: SshDialTimeoutCode };

function timeoutError(code: SshDialTimeoutCode, message: string, cause: unknown): SshDialTimeoutError {
  const error = new Error(message) as SshDialTimeoutError;
  error.code = code;
  error.cause = cause;
  return error;
}

export function dialTimeoutError(input: {
  cause: unknown;
  tcpConnected: boolean;
  handshakeCompleted: boolean;
  host: string;
  port: number;
}): SshDialTimeoutError | null {
  const level = (input.cause as { level?: unknown } | null | undefined)?.level;
  if (level !== 'client-timeout') return null;
  const target = `${input.host}:${input.port}`;
  if (!input.tcpConnected) {
    return timeoutError(
      SSH_CONNECT_TIMEOUT_CODE,
      `SSH connection to ${target} timed out before the TCP connection was established`,
      input.cause,
    );
  }
  if (!input.handshakeCompleted) {
    return timeoutError(
      SSH_HANDSHAKE_TIMEOUT_CODE,
      `SSH handshake with ${target} timed out after the TCP connection opened`,
      input.cause,
    );
  }
  return timeoutError(
    SSH_AUTH_TIMEOUT_CODE,
    `SSH authentication with ${target} timed out after the handshake completed`,
    input.cause,
  );
}
