import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { LedgerDb } from '../ledger';
import type { MediaRefCompensationScope } from '../refCompensationJournal.desktop';
import { fileSymlinkFixture } from './fileSymlinkFixture';
import { captureUnhandledRejections, createAsyncProxyLedgerDb, drainAsyncTurn } from './asyncProxyDb';
import { dataOwnerStorageKey } from '../../dataOwnerPath';

let tmpUserData = '';
const OWNER_ID = 'owner-a';
const OWNER_KEY = dataOwnerStorageKey(OWNER_ID);
const OWNER_SCOPE_KEY = 'cloud:owner-a:1';

const symlinkSupported = (() => {
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-media-ingest-symlink-probe-'));
  const target = path.join(probeRoot, 'target');
  const link = path.join(probeRoot, 'link');
  try {
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
})();

const symlinkIt = symlinkSupported ? it : it.skip;

vi.mock('electron', () => ({
  app: { getPath: () => tmpUserData },
}));

vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => OWNER_SCOPE_KEY,
  dataOwnerStorageKey: () => OWNER_KEY,
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: OWNER_ID, generation: 1 }),
  isAppSessionBoundaryPending: () => false,
}));

const schema = await import('../../localDb/schema');
const ledger = await import('../ledger');
const ingest = await import('../ingest');
const refCompensation = await import('../refCompensationJournal.desktop');

const MIGRATION_0070 = path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql');
const { default: migration0071 } = (await import('../../../../drizzle/scripts/0071_bright_ultron')) as {
  default: { run: (db: Database.Database) => void };
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]);
const PNG_HASH = createHash('sha256').update(PNG_BYTES).digest('hex');

function freshRawDb(): Database.Database {
  const raw = new Database(':memory:');
  raw.pragma('foreign_keys = ON');
  const sqlText = fs.readFileSync(MIGRATION_0070, 'utf8');
  for (const stmt of sqlText.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) raw.exec(trimmed);
  }
  migration0071.run(raw);
  return raw;
}

function freshDb(): LedgerDb {
  return drizzle(freshRawDb(), { schema }) as unknown as LedgerDb;
}

let db: LedgerDb;

beforeAll(async () => {
  tmpUserData = await fsp.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-media-ingest-test-')));
});

afterAll(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
});

beforeEach(() => {
  db = freshDb();
  fs.rmSync(path.join(tmpUserData, 'owners', OWNER_KEY, 'cindy-media', 'ref-compensation-v1'), {
    recursive: true,
    force: true,
  });
});

function compensationScope(): MediaRefCompensationScope {
  return refCompensation.captureMediaRefCompensationScope(OWNER_SCOPE_KEY);
}

function postCommitExpiringScope(
  journalDir: string,
  expiration: 'after-commit' | 'after-collection' = 'after-commit',
): MediaRefCompensationScope {
  let sawPendingMarker = false;
  let sawCommittedMarker = false;
  const scope: MediaRefCompensationScope = {
    journalDir,
    ownerStorageKey: OWNER_KEY,
    assertStillValid: () => {
      const markers = fs.existsSync(scope.journalDir)
        ? fs.readdirSync(scope.journalDir).filter((name) => name.endsWith('.json'))
        : [];
      if (markers.some((name) => name.endsWith('.pending.json'))) sawPendingMarker = true;
      if (sawPendingMarker && markers.some((name) => name.endsWith('.committed.json'))) {
        sawCommittedMarker = true;
        if (expiration === 'after-commit') throw new Error('owner changed after journal commit');
      }
      if (expiration === 'after-collection' && sawCommittedMarker && markers.length === 0) {
        throw new Error('owner changed after journal commit');
      }
    },
  };
  return scope;
}

function blobPathOf(hash: string, ext: string): string {
  return path.join(tmpUserData, 'cindy-media', 'blobs', hash.slice(0, 2), `${hash}${ext}`);
}

