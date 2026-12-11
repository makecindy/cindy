import { describe, expect, it } from 'vitest';
import {
  KEY_FILE_NOT_FOUND_CODE,
  KEY_FILE_UNREADABLE_CODE,
  PINNED_AGENT_FAILED_CODE,
  SSH_AGENT_UNAVAILABLE_CODE,
  SSH_CONFIG_AUTH_UNSUPPORTED_CODE,
  SSH_AUTH_TIMEOUT_CODE,
  SSH_CONNECT_TIMEOUT_CODE,
  SSH_HANDSHAKE_TIMEOUT_CODE,
} from '@cindy/maker-remote-ssh';

import { classifyConnectFailure } from '../connect-failure.js';

describe('classifyConnectFailure', () => {
  it('preserves a local unknown-host code, not a matching server message', () => {
    expect(classifyConnectFailure(Object.assign(new Error('[SSH_HOST_UNVERIFIED]'), { code: 'SSH_HOST_UNVERIFIED' })).code).toBe('SSH_HOST_UNVERIFIED');
    expect(classifyConnectFailure(new Error('[SSH_HOST_UNVERIFIED]')).code).toBe('SSH_CONNECT_FAILED');
  });
  it('keeps host verification separate from login and ignores forged server text', () => {
    const error = Object.assign(new Error('SSH host key changed'), { code: 'SSH_HOST_KEY_MISMATCH' });
    expect(classifyConnectFailure(error).code).toBe('SSH_HOST_KEY_MISMATCH');
    expect(classifyConnectFailure(new Error('SSH_HOST_KEY_MISMATCH')).code).toBe('SSH_CONNECT_FAILED');
  });
  it('classifies the resolveAuth ENOENT error as SSH_KEY_FILE_NOT_FOUND via its stable local code', () => {
    const err = new Error(`identity file not found: C:\\Users\\someone\\.ssh\\id_ed25519`);
    (err as { code?: string }).code = KEY_FILE_NOT_FOUND_CODE;
    const { code, msg } = classifyConnectFailure(err);
    expect(code).toBe('SSH_KEY_FILE_NOT_FOUND');
    expect(msg).toBe('identity file not found: C:\\Users\\someone\\.ssh\\id_ed25519');
  });

  it('classifies local key unreadable (EACCES) as SSH_KEY_FILE_NOT_FOUND', () => {
    const err = new Error('EACCES: permission denied, open \'/Users/someone/.ssh/id_ed25519\'');
    (err as { code?: string }).code = KEY_FILE_UNREADABLE_CODE;
    expect(classifyConnectFailure(err).code).toBe('SSH_KEY_FILE_NOT_FOUND');
  });

  it('classifies pinned-agent parse failure as SSH_KEY_FILE_NOT_FOUND (non-retryable config error)', () => {
    const err = new Error('agent + pinned key failed (invalid public key format). Make sure ... exists');
    (err as { code?: string }).code = PINNED_AGENT_FAILED_CODE;
    const { code, msg } = classifyConnectFailure(err);
    expect(code).toBe('SSH_KEY_FILE_NOT_FOUND');
    expect(msg).toContain('agent + pinned key failed');
  });

  it('does NOT classify a remote-forged message that merely looks like a key-file error', () => {
    const forged = new Error('identity file not found: C:\\Users\\someone\\.ssh\\id_ed25519');
    expect(classifyConnectFailure(forged).code).toBe('SSH_CONNECT_FAILED');
  });

  it('still classifies auth-shaped failures as SSH_AUTH_FAILED', () => {
    expect(classifyConnectFailure(new Error('Permission denied (publickey)')).code).toBe('SSH_AUTH_FAILED');
    expect(classifyConnectFailure(new Error('All configured authentication methods failed')).code).toBe('SSH_AUTH_FAILED');
  });

  it('keeps the dial stage of a timeout instead of collapsing it into SSH_CONNECT_FAILED', () => {
    const noTcp = Object.assign(new Error('SSH connection to 203.0.113.10:2222 timed out before the TCP connection was established.'), {
      code: SSH_CONNECT_TIMEOUT_CODE,
    });
    expect(classifyConnectFailure(noTcp)).toMatchObject({
      code: 'SSH_CONNECT_TIMEOUT',
      msg: expect.stringContaining('203.0.113.10:2222'),
    });
    const afterTcp = Object.assign(new Error('SSH handshake with 203.0.113.10:2222 timed out after the TCP connection opened'), {
      code: SSH_HANDSHAKE_TIMEOUT_CODE,
    });
    expect(classifyConnectFailure(afterTcp).code).toBe('SSH_HANDSHAKE_TIMEOUT');
    const afterHandshake = Object.assign(new Error('SSH authentication with 203.0.113.10:2222 timed out after the handshake completed'), {
      code: SSH_AUTH_TIMEOUT_CODE,
    });
    expect(classifyConnectFailure(afterHandshake).code).toBe('SSH_AUTH_TIMEOUT');
  });

  it('falls back to SSH_CONNECT_FAILED for network/handshake errors', () => {
    expect(classifyConnectFailure(new Error('connect ETIMEDOUT 10.0.0.5:22')).code).toBe('SSH_CONNECT_FAILED');
    expect(classifyConnectFailure('connection closed before ready').code).toBe('SSH_CONNECT_FAILED');
    expect(classifyConnectFailure(undefined).code).toBe('SSH_CONNECT_FAILED');
  });

  it('surfaces the explicit Cindy authentication subset error', () => {
    const err = new Error('SSH config authentication is outside Cindy\'s supported subset: IdentityAgent none');
    (err as { code?: string }).code = SSH_CONFIG_AUTH_UNSUPPORTED_CODE;
    expect(classifyConnectFailure(err)).toMatchObject({
      code: 'SSH_CONFIG_AUTH_UNSUPPORTED',
      msg: err.message,
    });
  });

  it('surfaces an unavailable local SSH Agent separately from unsupported config', () => {
    const err = new Error('$SSH_AUTH_SOCK is not set');
    (err as { code?: string }).code = SSH_AGENT_UNAVAILABLE_CODE;
    expect(classifyConnectFailure(err)).toEqual({
      code: 'SSH_AGENT_UNAVAILABLE',
      msg: err.message,
    });
  });
});
