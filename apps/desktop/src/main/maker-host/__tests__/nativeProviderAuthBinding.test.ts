import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory.js';

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-provider-auth-binding-test-'));
const session = { dataOwnerId: 'owner-a' as string | null, boundaryPending: false };

vi.mock('../../userDataPath.js', () => ({ userDataPath: (...parts: string[]) => path.join(userDataDir, ...parts) }));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => session.dataOwnerId,
  isOwnerBoundaryPending: () => session.boundaryPending,
}));

import {
  bindNativeProviderAuth,
  claimDetectedNativeProviderAuth,
  claimLocalNativeProviderAuthWithoutTransfer,
  getNativeProviderAuthSource,
  inspectLocalNativeProviderAuthTransfer,
  isNativeProviderAuthBound,
  isNativeProviderAuthBoundToSharedSystemCredential,
  isNativeProviderAuthRevoked,
  isNativeProviderCredentialRejected,
  isNativeProviderAuthSelfAuthorized,
  isNativeProviderAuthSharedSystemCredential,
  markNativeProviderAuthSharedSystemCredential,
  migrateLocalNativeProviderAuthBindings,
  migrateLegacyNativeProviderAuthBindings,
  readNativeProviderCredentialProvenance,
  readLegacyNativeProviderAuthOwner,
  recoverPendingLegacyNativeProviderAuthOwner,
  reserveCommittedLegacyNativeProviderAuthOwner,
  reserveLegacyNativeProviderAuthOwner,
  reserveLegacyNativeProviderAuthOwnerDetailed,
  releaseLegacyNativeProviderAuthOwner,
  restoreNativeProviderAuthForRecovery,
  unbindNativeProviderAuth,
} from '../nativeProviderAuthBinding.js';

const bindingFile = path.join(userDataDir, 'native-provider-auth.json');
const bindingLockDb = `${bindingFile}.mutation-lock.db`;