describe('ingestMedia(主路径)', () => {
  it('落盘 + blob 入账 + 挂引用,一次到位', async () => {
    const result = await ingest.ingestMedia(
      {
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [
          {
            refKind: 'session-attachment',
            refId: 'session-1',
            originSessionId: 'session-1',
            originKind: 'user',
          },
        ],
      },
      db,
    );
    expect(result.hash).toBe(PNG_HASH);
    expect(result.url).toBe(`cindy-media://blobs/${PNG_HASH}.png`);
    expect(result.deduplicated).toBe(false);
    expect(result.refIds).toHaveLength(1);
    expect(fs.existsSync(blobPathOf(PNG_HASH, '.png'))).toBe(true);

    const blobs = db.select().from(schema.mediaBlobs).all();
    expect(blobs).toHaveLength(1);
    expect(blobs[0].hash).toBe(PNG_HASH);
    expect(blobs[0].isCache).toBe(false);

    const refs = db.select().from(schema.mediaRefs).all();
    expect(refs).toHaveLength(1);
    expect(refs[0].refKind).toBe('session-attachment');
    expect(refs[0].refId).toBe('session-1');
    expect(refs[0].originSessionId).toBe('session-1');
  });

  it('isCache 透传到账本(集成缓存吃 cache 上限的依据)', async () => {
    await ingest.ingestMedia(
      { buffer: PNG_BYTES, mimeType: 'image/png', isCache: true, refs: [] },
      db,
    );
    const blobs = db.select().from(schema.mediaBlobs).all();
    expect(blobs[0].isCache).toBe(true);
  });

  it('多条引用一次挂上,refIds 一一对应', async () => {
    const result = await ingest.ingestMedia(
      {
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [
          { refKind: 'session-attachment', refId: 's-1' },
          { refKind: 'message', refId: 'm-1', originSessionId: 's-1' },
        ],
      },
      db,
    );
    expect(result.refIds).toHaveLength(2);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(2);
  });
});

describe('ingestMedia(全局去重)', () => {
  it('Host 文件分块入库，沿用相同指纹、去重和引用账本，不整体读入内存', async () => {
    const sourcePath = path.join(tmpUserData, 'download-fixture.png');
    fs.writeFileSync(sourcePath, PNG_BYTES);
    const fsp = await import('node:fs/promises');
    const readFile = vi.spyOn(fsp.default, 'readFile');
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      const first = await ingest.ingestMedia({
        filePath: sourcePath, mimeType: 'image/png',
        refs: [{ refKind: 'message', refId: 'download-message', originSessionId: 'download-session' }],
      }, db);
      const second = await ingest.ingestMedia({ buffer: PNG_BYTES, mimeType: 'image/png', refs: [] }, db);
      expect(first.hash).toBe(PNG_HASH);
      expect(first.bytes).toBe(PNG_BYTES.length);
      expect(first.url).toBe(second.url);
      expect(second.deduplicated).toBe(true);
      expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);
      expect(readFile).not.toHaveBeenCalled();
      expect(concat).not.toHaveBeenCalled();
      expect(fs.readFileSync(sourcePath)).toEqual(PNG_BYTES);
    } finally {
      readFile.mockRestore();
      concat.mockRestore();
      fs.rmSync(sourcePath, { force: true });
    }
  });

  it('cache 先入、非 cache 后到:去重命中时 isCache 降为 false(只降不升)', async () => {
    await ingest.ingestMedia(
      { buffer: PNG_BYTES, mimeType: 'image/png', isCache: true, refs: [] },
      db,
    );
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(true);
    await ingest.ingestMedia(
      {
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [{ refKind: 'session-attachment', refId: 's-1' }],
      },
      db,
    );
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(false);
    await ingest.ingestMedia(
      { buffer: PNG_BYTES, mimeType: 'image/png', isCache: true, refs: [] },
      db,
    );
    expect(db.select().from(schema.mediaBlobs).all()[0].isCache).toBe(false);
  });

  it('同内容第二次入库:一个文件、一行 blob、引用行累加', async () => {
    await ingest.ingestMedia(
      {
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [{ refKind: 'session-attachment', refId: 's-1' }],
      },
      db,
    );
    const again = await ingest.ingestMedia(
      {
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [{ refKind: 'session-attachment', refId: 's-2' }],
      },
      db,
    );
    expect(again.deduplicated).toBe(true);
    expect(again.hash).toBe(PNG_HASH);

    const shard = path.join(tmpUserData, 'cindy-media', 'blobs', PNG_HASH.slice(0, 2));
    expect(fs.readdirSync(shard)).toHaveLength(1);
    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(2);
  });

  it('已存在损坏副本先按输入 hash 修复再记账,不把坏文件当去重', async () => {
    const dest = blobPathOf(PNG_HASH, '.png');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from('poisoned-media-copy'));
    const result = await ingest.ingestMedia(
      {
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [{ refKind: 'session-attachment', refId: 's-repaired' }],
      },
      db,
    );
    expect(result.deduplicated).toBe(false);
    expect(fs.readFileSync(dest)).toEqual(PNG_BYTES);
    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);
  });

  symlinkIt('symlink 拒绝后账本零副作用,不追随链接改仓外文件', async () => {
    const dest = blobPathOf(PNG_HASH, '.png');
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-media-ingest-outside-'));
    const outside = path.join(outsideDir, 'leave-me-alone.bin');
    fs.writeFileSync(outside, Buffer.from('leave-me-alone'));
    let link: ReturnType<typeof fileSymlinkFixture> | undefined;
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.rmSync(dest, { recursive: true, force: true });
      link = fileSymlinkFixture(outside, dest);
      await expect(
        ingest.ingestMedia(
          {
            buffer: PNG_BYTES,
            mimeType: 'image/png',
            refs: [{ refKind: 'session-attachment', refId: 's-symlink' }],
          },
          db,
        ),
      ).rejects.toThrow(/symlink/);
      link.expectIntact();
      expect(fs.readFileSync(outside).toString()).toBe('leave-me-alone');
      expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(0);
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
    } finally {
      link?.restore();
      fs.rmSync(dest, { force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
  it('注入 symlink 元数据后仍拒绝,字节和账本零副作用', async () => {
    const dest = blobPathOf(PNG_HASH, '.png');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, PNG_BYTES);
    const originalLstat = fsp.lstat.bind(fsp);
    const lstat = vi.spyOn(fsp, 'lstat').mockImplementation(async (target, opts) => {
      const st = await originalLstat(target, opts);
      return path.resolve(String(target)) === path.resolve(dest)
        ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { isSymbolicLink: () => true })
        : st;
    });
    const open = vi.spyOn(fsp, 'open');
    const rename = vi.spyOn(fsp, 'rename');
    try {
      await expect(
        ingest.ingestMedia(
          { buffer: PNG_BYTES, mimeType: 'image/png', refs: [{ refKind: 'session-attachment', refId: 's-injected-symlink' }] },
          db,
        ),
      ).rejects.toThrow(/symlink/);
      expect(open).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(fs.readFileSync(dest)).toEqual(PNG_BYTES);
      expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(0);
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
      expect(fs.readdirSync(path.dirname(dest)).some((name) => name.startsWith('.tmp-'))).toBe(false);
    } finally {
      lstat.mockRestore();
      open.mockRestore();
      rename.mockRestore();
    }
  });
});

