import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { dataOwnerStorageKey } from '../../dataOwnerPath';
import { ownerDatabasePath, prepareModelDefaultsProfile } from '../../localDb/modelDefaultsProfile';
import { acquireSchemaMigrationReaderLease } from '../../localDb/schemaMigrationLease';
import type { WechatTransport } from '@cindy/wechat-ilink';
import { describeErrorChain } from '../../utils/errorChain';
import { createWechatMediaStaging } from '../../im/wechat/mediaStagingCore';
import { isStagedBlobHashRetained, retainStagedBlobHash } from '../blobIngestGate';
import type { LedgerDb } from '../ledger';

const harness = vi.hoisted(() => ({
  userData: '',
  owner: 'owner-1',
  epoch: 1,
  snapshotActive: true,
  db: undefined as LedgerDb | undefined,
}));

vi.mock('electron', () => ({
  app: { getPath: () => harness.userData },
}));

vi.mock('../../appSessionState', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: harness.owner }),
}));

vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: harness.db }),
  getCurrentDbClientSnapshot: () => (
    harness.snapshotActive && harness.db
      ? { client: { drizzle: harness.db }, userId: harness.owner, clientEpoch: harness.epoch }
      : null
  ),
}));

vi.mock('../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const blobStore = await import('../blobStore.desktop');
const { integrationCachePut } = await import('../integrationCache');
const { ingestMedia } = await import('../ingest');
const { enrollDesktopOutboxRootOnLockAcquired } = await import('../outboxEnrollmentCore');
const { enrollOutboxBlobRoot } = await import('../outboxProtection');
const { CACHE_LIMIT_BYTES, recycleRolledBackBlob } = await import('../recycler');
const { createStorageIpcHandlers } = await import('../storageIpc');
const { remoteFileVersionCache } = await import('../../device-link/remoteFileVersionCache');

const MIGRATION_0070 = path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql');
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

const OLD_MS = 100 * 60 * 60 * 1000;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

function freshDb(filePath: string): { raw: Database.Database; db: LedgerDb } {
  const raw = new Database(filePath);
  raw.pragma('foreign_keys = ON');
  const sqlText = fs.readFileSync(MIGRATION_0070, 'utf8');
  for (const stmt of sqlText.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) raw.exec(trimmed);
  }
  migration0071.run(raw);
  return { raw, db: drizzle(raw, { schema }) as unknown as LedgerDb };
}

let raw: Database.Database;
let db: LedgerDb;
let legacyRoot = '';
let revokeEnrollment: (() => void) | null = null;

beforeEach(() => {
  harness.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-outbox-enroll-'));
  legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-outbox-legacy-'));
  harness.owner = 'owner-1';
  harness.epoch += 1;
  harness.snapshotActive = true;
  ({ raw, db } = freshDb(ownerDatabasePath(harness.userData, harness.owner)));
  harness.db = db;
  revokeEnrollment = null;
});

afterEach(() => {
  revokeEnrollment?.();
  revokeEnrollment = null;
  raw.close();
  fs.rmSync(harness.userData, { recursive: true, force: true });
  fs.rmSync(legacyRoot, { recursive: true, force: true });
});

async function seedAgedBlob(content: string, isCache = false) {
  const written = await blobStore.writeBlob({ buffer: Buffer.from(content), mimeType: 'image/png' });
  await ledger.recordBlob(
    { hash: written.hash, ext: written.ext, mimeType: written.mimeType, bytes: written.bytes, isCache },
    db,
  );
  const past = Date.now() - OLD_MS;
  await db.update(schema.mediaBlobs).set({ createdAt: past, lastAccessAt: past }).run();
  return written;
}

function makeHandlers() {
  return createStorageIpcHandlers({
    db,
    legacyRootDir: legacyRoot,
    getQueueScanTexts: () => [],
    loadSnapshotPayloads: async () => [],
    getRegisteredDraftUrls: () => [],
  });
}