afterEach(() => {
  vi.restoreAllMocks();
  session.dataOwnerId = 'owner-a';
  session.boundaryPending = false;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

describe('native provider auth legacy binding', () => {
  it('rejects a shared binding read that crosses an owner change', async () => {
    bindNativeProviderAuth('openai', { sharedSystem: true });
    await expect(isNativeProviderAuthBoundToSharedSystemCredential('openai')).resolves.toBe(true);

    const read = isNativeProviderAuthBoundToSharedSystemCredential('openai');
    session.dataOwnerId = 'owner-b';
    await expect(read).resolves.toBe(false);
  });

  it('rejects revoked or unavailable shared authorization', async () => {
    bindNativeProviderAuth('openai', { sharedSystem: true });
    fs.renameSync(bindingFile, `${bindingFile}.bak`);
    await expect(isNativeProviderAuthBoundToSharedSystemCredential('openai')).resolves.toBe(false);
    expect(fs.existsSync(bindingFile)).toBe(false);

    fs.renameSync(`${bindingFile}.bak`, bindingFile);
    unbindNativeProviderAuth('openai', { revoked: true });
    await expect(isNativeProviderAuthBoundToSharedSystemCredential('openai')).resolves.toBe(false);
  });

  it('persists only the rejected digest and retains it across disconnect and unrelated binding writes', async () => {
    const digest = 'a'.repeat(64);
    bindNativeProviderAuth('anthropic', { sharedSystem: true });
    unbindNativeProviderAuth('anthropic', { revoked: true, rejectedCredentialDigest: digest });
    unbindNativeProviderAuth('anthropic', { revoked: true });
    bindNativeProviderAuth('openai');
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8')).rejectedCredentialDigests).toEqual({ anthropic: digest });
    vi.resetModules();
    const restarted = await import('../nativeProviderAuthBinding.js');
    expect(restarted.isNativeProviderCredentialRejected('anthropic', digest)).toBe(true);
    expect(restarted.isNativeProviderCredentialRejected('anthropic', 'b'.repeat(64))).toBe(false);
    expect(restarted.isNativeProviderAuthBound('openai')).toBe(true);
  });

  it('does not interpret malformed rejection metadata as permission to reconnect', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ rejectedCredentialDigests: { anthropic: 42 } }));
    expect(isNativeProviderCredentialRejected('anthropic', 'a'.repeat(64))).toBe(true);
  });
  it.each([false, true])('repairs damaged digest metadata explicitly while preserving other bindings (bad revoked: %s)', (badRevoked) => {
    fs.mkdirSync(userDataDir, { recursive: true });
    const digest = 'c'.repeat(64);
    fs.writeFileSync(bindingFile, JSON.stringify({
      anthropic: 'owner-a', openai: 'owner-b',
      sharedSystemCredential: { openai: 'owner-b' },
      revoked: badRevoked ? 42 : { openai: 'owner-b' },
      rejectedCredentialDigests: { anthropic: digest, openai: 42 },
    }));
    const before = fs.readFileSync(bindingFile, 'utf8');
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(isNativeProviderCredentialRejected('anthropic', 'd'.repeat(64))).toBe(true);
    expect(isNativeProviderCredentialRejected('anthropic', digest, { explicitReconnect: true })).toBe(true);
    expect(isNativeProviderCredentialRejected('anthropic', 'd'.repeat(64), { explicitReconnect: true })).toBe(false);
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe(before);
    bindNativeProviderAuth('anthropic', { sharedSystem: true });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      anthropic: 'owner-a', openai: 'owner-b',
      sharedSystemCredential: { openai: 'owner-b', anthropic: 'owner-a' },
      rejectedCredentialDigests: { anthropic: digest },
    });
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(isNativeProviderAuthRevoked('openai')).toBe(true);
    expect(isNativeProviderCredentialRejected('anthropic', digest)).toBe(true);
  });
  it('allows explicit recovery of unreadable binding state without enabling unrelated inheritance', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, '{broken');
    expect(isNativeProviderCredentialRejected('anthropic', 'e'.repeat(64))).toBe(true);
    expect(isNativeProviderCredentialRejected('anthropic', 'e'.repeat(64), { explicitReconnect: true })).toBe(false);
    bindNativeProviderAuth('anthropic', { sharedSystem: true });
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(isNativeProviderAuthRevoked('openai')).toBe(true);
  });
  it('claims available legacy credentials for the first owner only', () => {
    migrateLegacyNativeProviderAuthBindings('owner-a', {
      anthropic: true,
      openai: false,
    });

    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    session.dataOwnerId = 'owner-b';
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      anthropic: 'owner-a',
      legacyClaimOwner: 'owner-a',
      sources: { anthropic: 'native-harness-inherited' },
    });
  });

  it('migrates an old Cindy xAI token as explicit provider OAuth, never CLI inheritance', () => {
    migrateLegacyNativeProviderAuthBindings('owner-a', { xai: true });
    expect(getNativeProviderAuthSource('xai')).toBe('explicit-provider-oauth');
    expect(isNativeProviderAuthSelfAuthorized('xai')).toBe(true);

    unbindNativeProviderAuth('xai');
    session.dataOwnerId = 'owner-b';
    migrateLegacyNativeProviderAuthBindings('owner-b', { xai: true });

    expect(isNativeProviderAuthBound('xai')).toBe(false);
  });

  it('lets the reserved owner finish legacy migration after credentials become available', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');

    migrateLegacyNativeProviderAuthBindings('owner-a', { xai: true });

    expect(isNativeProviderAuthBound('xai')).toBe(true);
    expect(getNativeProviderAuthSource('xai')).toBe('explicit-provider-oauth');
    expect(isNativeProviderAuthSelfAuthorized('xai')).toBe(true);
  });

  it('does not rewrite an unchanged legacy binding for the reserved owner', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    const renameSpy = vi.spyOn(fs, 'renameSync');
    fs.rmSync(bindingLockDb, { force: true });

    migrateLegacyNativeProviderAuthBindings('owner-a', {});

    expect(renameSpy).not.toHaveBeenCalledWith(expect.any(String), bindingFile);
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it('treats a malformed provider owner slot as occupied during repeatable migration', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ legacyClaimOwner: 'owner-a', openai: '' }),
    );

    migrateLegacyNativeProviderAuthBindings('owner-a', { openai: true });

    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toEqual({
      legacyClaimOwner: 'owner-a',
      openai: '',
    });
  });

  it('does not acquire the mutation lock for a known no-op claim', () => {
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    fs.rmSync(bindingLockDb, { force: true });
    const hasCredential = vi.fn(() => true);

    expect(claimDetectedNativeProviderAuth('openai', hasCredential)).toBe(false);

    expect(hasCredential).not.toHaveBeenCalled();
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });
});