describe('ingestMedia(崩溃语义:先字节后记账)', () => {
  it('记账失败照样抛错,但字节已落盘(无账 blob 交对账兜底,不产生坏账)', async () => {
    const bytes = Buffer.from('ledger-will-fail-on-this-one');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const brokenDb = drizzle(new Database(':memory:'), { schema }) as unknown as LedgerDb;
    await expect(
      ingest.ingestMedia({ buffer: bytes, mimeType: 'image/png', refs: [] }, brokenDb),
    ).rejects.toThrow();
    expect(fs.existsSync(blobPathOf(hash, '.png'))).toBe(true);
  });

  it('作用域断言在记账后失效时停止挂引用', async () => {
    await expect(
      ingest.ingestMedia(
        {
          buffer: PNG_BYTES,
          mimeType: 'image/png',
          refs: [{ refKind: 'ghost-gallery', refId: 'art' }],
          assertStillValid: () => {
            if (db.select().from(schema.mediaBlobs).all().length > 0) throw new Error('owner scope changed');
          },
          refCompensationScope: compensationScope(),
        },
        db,
      ),
    ).rejects.toThrow('owner scope changed');

    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
  });

  it('作用域在 addRef 返回后失效时精确回滚本次引用', async () => {
    await expect(
      ingest.ingestMedia(
        {
          buffer: PNG_BYTES,
          mimeType: 'image/png',
          refs: [{ refKind: 'session-attachment', refId: 'deleted-session' }],
          assertStillValid: () => {
            if (db.select().from(schema.mediaRefs).all().length > 0) throw new Error('session was deleted');
          },
          refCompensationScope: compensationScope(),
        },
        db,
      ),
    ).rejects.toThrow('session was deleted');

    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
  });

  it('补偿日志提交后 owner 失效时仍精确回滚本次引用', async () => {
    const scope = postCommitExpiringScope(
      path.join(tmpUserData, 'post-commit-owner-change-journal'),
    );

    await expect(
      ingest.ingestMedia(
        {
          buffer: PNG_BYTES,
          mimeType: 'image/png',
          refs: [{ refKind: 'ghost-gallery', refId: 'stale-owner-art' }],
          assertStillValid: () => undefined,
          refCompensationScope: scope,
        },
        db,
      ),
    ).rejects.toThrow('owner changed after journal commit');

    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
    expect(fs.readdirSync(scope.journalDir).filter((name) => name.endsWith('.json'))).toHaveLength(
      0,
    );
  });

  it('补偿日志提交后 owner 失效且即时回滚失败时保留可恢复标记', async () => {
    const scope = postCommitExpiringScope(compensationScope().journalDir, 'after-collection');
    const removeRefById = vi
      .spyOn(ledger, 'removeRefById')
      .mockRejectedValueOnce(new Error('worker disposed'));
    try {
      await expect(
        ingest.ingestMedia(
          {
            buffer: PNG_BYTES,
            mimeType: 'image/png',
            refs: [{ refKind: 'ghost-gallery', refId: 'recover-stale-owner-art' }],
            assertStillValid: () => undefined,
            refCompensationScope: scope,
          },
          db,
        ),
      ).rejects.toThrow('owner changed after journal commit');

      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);
      const markerNames = fs
        .readdirSync(scope.journalDir)
        .filter((name) => name.endsWith('.committed.json'));
      expect(markerNames).toHaveLength(1);
      expect(
        JSON.parse(fs.readFileSync(path.join(scope.journalDir, markerNames[0]), 'utf8')),
      ).toMatchObject({ rollbackRequired: true });

      removeRefById.mockRestore();
      await expect(
        refCompensation.reconcileMediaRefCompensationsForOwner({
          ownerId: OWNER_ID,
          db,
          isOwnerCurrent: () => true,
        }),
      ).resolves.toMatchObject({ recoveredPending: 1 });
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
    } finally {
      removeRefById.mockRestore();
    }
  });

  it('addRef 已提交但回执丢失时仍用预留 id 精确回滚引用', async () => {
    const realAddRef = ledger.addRef;
    const addRef = vi.spyOn(ledger, 'addRef').mockImplementationOnce(async (params, targetDb) => {
      await realAddRef(params, targetDb);
      throw new Error('worker acknowledgement lost');
    });
    try {
      await expect(
        ingest.ingestMedia(
          {
            buffer: PNG_BYTES,
            mimeType: 'image/png',
            refs: [{ refKind: 'session-attachment', refId: 'deleted-session' }],
            refCompensationScope: compensationScope(),
          },
          db,
        ),
      ).rejects.toThrow('worker acknowledgement lost');

      expect(addRef).toHaveBeenCalledWith(
        expect.objectContaining({ id: expect.any(String), refId: 'deleted-session' }),
        db,
      );
      expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(1);
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
    } finally {
      addRef.mockRestore();
    }
  });

  it('worker 在 INSERT 后丢失 ACK 且即时回滚不可用时由同 owner 下次就绪补偿', async () => {
    const realAddRef = ledger.addRef;
    const addRef = vi.spyOn(ledger, 'addRef').mockImplementationOnce(async (params, targetDb) => {
      await realAddRef(params, targetDb);
      throw new Error('worker acknowledgement lost');
    });
    const removeRefById = vi
      .spyOn(ledger, 'removeRefById')
      .mockRejectedValueOnce(new Error('worker disposed'));
    try {
      await expect(
        ingest.ingestMedia(
          {
            buffer: PNG_BYTES,
            mimeType: 'image/png',
            refs: [{ refKind: 'session-attachment', refId: 'deleted-session' }],
            refCompensationScope: compensationScope(),
          },
          db,
        ),
      ).rejects.toThrow('worker acknowledgement lost');

      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(1);
      const journalDir = compensationScope().journalDir;
      expect(
        fs.readdirSync(journalDir).filter((name) => name.endsWith('.pending.json')),
      ).toHaveLength(1);

      addRef.mockRestore();
      removeRefById.mockRestore();
      await expect(
        refCompensation.reconcileMediaRefCompensationsForOwner({
          ownerId: OWNER_ID,
          db,
          isOwnerCurrent: () => true,
        }),
      ).resolves.toMatchObject({ recoveredPending: 1 });
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
      expect(fs.readdirSync(journalDir).filter((name) => name.endsWith('.json'))).toHaveLength(0);
    } finally {
      addRef.mockRestore();
      removeRefById.mockRestore();
    }
  });

  it('补偿日志无法可靠落盘时不执行任何 addRef', async () => {
    const blockedJournalPath = path.join(tmpUserData, 'blocked-ref-journal');
    fs.writeFileSync(blockedJournalPath, 'not a directory');
    const addRef = vi.spyOn(ledger, 'addRef');
    try {
      await expect(
        ingest.ingestMedia(
          {
            buffer: PNG_BYTES,
            mimeType: 'image/png',
            refs: [{ refKind: 'session-attachment', refId: 'session-a' }],
            refCompensationScope: {
              journalDir: blockedJournalPath,
              ownerStorageKey: OWNER_KEY,
              assertStillValid: () => undefined,
            },
          },
          db,
        ),
      ).rejects.toThrow();
      expect(addRef).not.toHaveBeenCalled();
      expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
    } finally {
      addRef.mockRestore();
      fs.rmSync(blockedJournalPath, { force: true });
    }
  });

  it('startup 只回收 committed marker，不删除已经提交的引用', async () => {
    const operationId = '11111111-1111-4111-8111-111111111111';
    const refId = '22222222-2222-4222-8222-222222222222';
    await ledger.recordBlob(
      { hash: PNG_HASH, ext: '.png', mimeType: 'image/png', bytes: PNG_BYTES.length },
      db,
    );
    await ledger.addRef(
      {
        id: refId,
        hash: PNG_HASH,
        refKind: 'session-attachment',
        refId: 'session-a',
      },
      db,
    );
    const journalDir = compensationScope().journalDir;
    fs.mkdirSync(journalDir, { recursive: true });
    fs.writeFileSync(
      path.join(journalDir, `${operationId}.committed.json`),
      JSON.stringify({
        version: 1,
        operationId,
        ownerStorageKey: OWNER_KEY,
        createdAt: Date.now(),
        refIds: [refId],
      }),
    );

    await expect(
      refCompensation.reconcileMediaRefCompensationsForOwner({
        ownerId: OWNER_ID,
        db,
        isOwnerCurrent: () => true,
      }),
    ).resolves.toMatchObject({ removedCommitted: 1, recoveredPending: 0 });
    expect(db.select().from(schema.mediaRefs).all()).toEqual([
      expect.objectContaining({ id: refId }),
    ]);
    expect(fs.readdirSync(journalDir).filter((name) => name.endsWith('.json'))).toHaveLength(0);
  });

  it('startup 补偿目录提交不确定且即时回滚失败的 committed 引用', async () => {
    const operationId = '33333333-3333-4333-8333-333333333333';
    const refId = '44444444-4444-4444-8444-444444444444';
    await ledger.recordBlob(
      { hash: PNG_HASH, ext: '.png', mimeType: 'image/png', bytes: PNG_BYTES.length },
      db,
    );
    await ledger.addRef(
      {
        id: refId,
        hash: PNG_HASH,
        refKind: 'session-attachment',
        refId: 'session-a',
      },
      db,
    );
    const journalDir = compensationScope().journalDir;
    fs.mkdirSync(journalDir, { recursive: true });
    fs.writeFileSync(
      path.join(journalDir, `${operationId}.committed.json`),
      JSON.stringify({
        version: 1,
        operationId,
        ownerStorageKey: OWNER_KEY,
        createdAt: Date.now(),
        refIds: [refId],
        rollbackRequired: true,
      }),
    );

    await expect(
      refCompensation.reconcileMediaRefCompensationsForOwner({
        ownerId: OWNER_ID,
        db,
        isOwnerCurrent: () => true,
      }),
    ).resolves.toMatchObject({ recoveredPending: 1, removedCommitted: 0 });
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
    expect(fs.readdirSync(journalDir).filter((name) => name.endsWith('.json'))).toHaveLength(0);
  });

  it('启用作用域断言时必须显式捕获数据库句柄', async () => {
    await expect(
      ingest.ingestMedia({
        buffer: PNG_BYTES,
        mimeType: 'image/png',
        refs: [],
        assertStillValid: () => undefined,
      }),
    ).rejects.toThrow('requires an explicit database');
  });

  it('会挂引用的 guarded ingest 必须显式捕获 owner 补偿日志', async () => {
    await expect(
      ingest.ingestMedia(
        {
          buffer: PNG_BYTES,
          mimeType: 'image/png',
          refs: [{ refKind: 'session-attachment', refId: 'session-a' }],
          assertStillValid: () => undefined,
        },
        db,
      ),
    ).rejects.toThrow('requires a reference compensation scope');
    expect(db.select().from(schema.mediaRefs).all()).toHaveLength(0);
  });
});

