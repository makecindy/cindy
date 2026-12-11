export type SshTimeoutToastKey =
  | 'settings.remote.toast.connectTimeout'
  | 'settings.remote.toast.handshakeTimeout';

export function sshTimeoutToastKey(code: string | null | undefined): SshTimeoutToastKey | null {
  if (code === 'SSH_CONNECT_TIMEOUT') return 'settings.remote.toast.connectTimeout';
  if (code === 'SSH_HANDSHAKE_TIMEOUT') return 'settings.remote.toast.handshakeTimeout';
  return null;
}

const TARGET_PATTERN = /(\S+:\d+)(?=[\s.,;:]|$)/;

export function sshTimeoutTarget(message: string): string {
  return TARGET_PATTERN.exec(message)?.[1] ?? '';
}