describe('local → cloud native provider binding migration', () => {
  it('flushes the binding file and parent directory before reporting a reservation', () => {
    const openSpy = vi.spyOn(fs, 'openSync');
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync');

    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');

    expect(openSpy).toHaveBeenCalledWith(bindingFile, 'r+');
    if (process.platform !== 'win32') {
      expect(openSpy).toHaveBeenCalledWith(userDataDir, 'r');
    }
    expect(fsyncSpy).toHaveBeenCalled();
  });

  it('keeps directory durability bound to the real host when link tests spoof the platform', () => {
    const hostPlatform = process.platform;
    const realFsync = fs.fsyncSync.bind(fs);
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error('directory fsync is unsupported'), { code: 'EPERM' });
      }
      realFsync(fd);
    });
    Object.defineProperty(process, 'platform', {
      value: hostPlatform === 'win32' ? 'darwin' : 'win32',
      configurable: true,
    });

    try {
      if (hostPlatform === 'win32') {
        expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
        expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
          legacyClaimOwner: 'owner-a',
        });
      } else {
        expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('failed');
      }
    } finally {
      Object.defineProperty(process, 'platform', {
        value: hostPlatform,
        configurable: true,
      });
    }
  });

  it('retries transient Windows-style binding publication locks', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    const originalRenameSync = fs.renameSync.bind(fs);
    let blocked = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!blocked && to === bindingFile) {
        blocked = true;
        throw Object.assign(new Error('file is temporarily busy'), { code: 'EBUSY' });
      }
      return originalRenameSync(from, to);
    });

    expect(recoverPendingLegacyNativeProviderAuthOwner('owner-a')).toBe('finalized');
    expect(blocked).toBe(true);
    expect(renameSpy.mock.calls.filter(([, to]) => to === bindingFile)).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      legacyClaimOwner: 'owner-a',
    });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).not.toHaveProperty(
      'legacyClaimToken',
    );
  });

  it('restores the atomic backup before deriving a binding update', () => {
    const retained = {
      openai: 'owner-a',
      legacyClaimOwner: 'owner-a',
      revoked: { anthropic: 'owner-a' },
    };
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(`${bindingFile}.bak`, JSON.stringify(retained));

    bindNativeProviderAuth('xai');

    expect(fs.existsSync(`${bindingFile}.bak`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      ...retained,
      xai: 'owner-a',
      selfAuthorized: { xai: 'owner-a' },
    });
  });

  it('restores a backup only while holding the shared mutation lock', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      `${bindingFile}.bak`,
      JSON.stringify({ openai: 'owner-a', legacyClaimOwner: 'owner-a' }),
    );
    const originalRenameSync = fs.renameSync.bind(fs);
    const lockObserved: boolean[] = [];
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === `${bindingFile}.bak` && to === bindingFile) {
        const contender = createBetterSqliteDatabase(bindingLockDb);
        contender.pragma('busy_timeout = 1');
        try {
          contender.exec('BEGIN IMMEDIATE');
          contender.exec('ROLLBACK');
          lockObserved.push(false);
        } catch (error) {
          lockObserved.push((error as { code?: string }).code === 'SQLITE_BUSY');
        } finally {
          contender.close();
        }
      }
      return originalRenameSync(from, to);
    });

    expect(isNativeProviderAuthBound('openai')).toBe(true);
    expect(lockObserved).toEqual([true]);
  });

  it('uses a crash-released SQLite transaction lock instead of a reclaimable lease file', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');

    expect(fs.existsSync(bindingLockDb)).toBe(true);
    expect(fs.existsSync(`${bindingFile}.legacy-claim-lease`)).toBe(false);
  });

  it('surfaces mutation-lock acquisition failure during explicit unbind', () => {
    fs.mkdirSync(bindingLockDb, { recursive: true });

    expect(() => unbindNativeProviderAuth('openai', { revoked: true })).toThrow(
      'failed to acquire native provider binding mutation lock',
    );
  });

  it('avoids the mutation lock for a known no-op invalidation unbind', () => {
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    unbindNativeProviderAuth('openai');
    fs.rmSync(bindingLockDb, { force: true });

    unbindNativeProviderAuth('openai');

    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it('removes a stale source field even when the provider slot is already absent', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ sources: { openai: 'native-harness-inherited' } }),
    );

    unbindNativeProviderAuth('openai');

    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toEqual({ sources: {} });
  });

  it('reads every binding mutation while holding the shared SQLite writer lock', () => {
    const originalReadFileSync = fs.readFileSync.bind(fs);
    const leaseObserved: boolean[] = [];
    vi.spyOn(fs, 'readFileSync').mockImplementation(((file, ...args: unknown[]) => {
      if (file === bindingFile) {
        const contender = createBetterSqliteDatabase(bindingLockDb);
        contender.pragma('busy_timeout = 1');
        try {
          contender.exec('BEGIN IMMEDIATE');
          contender.exec('ROLLBACK');
          leaseObserved.push(false);
        } catch (error) {
          leaseObserved.push((error as { code?: string }).code === 'SQLITE_BUSY');
        } finally {
          contender.close();
        }
      }
      return originalReadFileSync(file as fs.PathOrFileDescriptor, ...(args as []));
    }) as typeof fs.readFileSync);

    bindNativeProviderAuth('anthropic');
    unbindNativeProviderAuth('anthropic', { revoked: true });

    expect(leaseObserved.length).toBeGreaterThanOrEqual(2);
    expect(leaseObserved.every(Boolean)).toBe(true);
  });

  it('reserves the first cloud owner even when no local provider slot exists', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      legacyClaimOwner: 'owner-a',
    });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8')).legacyClaimToken).toEqual(
      expect.any(String),
    );

    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('owned-by-other');
  });

  it('releases only the native reservation created by the matching claim token', () => {
    const reservation = reserveLegacyNativeProviderAuthOwnerDetailed('owner-a');
    expect(reservation).toMatchObject({ status: 'claimed', claimToken: expect.any(String) });
    expect(reserveLegacyNativeProviderAuthOwnerDetailed('owner-a')).toEqual({
      status: 'already-owned',
    });
    const beforeWrongToken = fs.readFileSync(bindingFile, 'utf8');
    expect(releaseLegacyNativeProviderAuthOwner('owner-a', 'wrong-token')).toBe(false);
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe(beforeWrongToken);
    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('owned-by-other');
    session.dataOwnerId = 'owner-a';
    expect(releaseLegacyNativeProviderAuthOwner('owner-a', reservation.claimToken!)).toBe(true);
    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('claimed');
  });

  it('finalizes a pending native reservation for the committed owner', () => {
    const reservation = reserveLegacyNativeProviderAuthOwnerDetailed('owner-a');
    expect(reservation).toMatchObject({ status: 'claimed', claimToken: expect.any(String) });

    expect(recoverPendingLegacyNativeProviderAuthOwner('owner-a')).toBe('finalized');
    expect(releaseLegacyNativeProviderAuthOwner('owner-a', reservation.claimToken!)).toBe(false);
    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('owned-by-other');
  });

  it('creates a tokenless native reservation for an already durable cloud owner', () => {
    expect(reserveCommittedLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    const bindings = JSON.parse(fs.readFileSync(bindingFile, 'utf8'));
    expect(bindings).toMatchObject({ legacyClaimOwner: 'owner-a' });
    expect(bindings).not.toHaveProperty('legacyClaimToken');
    expect(recoverPendingLegacyNativeProviderAuthOwner(null)).toBe('none');
    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('owned-by-other');
  });

  it('exposes only a valid tokenless native owner for profile-marker bootstrap', () => {
    expect(readLegacyNativeProviderAuthOwner()).toEqual({ status: 'none' });
    expect(reserveCommittedLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    expect(readLegacyNativeProviderAuthOwner()).toEqual({ status: 'owned', ownerId: 'owner-a' });

    fs.writeFileSync(bindingFile, JSON.stringify({ legacyClaimOwner: '' }));
    expect(readLegacyNativeProviderAuthOwner()).toEqual({ status: 'failed' });
  });

  it.each([
    ['owner-a', 'already-owned'],
    ['owner-b', 'owned-by-other'],
  ] as const)('avoids the mutation lock for a stable-owner no-op (%s)', (ownerId, expected) => {
    expect(reserveCommittedLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    fs.rmSync(bindingLockDb, { force: true });

    expect(reserveCommittedLegacyNativeProviderAuthOwner(ownerId)).toBe(expected);
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it.each([
    ['owner-a', 'already-owned'],
    ['owner-b', 'owned-by-other'],
  ] as const)('avoids the mutation lock for a provisional no-op (%s)', (ownerId, expected) => {
    expect(reserveCommittedLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    fs.rmSync(bindingLockDb, { force: true });

    expect(reserveLegacyNativeProviderAuthOwnerDetailed(ownerId)).toEqual({ status: expected });
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it('avoids the mutation lock when there is no pending native claim to recover', () => {
    expect(reserveCommittedLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    fs.rmSync(bindingLockDb, { force: true });

    expect(recoverPendingLegacyNativeProviderAuthOwner('owner-a')).toBe('none');
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it('recovers an interrupted native reservation before a different owner commits', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');

    expect(recoverPendingLegacyNativeProviderAuthOwner(null)).toBe('released');
    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('claimed');
  });

  it('keeps a pending native reservation recoverable after a binding write failure', () => {
    expect(reserveLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('binding write failed'), { code: 'EIO' });
    });

    expect(recoverPendingLegacyNativeProviderAuthOwner(null)).toBe('failed');
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      legacyClaimOwner: 'owner-a',
      legacyClaimToken: expect.any(String),
    });

    renameSpy.mockRestore();
    expect(recoverPendingLegacyNativeProviderAuthOwner(null)).toBe('released');
    session.dataOwnerId = 'owner-b';
    expect(reserveLegacyNativeProviderAuthOwner('owner-b')).toBe('claimed');
  });

  it('persists the local claim when the first cloud owner has no credential to migrate', () => {
    expect(migrateLocalNativeProviderAuthBindings('owner-a')).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toEqual({
      legacyClaimOwner: 'owner-a',
    });

    session.dataOwnerId = 'owner-b';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);
  });

  it('moves local-mode Harness bindings to the first cloud owner and preserves source metadata', () => {
    session.dataOwnerId = 'local-v1';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'local-v1',
      sources: { openai: 'native-harness-inherited' },
    });

    session.dataOwnerId = 'owner-a';
    expect(migrateLocalNativeProviderAuthBindings('owner-a')).toBe(true);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'owner-a',
      legacyClaimOwner: 'owner-a',
      sources: { openai: 'native-harness-inherited' },
    });
    expect(isNativeProviderAuthBound('openai')).toBe(true);
  });

  it('lets the first cloud owner leave the local subscription with the guest', () => {
    session.dataOwnerId = 'local-v1';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);

    session.dataOwnerId = 'owner-a';
    expect(inspectLocalNativeProviderAuthTransfer('owner-a')).toEqual(['openai']);
    expect(claimLocalNativeProviderAuthWithoutTransfer('owner-a')).toBe(true);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'local-v1',
      legacyClaimOwner: 'owner-a',
    });
    expect(isNativeProviderAuthBound('openai')).toBe(false);
    expect(claimLocalNativeProviderAuthWithoutTransfer('owner-a')).toBe(false);

    session.dataOwnerId = 'owner-b';
    expect(inspectLocalNativeProviderAuthTransfer('owner-b')).toEqual([]);
    expect(migrateLocalNativeProviderAuthBindings('owner-b')).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({ openai: 'local-v1' });
  });

  it('reports an unreadable binding file as unknown rather than as nothing left to move', () => {
    session.dataOwnerId = 'local-v1';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    const saved = fs.readFileSync(bindingFile, 'utf8');
    fs.writeFileSync(bindingFile, '{broken');

    session.dataOwnerId = 'owner-a';
    expect(inspectLocalNativeProviderAuthTransfer('owner-a')).toBeNull();

    fs.writeFileSync(bindingFile, saved);
    expect(inspectLocalNativeProviderAuthTransfer('owner-a')).toEqual(['openai']);
  });

  it('avoids the mutation lock when no local binding can move', () => {
    expect(reserveCommittedLegacyNativeProviderAuthOwner('owner-a')).toBe('claimed');
    fs.rmSync(bindingLockDb, { force: true });

    expect(migrateLocalNativeProviderAuthBindings('owner-a')).toBe(false);
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it('does not let a later cloud owner migrate local residue after another owner won the claim', () => {
    session.dataOwnerId = 'local-v1';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    const current = JSON.parse(fs.readFileSync(bindingFile, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({ ...current, openai: 'local-v1', legacyClaimOwner: 'owner-a' }),
    );

    session.dataOwnerId = 'owner-b';
    expect(migrateLocalNativeProviderAuthBindings('owner-b')).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'local-v1',
      legacyClaimOwner: 'owner-a',
    });
    expect(isNativeProviderAuthBound('openai')).toBe(false);
  });

  it('keeps explicitly revoked local credentials suppressed', () => {
    session.dataOwnerId = 'local-v1';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    unbindNativeProviderAuth('openai', { revoked: true });

    session.dataOwnerId = 'owner-a';
    expect(migrateLocalNativeProviderAuthBindings('owner-a')).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      revoked: { openai: 'local-v1' },
    });
    expect(isNativeProviderAuthBound('openai')).toBe(false);
  });

  it('does not write for a different active owner or while the session boundary is pending', () => {
    session.dataOwnerId = 'local-v1';
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    session.dataOwnerId = 'owner-a';
    session.boundaryPending = true;
    expect(migrateLocalNativeProviderAuthBindings('owner-a')).toBe(false);
    session.boundaryPending = false;
    expect(migrateLocalNativeProviderAuthBindings('owner-b')).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'local-v1',
    });
  });
});

