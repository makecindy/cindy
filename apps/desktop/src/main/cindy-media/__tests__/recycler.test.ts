import { useIsolatedOutboxRoot } from './isolatedOutboxRoot.js';
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LedgerDb } from '../ledger';
import { createBlobStore } from '../blobStore';
import { touchMediaInvocationBlobs } from '../mediaInvocationStore.js';
import type { DbClient } from '../../localDb/client/DbClient.js';

let tmpUserData = '';

vi.mock('electron', () => ({
  app: { getPath: () => tmpUserData },
}));

vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshotStrict: vi.fn(async () => null) }));
vi.mock('../../device-link/mediaTransfer.desktop.js', () => ({ removeRemote: vi.fn(), downloadToFile: vi.fn() }));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const blobStore = await import('../blobStore.desktop');
const recycler = await import('../recycler');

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

beforeAll(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-recycler-test-'));
});

afterAll(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

beforeEach(() => {
  db = freshDb();
  fs.rmSync(path.join(tmpUserData, 'cindy-media'), { recursive: true, force: true });
  useIsolatedOutboxRoot(tmpUserData);
});

async function seedBlob(
  content: string,
  opts?: { isCache?: boolean; ageMs?: number },
): Promise<{ hash: string; ext: string; bytes: number }> {
  const written = await blobStore.writeBlob({
    buffer: Buffer.from(content),
    mimeType: 'image/png',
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
  if (opts?.ageMs) {
    const past = Date.now() - opts.ageMs;
    await db
      .update(schema.mediaBlobs)
      .set({ createdAt: past, lastAccessAt: past })
      .run();
  }
  return { hash: written.hash, ext: written.ext, bytes: written.bytes };
}

function blobPath(hash: string, ext: string): string {
  return path.join(tmpUserData, 'cindy-media', 'blobs', hash.slice(0, 2), `${hash}${ext}`);
}

const OLD = 100 * 60 * 60 * 1000;

describe('extractBlobHashes / collectLiveHashes(活引用取证)', () => {
  it('从任意文本抽取 cindy-media 指纹,三个来源合并', async () => {
    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    const h3 = 'c'.repeat(64);
    const live = await recycler.collectLiveHashes({
      draftUrls: [`cindy-media://blobs/${h1}.png`, 'xdt-image://old/ignored.png'],
      inMemoryQueueTexts: () => [JSON.stringify({ text: `看图 cindy-media://blobs/${h2}.jpg` })],
      snapshotPayloads: async () => [`[{"images":[{"url":"cindy-media://blobs/${h3}.webp"}]}]`],
    });
    expect(live).toEqual(new Set([h1, h2, h3]));
  });

  it('来源缺省 / 空文本不炸', async () => {
    await expect(recycler.collectLiveHashes({})).resolves.toEqual(new Set());
  });
});

describe('scanZeroRef(零引用候选)', () => {
  it('零引用+过缓冲期才候选;有引用/太新/活引用的排除', async () => {
    const candidate = await seedBlob('candidate', { ageMs: OLD });
    const referenced = await seedBlob('referenced', { ageMs: OLD });
    await ledger.addRef(
      { hash: referenced.hash, refKind: 'session-attachment', refId: 'sess-1' },
      db,
    );
    const fresh = await seedBlob('fresh');
    const drafted = await seedBlob('drafted', { ageMs: OLD });

    const now = Date.now();
    await db
      .update(schema.mediaBlobs)
      .set({ createdAt: now, lastAccessAt: now })
      .where(eq(schema.mediaBlobs.hash, fresh.hash))
      .run();

    const scan = await recycler.scanZeroRef({ live: new Set([drafted.hash]) }, db);
    expect(scan.hashes).toEqual([candidate.hash]);
    expect(scan.count).toBe(1);
    expect(scan.bytes).toBe(candidate.bytes);
    expect(scan.protectedCount).toBe(1);
  });
});

describe('deleteZeroRefBlobs(安全删除顺序)', () => {
  it('删账成功后删字节,统计释放量', async () => {
    const b = await seedBlob('doomed', { ageMs: OLD });
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(true);
    const result = await recycler.deleteZeroRefBlobs(
      { hashes: [b.hash], live: new Set() },
      db,
    );
    expect(result).toEqual({ deleted: 1, freedBytes: b.bytes, skipped: 0 });
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(false);
    expect(await ledger.getBlobInfo(b.hash, db)).toBeNull();
  });

  it('执行时才出现的引用让条件删账失败 → 跳过,文件保留', async () => {
    const b = await seedBlob('rescued', { ageMs: OLD });
    await ledger.addRef({ hash: b.hash, refKind: 'session-attachment', refId: 'sess-1' }, db);
    const result = await recycler.deleteZeroRefBlobs(
      { hashes: [b.hash], live: new Set() },
      db,
    );
    expect(result).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(true);
  });

  it('执行时在活引用集里 → 跳过(重新取证生效)', async () => {
    const b = await seedBlob('draft-live', { ageMs: OLD });
    const result = await recycler.deleteZeroRefBlobs(
      { hashes: [b.hash], live: new Set([b.hash]) },
      db,
    );
    expect(result.skipped).toBe(1);
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(true);
  });

  it('账里已无此指纹 → 跳过不炸', async () => {
    const result = await recycler.deleteZeroRefBlobs(
      { hashes: ['f'.repeat(64)], live: new Set() },
      db,
    );
    expect(result.skipped).toBe(1);
  });
});

describe('scanCache / evictCacheBlobs(cache 瘦身)', () => {
  it('counts the global cache budget while only evicting remote-file exclusive copies', async () => {
    const other = await seedBlob('foreign-cache', { isCache: true });
    const shared = await seedBlob('shared-cache', { isCache: true });
    const own = await seedBlob('own-cache', { isCache: true });
    const live = await seedBlob('live-cache', { isCache: true });
    const pinned = await seedBlob('pinned-file');
    for (const entry of [shared, own, live, pinned]) await ledger.addRef({
      hash: entry.hash, refKind: 'integration-cache', refId: `remote:${entry.hash}`,
      originId: 'remote-file',
    }, db);
    for (const entry of [other, shared]) await ledger.addRef({
      hash: entry.hash, refKind: 'integration-cache', refId: `other:${entry.hash}`,
      originId: 'other',
    }, db);
    const total = other.bytes + shared.bytes + own.bytes + live.bytes;
    const params = { live: new Set([live.hash]), integration: 'remote-file' };
    const under = await recycler.scanCache({ ...params, limitBytes: total }, db);
    expect(under).toMatchObject({ totalBytes: total, count: 4, excessBytes: 0, evictable: [] });
    const over = await recycler.scanCache({ ...params, limitBytes: total - own.bytes }, db);
    expect(over).toMatchObject({ totalBytes: total, count: 4, excessBytes: own.bytes });
    expect(over.evictable.map(entry => entry.hash)).toEqual([own.hash]);
    await recycler.evictCacheBlobs({ ...params, hashes: over.evictable.map(entry => entry.hash) }, db);
    expect((await recycler.scanCache({ ...params, limitBytes: total - own.bytes }, db)).excessBytes).toBe(0);
    expect((await recycler.scanCache({ ...params, limitBytes: 0 }, db)).evictable).toEqual([]);
    for (const entry of [other, shared, live, pinned])
      expect(fs.existsSync(blobPath(entry.hash, entry.ext))).toBe(true);
  });

  it('超限时按 LRU 头部凑够超限量;未超限不出候选', async () => {
    const a = await seedBlob('cache-a', { isCache: true });
    const b = await seedBlob('cache-b', { isCache: true });
    await db.update(schema.mediaBlobs).set({ lastAccessAt: 1000 }).where(eq(schema.mediaBlobs.hash, a.hash)).run();
    await db.update(schema.mediaBlobs).set({ lastAccessAt: 2000 }).where(eq(schema.mediaBlobs.hash, b.hash)).run();

    const total = a.bytes + b.bytes;
    const notOver = await recycler.scanCache({ live: new Set(), limitBytes: total + 1 }, db);
    expect(notOver.excessBytes).toBeLessThanOrEqual(0);
    expect(notOver.evictable).toEqual([]);

    const over = await recycler.scanCache({ live: new Set(), limitBytes: total - 1 }, db);
    expect(over.excessBytes).toBe(1);
    expect(over.evictable.map((e) => e.hash)).toEqual([a.hash]);
  });

  it('逐出删账删文件;integration-cache 索引行随 FK 级联消失', async () => {
    const b = await seedBlob('cache-evict', { isCache: true });
    await ledger.addRef(
      { hash: b.hash, refKind: 'integration-cache', refId: 'feishu:tok-1', originKind: 'integration' },
      db,
    );
    const result = await recycler.evictCacheBlobs({ hashes: [b.hash], live: new Set() }, db);
    expect(result.deleted).toBe(1);
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(false);
    expect(await ledger.getIntegrationCacheHash('feishu:tok-1', db)).toBeNull();
  });

  it('被非 cache 业务引用(pin 语义)的 blob 拒绝逐出——双保险', async () => {
    const b = await seedBlob('cache-pinned', { isCache: true });
    await ledger.addRef(
      { hash: b.hash, refKind: 'message', refId: 'msg-1', originSessionId: 'sess-1' },
      db,
    );
    const result = await recycler.evictCacheBlobs({ hashes: [b.hash], live: new Set() }, db);
    expect(result).toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(true);
  });

  it('pinBlob 降级后(isCache=false)不再出现在 cache 候选里', async () => {
    const b = await seedBlob('cache-downgraded', { isCache: true });
    await ledger.pinBlob(b.hash, db);
    const scan = await recycler.scanCache({ live: new Set(), limitBytes: 0 }, db);
    expect(scan.evictable.find((e) => e.hash === b.hash)).toBeUndefined();
  });
});

describe('reconcile(对账:只报不删)', () => {
  it('孤魂文件(盘有账无,超 1h)与坏账(账有盘无)都能报出;在途新文件豁免', async () => {
    const orphan = await blobStore.writeBlob({ buffer: Buffer.from('orphan'), mimeType: 'image/png' });
    const orphanAbs = blobPath(orphan.hash, orphan.ext);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(orphanAbs, old, old);

    const inflight = await blobStore.writeBlob({ buffer: Buffer.from('inflight'), mimeType: 'image/png' });

    const missing = await seedBlob('missing');
    fs.rmSync(blobPath(missing.hash, missing.ext));

    const report = await recycler.reconcile(db);
    expect(report.orphanFiles.map((o) => o.absPath)).toEqual([orphanAbs]);
    expect(report.missingFiles.map((m) => m.hash)).toEqual([missing.hash]);
    expect(report.orphanFiles.find((o) => o.absPath.includes(inflight.hash))).toBeUndefined();
    expect(fs.existsSync(orphanAbs)).toBe(true);
  });
});

describe('cleanupTmpFiles(.tmp 残留)', () => {
  function staleFile() {
    const dir = path.join(tmpUserData, 'cindy-media', 'blobs', 'ab');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '.tmp-old');
    fs.writeFileSync(file, 'stale', { flag: 'wx' });
    fs.utimesSync(file, 1, 1);
    return file;
  }

  it.each([false, true])('does not count a file lost after the age check (pinned=%s)', async pinnedMaintenance => {
    const store = createBlobStore({ getUserDataDir: () => tmpUserData, pinnedMaintenance });
    const file = staleFile();
    const stat = fsp.stat.bind(fsp);
    const probe = vi.spyOn(fsp, 'stat').mockImplementationOnce(async (...args: Parameters<typeof fsp.stat>) => {
      const observed = await stat(...args);
      if (args[0] === file) fs.unlinkSync(file);
      return observed;
    });
    try {
      expect(await store.cleanupTmpFiles(recycler.TMP_FILE_MAX_AGE_MS)).toEqual({ removed: 0, skipped: 1, freedBytes: 0 });
      expect(fs.existsSync(file)).toBe(false);
    } finally { probe.mockRestore(); }
  });

  it.each([false, true])('counts only the last link after a refused cleanup (pinned=%s)', async pinnedMaintenance => {
    const store = createBlobStore({ getUserDataDir: () => tmpUserData, pinnedMaintenance });
    const file = staleFile();
    fs.linkSync(file, path.join(path.dirname(file), '.tmp-other'));
    const refuse = () => { throw new Error('Protection changed'); };
    expect(await store.cleanupTmpFiles(recycler.TMP_FILE_MAX_AGE_MS, 'blobs', refuse))
      .toEqual({ removed: 0, skipped: 2, freedBytes: 0 });
    expect(await store.cleanupTmpFiles(recycler.TMP_FILE_MAX_AGE_MS)).toEqual({ removed: 2, skipped: 0, freedBytes: 5 });
  });

  it('只删超龄的 .tmp-*,新的留给在途写入', async () => {
    const seeded = await seedBlob('tmp-host');
    const dir = path.dirname(blobPath(seeded.hash, seeded.ext));
    const oldTmp = path.join(dir, '.tmp-old');
    const newTmp = path.join(dir, '.tmp-new');
    fs.writeFileSync(oldTmp, 'x');
    fs.writeFileSync(newTmp, 'y');
    const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(oldTmp, past, past);

    const result = await blobStore.cleanupTmpFiles(recycler.TMP_FILE_MAX_AGE_MS);
    expect(result).toEqual({ removed: 1, skipped: 0, freedBytes: 1 });
    expect(fs.existsSync(oldTmp)).toBe(false);
    expect(fs.existsSync(newTmp)).toBe(true);
  });
});

it('scopes automatic remote-file cleanup to its own unpinned cache, rechecking new borrowers at deletion', async () => {
  const own = await seedBlob('remote-only', { isCache: true });
  const shared = await seedBlob('shared-cache', { isCache: true });
  const pinned = await seedBlob('chat-attachment', { isCache: false });
  for (const entry of [own, shared, pinned]) await ledger.addRef({
    hash: entry.hash, refKind: 'integration-cache', refId: `remote-file:${entry.hash}`,
    originKind: 'integration', originId: 'remote-file',
  }, db);
  await ledger.addRef({ hash: shared.hash, refKind: 'integration-cache', refId: 'feishu:key',
    originKind: 'integration', originId: 'feishu' }, db);
  const scan = await recycler.scanCache({ live: new Set(), integration: 'remote-file', limitBytes: 0 }, db);
  expect(scan.evictable.map(entry => entry.hash)).toEqual([own.hash]);
  await ledger.addRef({ hash: own.hash, refKind: 'integration-cache', refId: 'other:key',
    originKind: 'integration', originId: 'other' }, db);
  const result = await recycler.evictCacheBlobs({ hashes: [own.hash, shared.hash, pinned.hash],
    live: new Set(), integration: 'remote-file' }, db);
  expect(result.deleted).toBe(0);
  for (const entry of [own, shared, pinned]) expect(fs.existsSync(blobPath(entry.hash, entry.ext))).toBe(true);
  await ledger.removeRefs({ refKind: 'integration-cache', refId: 'other:key' }, db);
  expect((await recycler.evictCacheBlobs({ hashes: [own.hash], live: new Set(), integration: 'remote-file' }, db)).deleted).toBe(1);
});

describe('shared outbox blob protection', () => {
  it('keeps a blob referenced by another owner draft until its tombstone is committed', async () => {
    const { createComposerDraftStore } = await import('../../maker-host/composerDraftsCore.js');
    const { withOutboxMediaLock, assertOutboxMediaAvailable } = await import('../outboxProtection.js');
    const { ownerScopedPath } = await import('../../dataOwnerPath.js');
    const blob = await seedBlob('shared-draft', { ageMs: OLD });
    const { url } = await blobStore.writeBlob({ buffer: Buffer.from('shared-draft'), mimeType: 'image/png' });
    const store = createComposerDraftStore({ resolveProfileRoot: () => tmpUserData, resolveOwnerScope: () => 'other',
      resolveFilePath: () => ownerScopedPath(tmpUserData, 'other', 'composer-drafts.json'),
      withMediaLock: withOutboxMediaLock, assertMediaAvailable: assertOutboxMediaAvailable });
    const attachment = { id: 'photo', name: 'photo.png', category: 'image', mimeType: 'image/png', ext: '.png', size: 12, mediaUrl: url };
    const add = () => store.mutate({ op: 'addAttachment', sessionKey: 'task', attachment }, { caller: 'local' });
    const clean = () => recycler.deleteZeroRefBlobs({ hashes: [blob.hash], live: new Set() }, db);
    await add();
    expect((await clean()).deleted).toBe(0);
    expect(fs.readFileSync(blobPath(blob.hash, blob.ext))).toEqual(Buffer.from('shared-draft'));
    await store.clearForLifecycle('task', 'sent');
    expect((await clean()).deleted).toBe(1);
    await expect(add()).rejects.toThrow('attachment is unavailable');
    expect((await store.listSnapshot()).drafts).toEqual([]);
  });

  it.each(['zero-ref', 'cache'] as const)('%s retains the other account’s committed bytes until removal succeeds', async mode => {
    const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
    const { withOutboxMediaLock, assertOutboxMediaAvailable } = await import('../outboxProtection.js');
    const { ownerScopedPath } = await import('../../dataOwnerPath.js');
    const file = (owner: string) => ownerScopedPath(tmpUserData, owner, 'desktop-remote-outbox.json');
    const store = (owner: string) => createDesktopRemoteOutboxStore({ resolveOwnerScope: () => owner,
      resolveFilePath: () => file(owner), withMediaLock: withOutboxMediaLock, assertMediaAvailable: assertOutboxMediaAvailable });
    const b = await seedBlob('pending-image', { ageMs: OLD, isCache: mode === 'cache' });
    const { url, deduplicated } = await blobStore.writeBlob({ buffer: Buffer.from('pending-image'), mimeType: 'image/png' });
    expect(deduplicated).toBe(true);
    const attachment = { id: 'att', name: 'pending.png', category: 'image', [mode === 'cache' ? 'annotationSourceUrl' : 'url']: url };
    const message = { clientId: 'c', content: '', createdAt: new Date().toISOString(), attachments: [attachment] };
    const item = { sessionId: 's', clientId: 'c', deviceId: 'peer', createdAt: Date.now(), updatedAt: Date.now(),
      ...(mode === 'cache' ? { kind: 'creation', firstMessage: message, createArgs: {} } : { kind: 'message', queued: message }) };
    const clean = () => (mode === 'cache' ? recycler.evictCacheBlobs : recycler.deleteZeroRefBlobs)({ hashes: [b.hash], live: new Set() }, db);
    const scan = mode === 'cache'
      ? (await recycler.scanCache({ live: new Set(), limitBytes: 0 }, db)).evictable.map(row => row.hash)
      : (await recycler.scanZeroRef({ live: new Set() }, db)).hashes;
    expect(scan).toContain(b.hash);
    await store('a').upsert(item);
    const saved = fs.readFileSync(file('a'));
    expect(await store('b').list()).toEqual([]);
    const verifyRetained = async () => {
      const result = await clean();
      expect(fs.readFileSync(blobPath(b.hash, b.ext))).toEqual(Buffer.from('pending-image'));
      expect(await ledger.getBlobInfo(b.hash, db)).not.toBeNull();
      expect(result.deleted).toBe(0);
    };
    await verifyRetained();
    expect(store('a').getAllProtectedMediaUrlsSync()).toEqual([url]);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('rename failed'); });
    try { await expect(store('a').removeSession('s')).rejects.toThrow('rename failed'); }
    finally { rename.mockRestore(); }
    expect(fs.readFileSync(file('a'))).toEqual(saved);
    await verifyRetained();
    const read = fsp.readFile.bind(fsp);
    const denial = vi.spyOn(fsp, 'readFile').mockImplementation((source, options) => {
      if (source === file('a')) throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
      return read(source, options);
    });
    try { await verifyRetained(); } finally { denial.mockRestore(); }
    fs.writeFileSync(file('a'), '{');
    fs.utimesSync(file('a'), 1, 1);
    await verifyRetained();
    await expect(store('a').list()).rejects.toThrow();
    const legacy = path.join(tmpUserData, 'desktop-remote-outbox.json');
    fs.writeFileSync(legacy, JSON.stringify({ version: 1, nextSeq: 2, records: [{ ...item, localSeq: 1, updatedAt: 1 }] }));
    fs.writeFileSync(file('a'), saved);
    expect(await store('a').removeSession('s')).toBe(1);
    await verifyRetained();
    fs.unlinkSync(legacy);
    const realDelete = blobStore.deleteBlobFile;
    let attempted: Promise<void> | undefined;
    const rm = vi.spyOn(blobStore, 'deleteBlobFile').mockImplementation(async (...args) => {
      const [hash, ext] = args;
      if (hash === b.hash && ext === b.ext) {
        expect(await ledger.getBlobInfo(b.hash, db)).toBeNull();
        attempted = expect(store('a').upsert(item)).rejects.toThrow('attachment is unavailable');
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      return realDelete(...args);
    });
    try {
      expect((await clean()).deleted).toBe(1);
      expect(attempted).toBeDefined();
      await attempted;
    } finally { rm.mockRestore(); }
    expect(await ledger.getBlobInfo(b.hash, db)).toBeNull();
    expect(fs.existsSync(blobPath(b.hash, b.ext))).toBe(false);
    expect(await store('a').list()).toEqual([]);
  });
});

it('reuses complete snapshots for 64 candidates and admits a waiting publisher between batches', async () => {
  const { filterOutboxCandidates, withOutboxMediaLock } = await import('../outboxProtection.js');
  const root = path.join(tmpUserData, 'owners');
  fs.rmSync(root, { recursive: true, force: true });
  const filename = 'desktop-remote-outbox.json';
  const files = Array.from({ length: 32 }, (_, i) => path.join(root, String(i), filename));
  const empty = JSON.stringify({ version: 1, nextSeq: 1, records: [] });
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, empty);
  }
  const hashes = Array.from({ length: 64 }, (_, i) => i.toString(16).padStart(64, '0'));
  const reads = vi.spyOn(fsp, 'readFile');
  let consumed = 0;
  let publishedAt = -1;
  let writer: Promise<void> | undefined;
  try {
    const skipped = await filterOutboxCandidates(hashes, async () => {
      consumed++;
      if (consumed === 1) writer = withOutboxMediaLock(async beforePublish => {
        beforePublish();
        publishedAt = consumed;
        const payload = { clientId: 'c', content: '', createdAt: 'now', attachments: [{
          id: 'a', category: 'image', name: 'n', url: `cindy-media://blobs/${hashes[63]}.png`,
        }] };
        fs.writeFileSync(files[0]!, JSON.stringify({ version: 1, nextSeq: 2, records: [{
          kind: 'message', deviceId: 'd', sessionId: 's', createdAt: 1, clientId: 'c', queued: payload,
        }] }));
      });
    });
    await writer;
    expect(publishedAt).toBe(8);
    expect(skipped).toBe(1);
    expect(consumed).toBe(63);
    expect(reads.mock.calls.filter(([file]) => String(file).endsWith(filename))).toHaveLength(33);
  } finally {
    reads.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['committed', 'damaged', 'removed'] as const)(
  'pre-acceptance rollback with another account’s %s outbox', async state => {
    const current = await import('../../localDb/client/current.js');

    const { materializeQueuedOssAttachmentsDeferred } = await import('../../maker-ipc/normalizeAttachments.desktop.js');
    const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
    const { withOutboxMediaLock, assertOutboxMediaAvailable } = await import('../outboxProtection.js');
    const dbA = db;
    const dbB = freshDb();
    const client = vi.spyOn(current, 'getDbClient').mockImplementation(() => ({ drizzle: db }) as ReturnType<typeof current.getDbClient>);
    const dir = path.join(tmpUserData, 'owners', 'rollback-a');
    const file = path.join(dir, 'desktop-remote-outbox.json');
    const store = createDesktopRemoteOutboxStore({ resolveOwnerScope: () => 'a', resolveFilePath: () => file,
      withMediaLock: withOutboxMediaLock, assertMediaAvailable: assertOutboxMediaAvailable });
    try {
      const bytes = 'queued image';
      const { hash, ext } = await seedBlob(bytes);
      const url = 'cindy-media://blobs/' + hash + ext;
      await store.upsert({ kind: 'message', sessionId: 's', clientId: 'c', deviceId: 'peer', createdAt: Date.now(), updatedAt: Date.now(),
        queued: { clientId: 'c', content: '', createdAt: 'now', attachments: [{ id: 'a', category: 'image', name: 'a.png', url }] } });
      if (state === 'damaged') fs.writeFileSync(file, '{');
      if (state === 'removed') await store.removeSession('s');
      db = dbB;
      const source = path.join(tmpUserData, 'local.png');
      fs.writeFileSync(source, bytes);
      const result = await materializeQueuedOssAttachmentsDeferred('b-session', {
        files: [{ category: 'image', path: source, mimeType: 'image/png', ext: '.png' }],
      });
      expect(result.materializedParts?.[0]?.refs).toContain(url);
      expect(await ledger.sessionCanRead(hash, 'b-session', dbB)).toBe(true);
      await result.cleanupBeforeAcceptance!();
      expect(await ledger.sessionCanRead(hash, 'b-session', dbB)).toBe(false);
      expect({ ledgerRetained: Boolean(await ledger.getBlobInfo(hash, dbB)), bytesRetained: fs.existsSync(blobPath(hash, ext)) })
        .toEqual({ ledgerRetained: state !== 'removed', bytesRetained: state !== 'removed' });
      if (state === 'removed') expect(fs.existsSync(blobPath(hash, ext))).toBe(false);
      else expect(fs.readFileSync(blobPath(hash, ext), 'utf8')).toBe(bytes);
      expect(await ledger.getBlobInfo(hash, dbA)).not.toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      client.mockRestore();
    }
  });

it('bounds publisher waiting with 128 slow sources and still consumes the candidate', async () => {
  const { filterOutboxCandidates, withOutboxMediaLock } = await import('../outboxProtection.js');
  const lock = await import('../../device-link/crossProcessLock.js');
  const root = path.join(tmpUserData, 'owners');
  const filename = 'desktop-remote-outbox.json';
  for (let i = 0; i < 128; i++) {
    const dir = path.join(root, String(i));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, filename), JSON.stringify({ version: 1, nextSeq: 1, records: [] }));
  }
  const locked = new AsyncLocalStorage<boolean>();
  let lockedStats = 0;
  let waited = -1;
  let publisher: Promise<void> | undefined;
  const actualLock = lock.withCrossProcessLock;
  const acquire = vi.spyOn(lock, 'withCrossProcessLock').mockImplementation((file, opts, task) =>
    actualLock(file, opts, async status => {
      if (!publisher) {
        const start = performance.now();
        publisher = withOutboxMediaLock(async () => { waited = performance.now() - start; });
      }
      return locked.run(true, () => task(status));
    }));
  const actualStat = fsp.lstat.bind(fsp);
  const probe = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args: Parameters<typeof fsp.lstat>) => {
    if (locked.getStore() && String(args[0]).startsWith(root + path.sep) && String(args[0]).endsWith(filename)) {
      lockedStats++;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    return actualStat(...args);
  });
  try {
    const consume = vi.fn(async () => {});
    expect(await filterOutboxCandidates(['one'], consume)).toBe(0);
    await publisher;
    expect(consume).toHaveBeenCalledExactlyOnceWith('one');
    console.info('128 sources / 1 candidate:', { lockedStats, publisherWaitMs: Math.round(waited), consumed: consume.mock.calls.length });
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(lockedStats).toBe(0);
  } finally {
    probe.mockRestore();
    acquire.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('revalidates a commit made after the final outbox stat and before unlink', async () => {
  const { withOutboxMediaLock, assertOutboxMediaAvailable } = await import('../outboxProtection.js');
  const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
  const file = path.join(tmpUserData, 'owners', 'race', 'desktop-remote-outbox.json');
  const store = createDesktopRemoteOutboxStore({ resolveOwnerScope: () => 'a', resolveFilePath: () => file,
    withMediaLock: withOutboxMediaLock, assertMediaAvailable: assertOutboxMediaAvailable });
  const { hash, ext } = await seedBlob('racing publish', { ageMs: OLD });
  const base = { kind: 'message', sessionId: 's', deviceId: 'peer', clientId: 'c', createdAt: Date.now(), updatedAt: Date.now() };
  const queued = { clientId: 'c', content: '', createdAt: 'now' };
  await store.upsert({ ...base, queued });
  const stat = fsp.lstat.bind(fsp);
  let samples = 0;
  const interleave = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args: Parameters<typeof fsp.lstat>) => {
    const observed = await stat(...args);
    if (args[0] === file && ++samples === 2) {
      await store.upsert({ ...base, queued: { ...queued, attachments: [{
        id: 'a', name: 'image.png', category: 'image', url: 'cindy-media://blobs/' + hash + ext,
      }] } });
    }
    return observed;
  });
  try {
    expect((await recycler.deleteZeroRefBlobs({ hashes: [hash], live: new Set() }, db)).deleted).toBe(0);
    expect(samples).toBeGreaterThanOrEqual(2);
    expect(await ledger.getBlobInfo(hash, db)).not.toBeNull();
    expect(fs.readFileSync(blobPath(hash, ext), 'utf8')).toBe('racing publish');
  } finally {
    interleave.mockRestore();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

it.each(['zero-ref', 'cache', 'old-root-lock'] as const)(
  'retains a mixed root when a legacy writer publishes during %s cleanup', async mode => {
    const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
    const { withCrossProcessLock } = await import('../../device-link/crossProcessLock.js');
    const dir = path.join(tmpUserData, 'owners', 'legacy-writer');
    const file = path.join(dir, 'desktop-remote-outbox.json');
    const legacy = createDesktopRemoteOutboxStore({
      resolveOwnerScope: () => 'other-account', resolveFilePath: () => file,
      ...(mode === 'old-root-lock' ? { withMediaLock: <T>(task: () => Promise<T>) =>
        withCrossProcessLock(path.join(tmpUserData, '.outbox-media.lock'), { label: 'outbox-media' }, async status => {
          if (!status.held) throw new Error('legacy writer failed to acquire root lock');
          return task();
        }) } : {}),
    });
    const bytes = 'mixed version bytes';
    const { hash, ext } = await seedBlob(bytes, { ageMs: OLD, isCache: mode === 'cache' });
    const url = 'cindy-media://blobs/' + hash + ext;
    const item = { kind: 'message', sessionId: 's', clientId: 'c', deviceId: 'peer', createdAt: Date.now(), updatedAt: Date.now() };
    const queued = { clientId: 'c', content: '', createdAt: 'now' };
    await legacy.upsert({ ...item, queued });
    const revision = path.join(tmpUserData, '.outbox-media-revision');
    fs.writeFileSync(revision, '0'.repeat(36));
    const publish = () => legacy.upsert({ ...item, queued: { ...queued,
      attachments: [{ id: 'a', category: 'image', name: 'a.png', url }] } });
    const stat = fsp.lstat.bind(fsp);
    let samples = 0;
    let published = false;
    const interleave = vi.spyOn(fsp, 'lstat').mockImplementation(async (...args: Parameters<typeof fsp.lstat>) => {
      const observed = await stat(...args);
      if (args[0] === file && ++samples === 1) {
        await publish();
        published = true;
      }
      return observed;
    });
    try {
      const clean = mode === 'cache' ? recycler.evictCacheBlobs : recycler.deleteZeroRefBlobs;
      const result = await clean({ hashes: [hash], live: new Set() }, db);
      expect(published).toBe(true);
      expect(samples).toBeGreaterThanOrEqual(2);
      expect((await legacy.list())[0]).toMatchObject({ queued: { attachments: [{ url }] } });
      expect(fs.readFileSync(revision, 'utf8')).toBe('0'.repeat(36));
      expect({ deleted: result.deleted, skipped: result.skipped, ledger: !!await ledger.getBlobInfo(hash, db), bytes: fs.existsSync(blobPath(hash, ext)) })
        .toEqual({ deleted: 0, skipped: 1, ledger: true, bytes: true });
      expect(fs.readFileSync(blobPath(hash, ext), 'utf8')).toBe(bytes);
    } finally {
      interleave.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

it('retains a mixed root when the recycler has no enrollment proof', async () => {
  const protection = await import('../outboxProtection.js');
  vi.mocked(protection.filterOutboxCandidates).mockRestore();
  const { createDesktopRemoteOutboxStore } = await import('../../maker-host/remoteOutboxStoreCore.js');
  const dir = path.join(tmpUserData, 'owners', 'legacy-writer-no-proof');
  const file = path.join(dir, 'desktop-remote-outbox.json');
  const legacy = createDesktopRemoteOutboxStore({
    resolveOwnerScope: () => 'other-account', resolveFilePath: () => file,
  });
  const bytes = 'mixed version bytes without proof';
  const { hash, ext } = await seedBlob(bytes, { ageMs: OLD });
  const url = 'cindy-media://blobs/' + hash + ext;
  const item = { kind: 'message', sessionId: 's', clientId: 'c', deviceId: 'peer', createdAt: Date.now(), updatedAt: Date.now() };
  const queued = { clientId: 'c', content: '', createdAt: 'now' };
  await legacy.upsert({ ...item, queued: { ...queued,
    attachments: [{ id: 'a', category: 'image', name: 'a.png', url }] } });
  const revision = path.join(tmpUserData, '.outbox-media-revision');
  fs.writeFileSync(revision, '0'.repeat(36));
  try {
    expect(await recycler.deleteZeroRefBlobs({ hashes: [hash], live: new Set() }, db))
      .toEqual({ deleted: 0, freedBytes: 0, skipped: 1 });
    expect(await ledger.getBlobInfo(hash, db)).not.toBeNull();
    expect(fs.readFileSync(blobPath(hash, ext), 'utf8')).toBe(bytes);
    expect(fs.readFileSync(revision, 'utf8')).toBe('0'.repeat(36));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('retains a replacement physical blob root at the same profile path', async () => {
  const physical = blobStore.getBlobsRoot();
  const original = physical + '-enrolled';
  fs.renameSync(physical, original);
  try {
    const bytes = 'replacement root';
    const entry = await seedBlob(bytes, { ageMs: OLD });
    const args = { hashes: [entry.hash], live: new Set<string>() };
    expect(await recycler.deleteZeroRefBlobs(args, db)).toMatchObject({ deleted: 0, skipped: 1 });
    expect(await ledger.getBlobInfo(entry.hash, db)).not.toBeNull();
    expect(fs.readFileSync(blobPath(entry.hash, entry.ext), 'utf8')).toBe(bytes);
  } finally {
    fs.rmSync(physical, { force: true, recursive: true });
    fs.renameSync(original, physical);
  }
});

it('protects pending media invocation receipt blobs past 72h until completed', async () => {
  const bytes = 'deferred provider buffer image';
  const entry = await seedBlob(bytes, { ageMs: OLD });
  const raw = (db as unknown as { session: { client: Database.Database } }).session.client;
  raw.exec(`
    CREATE TABLE media_invocations (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      model_id TEXT NOT NULL,
      capability TEXT NOT NULL,
      guide_revision TEXT NOT NULL,
      guide_json TEXT NOT NULL,
      state TEXT NOT NULL,
      task_id TEXT,
      response_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  const blobUrl = `cindy-media://blobs/${entry.hash}${entry.ext}`;
  raw.prepare(
    `INSERT INTO media_invocations (
       id, owner, model_id, capability, guide_revision, guide_json,
       state, task_id, response_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'inv-deferred-1',
    'cn:user-1',
    'provider-img',
    'image.generate',
    'rev-1',
    '{}',
    'pending',
    null,
    JSON.stringify({ xdt_image_urls: [blobUrl] }),
    Date.now() - OLD,
    Date.now() - OLD,
  );

  expect((await recycler.scanZeroRef({ live: new Set() }, db)).hashes).not.toContain(entry.hash);
  expect(await recycler.deleteZeroRefBlobs({ hashes: [entry.hash], live: new Set() }, db)).toEqual({
    deleted: 0,
    freedBytes: 0,
    skipped: 1,
  });
  expect(await ledger.getBlobInfo(entry.hash, db)).not.toBeNull();
  expect(fs.readFileSync(blobPath(entry.hash, entry.ext), 'utf8')).toBe(bytes);

  const dbClient = {
    exec: async (sqlText: string, params: unknown[] = [], preSend?: () => void) => {
      preSend?.();
      const result = raw.prepare(sqlText).run(...params);
      return { changes: result.changes };
    },
  } as unknown as DbClient;
  expect(await touchMediaInvocationBlobs(['f'.repeat(64)], dbClient)).toBe(false);
  expect(await touchMediaInvocationBlobs([entry.hash], dbClient)).toBe(true);
  raw.prepare("UPDATE media_invocations SET state = 'complete' WHERE id = ?").run('inv-deferred-1');

  expect(await ledger.getBlobInfo(entry.hash, db)).not.toBeNull();
  expect((await recycler.scanZeroRef({ live: new Set() }, db)).hashes).not.toContain(entry.hash);

  raw.prepare('UPDATE media_blobs SET last_access_at = ? WHERE hash = ?').run(Date.now() - OLD, entry.hash);
  expect((await recycler.scanZeroRef({ live: new Set() }, db)).hashes).toContain(entry.hash);
  expect(await recycler.deleteZeroRefBlobs({ hashes: [entry.hash], live: new Set() }, db)).toMatchObject({
    deleted: 1,
    skipped: 0,
  });
});
