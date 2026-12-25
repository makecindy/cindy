import { describe, expect, it } from 'vitest';

import { hostKey } from '../index.js';

describe('hostKey', () => {
  it('returns "local" for undefined remoteHostId', () => {
    expect(hostKey(undefined)).toBe('local');
  });

  it('returns "local" for null remoteHostId', () => {
    expect(hostKey(null)).toBe('local');
  });

  it('returns "local" for empty string remoteHostId', () => {
    expect(hostKey('')).toBe('local');
  });

  it('returns "remote:<id>" for a non-empty remoteHostId', () => {
    expect(hostKey('builder09')).toBe('remote:builder09');
  });

  it('preserves arbitrary id contents (no escaping, no truncation)', () => {
    expect(hostKey('my host with spaces')).toBe('remote:my host with spaces');
    expect(hostKey('host.with.dots:2222')).toBe('remote:host.with.dots:2222');
  });

  it('produces distinct keys for distinct remoteHostIds', () => {
    expect(hostKey('a')).not.toBe(hostKey('b'));
  });

  it('local key never collides with any remote key, even one literally named "local"', () => {
    expect(hostKey('local')).toBe('remote:local');
    expect(hostKey('local')).not.toBe(hostKey(undefined));
  });

  it('returns the same key for repeated calls with the same id', () => {
    expect(hostKey('builder09')).toBe(hostKey('builder09'));
  });
});
