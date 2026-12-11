export const SSH_CONNECT_TIMEOUT_CODE = 'SSH_CONNECT_TIMEOUT';
export const SSH_HANDSHAKE_TIMEOUT_CODE = 'SSH_HANDSHAKE_TIMEOUT';

export type SshDialTimeoutCode =
  | typeof SSH_CONNECT_TIMEOUT_CODE
  | typeof SSH_HANDSHAKE_TIMEOUT_CODE;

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
  host: string;
  port: number;
}): SshDialTimeoutError | null {
  const level = (input.cause as { level?: unknown } | null | undefined)?.level;
  if (level !== 'client-timeout') return null;
  const target = `${input.host}:${input.port}`;
  if (!input.tcpConnected) {
    return timeoutError(
      SSH_CONNECT_TIMEOUT_CODE,
      `SSH connection to ${target} timed out before the TCP connection was established. `
      + 'The host may be down, the port may be filtered by a firewall or security group, '
      + 'or this computer\'s address may be temporarily banned by the server.',
      input.cause,
    );
  }
  return timeoutError(
    SSH_HANDSHAKE_TIMEOUT_CODE,
    `SSH handshake with ${target} timed out after the TCP connection opened: the server accepted `
    + 'the connection but did not complete the SSH handshake (no version line, or a stalled key exchange). '
    + 'Check that the SSH service is listening on this port and is not overloaded.',
    input.cause,
  );
}