describe('claimDetectedNativeProviderAuth', () => {
  it('repairs the binding when the one-shot migration consumed the claim before the credential appeared', () => {
    migrateLegacyNativeProviderAuthBindings('owner-a', { openai: false });
    expect(isNativeProviderAuthBound('openai')).toBe(false);

    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    expect(isNativeProviderAuthBound('openai')).toBe(true);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      openai: 'owner-a',
      legacyClaimOwner: 'owner-a',
    });
  });

  it('claims for the current owner when no legacy claim ever ran (local mode path)', () => {
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({ openai: 'owner-a' });
  });

  it('stays fail-closed for an account that did not win the legacy claim', () => {
    migrateLegacyNativeProviderAuthBindings('owner-a', {});
    session.dataOwnerId = 'owner-b';

    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);
    expect(isNativeProviderAuthBound('openai')).toBe(false);
  });

  it('never overwrites a binding held by another owner', () => {
    migrateLegacyNativeProviderAuthBindings('owner-a', { openai: true });
    session.dataOwnerId = 'owner-b';

    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);
    session.dataOwnerId = 'owner-a';
    expect(isNativeProviderAuthBound('openai')).toBe(true);
  });

  it('writes nothing without a committed owner or without a credential', () => {
    session.dataOwnerId = null;
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);

    session.dataOwnerId = 'owner-a';
    expect(claimDetectedNativeProviderAuth('openai', () => false)).toBe(false);
    expect(fs.existsSync(bindingFile)).toBe(false);
  });

  it('writes nothing while a session boundary is in flight', () => {
    session.boundaryPending = true;
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
    expect(fs.existsSync(bindingFile)).toBe(false);

    session.boundaryPending = false;
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(true);
  });

  it('claims only native Harness credentials and records their inherited source', () => {
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(true);
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(getNativeProviderAuthSource('anthropic')).toBe('native-harness-inherited');
    expect(getNativeProviderAuthSource('openai')).toBe('native-harness-inherited');

    session.dataOwnerId = 'owner-b';
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
  });

  it('显式登出留下的撤销标记挡住自动认领(凭证删除失败也不会被绑回来)', () => {
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(true);
    unbindNativeProviderAuth('anthropic', { revoked: true });

    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      revoked: { anthropic: 'owner-a' },
    });
  });

  it('撤销标记跨 owner 依然有效 —— 残留凭证仍属于登出的那个账号', () => {
    unbindNativeProviderAuth('anthropic', { revoked: true });
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);

    session.dataOwnerId = 'owner-b';
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
  });

  it('撤销标记在还没有 active owner 的启动阶段也会阻断凭证', () => {
    unbindNativeProviderAuth('openai', { revoked: true });
    expect(isNativeProviderAuthRevoked('openai')).toBe(true);

    session.dataOwnerId = null;
    expect(isNativeProviderAuthBound('openai')).toBe(false);
  });

  it('一次性 legacy 迁移同样尊重撤销标记', () => {
    unbindNativeProviderAuth('anthropic', { revoked: true });
    session.dataOwnerId = 'owner-b';
    migrateLegacyNativeProviderAuthBindings('owner-b', { anthropic: true, xai: true });

    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(isNativeProviderAuthBound('xai')).toBe(true);
  });

  it('xAI 再次显式授权清除撤销标记，但仍保持 provider OAuth 来源', () => {
    unbindNativeProviderAuth('xai', { revoked: true });

    bindNativeProviderAuth('xai');
    expect(isNativeProviderAuthBound('xai')).toBe(true);
    expect(getNativeProviderAuthSource('xai')).toBe('explicit-provider-oauth');
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).not.toHaveProperty('revoked.xai');
  });

  it('凭证失效(非用户登出)不留标记 —— 本机重新登录后仍按设计自动继承', () => {
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(true);
    unbindNativeProviderAuth('anthropic');

    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).not.toHaveProperty('revoked');
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(true);
  });

  it('绑定文件读不出来时不认领,也不覆盖它', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, '{ this is not json');

    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe('{ this is not json');

    migrateLegacyNativeProviderAuthBindings('owner-a', { anthropic: true });
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe('{ this is not json');

    fs.writeFileSync(bindingFile, '["owner-a"]');
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
  });

  it('绑定文件读不出来时,显式登出也不覆盖它', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, '{ this is not json');

    unbindNativeProviderAuth('anthropic', { revoked: true });
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe('{ this is not json');
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(false);
  });

  it('revoked 字段被改坏时按不可读处理,而不是抛穿', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    for (const bad of ['{"revoked":"anthropic"}', '{"revoked":1}', '{"revoked":["anthropic"]}']) {
      fs.writeFileSync(bindingFile, bad);
      expect(() => claimDetectedNativeProviderAuth('anthropic', () => true)).not.toThrow();
      expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
      expect(() => unbindNativeProviderAuth('anthropic', { revoked: true })).not.toThrow();
      expect(() =>
        migrateLegacyNativeProviderAuthBindings('owner-a', { anthropic: true }),
      ).not.toThrow();
      expect(fs.readFileSync(bindingFile, 'utf8')).toBe(bad);
    }

    fs.writeFileSync(bindingFile, '{"revoked":"anthropic"}');
    expect(() => bindNativeProviderAuth('anthropic')).not.toThrow();
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
  });

  it('整份读不出来时,显式授权也不写出一份「只有我」的干净文件', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, '{ not json at all');

    bindNativeProviderAuth('xai');
    const after = JSON.parse(fs.readFileSync(bindingFile, 'utf8'));
    expect(after.xai).toBe('owner-a');
    expect(after.revoked).toMatchObject({ anthropic: 'owner-a', openai: 'owner-a' });
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(false);
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);
  });

  it('修 revoked 时保住别人的归属,并对其余 provider 保守抑制', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: 'owner-b', revoked: 1 }));

    bindNativeProviderAuth('anthropic');
    const after = JSON.parse(fs.readFileSync(bindingFile, 'utf8'));
    expect(after.openai).toBe('owner-b');
    expect(after.anthropic).toBe('owner-a');

    expect(after.revoked).toMatchObject({ openai: 'owner-a', xai: 'owner-a' });
    expect(after.revoked).not.toHaveProperty('anthropic');
    expect(isNativeProviderAuthBound('xai')).toBe(false);
    expect(isNativeProviderAuthBound('anthropic')).toBe(true);
    expect(isNativeProviderAuthBound('openai')).toBe(false);
  });

  it('文件确实不存在 = 合法首次状态,照常认领', () => {
    expect(fs.existsSync(bindingFile)).toBe(false);
    expect(claimDetectedNativeProviderAuth('anthropic', () => true)).toBe(true);
  });

  it('treats corrupted falsy slot values as claimed-by-unknown and fails closed', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ openai: '' }));
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);

    fs.writeFileSync(bindingFile, JSON.stringify({ legacyClaimOwner: '' }));
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toEqual({ legacyClaimOwner: '' });
  });
});

