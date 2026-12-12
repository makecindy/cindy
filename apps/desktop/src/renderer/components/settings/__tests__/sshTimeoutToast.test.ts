import { describe, expect, it } from 'vitest';

import { sshTimeoutTarget, sshTimeoutToastKey } from '../sshTimeoutToast';

describe('sshTimeoutToastKey', () => {
  it('routes each dial timeout stage to its own copy', () => {
    expect(sshTimeoutToastKey('SSH_CONNECT_TIMEOUT')).toBe('settings.remote.toast.connectTimeout');
    expect(sshTimeoutToastKey('SSH_HANDSHAKE_TIMEOUT')).toBe('settings.remote.toast.handshakeTimeout');
    expect(sshTimeoutToastKey('SSH_AUTH_TIMEOUT')).toBe('settings.remote.toast.authTimeout');
  });

  it('leaves unrelated failures on the existing copy', () => {
    expect(sshTimeoutToastKey('SSH_CONNECT_FAILED')).toBeNull();
    expect(sshTimeoutToastKey('SSH_AUTH_FAILED')).toBeNull();
    expect(sshTimeoutToastKey(null)).toBeNull();
    expect(sshTimeoutToastKey(undefined)).toBeNull();
  });
});

describe('sshTimeoutTarget', () => {
  it('reads the host and port out of both timeout messages', () => {
    expect(sshTimeoutTarget(
      'SSH connection to 203.0.113.10:2222 timed out before the TCP connection was established',
    )).toBe('203.0.113.10:2222');
    expect(sshTimeoutTarget(
      'SSH handshake with example.internal:22 timed out after the TCP connection opened',
    )).toBe('example.internal:22');
    expect(sshTimeoutTarget(
      'SSH authentication with example.internal:22 timed out after the handshake completed',
    )).toBe('example.internal:22');
  });

  it('handles bracketed IPv6 targets and trailing punctuation', () => {
    expect(sshTimeoutTarget(
      'SSH handshake with [fd00::42]:2222 timed out after the TCP connection opened.',
    )).toBe('[fd00::42]:2222');
  });

  it('falls back to an empty target when the message carries none', () => {
    expect(sshTimeoutTarget('connection closed before ready')).toBe('');
  });
});
