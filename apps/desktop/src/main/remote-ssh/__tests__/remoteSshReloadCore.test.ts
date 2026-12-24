import { describe, expect, it } from 'vitest';
import type { HostConfig, ProxyJumpHop } from '@cindy/maker-remote-ssh';

import { remoteConnectionFieldsChanged } from '../remoteSshReloadCore.js';

function host(proxyJump?: ProxyJumpHop[]): HostConfig {
  return {
    id: 'target',
    hostname: '203.0.113.10',
    port: 22,
    user: 'deploy',
    authMethod: 'agent',
    source: 'ssh-config',
    managedByCindy: false,
    ...(proxyJump ? { proxyJump } : {}),
  };
}

function hop(overrides: Partial<ProxyJumpHop> = {}): ProxyJumpHop {
  return {
    id: 'bastion',
    hostname: '192.0.2.2',
    port: 22,
    user: 'jump',
    authMethod: 'agent',
    ...overrides,
  };
}

describe('remoteConnectionFieldsChanged with ProxyJump', () => {
  it('treats an unchanged ProxyJump chain as unchanged', () => {
    expect(remoteConnectionFieldsChanged(host([hop()]), host([hop()]))).toBe(false);
  });

  const changedHopCases: Array<[string, Partial<ProxyJumpHop>]> = [
    ['hostname', { hostname: '192.0.2.3' }],
    ['port', { port: 2222 }],
    ['user', { user: 'other' }],
    ['hostKeyAlias', { hostKeyAlias: 'jump-pin' }],
    ['strictHostKeyChecking', { strictHostKeyChecking: true }],
    ['auth', { authMethod: 'key', identityFile: '/tmp/jump.key' }],
    ['unsupportedReason', {
      sshAuthentication: {
        identitiesOnly: false,
        configuredIdentityFiles: [],
        identityFileDirectiveSeen: false,
        identityFileNoneSeen: false,
        unsupportedReason: 'ProxyJump hop unsupported',
      },
    }],
  ];
  it.each(changedHopCases)('detects a changed ProxyJump hop %s', (_label, overrides) => {
    expect(remoteConnectionFieldsChanged(host([hop()]), host([hop(overrides)]))).toBe(true);
  });

  it('detects added, removed, and reordered hops', () => {
    const a = hop({ id: 'a' });
    const b = hop({ id: 'b' });
    expect(remoteConnectionFieldsChanged(host([a]), host([a, b]))).toBe(true);
    expect(remoteConnectionFieldsChanged(host([a, b]), host([a]))).toBe(true);
    expect(remoteConnectionFieldsChanged(host([a, b]), host([b, a]))).toBe(true);
  });
});