describe('restoreNativeProviderAuthForRecovery', () => {
  it('avoids the mutation lock when recovery has no credential to restore', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ legacyClaimOwner: 'owner-a' }));
    fs.rmSync(bindingLockDb, { force: true });

    expect(restoreNativeProviderAuthForRecovery('openai', 'owner-a', () => false)).toBe(false);
    expect(fs.existsSync(bindingLockDb)).toBe(false);
  });

  it.each([
    ['owner-a', true],
    ['owner-b', false],
  ] as const)(
    'avoids the mutation lock when recovery finds an existing slot for %s',
    (slotOwner, expected) => {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.writeFileSync(bindingFile, JSON.stringify({ openai: slotOwner }));
      fs.rmSync(bindingLockDb, { force: true });

      expect(restoreNativeProviderAuthForRecovery('openai', 'owner-a', () => true)).toBe(expected);
      expect(fs.existsSync(bindingLockDb)).toBe(false);
    },
  );

  it('restores the invalidated owner even when another owner won the legacy claim', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ legacyClaimOwner: 'owner-a' }));
    session.dataOwnerId = 'owner-b';

    expect(restoreNativeProviderAuthForRecovery('openai', 'owner-b', () => true)).toBe(true);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      legacyClaimOwner: 'owner-a',
      openai: 'owner-b',
    });
  });

  it('does not restore after the active owner changes', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ legacyClaimOwner: 'owner-a' }));
    session.dataOwnerId = 'owner-c';

    expect(restoreNativeProviderAuthForRecovery('openai', 'owner-b', () => true)).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toEqual({
      legacyClaimOwner: 'owner-a',
    });
  });

  it('keeps explicit revocation and session boundaries fail-closed', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({
        legacyClaimOwner: 'owner-a',
        revoked: { openai: 'owner-b' },
      }),
    );
    session.dataOwnerId = 'owner-b';

    expect(restoreNativeProviderAuthForRecovery('openai', 'owner-b', () => true)).toBe(false);
    session.boundaryPending = true;
    expect(restoreNativeProviderAuthForRecovery('openai', 'owner-b', () => true)).toBe(false);
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).not.toHaveProperty('openai');
  });
});