describe('ingestMedia(白名单外拒绝)', () => {
  it('不支持的 mime 整体拒,磁盘与账本零副作用', async () => {
    const bytes = Buffer.from('not-a-media-file');
    await expect(
      ingest.ingestMedia({ buffer: bytes, mimeType: 'application/zip', refs: [] }, db),
    ).rejects.toThrow(/unsupported mime/);
    expect(db.select().from(schema.mediaBlobs).all()).toHaveLength(0);
  });

  it('supportedMime 供调用方前置分流(规则 25 边界:非媒体走直读通道)', () => {
    expect(ingest.supportedMime('image/png')).toBe(true);
    expect(ingest.supportedMime('application/zip')).toBe(false);
  });
});

it('compensates an entire recovery larger than one journal shard when its final write fails', async () => {
  const refIds = Array.from({ length: 300 }, () => randomUUID());
  const scope = compensationScope();
  await ingest.ingestMedia({ buffer: PNG_BYTES, mimeType: 'image/png', refs: [] }, db);
  await expect(refCompensation.withMediaRefCompensation({
    scope, refIds,
    perform: async () => {
      for (const id of refIds) await ledger.addRef({ id, hash: PNG_HASH, refKind: 'session-attachment', refId: 'batch-session' }, db);
      const markers = fs.readdirSync(scope.journalDir).filter(name => name.endsWith('.pending.json'));
      expect(markers).toHaveLength(2);
      throw new Error('last attachment failed');
    },
    compensate: id => ledger.removeRefById(id, db),
  })).rejects.toThrow('last attachment failed');
  expect(await db.select().from(schema.mediaRefs)).toEqual([]);
  expect(fs.readdirSync(scope.journalDir).filter(name => name.endsWith('.json'))).toEqual([]);
});

