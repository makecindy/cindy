import { describe, expect, it } from 'vitest';
import {
  isVolumeRootDirectory,
  restartStableIdentity,
  restartStableLocation,
  restartStableScope,
  samePersistedDigest,
  samePersistedDirectoryAuthorization,
  samePersistedIdentity,
} from '../restartStableIdentityCore.js';

describe('restartStableIdentityCore', () => {
  it('computes deterministic restart-stable identity, location, and scope without st_dev', () => {
    const stat = { ino: 42n, birthtimeNs: 1700000000123456789n };
    expect(restartStableIdentity(stat)).toBe('42/1700000000123456789');
    expect(restartStableLocation('/tmp/demo', stat)).toEqual(['/tmp/demo', '42', '1700000000123456789']);
    expect(restartStableScope('/tmp/demo', stat)).toMatch(/^[a-f0-9]{64}$/);
    expect(restartStableScope('/tmp/demo', stat)).toBe(restartStableScope('/tmp/demo', stat));
  });

  it('matches persisted string identities across st_dev drift on macOS/Linux while rejecting win32, 2-part strings, and zero birthtime', () => {
    expect(samePersistedIdentity('20/100/1700000000', '10/100/1700000000', {
      separator: '/',
      expectedParts: 3,
      requirePositiveBirthtimeIndex: 2,
      platform: 'darwin',
    })).toBe(true);
    expect(samePersistedIdentity('20/100/1700000000', '10/100/1700000000', {
      separator: '/',
      expectedParts: 3,
      requirePositiveBirthtimeIndex: 2,
      platform: 'linux',
    })).toBe(true);
    expect(samePersistedIdentity('20/100/1700000000', '10/100/1700000000', {
      separator: '/',
      expectedParts: 3,
      requirePositiveBirthtimeIndex: 2,
      platform: 'win32',
    })).toBe(false);
    expect(samePersistedIdentity('20/100/0', '10/100/0', {
      separator: '/',
      expectedParts: 3,
      requirePositiveBirthtimeIndex: 2,
      platform: 'linux',
    })).toBe(false);
    expect(samePersistedIdentity('20:100', '10:100', { platform: 'darwin' })).toBe(false);
    expect(samePersistedIdentity('20/100/1700000001', '10/100/1700000000', {
      separator: '/',
      expectedParts: 3,
      requirePositiveBirthtimeIndex: 2,
      platform: 'darwin',
    })).toBe(false);
  });

  it('matches persisted digests across platforms with legacy compatibility', () => {
    expect(samePersistedDigest('stable-a', 'legacy-a', 'stable-a', { platform: 'darwin' })).toBe(true);
    expect(samePersistedDigest('stable-a', 'legacy-a', 'legacy-a', { platform: 'linux' })).toBe(true);
    expect(samePersistedDigest('stable-a', 'legacy-a', 'other', { platform: 'darwin' })).toBe(false);
    expect(samePersistedDigest('stable-a', 'legacy-a', 'stable-a', { platform: 'win32' })).toBe(false);
    expect(samePersistedDigest('stable-a', 'legacy-a', 'legacy-a', { platform: 'win32' })).toBe(true);
  });

  it('detects volume root directories fail-closed', () => {
    expect(isVolumeRootDirectory('/', { dev: 1n }, { dev: 1n })).toBe(true);
    expect(isVolumeRootDirectory('/Volumes/Work', { dev: 20n }, null)).toBe(true);
    expect(isVolumeRootDirectory('/Volumes/Work', { dev: 20n }, { dev: 10n })).toBe(true);
    expect(isVolumeRootDirectory('/Volumes/Work/libs', { dev: 20n }, { dev: 20n })).toBe(false);
  });

  it('enforces directory authorization boundaries for volume roots, swapped drives, recreate, zero birthtime, and Windows', () => {
    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 2n, birthtimeNs: 1700000000n, isVolumeRoot: false },
      { dev: 10, ino: 2 },
      { platform: 'darwin' },
    )).toBe(true);
    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 2n, birthtimeNs: 1700000000n, isVolumeRoot: true },
      { dev: 10, ino: 2 },
      { platform: 'darwin' },
    )).toBe(false);

    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 2n, birthtimeNs: 1700000000n, isVolumeRoot: true },
      { dev: 10, ino: 2, birthtimeNs: '1700000000' },
      { platform: 'darwin' },
    )).toBe(true);
    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 2n, birthtimeNs: 1800000000n, isVolumeRoot: true },
      { dev: 10, ino: 2, birthtimeNs: '1700000000' },
      { platform: 'darwin' },
    )).toBe(false);
    expect(samePersistedDirectoryAuthorization(
      { dev: 10n, ino: 2n, birthtimeNs: 1800000000n, isVolumeRoot: true },
      { dev: 10, ino: 2, birthtimeNs: '1700000000' },
      { platform: 'darwin' },
    )).toBe(false);

    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 99n, birthtimeNs: 0n, isVolumeRoot: false },
      { dev: 10, ino: 99 },
      { platform: 'linux' },
    )).toBe(false);
    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 99n, birthtimeNs: 1700000000n, isVolumeRoot: false },
      { dev: 10, ino: 99, birthtimeNs: '0' },
      { platform: 'linux' },
    )).toBe(false);
    expect(samePersistedDirectoryAuthorization(
      { dev: 20n, ino: 99n, birthtimeNs: 1700000000n, isVolumeRoot: false },
      { dev: 10, ino: 99, birthtimeNs: '1700000000' },
      { platform: 'win32' },
    )).toBe(false);
  });
});
