type SshTarget = { host: string; port: number };

export type SshWindowRequest = SshTarget & (
  | { method: 'ssh.hostKey'; previous: string | null; fingerprint: string }
  | { method: 'ssh.passphrase' }
);

export function isSshWindowRequest(value: unknown): value is SshWindowRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Record<string, unknown>;
  if (typeof request.host !== 'string' || !/^[^\s\p{C}]{1,255}$/u.test(request.host)
      || typeof request.port !== 'number' || !Number.isInteger(request.port)
      || request.port < 1 || request.port > 65535) return false;
  if (request.method === 'ssh.passphrase') return true;
  const fingerprint = (candidate: unknown) => typeof candidate === 'string' && /^SHA256:[a-zA-Z0-9+/]{43}$/.test(candidate);
  return request.method === 'ssh.hostKey' && fingerprint(request.fingerprint)
    && (request.previous === null || fingerprint(request.previous));
}

/** An opt-in platform operation. Older window executors cannot answer it. */
export interface SshWindowConfirmation {
  method: 'ssh.window-confirmation';
  nonce: string;
  ownerId: string;
  registrationId: string;
  request: SshWindowRequest;
}

export function isSshWindowConfirmation(value: unknown): value is SshWindowConfirmation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<SshWindowConfirmation>;
  return item.method === 'ssh.window-confirmation'
    && typeof item.nonce === 'string' && /^[0-9a-f-]{36}$/.test(item.nonce)
    && typeof item.ownerId === 'string' && typeof item.registrationId === 'string'
    && isSshWindowRequest(item.request);
}