describe('ingestMedia on worker-backed drizzle proxy', () => {
  it('rolls back earlier refs when a subsequent async addRef insert fails', async () => {
    const raw = freshRawDb();
    let refInsertCount = 0;
    const proxyDb = createAsyncProxyLedgerDb(raw, async (op, sqlText, _params, execute) => {
      if (op === 'run' && sqlText.includes('insert into "media_refs"')) {
        refInsertCount += 1;
        if (refInsertCount === 2) throw new Error('second ref insert failed');
      }
      return execute();
    });
    try {
      const unhandled = await captureUnhandledRejections(async () => {
        await expect(
          ingest.ingestMedia(
            {
              buffer: PNG_BYTES,
              mimeType: 'image/png',
              refs: [
                { refKind: 'session-attachment', refId: 'sess-first' },
                { refKind: 'session-attachment', refId: 'sess-second' },
              ],
            },
            proxyDb,
          ),
        ).rejects.toThrow('second ref insert failed');
      });
      expect(unhandled).toEqual([]);
      expect(raw.prepare('select id from media_refs').all()).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it('keeps pending compensation marker until async addRef settles and compensates lost-ACK writes', async () => {
    const raw = freshRawDb();
    const insertStarted = Promise.withResolvers<void>();
    const releaseInsert = Promise.withResolvers<void>();
    const proxyDb = createAsyncProxyLedgerDb(raw, async (op, sqlText, _params, execute) => {
      if (op === 'run' && sqlText.includes('insert into "media_refs"')) {
        insertStarted.resolve();
        await releaseInsert.promise;
        execute();
        throw new Error('lost acknowledgement after insert');
      }
      return execute();
    });
    const scope = compensationScope();
    try {
      const unhandled = await captureUnhandledRejections(async () => {
        let settled = false;
        const pending = ingest.ingestMedia(
          {
            buffer: PNG_BYTES,
            mimeType: 'image/png',
            refs: [{ refKind: 'session-attachment', refId: 'sess-comp' }],
            refCompensationScope: scope,
          },
          proxyDb,
        ).finally(() => {
          settled = true;
        });
        await insertStarted.promise;
        await drainAsyncTurn();
        expect(settled).toBe(false);
        expect(fs.readdirSync(scope.journalDir).filter(name => name.endsWith('.pending.json'))).toHaveLength(1);
        expect(raw.prepare('select id from media_refs').all()).toEqual([]);

        releaseInsert.resolve();
        await expect(pending).rejects.toThrow('lost acknowledgement after insert');
      });
      expect(unhandled).toEqual([]);
      expect(raw.prepare('select id from media_refs').all()).toEqual([]);
      expect(fs.readdirSync(scope.journalDir).filter(name => name.endsWith('.json'))).toEqual([]);
    } finally {
      releaseInsert.resolve();
      raw.close();
    }
  });
});