describe('desktop outbox root enrollment without isolatedOutboxRoot patch', () => {
  it('deletes aged zero-ref blobs and evicts cache through production cleanup once enrolled', async () => {
    fs.writeFileSync(path.join(harness.userData, WRITER_ADMISSION_LEDGER_FILE), '');
    fs.writeFileSync(path.join(harness.userData, 'device-link-ownership-owner-1.lock.db'), '');
    const ownerDir = path.join(harness.userData, 'owners', dataOwnerStorageKey(harness.owner));
    fs.mkdirSync(ownerDir, { recursive: true });
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const blobs = [
      await seedAgedBlob('candidate-1'),
      await seedAgedBlob('candidate-2'),
      await seedAgedBlob('candidate-3'),
    ];
    const cacheBlob = await seedAgedBlob('cache-entry', true);

    const result = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: blobs.map((entry) => entry.hash),
      evictCacheHashes: [cacheBlob.hash],
      deadDirNames: [],
      cleanTmpFiles: false,
    });

    expect(result.protectionComplete).toBe(true);
    expect(result.zeroRef).toEqual({
      deleted: 3,
      freedBytes: blobs.reduce((sum, entry) => sum + entry.bytes, 0),
      skipped: 0,
    });
    expect(result.cacheEvicted).toEqual({
      deleted: 1,
      freedBytes: cacheBlob.bytes,
      skipped: 0,
    });
    for (const entry of [...blobs, cacheBlob]) {
      expect(await ledger.getBlobInfo(entry.hash, db)).toBeNull();
      expect(fs.existsSync(blobStore.resolveHashRef(entry.hash, entry.ext).absPath)).toBe(false);
    }
  });

  it('evicts over-budget remote file cache entries and recycles rolled-back blobs once enrolled', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const other = await integrationCachePut(
      { cacheKey: 'other:full', integration: 'other', buffer: Buffer.from('other-cache'), mimeType: 'image/png' },
      db,
    );
    await db
      .update(schema.mediaBlobs)
      .set({ bytes: CACHE_LIMIT_BYTES })
      .where(eq(schema.mediaBlobs.hash, other.hash))
      .run();

    const cache = remoteFileVersionCache('peer-1', 'mutable/file.png', {
      version: 'a'.repeat(64),
      size: PNG.length,
      mimeType: 'image/png',
    })!;
    await cache.put(PNG);
    expect(await cache.get()).toBeNull();

    const rolledBack = await seedAgedBlob('rolled-back-attachment');
    await recycleRolledBackBlob(rolledBack.hash, db);
    expect(await ledger.getBlobInfo(rolledBack.hash, db)).toBeNull();
    expect(fs.existsSync(blobStore.resolveHashRef(rolledBack.hash, rolledBack.ext).absPath)).toBe(false);
  });

  it('retains shared blobs when multiple owner ledgers, owner dirs, profiles dir, or mismatched db snapshot exist', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const cacheBlob = await seedAgedBlob('shared-multi-owner-blob', true);
    const zeroRefBlob = await seedAgedBlob('shared-zero-ref-blob');
    const secondDb = ownerDatabasePath(harness.userData, 'owner-2');
    fs.writeFileSync(secondDb, 'second-owner-db');
    try {
      const blockedBySecondDb = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [zeroRefBlob.hash],
        evictCacheHashes: [cacheBlob.hash],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blockedBySecondDb.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(blockedBySecondDb.cacheEvicted).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(fs.existsSync(blobStore.resolveHashRef(cacheBlob.hash, cacheBlob.ext).absPath)).toBe(true);
    } finally {
      fs.rmSync(secondDb, { force: true });
    }

    const secondOwnerDir = path.join(harness.userData, 'owners', dataOwnerStorageKey('owner-2'));
    fs.mkdirSync(secondOwnerDir, { recursive: true });
    try {
      const blockedBySecondOwnerDir = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [zeroRefBlob.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blockedBySecondOwnerDir.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    } finally {
      fs.rmSync(secondOwnerDir, { recursive: true, force: true });
    }

    const profilesDir = path.join(harness.userData, 'profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    try {
      const blockedByProfiles = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [zeroRefBlob.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blockedByProfiles.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    } finally {
      fs.rmSync(profilesDir, { recursive: true, force: true });
    }

    harness.snapshotActive = false;
    const blockedWithoutSnapshot = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: [zeroRefBlob.hash],
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(blockedWithoutSnapshot.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(await ledger.getBlobInfo(zeroRefBlob.hash, db)).not.toBeNull();
    expect(fs.existsSync(blobStore.resolveHashRef(zeroRefBlob.hash, zeroRefBlob.ext).absPath)).toBe(true);
  });

  it('refuses to unlink through a symlinked two-character blob bucket directory', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const entry = await seedAgedBlob('outside-target-guard');
    const bucket = entry.hash.slice(0, 2);
    const bucketDir = path.join(blobStore.getBlobsRoot(), bucket);
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-outside-bucket-'));
    const outsideFile = path.join(outsideDir, `${entry.hash}${entry.ext}`);
    fs.writeFileSync(outsideFile, 'precious-outside-file');
    fs.rmSync(bucketDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, bucketDir, 'dir');
    try {
      const result = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [entry.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(result.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('precious-outside-file');

      await ledger.recordBlob(
        { hash: entry.hash, ext: entry.ext, mimeType: entry.mimeType, bytes: entry.bytes, isCache: false },
        db,
      );
      await recycleRolledBackBlob(entry.hash, db);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('precious-outside-file');
    } finally {
      fs.rmSync(bucketDir, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('retains all blobs when no root is enrolled or after enrollment is revoked', async () => {
    const blobs = [
      await seedAgedBlob('unenrolled-1'),
      await seedAgedBlob('unenrolled-2'),
    ];
    const beforeEnroll = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: blobs.map((entry) => entry.hash),
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(beforeEnroll.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 2 });

    const revoke = enrollOutboxBlobRoot(harness.userData);
    revoke();
    const afterRevoke = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: blobs.map((entry) => entry.hash),
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(afterRevoke.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 2 });
    for (const entry of blobs) {
      expect(await ledger.getBlobInfo(entry.hash, db)).not.toBeNull();
      expect(fs.existsSync(blobStore.resolveHashRef(entry.hash, entry.ext).absPath)).toBe(true);
    }
  });

  it('retains blobs when ownership validator fails or physical blobs directory is replaced', async () => {
    let valid = true;
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData, () => {
      if (!valid) throw new Error('ownership lost');
    });
    const first = await seedAgedBlob('ownership-lost');
    valid = false;
    const lostResult = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: [first.hash],
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(lostResult.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(await ledger.getBlobInfo(first.hash, db)).not.toBeNull();

    valid = true;
    const physical = blobStore.getBlobsRoot();
    const moved = `${physical}-original`;
    fs.renameSync(physical, moved);
    try {
      const replaced = await seedAgedBlob('replacement-dir');
      const replacedResult = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [replaced.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(replacedResult.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(await ledger.getBlobInfo(replaced.hash, db)).not.toBeNull();
    } finally {
      fs.rmSync(physical, { recursive: true, force: true });
      fs.renameSync(moved, physical);
    }
  });

  it('ignores regular files such as .DS_Store in owners directory while failing closed on symlinks', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const ownersDir = path.join(harness.userData, 'owners');
    fs.mkdirSync(ownersDir, { recursive: true });
    fs.writeFileSync(path.join(ownersDir, '.DS_Store'), 'finder-metadata');

    const blobs = [
      await seedAgedBlob('ds-store-1'),
      await seedAgedBlob('ds-store-2'),
    ];
    const cleaned = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: blobs.map((entry) => entry.hash),
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(cleaned.zeroRef).toEqual({
      deleted: 2,
      freedBytes: blobs.reduce((sum, entry) => sum + entry.bytes, 0),
      skipped: 0,
    });

    const targetDir = path.join(harness.userData, 'symlink-target');
    fs.mkdirSync(targetDir, { recursive: true });
    const symlinkPath = path.join(ownersDir, 'linked-owner');
    fs.symlinkSync(targetDir, symlinkPath, 'dir');
    try {
      const guarded = await seedAgedBlob('symlink-guarded');
      const blocked = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [guarded.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blocked.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(await ledger.getBlobInfo(guarded.hash, db)).not.toBeNull();
    } finally {
      fs.rmSync(symlinkPath, { force: true });
    }
  });

  it('conservatively skips cleanup when another live instance is registered on the profile', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const devInstancesDir = path.join(harness.userData, '.dev-instances');
    fs.mkdirSync(devInstancesDir, { recursive: true });
    const otherPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
    fs.writeFileSync(
      path.join(devInstancesDir, `${otherPid}.json`),
      JSON.stringify({
        schemaVersion: 1,
        instanceId: 'other-live-instance',
        pid: otherPid,
        startedAtMs: Date.now(),
        userDataDir: harness.userData,
      }),
    );

    const blob = await seedAgedBlob('concurrent-peer');
    const result = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: [blob.hash],
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(result.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(await ledger.getBlobInfo(blob.hash, db)).not.toBeNull();
  });

  it('enrolls on startup lock acquisition only in embedded active mode, preserves full error chain on failure, and honors revocation', async () => {
    let lockHeld = true;
    let adopted = false;
    let quitHandler: (() => void) | undefined;
    const blob = await seedAgedBlob('startup-lifecycle');

    expect(enrollDesktopOutboxRootOnLockAcquired({
      profileDir: harness.userData,
      hostClientMode: true,
      env: {},
      hasSingleInstanceLock: () => lockHeld,
      isHostProfileAdopted: () => adopted,
      onWillQuit: (fn) => { quitHandler = fn; },
    })).toBe(false);
    expect(enrollDesktopOutboxRootOnLockAcquired({
      profileDir: harness.userData,
      hostClientMode: false,
      env: { XDT_OFFICIAL_SHARED_PROFILE: '1' },
      hasSingleInstanceLock: () => lockHeld,
      isHostProfileAdopted: () => adopted,
      onWillQuit: (fn) => { quitHandler = fn; },
    })).toBe(false);
    expect(enrollDesktopOutboxRootOnLockAcquired({
      profileDir: harness.userData,
      hostClientMode: false,
      env: { XDT_SCHEDULER_PASSIVE: '1' },
      hasSingleInstanceLock: () => lockHeld,
      isHostProfileAdopted: () => adopted,
      onWillQuit: (fn) => { quitHandler = fn; },
    })).toBe(false);

    const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-outbox-bad-'));
    fs.writeFileSync(path.join(badRoot, 'cindy-media'), 'not-a-directory');
    let capturedError: unknown;
    try {
      expect(enrollDesktopOutboxRootOnLockAcquired({
        profileDir: badRoot,
        hostClientMode: false,
        env: {},
        hasSingleInstanceLock: () => true,
        isHostProfileAdopted: () => false,
        onWillQuit: () => {},
        onError: (error) => { capturedError = error; },
      })).toBe(false);
      expect(capturedError).toBeInstanceOf(Error);
      expect((capturedError as NodeJS.ErrnoException).code).toBeTruthy();
      expect(describeErrorChain(capturedError)).toContain(String((capturedError as NodeJS.ErrnoException).code));
    } finally {
      fs.rmSync(badRoot, { recursive: true, force: true });
    }

    expect(enrollDesktopOutboxRootOnLockAcquired({
      profileDir: harness.userData,
      hostClientMode: false,
      env: {},
      hasSingleInstanceLock: () => lockHeld,
      isHostProfileAdopted: () => adopted,
      onWillQuit: (fn) => { quitHandler = fn; },
    })).toBe(true);
    expect(quitHandler).toBeTypeOf('function');
    revokeEnrollment = quitHandler ?? null;

    lockHeld = false;
    expect((await makeHandlers().cleanup({
      draftUrls: [], zeroRefHashes: [blob.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
    })).zeroRef.deleted).toBe(0);

    lockHeld = true;
    adopted = true;
    expect((await makeHandlers().cleanup({
      draftUrls: [], zeroRefHashes: [blob.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
    })).zeroRef.deleted).toBe(0);

    adopted = false;
    expect((await makeHandlers().cleanup({
      draftUrls: [], zeroRefHashes: [blob.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
    })).zeroRef.deleted).toBe(1);

    const afterQuit = await seedAgedBlob('after-quit');
    quitHandler?.();
    revokeEnrollment = null;
    expect((await makeHandlers().cleanup({
      draftUrls: [], zeroRefHashes: [afterQuit.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
    })).zeroRef.deleted).toBe(0);
  });

  it('serializes concurrent same-hash ingestMedia with pinned blob deletion so newly referenced bytes survive', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const bytes = 'republished-same-hash-image';
    const entry = await seedAgedBlob(bytes);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let reingest: Promise<unknown> | undefined;
    let reingestSettled = false;
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (!reingest && target.endsWith(path.sep + entry.hash + entry.ext)) {
        expect(await ledger.getBlobInfo(entry.hash, db)).toBeNull();
        reingest = ingestMedia(
          {
            buffer: Buffer.from(bytes),
            mimeType: 'image/png',
            refs: [{ refKind: 'session-attachment', refId: 'new-session' }],
          },
          db,
        ).finally(() => {
          reingestSettled = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(reingestSettled).toBe(false);
      }
      return realLstat(...args);
    });
    try {
      const cleaned = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [entry.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(cleaned.zeroRef.deleted).toBe(1);
      expect(reingest).toBeDefined();
      await reingest;
    } finally {
      lstatSpy.mockRestore();
    }

    expect(await ledger.getBlobInfo(entry.hash, db)).not.toBeNull();
    expect(await ledger.sessionCanRead(entry.hash, 'new-session', db)).toBe(true);
    expect(fs.readFileSync(blobStore.resolveHashRef(entry.hash, entry.ext).absPath, 'utf8')).toBe(bytes);

    const inflightBytes = 'inflight-same-hash-image';
    const inflightEntry = await seedAgedBlob(inflightBytes);
    const writeDone = Promise.withResolvers<void>();
    const allowRecord = Promise.withResolvers<void>();
    const realWrite = blobStore.writeBlob;
    const writeSpy = vi.spyOn(blobStore, 'writeBlob').mockImplementationOnce(async (params) => {
      const result = await realWrite(params);
      writeDone.resolve();
      await allowRecord.promise;
      return result;
    });
    let pendingIngest: Promise<unknown> | undefined;
    try {
      pendingIngest = ingestMedia(
        {
          buffer: Buffer.from(inflightBytes),
          mimeType: 'image/png',
          refs: [{ refKind: 'session-attachment', refId: 'inflight-session' }],
        },
        db,
      );
      await writeDone.promise;
      let cleanupSettled = false;
      const cleanupPromise = makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [inflightEntry.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      }).finally(() => {
        cleanupSettled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(cleanupSettled).toBe(false);
      allowRecord.resolve();
      const [cleanedInflight] = await Promise.all([cleanupPromise, pendingIngest]);
      expect(cleanedInflight.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    } finally {
      allowRecord.resolve();
      await pendingIngest?.catch(() => {});
      writeSpy.mockRestore();
    }
    expect(await ledger.sessionCanRead(inflightEntry.hash, 'inflight-session', db)).toBe(true);
    expect(fs.readFileSync(blobStore.resolveHashRef(inflightEntry.hash, inflightEntry.ext).absPath, 'utf8')).toBe(inflightBytes);
  });

  it('allows verified current-ledger schema-readers directory and startup metadata while rejecting foreign or tainted metadata', async () => {
    const dbPath = ownerDatabasePath(harness.userData, harness.owner);
    prepareModelDefaultsProfile(dbPath);
    const readerLease = await acquireSchemaMigrationReaderLease(dbPath);
    expect(readerLease.acquired).toBe(true);
    if (readerLease.acquired) readerLease.lease.release();
    expect(fs.existsSync(`${dbPath}.schema-readers`)).toBe(true);
    fs.writeFileSync(`${dbPath}.migration-runtime.json`, '{"version":1}');
    fs.writeFileSync(`${dbPath}.schema-writer.lock`, '{"pid":1}');

    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const cleanable = await seedAgedBlob('schema-readers-cleanable');
    const cleaned = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: [cleanable.hash],
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(cleaned.zeroRef).toEqual({ deleted: 1, freedBytes: cleanable.bytes, skipped: 0 });

    const foreignReaders = `${ownerDatabasePath(harness.userData, 'owner-2')}.schema-readers`;
    fs.mkdirSync(foreignReaders, { recursive: true });
    const guarded = await seedAgedBlob('foreign-schema-readers');
    try {
      const blockedByForeign = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [guarded.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blockedByForeign.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    } finally {
      fs.rmSync(foreignReaders, { recursive: true, force: true });
    }

    const rogueDb = path.join(`${dbPath}.schema-readers`, 'rogue.db');
    fs.writeFileSync(rogueDb, 'not-a-lease');
    try {
      const blockedByRogue = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [guarded.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blockedByRogue.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    } finally {
      fs.rmSync(rogueDb, { force: true });
    }

    const linkedTarget = path.join(harness.userData, 'reader-link-target');
    fs.writeFileSync(linkedTarget, 'x');
    const linkedEntry = path.join(`${dbPath}.schema-readers`, 'linked.json');
    fs.symlinkSync(linkedTarget, linkedEntry);
    try {
      const blockedByLink = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [guarded.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(blockedByLink.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    } finally {
      fs.rmSync(linkedEntry, { force: true });
    }
  });

  it('aborts the batch fail-closed when the writer fence changes before unlink or while waiting on the ingest gate', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const first = await seedAgedBlob('fence-race-first');
    const second = await seedAgedBlob('fence-race-second');
    const firstPath = blobStore.resolveHashRef(first.hash, first.ext).absPath;
    const secondPath = blobStore.resolveHashRef(second.hash, second.ext).absPath;
    const instancesDir = path.join(harness.userData, '.dev-instances');
    const peerRecord = path.join(instancesDir, `${process.pid + 10000}.json`);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let injected = false;
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (!injected && target.endsWith(path.sep + first.hash + first.ext)) {
        injected = true;
        fs.mkdirSync(instancesDir, { recursive: true });
        fs.writeFileSync(peerRecord, JSON.stringify({ pid: process.pid + 10000, userData: harness.userData }));
      }
      return realLstat(...args);
    });
    try {
      const cleaned = await makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [first.hash, second.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      expect(injected).toBe(true);
      expect(cleaned.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 2 });
      expect(fs.existsSync(firstPath)).toBe(true);
      expect(fs.existsSync(secondPath)).toBe(true);
      expect(await ledger.getBlobInfo(second.hash, db)).not.toBeNull();
    } finally {
      lstatSpy.mockRestore();
      fs.rmSync(peerRecord, { force: true });
    }

    const third = await seedAgedBlob('fence-race-while-gated');
    const thirdPath = blobStore.resolveHashRef(third.hash, third.ext).absPath;
    const gateEntered = Promise.withResolvers<void>();
    const releaseIngest = Promise.withResolvers<void>();
    const lockEntered = Promise.withResolvers<void>();
    const realWrite = blobStore.writeBlob;
    const writeSpy = vi.spyOn(blobStore, 'writeBlob').mockImplementationOnce(async (params) => {
      const result = await realWrite(params);
      gateEntered.resolve();
      await releaseIngest.promise;
      return result;
    });
    const realReaddirSync = fs.readdirSync.bind(fs);
    let fenceReads = 0;
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(((...args: Parameters<typeof fs.readdirSync>) => {
      if (String(args[0]) === instancesDir && ++fenceReads === 4) {
        lockEntered.resolve();
      }
      return realReaddirSync(...args);
    }) as typeof fs.readdirSync);
    const peerWhileGated = path.join(instancesDir, `${process.pid + 10001}.json`);
    let pendingIngest: Promise<unknown> | undefined;
    try {
      pendingIngest = ingestMedia(
        {
          buffer: Buffer.from('unrelated-gated-upload'),
          mimeType: 'image/png',
          refs: [{ refKind: 'session-attachment', refId: 'gate-session' }],
        },
        db,
      );
      await gateEntered.promise;
      const cleanupPromise = makeHandlers().cleanup({
        draftUrls: [],
        zeroRefHashes: [third.hash],
        evictCacheHashes: [],
        deadDirNames: [],
        cleanTmpFiles: false,
      });
      await lockEntered.promise;
      await new Promise((resolve) => setImmediate(resolve));
      fs.mkdirSync(instancesDir, { recursive: true });
      fs.writeFileSync(peerWhileGated, JSON.stringify({ pid: process.pid + 10001, userData: harness.userData }));
      releaseIngest.resolve();
      const [cleanedGated] = await Promise.all([cleanupPromise, pendingIngest]);
      expect(cleanedGated.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(fs.existsSync(thirdPath)).toBe(true);
      expect(await ledger.getBlobInfo(third.hash, db)).not.toBeNull();
    } finally {
      releaseIngest.resolve();
      await pendingIngest?.catch(() => {});
      writeSpy.mockRestore();
      readdirSpy.mockRestore();
      fs.rmSync(peerWhileGated, { force: true });
    }
  });

  it('protects staged WeChat media blobs from rollback recycling until the poll batch commits', async () => {
    revokeEnrollment = enrollOutboxBlobRoot(harness.userData);
    const pngBytes = Buffer.concat([PNG, Buffer.from('wechat-staged-image')]);
    const releases: Array<() => void> = [];
    const staging = createWechatMediaStaging({
      ownerPath: (...parts) => path.join(harness.userData, ...parts),
      blobStore,
      ingestMedia: (params) => ingestMedia(params, db),
    });
    const transport = {
      downloadMedia: async () => pngBytes,
    } as unknown as WechatTransport;
    try {
      const staged = await staging.stageWechatTaskMedia({
        bindingEpoch: 'epoch-1',
        taskId: 'task-wechat-1',
        sessionId: 'session-wechat-1',
        media: [{ kind: 'image' }],
        transport,
        signal: new AbortController().signal,
        now: Date.now(),
        onStagedBlobHash: (hash) => releases.push(retainStagedBlobHash(hash)),
      });
      expect(staged.mediaBlobs).toHaveLength(1);
      const blob = staged.mediaBlobs[0]!;
      const blobPath = blobStore.resolveHashRef(blob.hash, blob.ext).absPath;
      expect(isStagedBlobHashRetained(blob.hash)).toBe(true);

      await recycleRolledBackBlob(blob.hash, db);
      expect(fs.existsSync(blobPath)).toBe(true);
      expect(fs.readFileSync(blobPath)).toEqual(pngBytes);
      expect(await ledger.getBlobInfo(blob.hash, db)).not.toBeNull();

      await ledger.addRef(
        {
          hash: blob.hash,
          refKind: 'im-inbox',
          refId: 'task-wechat-1',
          originKind: 'integration',
          originId: 'wechat',
          label: 'wechat-image.png',
        },
        db,
      );
      while (releases.length > 0) releases.pop()!();
      expect(isStagedBlobHashRetained(blob.hash)).toBe(false);
      await recycleRolledBackBlob(blob.hash, db);
      expect(fs.existsSync(blobPath)).toBe(true);

      const racedBytes = Buffer.concat([PNG, Buffer.from('wechat-lstat-raced-image')]);
      const racedWritten = await blobStore.writeBlob({ buffer: racedBytes, mimeType: 'image/png' });
      await ledger.recordBlob(
        {
          hash: racedWritten.hash,
          ext: racedWritten.ext,
          mimeType: racedWritten.mimeType,
          bytes: racedWritten.bytes,
          isCache: false,
        },
        db,
      );
      const racedPath = blobStore.resolveHashRef(racedWritten.hash, racedWritten.ext).absPath;
      const realLstat = fs.promises.lstat.bind(fs.promises);
      let retainedDuringLstat: (() => void) | undefined;
      const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
        const target = String(args[0]);
        if (!retainedDuringLstat && target.endsWith(path.sep + racedWritten.hash + racedWritten.ext)) {
          retainedDuringLstat = retainStagedBlobHash(racedWritten.hash);
        }
        return realLstat(...args);
      });
      try {
        await recycleRolledBackBlob(racedWritten.hash, db);
        expect(retainedDuringLstat).toBeDefined();
        expect(fs.existsSync(racedPath)).toBe(true);
      } finally {
        lstatSpy.mockRestore();
        retainedDuringLstat?.();
      }
      expect(isStagedBlobHashRetained(racedWritten.hash)).toBe(false);

      const uncommitted = await seedAgedBlob('wechat-aborted-poll-blob');
      const releaseUncommitted = retainStagedBlobHash(uncommitted.hash);
      await recycleRolledBackBlob(uncommitted.hash, db);
      expect(fs.existsSync(blobStore.resolveHashRef(uncommitted.hash, uncommitted.ext).absPath)).toBe(true);
      releaseUncommitted();
      await recycleRolledBackBlob(uncommitted.hash, db);
      expect(fs.existsSync(blobStore.resolveHashRef(uncommitted.hash, uncommitted.ext).absPath)).toBe(false);
    } finally {
      while (releases.length > 0) releases.pop()!();
    }
  });
});
