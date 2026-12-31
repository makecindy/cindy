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
  it('formats restart-stable identity, location, and scope without st_dev', () => {
    const stat = { ino: 42n, birthtimeNs: 1767141234567890123n };
    expect(restartStableIdentity(stat)).toBe('42/1767141234567890123');
    expect(restartStableLocation('/tmp/demo', stat)).toEqual([
      '/tmp/demo',
      '42',
      '1767141234567890123',
    ]);
    expect(restartStableScope('/tmp/demo', stat)).toMatch(/^[0-9a-f]{64}$/);
    expect(restartStableScope('/tmp/demo', stat)).not.toBe(
      restartStableScope('/tmp/other', stat),
    );
  });

  it('matches persisted string identities across st_dev drift on macOS/Linux while keeping Windows and malformed inputs strict', () => {
    expect(
      samePersistedIdentity('100:42:999', '200:42:999', { expectedParts: 3, platform: 'darwin' }),
    ).toBe(true);
    expect(
      samePersistedIdentity('100:42:999', '200:42:999', { expectedParts: 3, platform: 'linux' }),
    ).toBe(true);
    expect(
      samePersistedIdentity('100:42:999', '200:42:999', { expectedParts: 3, platform: 'win32' }),
    ).toBe(false);
    expect(
      samePersistedIdentity('100:42:999', '100:42:999', { expectedParts: 3, platform: 'win32' }),
    ).toBe(true);
    expect(
      samePersistedIdentity('100:42:8:11:22', '200:42:8:11:22', {
        expectedParts: 5,
        platform: 'darwin',
      }),
    ).toBe(true);
    expect(
      samePersistedIdentity('100/42/999', '200/42/999', {
        separator: '/',
        expectedParts: 3,
        requirePositiveBirthtimeIndex: 2,
        platform: 'darwin',
      }),
    ).toBe(true);
    expect(
      samePersistedIdentity('100/42/0', '200/42/0', {
        separator: '/',
        expectedParts: 3,
        requirePositiveBirthtimeIndex: 2,
        platform: 'linux',
      }),
    ).toBe(false);
    expect(
      samePersistedIdentity('100/42/0', '100/42/0', {
        separator: '/',
        expectedParts: 3,
        requirePositiveBirthtimeIndex: 2,
        platform: 'linux',
      }),
    ).toBe(true);
    expect(samePersistedIdentity('100:42', '200:42', { platform: 'darwin' })).toBe(false);
    expect(
      samePersistedIdentity('100:0:999', '200:0:999', { expectedParts: 3, platform: 'darwin' }),
    ).toBe(false);
    expect(
      samePersistedIdentity('100:42:999', '200:42:998', { expectedParts: 3, platform: 'darwin' }),
    ).toBe(false);
    expect(
      samePersistedIdentity('100:42:999', 'bad:42:999', { expectedParts: 3, platform: 'darwin' }),
    ).toBe(false);
    expect(samePersistedIdentity('100:42:999', undefined, { platform: 'darwin' })).toBe(false);
  });

  it('matches stable or legacy digests on macOS/Linux and only legacy digests on Windows', () => {
    expect(samePersistedDigest('stable', 'legacy', 'stable', { platform: 'darwin' })).toBe(true);
    expect(samePersistedDigest('stable', 'legacy', 'legacy', { platform: 'darwin' })).toBe(true);
    expect(samePersistedDigest('stable', 'legacy', 'other', { platform: 'darwin' })).toBe(false);
    expect(samePersistedDigest('stable', 'legacy', 'stable', { platform: 'win32' })).toBe(false);
    expect(samePersistedDigest('stable', 'legacy', 'legacy', { platform: 'win32' })).toBe(true);
    expect(samePersistedDigest('stable', 'legacy', null, { platform: 'darwin' })).toBe(false);
  });

  it('detects volume roots fail-closed when path is root, crosses devices, or parent stat is missing', () => {
    expect(isVolumeRootDirectory('/', { dev: 10n }, { dev: 10n })).toBe(true);
    expect(isVolumeRootDirectory('/Volumes/DiskA', { dev: 20n }, { dev: 10n })).toBe(true);
    expect(isVolumeRootDirectory('/Volumes/DiskA/sub', { dev: 20n }, null)).toBe(true);
    expect(isVolumeRootDirectory('/Volumes/DiskA/sub', { dev: 20n }, { dev: 20n })).toBe(false);
  });

  it('enforces creation-time and volume-root guards for persisted directory authorizations', () => {
    const newRecord = { dev: '10', ino: '2', birthtimeNs: '5000' };
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 5000n, isVolumeRoot: true },
        newRecord,
        { platform: 'darwin' },
      ),
    ).toBe(true);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 6000n, isVolumeRoot: true },
        newRecord,
        { platform: 'darwin' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 10n, ino: 2n, birthtimeNs: 6000n, isVolumeRoot: true },
        newRecord,
        { platform: 'darwin' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 5000n, isVolumeRoot: false },
        newRecord,
        { platform: 'win32' },
      ),
    ).toBe(false);

    const legacyRecord = { dev: '10', ino: '2' };
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 5000n, isVolumeRoot: true },
        legacyRecord,
        { platform: 'darwin' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 5000n, isVolumeRoot: false },
        legacyRecord,
        { platform: 'darwin' },
      ),
    ).toBe(true);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 0n, isVolumeRoot: false },
        legacyRecord,
        { platform: 'linux' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 10n, ino: 2n, birthtimeNs: 0n, isVolumeRoot: false },
        { dev: '10', ino: '2', birthtimeNs: '0' },
        { platform: 'linux' },
      ),
    ).toBe(true);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 20n, ino: 2n, birthtimeNs: 5000n, isVolumeRoot: false },
        { dev: '10', ino: '2', birthtimeNs: '0' },
        { platform: 'linux' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 10n, ino: 2n, birthtimeNs: 5000n, isVolumeRoot: false },
        { dev: '10', ino: '2', birthtimeNs: 'invalid' },
        { platform: 'darwin' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 10n, ino: 0n, birthtimeNs: 5000n, isVolumeRoot: false },
        { dev: '10', ino: '0', birthtimeNs: '5000' },
        { platform: 'darwin' },
      ),
    ).toBe(false);
    expect(
      samePersistedDirectoryAuthorization(
        { dev: 10n, ino: -42n, birthtimeNs: 5000n, isVolumeRoot: false },
        { dev: '10', ino: '-42', birthtimeNs: '5000' },
        { platform: 'win32' },
      ),
    ).toBe(true);
  });
});
