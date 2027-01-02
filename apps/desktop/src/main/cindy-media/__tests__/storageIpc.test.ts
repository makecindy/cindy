import { useIsolatedOutboxRoot } from './isolatedOutboxRoot.js';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LedgerDb } from '../ledger';
import type { StorageIpcDeps } from '../storageIpc';
import { cleanupStorageInBatches } from '../../../renderer/components/settings/storageCleanupBatches';

let tmpUserData = '';
vi.mock('../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}), isDataOwnerBroadcastScopeCurrent: () => true,
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpUserData },
}));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const blobStore = await import('../blobStore.desktop');
const { scanCache, evictCacheBlobs } = await import('../recycler');
const { clearLegacyImagesFromWindow, createStorageIpcHandlers } = await import('../storageIpc');

const MIGRATION_0070 = path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql');
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

function freshDb(): LedgerDb {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  const sqlText = fs.readFileSync(MIGRATION_0070, 'utf8');
  for (const stmt of sqlText.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) raw.exec(trimmed);
  }
  migration0071.run(raw);
  return drizzle(raw, { schema }) as unknown as LedgerDb;
}

let db: LedgerDb;
let legacyRoot = '';

beforeAll(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-storage-ipc-test-'));
});

afterAll(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

beforeEach(() => {
  db = freshDb();
  fs.rmSync(path.join(tmpUserData, 'cindy-media'), { recursive: true, force: true });
  useIsolatedOutboxRoot(tmpUserData);
  legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-storage-legacy-'));
});

afterEach(() => {
  fs.rmSync(legacyRoot, { recursive: true, force: true });
});

const OLD_MS = 100 * 60 * 60 * 1000;

function seedStaleTmp(bytes: number) {
  const bucket = path.join(tmpUserData, 'cindy-media', 'blobs', 'ab');
  fs.mkdirSync(bucket, { recursive: true });
  const file = path.join(bucket, '.tmp-stale');
  fs.writeFileSync(file, Buffer.alloc(bytes), { flag: 'wx' });
  const stale = new Date(Date.now() - OLD_MS);
  fs.utimesSync(file, stale, stale);
  return file;
}

it('clears remote cache indexes while preserving attachments, shared bytes and other integrations', async () => {
  const remote = await seedBlob('remote', { isCache: true });
  const other = await seedBlob('other', { isCache: true });
  const shared = await seedBlob('shared', { isCache: true });
  const pinned = await seedBlob('pinned', { isCache: false });
  const live = await seedBlob('draft', { isCache: true });
  for (const row of [remote, shared, pinned, live]) await ledger.addRef({
    hash: row.hash, refKind: 'integration-cache', refId: `remote-media:${row.hash}`,
    originId: 'remote-media', originKind: 'integration',
  }, db);
  for (const row of [other, shared]) await ledger.addRef({
    hash: row.hash, refKind: 'integration-cache', refId: `other:${row.hash}`,
    originId: 'other', originKind: 'integration',
  }, db);
  const clearRemoteMediaMemory = vi.fn();
  const handlers = makeHandlers({ clearRemoteMediaMemory });
  const scan = await handlers.scan({ scope: 'remote-media', draftUrls: [live.url] });
  expect(scan.cache.evictable.map((entry) => entry.hash)).toEqual([remote.hash, shared.hash]);
  expect(scan.cache.evictable.find(entry => entry.hash === shared.hash)?.bytes).toBe(0);
  expect(scan.zeroRef.hashes).toEqual([]);
  const result = await handlers.cleanup({
    scope: 'remote-media', draftUrls: [live.url],
    evictCacheHashes: [remote, other, shared, pinned, live].map((entry) => entry.hash),
    zeroRefHashes: [pinned.hash], deadDirNames: ['images'], cleanTmpFiles: true,
  });
  expect(result.cacheEvicted.deleted).toBe(1);
  expect(result.freedBytes).toBe(remote.bytes);
  expect(await ledger.getBlobInfo(remote.hash, db)).toBeNull();
  for (const row of [other, shared, pinned, live]) expect(await ledger.getBlobInfo(row.hash, db)).not.toBeNull();
  expect(await ledger.getIntegrationCacheHash(`remote-media:${shared.hash}`, db)).toBeNull();
  expect(await ledger.getIntegrationCacheHash(`other:${shared.hash}`, db)).toBe(shared.hash);
  expect(fs.readFileSync(blobStore.resolveHashRef(shared.hash, shared.ext).absPath).toString()).toBe('shared');
  for (const row of [pinned, live])
    expect(await ledger.getIntegrationCacheHash(`remote-media:${row.hash}`, db)).toBe(row.hash);
  expect(clearRemoteMediaMemory).toHaveBeenCalledTimes(2);
  expect((await handlers.scan({ scope: 'remote-media', draftUrls: [live.url] })).cache.evictable).toEqual([]);
  expect((await scanCache({ live: new Set([live.hash]), limitBytes: 0 }, db)).evictable.map(row => row.hash))
    .toContain(shared.hash);
  expect((await evictCacheBlobs({ hashes: [shared.hash], live: new Set() }, db)).deleted).toBe(1);
});

async function seedBlob(
  content: string,
  opts?: { isCache?: boolean; aged?: boolean; mimeType?: string },
): Promise<{ hash: string; ext: string; bytes: number; url: string }> {
  const written = await blobStore.writeBlob({
    buffer: Buffer.from(content),
    mimeType: opts?.mimeType ?? 'image/png',
  });
  await ledger.recordBlob(
    {
      hash: written.hash,
      ext: written.ext,
      mimeType: written.mimeType,
      bytes: written.bytes,
      isCache: opts?.isCache ?? false,
    },
    db,
  );
  if (opts?.aged) {
    const past = Date.now() - OLD_MS;
    const { eq } = await import('drizzle-orm');
    await db
      .update(schema.mediaBlobs)
      .set({ createdAt: past, lastAccessAt: past })
      .where(eq(schema.mediaBlobs.hash, written.hash))
      .run();
  }
  return written;
}

function makeHandlers(overrides?: {
  queueTexts?: string[];
  snapshotPayloads?: string[];
  registeredDraftUrls?: string[];
  getRegisteredDraftUrls?: () => string[];
  openLegacyImagesDir?: () => Promise<boolean>;
  clearLegacyImagesDir?: () => Promise<void>;
  openChatAttachmentsDir?: () => Promise<boolean>;
  clearChatAttachmentsDir?: () => Promise<void>;
  getLegacyImagesDirStats?: StorageIpcDeps['getLegacyImagesDirStats'];
  getChatAttachmentsDirStats?: StorageIpcDeps['getChatAttachmentsDirStats'];
  clearRemoteMediaMemory?: () => void;
}) {
  return createStorageIpcHandlers({
    getQueueScanTexts: () => overrides?.queueTexts ?? [],
    loadSnapshotPayloads: async () => overrides?.snapshotPayloads ?? [],
    getRegisteredDraftUrls: overrides?.getRegisteredDraftUrls ?? (() => overrides?.registeredDraftUrls ?? []),
    db,
    legacyRootDir: legacyRoot,
    openLegacyImagesDir: overrides?.openLegacyImagesDir ?? (async () => false),
    clearLegacyImagesDir: overrides?.clearLegacyImagesDir ?? (async () => undefined),
    openChatAttachmentsDir: overrides?.openChatAttachmentsDir ?? (async () => false),
    clearChatAttachmentsDir: overrides?.clearChatAttachmentsDir ?? (async () => undefined),
    getLegacyImagesDirStats: overrides?.getLegacyImagesDirStats,
    getChatAttachmentsDirStats: overrides?.getChatAttachmentsDirStats,
    clearRemoteMediaMemory: overrides?.clearRemoteMediaMemory,
  });
}

describe('stats(占用总览)', () => {
  it.each(['getLegacyImagesDirStats', 'getChatAttachmentsDirStats'] as const)(
    'sanitizes %s failures without changing the query fallback',
    async (source) => {
      const privatePath = path.join(legacyRoot, 'private-cache');
      const getStats = vi.fn()
        .mockRejectedValueOnce(new Error(`EACCES: permission denied, scandir '${privatePath}'`))
        .mockResolvedValue({ bytes: 12, fileCount: 1 });
      const handlers = makeHandlers({ [source]: getStats });

      const failed = await handlers.stats();
      expect(failed).toMatchObject({
        success: false,
        error: 'storage statistics unavailable',
        blobs: { totalBytes: 0 },
        fixedCaches: {
          legacyImages: { bytes: 0, fileCount: 0 },
          chatAttachments: { bytes: 0, fileCount: 0 },
        },
      });
      expect(JSON.stringify(failed)).not.toContain(privatePath);
      expect((await handlers.stats()).success).toBe(true);
    },
  );

  it('账面统计 + 历史兼容层占用 + 死目录状态', async () => {
    const a = await seedBlob('stats-a');
    const c = await seedBlob('stats-cache', { isCache: true });
    fs.mkdirSync(path.join(legacyRoot, 'feishu-media'), { recursive: true });
    fs.writeFileSync(path.join(legacyRoot, 'feishu-media', 'x.png'), 'legacy');

    const res = await makeHandlers().stats();
    expect(res.success).toBe(true);
    expect(res.blobs.totalCount).toBe(2);
    expect(res.blobs.totalBytes).toBe(a.bytes + c.bytes);
    expect(res.blobs.cacheBytes).toBe(c.bytes);
    expect(res.legacy.bytes).toBe(0);
    expect(res.deadDirs).toHaveLength(3);
  });
});

describe('scan(清理预检:三个暂存区保护贯通)', () => {
  it.each([
    ['no active account', 'Outbox requires an account'],
    ['account boundary pending', 'Account boundary is changing'],
    ['corrupt outbox file', 'Unexpected end of JSON input'],
  ] as const)('continues storage operations in a protected mode for %s', async (state, _message) => {
    const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
    const dir = path.join(tmpUserData, 'owners', state.replaceAll(' ', '-'));
    const file = path.join(dir, 'desktop-remote-outbox.json');
    if (state === 'corrupt outbox file') {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, '{');
    }
    const store = createDesktopRemoteOutboxStore({
      resolveOwnerScope: () => 'owner-a',
      resolveFilePath: () => {
        if (state === 'no active account') throw new Error('Outbox requires an account');
        return file;
      },
      isBoundaryPending: () => state === 'account boundary pending',
    });
    const doomed = await seedBlob('protected-' + state, { aged: true });
    const handlers = makeHandlers({ getRegisteredDraftUrls: () => store.getAllProtectedMediaUrlsSync() });
    const scan = await handlers.scan({ draftUrls: [] });
    try {
      expect(scan).toMatchObject({ success: true, protectionComplete: false, zeroRef: { hashes: [doomed.hash] } });
      const cleanup = await handlers.cleanup({
        draftUrls: [], zeroRefHashes: [doomed.hash], evictCacheHashes: [],
        deadDirNames: [], cleanTmpFiles: false,
      });
      expect(cleanup.protectionComplete).toBe(false);
      expect(cleanup.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(await ledger.getBlobInfo(doomed.hash, db)).not.toBeNull();
    } finally {
      fs.rmSync(path.join(tmpUserData, 'owners'), { recursive: true, force: true });
    }
  });

  it('草稿 URL / 内存队列 / 快照 payload 里的指纹全部被保护', async () => {
    const doomed = await seedBlob('scan-doomed', { aged: true });
    const inDraft = await seedBlob('scan-draft', { aged: true });
    const inQueue = await seedBlob('scan-queue', { aged: true });
    const inSnapshot = await seedBlob('scan-snapshot', { aged: true });

    const res = await makeHandlers({
      queueTexts: [JSON.stringify({ images: [{ url: inQueue.url }] })],
      snapshotPayloads: [JSON.stringify([{ chatMessage: { images: [{ url: inSnapshot.url }] } }])],
    }).scan({ draftUrls: [inDraft.url] });

    expect(res.success).toBe(true);
    expect(res.zeroRef.hashes).toEqual([doomed.hash]);
    expect(res.zeroRef.protectedCount).toBe(3);
  });

  it('全窗口草稿登记表里的指纹同样被保护(多窗口:发起窗口带不上别的窗口的草稿)', async () => {
    const doomed = await seedBlob('scan-doomed-2', { aged: true });
    const otherWindow = await seedBlob('scan-other-window', { aged: true });
    const res = await makeHandlers({
      registeredDraftUrls: [otherWindow.url],
    }).scan({ draftUrls: [] });
    expect(res.zeroRef.hashes).toEqual([doomed.hash]);
    expect(res.zeroRef.protectedCount).toBe(1);
  });
});

describe('cleanup(执行:全类别 + 执行时重新取证)', () => {
  it.each([1, 2])('counts a failed removal among %i stale temporary files and retries only the remainder', async count => {
    const handlers = makeHandlers();
    const bucket = path.join(tmpUserData, 'cindy-media', 'blobs', 'ab');
    fs.mkdirSync(bucket, { recursive: true });
    const past = new Date(Date.now() - OLD_MS);
    const files = Array.from({ length: count }, (_, i) => path.join(bucket, `.tmp-old-${i}`));
    for (const file of files) {
      fs.writeFileSync(file, 'stale');
      fs.utimesSync(file, past, past);
    }
    const fresh = path.join(bucket, '.tmp-writing');
    fs.writeFileSync(fresh, 'fresh');
    const params = { draftUrls: [], zeroRefHashes: [], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: true };
    expect(await handlers.scan({ draftUrls: [] })).toMatchObject({ success: true, tmpFileCount: count });
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(new Error('busy'));
    try {
      expect(await handlers.cleanup(params)).toMatchObject({
        protectionComplete: true, tmpFilesRemoved: count - 1, tmpFilesSkipped: 1, freedBytes: (count - 1) * 5,
      });
      expect(files.filter(file => fs.existsSync(file))).toEqual([unlink.mock.calls[0][0]]);
    } finally {
      unlink.mockRestore();
    }
    expect(await handlers.scan({ draftUrls: [] })).toMatchObject({ success: true, tmpFileCount: 1 });
    expect(await handlers.cleanup(params)).toMatchObject({
      protectionComplete: true, tmpFilesRemoved: 1, tmpFilesSkipped: 0, freedBytes: 5,
    });
    expect(files.some(file => fs.existsSync(file))).toBe(false);
    expect(fs.readFileSync(fresh, 'utf8')).toBe('fresh');
  });
  it('reports a single expired 1 MiB file once and finds nothing on rescan', async () => {

    const bytes = 1024 * 1024;
    const file = seedStaleTmp(bytes);
    const handlers = makeHandlers();
    const params = { draftUrls: [], zeroRefHashes: [], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: true };
    expect(await handlers.scan({ draftUrls: [] })).toMatchObject({ success: true, tmpFileCount: 1 });
    const result = await handlers.cleanup(params);
    expect(fs.existsSync(file)).toBe(false);
    expect(await handlers.scan({ draftUrls: [] })).toMatchObject({ success: true, tmpFileCount: 0 });
    expect(result).toMatchObject({ tmpFilesRemoved: 1, tmpFilesSkipped: 0, freedBytes: bytes });
    expect(await handlers.cleanup(params)).toMatchObject({ tmpFilesRemoved: 0, freedBytes: 0 });
  });

  it.each(['zeroRef', 'cacheEvicted', 'protected'] as const)(
    'counts a stale temporary link and its %s blob only when the last link is removed',
    async (category) => {
      const bytes = 1024 * 1024;
      const isCache = category === 'cacheEvicted';
      const keepBlob = category === 'protected';
      const blob = await seedBlob('x'.repeat(bytes), { aged: true, isCache });
      const { absPath } = blobStore.resolveHashRef(blob.hash, blob.ext);
      const tmpPath = path.join(path.dirname(absPath), '.tmp-published');
      fs.linkSync(absPath, tmpPath);
      fs.utimesSync(tmpPath, 1, 1);

      const result = await makeHandlers().cleanup({
        draftUrls: keepBlob ? [blob.url] : [],
        zeroRefHashes: isCache ? [] : [blob.hash],
        evictCacheHashes: isCache ? [blob.hash] : [],
        deadDirNames: [],
        cleanTmpFiles: true,
      });

      expect(fs.existsSync(tmpPath)).toBe(false);
      expect(fs.existsSync(absPath)).toBe(keepBlob);
      expect(result.tmpFilesRemoved).toBe(1);
      expect(result[isCache ? 'cacheEvicted' : 'zeroRef'].deleted).toBe(keepBlob ? 0 : 1);
      expect(result.freedBytes).toBe(keepBlob ? 0 : bytes);
    },
  );

  it('keeps first-batch temporary bytes once when protection fails in the next batch', async () => {
    const tmpBytes = 73;
    seedStaleTmp(tmpBytes);
    const first = await seedBlob('first', { aged: true });
    const second = await seedBlob('second', { aged: true });
    const getRegisteredDraftUrls = vi.fn<() => string[]>()
      .mockReturnValueOnce([])
      .mockImplementation(() => { throw new Error('Draft protection unavailable'); });
    const handlers = makeHandlers({ getRegisteredDraftUrls });
    const cleanup = vi.fn(handlers.cleanup);
    const result = await cleanupStorageInBatches(cleanup, {
      readDraftUrls: () => [], isCurrent: () => true, zeroRefHashes: [first.hash, second.hash],
      evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: true,
    }, 1);
    expect(cleanup.mock.calls.map(([params]) => params.cleanTmpFiles)).toEqual([true, false]);
    expect(result).toMatchObject({ protectionComplete: false, zeroRef: { deleted: 1, skipped: 1 },
      tmpFilesRemoved: 1, tmpFilesSkipped: 0, freedBytes: first.bytes + tmpBytes });
    expect(await ledger.getBlobInfo(second.hash, db)).not.toBeNull();
  });

  it('keeps temporary file counts when draft protection expires during cleanup', async () => {
    const bucket = path.join(tmpUserData, 'cindy-media', 'blobs', 'ab');
    fs.mkdirSync(bucket, { recursive: true });
    const past = new Date(Date.now() - OLD_MS);
    const files = ['.tmp-first', '.tmp-second'].map(name => path.join(bucket, name));
    for (const file of files) {
      fs.writeFileSync(file, 'stale');
      fs.utimesSync(file, past, past);
    }
    let draftRevision = 0;
    const handlers = createStorageIpcHandlers({
      db, legacyRootDir: legacyRoot,
      getQueueScanTexts: () => [],
      loadSnapshotPayloads: async () => [],
      getRegisteredDraftUrls: () => [],
      draftRevision: () => draftRevision,
    });
    const remove = fs.promises.unlink.bind(fs.promises);
    const unlink = vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async (...args) => {
      await remove(...args);
      draftRevision++;
    });
    try {
      expect(await handlers.cleanup({
        draftUrls: [], zeroRefHashes: [], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: true,
      })).toMatchObject({ protectionComplete: false, tmpFilesRemoved: 1, tmpFilesSkipped: 1, freedBytes: 5 });
      expect(unlink).toHaveBeenCalledTimes(1);
      expect(files.filter(file => fs.existsSync(file))).toHaveLength(1);
    } finally {
      unlink.mockRestore();
    }
  });

  it('withholds legacy directories and tmp files while protection is incomplete', async () => {
    const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
    const outboxDir = path.join(tmpUserData, 'owners', 'queued-owner');
    const outboxFile = path.join(outboxDir, 'desktop-remote-outbox.json');
    const legacyDir = path.join(legacyRoot, 'mivo');
    const queuedAttachment = path.join(legacyDir, 'queued.txt');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(queuedAttachment, 'queued-bytes');
    const stale = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    fs.utimesSync(queuedAttachment, stale, stale);
    const staleTmp = seedStaleTmp(3);

    let boundaryPending = false;
    const store = createDesktopRemoteOutboxStore({
      resolveOwnerScope: () => 'owner-a',
      resolveFilePath: () => outboxFile,
      isBoundaryPending: () => boundaryPending,
    });
    await store.upsert({
      kind: 'message', id: 'message:s:c', deviceId: 'device', sessionId: 's', clientId: 'c',
      createdAt: Date.now(), updatedAt: Date.now(), localSeq: 0, deliveryMode: 'queue', state: 'queued',
      queued: {
        clientId: 'c', content: '', createdAt: 'now',
        attachments: [{
          id: 'att', name: 'queued.txt', path: queuedAttachment, ext: '.txt', size: 12,
          category: 'file', mimeType: 'text/plain',
        }],
      },
    });
    boundaryPending = true;
    const handlers = makeHandlers({
      getRegisteredDraftUrls: () => store.getAllProtectedMediaUrlsSync(),
    });

    const cleanup = await handlers.cleanup({
      draftUrls: [], zeroRefHashes: [], evictCacheHashes: [],
      deadDirNames: ['mivo'], cleanTmpFiles: true,
    });

    expect(cleanup.protectionComplete).toBe(false);
    expect(cleanup.deadDirs).toEqual({ removed: [], skipped: ['mivo'], freedBytes: 0 });
    expect(cleanup.tmpFilesRemoved).toBe(0);
    expect(cleanup.tmpFilesSkipped).toBe(1);
    expect(cleanup.freedBytes).toBe(0);
    expect(fs.readFileSync(queuedAttachment, 'utf8')).toBe('queued-bytes');
    expect(fs.existsSync(staleTmp)).toBe(true);
    expect(JSON.parse(fs.readFileSync(outboxFile, 'utf8')).records).toHaveLength(1);

    boundaryPending = false;
    expect(await store.list()).toHaveLength(1);
  });

  it('keeps media referenced by a malformed live draft while protection is incomplete', async () => {
    const { createComposerDraftStore } = await import('../../maker-host/composerDraftsCore.js');
    const referenced = await seedBlob('malformed-draft', { aged: true });
    const draftsFile = path.join(tmpUserData, 'owners', 'draft-owner', 'composer-drafts.json');
    fs.mkdirSync(path.dirname(draftsFile), { recursive: true });
    const store = createComposerDraftStore({
      resolveOwnerScope: () => 'draft-owner',
      resolveProfileRoot: () => tmpUserData,
      resolveFilePath: () => draftsFile,
    });
    await store.mutate({
      op: 'addAttachment', sessionKey: 'draft-session',
      attachment: { id: 'att', name: 'photo.png', mimeType: 'image/png', size: referenced.bytes, ext: referenced.ext, category: 'image', mediaUrl: referenced.url },
    }, { caller: 'local' });
    const persisted = JSON.parse(fs.readFileSync(draftsFile, 'utf8'));
    persisted.drafts['draft-session'].revision = 'invalid';
    fs.writeFileSync(draftsFile, JSON.stringify(persisted));

    try {
      const result = await makeHandlers({ getRegisteredDraftUrls: () => store.getAllProtectedMediaUrlsSync() }).cleanup({
        draftUrls: [], zeroRefHashes: [referenced.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
      });

      expect(result.protectionComplete).toBe(false);
      expect(result.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(await ledger.getBlobInfo(referenced.hash, db)).not.toBeNull();
    } finally {
      fs.rmSync(path.dirname(draftsFile), { recursive: true, force: true });
    }
  });

  it('零引用/缓存逐出/死目录/tmp 一次执行,汇总释放量', async () => {
    const doomed = await seedBlob('clean-doomed', { aged: true });
    const cacheBlob = await seedBlob('clean-cache', { isCache: true });
    const deadDir = path.join(legacyRoot, '@cindy/image-media');
    fs.mkdirSync(deadDir, { recursive: true });
    const deadFile = path.join(deadDir, 'a.png');
    fs.writeFileSync(deadFile, 'dead');
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(deadFile, old, old);

    const result = await makeHandlers().cleanup({
      draftUrls: [],
      zeroRefHashes: [doomed.hash],
      evictCacheHashes: [cacheBlob.hash],
      deadDirNames: ['@cindy/image-media'],
      cleanTmpFiles: false,
    });

    expect(result.zeroRef.deleted).toBe(1);
    expect(result.cacheEvicted.deleted).toBe(1);
    expect(result.deadDirs.removed).toEqual(['@cindy/image-media']);
    expect(result.freedBytes).toBe(doomed.bytes + cacheBlob.bytes + 4);
    expect(fs.existsSync(deadDir)).toBe(false);
  });

  it('执行时草稿里新增的指纹被重新取证保护(不吃 scan 时的旧活引用集)', async () => {
    const b = await seedBlob('clean-late-draft', { aged: true });
    const result = await makeHandlers().cleanup({
      draftUrls: [b.url],
      zeroRefHashes: [b.hash],
      evictCacheHashes: [],
      deadDirNames: [],
      cleanTmpFiles: false,
    });
    expect(result.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(await ledger.getBlobInfo(b.hash, db)).not.toBeNull();
  });

  it('reports bytes already freed when a later draft update interrupts cleanup', async () => {
    const removed = await seedBlob('free-first', { aged: true });
    const retained = await seedBlob('keep-after-update', { aged: true });
    const removeBlobFile = blobStore.deleteBlobFile;
    let draftRevision = 0;
    const deleteBlobFile = vi.spyOn(blobStore, 'deleteBlobFile').mockImplementation(async (...args) => {
      await removeBlobFile(...args);
      draftRevision++;
    });
    try {
      const handlers = createStorageIpcHandlers({
        db, legacyRootDir: legacyRoot,
        getQueueScanTexts: () => [],
        loadSnapshotPayloads: async () => [],
        getRegisteredDraftUrls: () => draftRevision ? [retained.url] : [],
        draftRevision: () => draftRevision,
      });
      const result = await handlers.cleanup({
        draftUrls: [], zeroRefHashes: [removed.hash, retained.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
      });
      expect(result.protectionComplete).toBe(false);
      expect(result.zeroRef).toEqual({ deleted: 1, freedBytes: removed.bytes, skipped: 1 });
      expect(result.freedBytes).toBe(removed.bytes);
      expect(await ledger.getBlobInfo(retained.hash, db)).not.toBeNull();
      expect(fs.readFileSync(blobStore.resolveHashRef(retained.hash, retained.ext).absPath, 'utf8')).toBe('keep-after-update');
      expect(deleteBlobFile).toHaveBeenCalledTimes(1);
    } finally {
      deleteBlobFile.mockRestore();
    }
  });

  it.each(['draft', 'memory'] as const)(
    'reports interrupted remote-media cleanup when %s protection changes mid-eviction',
    async (cause) => {
      const removed = await seedBlob(`remote-free-${cause}`, { isCache: true });
      const retained = await seedBlob(`remote-keep-${cause}`, { isCache: true });
      for (const row of [removed, retained]) await ledger.addRef({
        hash: row.hash, refKind: 'integration-cache', refId: `remote-media:${row.hash}`,
        originId: 'remote-media', originKind: 'integration',
      }, db);
      const removeBlobFile = blobStore.deleteBlobFile;
      let draftRevision = 0;
      let memoryVersion = 0;
      const deleteBlobFile = vi.spyOn(blobStore, 'deleteBlobFile').mockImplementation(async (...args) => {
        await removeBlobFile(...args);
        if (cause === 'draft') draftRevision++;
        else memoryVersion++;
      });
      try {
        const handlers = createStorageIpcHandlers({
          db, legacyRootDir: legacyRoot,
          getQueueScanTexts: () => [],
          loadSnapshotPayloads: async () => [],
          getRegisteredDraftUrls: () => draftRevision ? [retained.url] : [],
          draftRevision: () => draftRevision,
          clearRemoteMediaMemory: () => {
            const stamp = memoryVersion;
            return () => { if (memoryVersion !== stamp) throw new Error('memory repopulated'); };
          },
        });
        const result = await handlers.cleanup({
          scope: 'remote-media', draftUrls: [], zeroRefHashes: [],
          evictCacheHashes: [removed.hash, retained.hash], deadDirNames: [], cleanTmpFiles: false,
        });
        expect(result.protectionComplete).toBe(false);
        expect(result.cacheEvicted).toEqual({ deleted: 1, freedBytes: removed.bytes, skipped: 1 });
        expect(result.freedBytes).toBe(removed.bytes);
        expect(await ledger.getBlobInfo(retained.hash, db)).not.toBeNull();
        expect(fs.readFileSync(blobStore.resolveHashRef(retained.hash, retained.ext).absPath, 'utf8'))
          .toBe(`remote-keep-${cause}`);
        expect(deleteBlobFile).toHaveBeenCalledTimes(1);
      } finally {
        deleteBlobFile.mockRestore();
      }
    },
  );

  it('params 缺失抛 INVALID_PARAMS(规则 13)', async () => {
    await expect(
      makeHandlers().cleanup(undefined as never),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });
});

describe('reconcile(体检只报不删)', () => {
  it('坏账计数与样例返回,数据不动', async () => {
    const missing = await seedBlob('recon-missing');
    fs.rmSync(
      path.join(
        tmpUserData,
        'cindy-media',
        'blobs',
        missing.hash.slice(0, 2),
        `${missing.hash}${missing.ext}`,
      ),
    );
    const res = await makeHandlers().reconcile();
    expect(res.success).toBe(true);
    expect(res.missingCount).toBe(1);
    expect(res.missingSamples).toEqual([`${missing.hash}${missing.ext}`]);
    expect(await ledger.getBlobInfo(missing.hash, db)).not.toBeNull();
  });
});

describe('fixed cache directories', () => {
  it('opens only through the fixed-purpose main dependency', async () => {
    const openLegacyImagesDir = vi.fn(async () => true);
    const result = await makeHandlers({ openLegacyImagesDir }).openLegacyImagesDir();

    expect(result).toEqual({ opened: true });
    expect(openLegacyImagesDir).toHaveBeenCalledWith();
  });

  it('opens the chat attachment root only through its fixed-purpose main dependency', async () => {
    const openChatAttachmentsDir = vi.fn(async () => true);
    const result = await makeHandlers({ openChatAttachmentsDir }).openChatAttachmentsDir();

    expect(result).toEqual({ opened: true });
    expect(openChatAttachmentsDir).toHaveBeenCalledWith();
  });

  it('clears both roots without collecting live refs or reading storage data', async () => {
    const getQueueScanTexts = vi.fn(() => {
      throw new Error('fixed directory cleanup must not collect queue refs');
    });
    const loadSnapshotPayloads = vi.fn(async () => {
      throw new Error('fixed directory cleanup must not load snapshots');
    });
    const clearLegacyImagesDir = vi.fn(async () => undefined);
    const clearChatAttachmentsDir = vi.fn(async () => undefined);
    const handlers = createStorageIpcHandlers({
      getQueueScanTexts,
      loadSnapshotPayloads,
      clearLegacyImagesDir,
      clearChatAttachmentsDir,
    });

    await expect(handlers.clearLegacyImagesDir()).resolves.toBeUndefined();
    await expect(handlers.clearChatAttachmentsDir()).resolves.toBeUndefined();

    expect(clearLegacyImagesDir).toHaveBeenCalledWith();
    expect(clearChatAttachmentsDir).toHaveBeenCalledWith();
    expect(getQueueScanTexts).not.toHaveBeenCalled();
    expect(loadSnapshotPayloads).not.toHaveBeenCalled();
  });

  it('leaves Host image files alone while attached, and otherwise clears only after confirmation', async () => {
    const confirm = vi.fn(async () => true);
    const clear = vi.fn(async () => undefined);
    await expect(clearLegacyImagesFromWindow(true, confirm, clear)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect([confirm.mock.calls.length, clear.mock.calls.length]).toEqual([0, 0]);
    confirm.mockResolvedValueOnce(false);
    await expect(clearLegacyImagesFromWindow(false, confirm, clear)).resolves.toEqual({ cleared: false });
    expect(clear).not.toHaveBeenCalled();
    await expect(clearLegacyImagesFromWindow(false, confirm, clear)).resolves.toEqual({ cleared: true });
    expect(clear).toHaveBeenCalledOnce();
  });

  it('returns an IPC-safe error when a fixed directory cleanup fails', async () => {
    const handlers = makeHandlers({
      clearLegacyImagesDir: async () => {
        throw new Error('C:\\sensitive\\image-cache is locked');
      },
    });

    await expect(handlers.clearLegacyImagesDir()).rejects.toThrow(
      /\[INTERNAL\] failed to clear legacy image directory/,
    );
  });
});

describe('cleanup keeps media a committed document reports while protection is loading', () => {
  it.each([true, false])('withholds an aged blob reported by a replacement frame (cleanup root enrolled: %s)', async (enrolled) => {
    if (!enrolled) {
      const { filterOutboxCandidates } = await import('../outboxProtection.js');
      vi.mocked(filterOutboxCandidates).mockRestore();
    }
    const { EventEmitter } = await import('node:events');
    const registry = await import('../draftUrlRegistry');
    const blob = await seedBlob('navigated-draft', { aged: true });
    const original = { frameToken: 'first' };
    const sender = Object.assign(new EventEmitter(), { id: 91, mainFrame: original });
    const report = (frame: object, urls: string[]) =>
      registry.reportDraftUrls(sender as never, urls, frame as never);
    try {
      report(original, []);
      sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      sender.emit('did-fail-load', {}, -3, 'aborted', 'https://frame.example', false);
      expect(registry.getAllRegisteredDraftUrls).toThrow();
      sender.emit('did-stop-loading');
      const handlers = createStorageIpcHandlers({
        getQueueScanTexts: () => [],
        loadSnapshotPayloads: async () => {
          sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
          sender.mainFrame = { frameToken: 'second' };
          sender.emit('did-navigate');
          report(sender.mainFrame, [blob.url]);
          return [];
        },
        getRegisteredDraftUrls: registry.getAllRegisteredDraftUrls,
        draftRevision: registry.draftProtectionRevision,
        db,
        legacyRootDir: legacyRoot,
      });
      const result = await handlers.cleanup({
        draftUrls: [], zeroRefHashes: [blob.hash], evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
      });
      expect(result.protectionComplete).toBe(false);
      expect(result.zeroRef).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
      expect(await ledger.getBlobInfo(blob.hash, db)).not.toBeNull();
      expect(fs.readFileSync(blobStore.resolveHashRef(blob.hash, blob.ext).absPath, 'utf8')).toBe('navigated-draft');
    } finally {
      sender.emit('destroyed');
      registry.resetDraftUrlRegistry();
    }
  });
});