describe('凭证来路(selfAuthorized)—— 显式授权 vs 自动继承', () => {

  it('显式授权记下来路,自动认领不记', () => {
    bindNativeProviderAuth('anthropic');
    expect(isNativeProviderAuthSelfAuthorized('anthropic')).toBe(true);
    expect(getNativeProviderAuthSource('anthropic')).toBe('explicit-provider-oauth');

    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    expect(isNativeProviderAuthSelfAuthorized('openai')).toBe(false);
    expect(getNativeProviderAuthSource('openai')).toBe('native-harness-inherited');
  });

  it('来路按 provider 分别记账,不互相串味', () => {
    bindNativeProviderAuth('anthropic');
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(true);
    expect(isNativeProviderAuthSelfAuthorized('anthropic')).toBe(true);
    expect(isNativeProviderAuthSelfAuthorized('openai')).toBe(false);
  });

  it('登出清掉来路 —— 之后残留凭证对 Cindy 重新是「外部已有的」', () => {
    bindNativeProviderAuth('anthropic');
    expect(isNativeProviderAuthSelfAuthorized('anthropic')).toBe(true);

    unbindNativeProviderAuth('anthropic');
    expect(isNativeProviderAuthSelfAuthorized('anthropic')).toBe(false);
  });

  it('显式登出(带 revoked 标记)同样清掉来路', () => {
    bindNativeProviderAuth('openai');
    unbindNativeProviderAuth('openai', { revoked: true });
    expect(isNativeProviderAuthSelfAuthorized('openai')).toBe(false);
  });

  it('新显式授权和登出都会清除旧的系统共享 provenance', () => {
    bindNativeProviderAuth('openai');
    expect(markNativeProviderAuthSharedSystemCredential('openai')).toBe(true);
    expect(isNativeProviderAuthSharedSystemCredential('openai')).toBe(true);

    bindNativeProviderAuth('openai');
    expect(isNativeProviderAuthSharedSystemCredential('openai')).toBe(false);

    expect(markNativeProviderAuthSharedSystemCredential('openai')).toBe(true);
    unbindNativeProviderAuth('openai');
    expect(isNativeProviderAuthSharedSystemCredential('openai')).toBe(false);
  });

  it('只有登录收尾证明的当前隔离凭证才可阻止 orphan repair', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      bindingFile,
      JSON.stringify({
        openai: 'owner-a',
        selfAuthorized: { openai: 'owner-a' },
        sources: { openai: 'explicit-provider-oauth' },
      }),
    );

    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind: 'legacy-explicit', owner: 'owner-a' });

    bindNativeProviderAuth('openai', { instanceIsolated: true });
    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind: 'instance-isolated', owner: 'owner-a' });
    expect(JSON.parse(fs.readFileSync(bindingFile, 'utf8'))).toMatchObject({
      instanceIsolatedCredential: { openai: 'owner-a' },
    });

    expect(markNativeProviderAuthSharedSystemCredential('openai')).toBe(true);
    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind: 'system-shared' });
  });

  it('只读检查不修复备份，对账沿用加锁恢复，归属冲突时共享优先', () => {
    bindNativeProviderAuth('openai', { instanceIsolated: true });
    const raw = JSON.stringify({
      ...JSON.parse(fs.readFileSync(bindingFile, 'utf8')),
      sharedSystemCredential: { openai: ' owner-a ' },
    });
    fs.writeFileSync(bindingFile, raw);
    fs.renameSync(bindingFile, `${bindingFile}.bak`);

    expect(isNativeProviderAuthSharedSystemCredential('openai', { repair: false })).toBe(true);
    expect(fs.existsSync(bindingFile)).toBe(false);
    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind: 'system-shared' });
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe(raw);
    expect(fs.existsSync(`${bindingFile}.bak`)).toBe(false);
  });

  it.each([
    { failures: 1, kind: 'instance-isolated' },
    { failures: 2, kind: 'legacy-explicit' },
  ])('临时读取失败后仍能识别 $kind，避免误修复独立文件', ({ failures, kind }) => {
    bindNativeProviderAuth('openai', { instanceIsolated: kind === 'instance-isolated' });
    const reads = vi.spyOn(fs, 'readFileSync');
    for (let index = 0; index < failures; index++) {
      reads.mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
    }
    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind, owner: 'owner-a' });
    expect(reads).toHaveBeenCalledTimes(failures + 1);
  });

  it.each([
    { instanceIsolatedCredential: { openai: 'owner-b' } },
    { sharedSystemCredential: { openai: 'owner-b' } },
    { selfAuthorized: { openai: 'owner-b' } },
    { sources: { openai: 'native-harness-inherited' } },
    { revoked: [] },
    { rejectedCredentialDigests: { openai: 'invalid' } },
  ])('不将冲突或损坏的来路误判为旧版显式授权 %j', (fields) => {
    fs.mkdirSync(userDataDir, { recursive: true });
    const raw = JSON.stringify({ openai: 'owner-a', selfAuthorized: { openai: 'owner-a' }, ...fields });
    fs.writeFileSync(bindingFile, raw);
    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind: 'unproven' });
    expect(fs.readFileSync(bindingFile, 'utf8')).toBe(raw);
  });

  it('从没绑定过的 provider 不算自己授权过', () => {
    expect(isNativeProviderAuthSelfAuthorized('xai')).toBe(false);
  });

  it('绑定文件读不出来时保守按「自己授权过」——说不清来路就不要声称是继承', () => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, '{ this is not json');
    expect(isNativeProviderAuthSelfAuthorized('anthropic')).toBe(true);
  });

  it.each([
    ['provider owner', { openai: 42, selfAuthorized: { openai: 'owner-a' } }],
    ['self-authorized owner', { openai: 'owner-a', selfAuthorized: { openai: 42 } }],
    [
      'isolated credential owner',
      { openai: 'owner-a', instanceIsolatedCredential: { openai: 42 } },
    ],
  ])('treats a non-string %s as unproven without rewriting the binding', (_case, value) => {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify(value));
    const before = fs.readFileSync(bindingFile);

    expect(readNativeProviderCredentialProvenance('openai')).toEqual({ kind: 'unproven' });
    expect(isNativeProviderAuthBound('openai')).toBe(false);
    expect(claimDetectedNativeProviderAuth('openai', () => true)).toBe(false);
    expect(fs.readFileSync(bindingFile)).toEqual(before);
  });
});
